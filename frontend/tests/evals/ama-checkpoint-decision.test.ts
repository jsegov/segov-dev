// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { access, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runAmaEvalSuite, verifyAmaFinalDecisionOnly } from '../../evals/ama/run'
import type * as StreamModule from '../../evals/ama/stream'
import { generatePublicEvalCase } from '../../evals/ama/stream'

vi.mock('../../evals/ama/stream', async (original) => ({
  ...(await original<typeof StreamModule>()),
  generatePublicEvalCase: vi.fn(),
}))
afterEach(() => {
  vi.unstubAllEnvs()
  vi.clearAllMocks()
})
import { verifyCheckpointDecision } from '../../evals/ama/checkpoint-decision'
import { hashFiles, sha256 } from '../../evals/ama/hashes'
import { getComparisonConfiguration, validateSelectionReport } from '../../evals/ama/matrix'
import { buildTrainingEvalManifests } from '../../evals/ama/training-manifest'
import type { AmaEvalSummary } from '../../evals/ama/types'

function fixture(options: { includePolicyFixtureHashes?: boolean } = {}) {
  const { includePolicyFixtureHashes = true } = options
  const config = {
    promptSha256: 'prompt',
    promptManifestSha256: 'manifest',
    scorerSha256: 'scorer',
    transportSha256: 'transport',
    selectionFixtureSha256: 'selection-fixture',
    finalFixtureSha256: 'final-fixture',
    sdkVersion: 'sdk',
    openaiCompatibleSdkVersion: 'openai-compatible-sdk',
    judgeModelConfig: { model: 'judge' },
    judgeCallSettings: { maxOutputTokens: 100 },
  }
  const callSettings = { maxOutputTokens: 1536, temperature: 0 }
  const metadata = {
    ...config,
    callSettings,
    selectionDatasetSha256: 'selection',
    finalDatasetSha256: 'final',
  } as unknown as NonNullable<AmaEvalSummary['metadata']>
  const model = { model: 'candidate', inference: { baseURL: 'https://example.com/v1' } }
  const winner = {
    candidate_id: 'candidate',
    checkpoint_path: 'checkpoint',
    model_artifact_sha256: 'a'.repeat(64),
    serving_config_sha256: 'b'.repeat(64),
    evaluation_configuration: config,
    serving: {
      endpoint: model.inference.baseURL,
      model: model.model,
      config: { call_settings: callSettings },
    },
  }
  const policy = includePolicyFixtureHashes
    ? {
        selection_dataset_sha256: 'selection',
        final_dataset_sha256: 'final',
        selection_fixture_sha256: config.selectionFixtureSha256,
        final_fixture_sha256: config.finalFixtureSha256,
      }
    : {
        selection_dataset_sha256: 'selection',
        final_dataset_sha256: 'final',
      }
  const payload = {
    schema_version: 1,
    kind: 'ama_selection_decision',
    policy,
    winner,
  }
  const decision = { ...payload, artifact_sha256: sha256(payload) }
  const bindings = {
    candidate_id: winner.candidate_id,
    checkpoint_path: winner.checkpoint_path,
    model_artifact_sha256: winner.model_artifact_sha256,
    serving_config_sha256: winner.serving_config_sha256,
    selection_decision_sha256: decision.artifact_sha256,
    final_attempt_id: 'attempt',
  }
  return { decision, model, metadata, bindings }
}

describe('frozen checkpoint final configuration', () => {
  it('accepts the exact sealed checkpoint and effective runtime configuration', () => {
    const f = fixture()
    expect(() =>
      verifyCheckpointDecision(f.decision, f.model, f.metadata, f.bindings),
    ).not.toThrow()
    const legacy = fixture({ includePolicyFixtureHashes: false })
    expect(() =>
      verifyCheckpointDecision(legacy.decision, legacy.model, legacy.metadata, legacy.bindings),
    ).not.toThrow()
  })

  it.each([
    ['promptSha256', 'promptSha256'],
    ['promptManifestSha256', 'promptManifestSha256'],
    ['scorerSha256', 'scorerSha256'],
    ['transportSha256', 'transportSha256'],
    ['selectionFixtureSha256', 'selectionFixtureSha256'],
    ['finalFixtureSha256', 'finalFixtureSha256'],
    ['sdkVersion', 'sdkVersion'],
    ['openaiCompatibleSdkVersion', 'openaiCompatibleSdkVersion'],
    ['judgeModelConfig', 'judgeModelConfig'],
    ['judgeCallSettings', 'judgeCallSettings'],
    ['callSettings', 'callSettings'],
    ['selectionDatasetSha256', 'selection_dataset_sha256'],
    ['finalDatasetSha256', 'final_dataset_sha256'],
  ])('rejects changed %s before final execution and reports mismatch', (key, expectedMismatch) => {
    const f = fixture()
    expect(() =>
      verifyCheckpointDecision(
        f.decision,
        f.model,
        { ...f.metadata, [key]: 'changed' },
        f.bindings,
      ),
    ).toThrow(
      new RegExp(
        `Final evaluation configuration does not match the frozen checkpoint decision.*${expectedMismatch}`,
      ),
    )
  })

  it('rejects policy fixture hash drift when policy pins fixture hashes', () => {
    const f = fixture()
    const driftedSelection = {
      ...f.decision,
      policy: { ...f.decision.policy, selection_fixture_sha256: 'drifted' },
    }
    const { artifact_sha256: _ignored1, ...selectionPayload } = driftedSelection
    const sealedSelection = { ...selectionPayload, artifact_sha256: sha256(selectionPayload) }
    expect(() =>
      verifyCheckpointDecision(sealedSelection, f.model, f.metadata, {
        ...f.bindings,
        selection_decision_sha256: sealedSelection.artifact_sha256,
      }),
    ).toThrow('policy.selection_fixture_sha256')

    const driftedFinal = {
      ...f.decision,
      policy: { ...f.decision.policy, final_fixture_sha256: 'drifted' },
    }
    const { artifact_sha256: _ignored2, ...finalPayload } = driftedFinal
    const sealedFinal = { ...finalPayload, artifact_sha256: sha256(finalPayload) }
    expect(() =>
      verifyCheckpointDecision(sealedFinal, f.model, f.metadata, {
        ...f.bindings,
        selection_decision_sha256: sealedFinal.artifact_sha256,
      }),
    ).toThrow('policy.final_fixture_sha256')
  })

  it.each([
    'candidate_id',
    'checkpoint_path',
    'model_artifact_sha256',
    'serving_config_sha256',
    'selection_decision_sha256',
  ])('rejects mismatched %s', (key) => {
    const f = fixture()
    expect(() =>
      verifyCheckpointDecision(f.decision, f.model, f.metadata, {
        ...f.bindings,
        [key]: 'changed',
      }),
    ).toThrow(
      new RegExp(
        `Final evaluation configuration does not match the frozen checkpoint decision.*${key}`,
      ),
    )
  })

  it('rejects mutated decisions, endpoint/model/effort drift, and malformed artifacts', () => {
    const f = fixture()
    for (const [model, mismatch] of [
      [{ ...f.model, model: 'other' }, 'serving.model'],
      [{ ...f.model, inference: { baseURL: 'https://other.example/v1' } }, 'serving.endpoint'],
      [
        { ...f.model, providerOptions: { inference: { reasoning_effort: 'high' } } },
        'serving.reasoning_effort',
      ],
    ] as const) {
      expect(() => verifyCheckpointDecision(f.decision, model, f.metadata, f.bindings)).toThrow(
        new RegExp(
          `Final evaluation configuration does not match the frozen checkpoint decision.*${mismatch}`,
        ),
      )
    }
    f.decision.winner.candidate_id = 'tampered'
    expect(() => verifyCheckpointDecision(f.decision, f.model, f.metadata, f.bindings)).toThrow(
      /Final evaluation configuration does not match the frozen checkpoint decision.*artifact_sha256/,
    )
    for (const value of [null, {}, 'hash-only']) {
      expect(() => verifyCheckpointDecision(value, f.model, f.metadata, f.bindings)).toThrow()
    }
  })
})

it('refuses hash-only final runs and checks sealed configuration before generation', async () => {
  const f = fixture()
  vi.stubEnv('AMA_EVAL_REQUIRE_BINDINGS', '')
  vi.stubEnv('AMA_EVAL_CANDIDATE_ID', '')
  vi.stubEnv('AMA_EVAL_SELECTION_REPORT', '')
  vi.stubEnv('AMA_EVAL_CHECKPOINT_DECISION', '')
  vi.stubEnv('AMA_EVAL_SELECTION_DECISION_SHA256', f.decision.artifact_sha256)
  await expect(
    runAmaEvalSuite({ partition: 'final', profile: 'production', useJudge: false }),
  ).rejects.toThrow('frozen selection')
  const dir = await mkdtemp(join(tmpdir(), 'ama-final-guard-'))
  try {
    const file = join(dir, 'decision.json')
    await writeFile(file, JSON.stringify(f.decision))
    vi.stubEnv('AMA_EVAL_CHECKPOINT_DECISION', file)
    vi.stubEnv('AMA_EVAL_CANDIDATE_ID', f.bindings.candidate_id)
    vi.stubEnv('AMA_EVAL_CHECKPOINT_PATH', f.bindings.checkpoint_path)
    vi.stubEnv('AMA_EVAL_MODEL_ARTIFACT_SHA256', f.bindings.model_artifact_sha256)
    vi.stubEnv('AMA_EVAL_SERVING_CONFIG_SHA256', f.bindings.serving_config_sha256)
    vi.stubEnv('AMA_EVAL_FINAL_ATTEMPT_ID', '12345678-1234-1234-1234-123456789abc')
    await expect(
      runAmaEvalSuite({ partition: 'final', profile: 'production', useJudge: false }),
    ).rejects.toThrow('does not match')
    expect(generatePublicEvalCase).not.toHaveBeenCalled()
  } finally {
    await rm(dir, { recursive: true })
  }
})

it('verifies final checkpoint decisions via verifyAmaFinalDecisionOnly without attempt id, generation, or writes', async () => {
  for (const variable of [
    'AMA_EVAL_REQUIRE_BINDINGS',
    'AMA_EVAL_CANDIDATE_ID',
    'AMA_EVAL_CHECKPOINT_PATH',
    'AMA_EVAL_MODEL_ARTIFACT_SHA256',
    'AMA_EVAL_SERVING_CONFIG_SHA256',
    'AMA_EVAL_SELECTION_REPORT',
    'AMA_EVAL_CHECKPOINT_DECISION',
    'AMA_EVAL_SELECTION_DECISION_SHA256',
    'AMA_EVAL_FINAL_ATTEMPT_ID',
    'AMA_EVAL_MODEL',
    'AMA_EVAL_PROVIDERS',
    'AMA_EVAL_MAX_OUTPUT_TOKENS',
    'AMA_CHAT_PROVIDERS',
    'AMA_INFERENCE_HEADERS',
    'AMA_INFERENCE_REASONING_EFFORT',
    'AMA_EVAL_INPUT_USD_PER_MILLION',
    'AMA_EVAL_OUTPUT_USD_PER_MILLION',
    'AMA_EVAL_JUDGE_MODEL',
    'AMA_EVAL_JUDGE_PROVIDERS',
    'AMA_EVAL_COMMAND',
  ]) {
    vi.stubEnv(variable, '')
  }
  vi.stubEnv('AMA_INFERENCE_BASE_URL', 'https://candidate.example.com/v1')
  vi.stubEnv('AMA_DEPLOYMENT_MODEL', 'ama-artifact-test')
  vi.stubEnv('AMA_MAX_OUTPUT_TOKENS', '1536')
  vi.stubEnv('AI_GATEWAY_API_KEY', 'test-gateway-key')
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  const dir = await mkdtemp(join(tmpdir(), 'ama-verify-decision-'))
  vi.mocked(generatePublicEvalCase).mockResolvedValue({
    output: 'Mocked answer for offline configuration checks.',
    toolCalls: [],
    diagnostics: {
      stepCount: 1,
      stepFinishReasons: ['stop'],
      finishReason: 'stop',
      protocolPassed: true,
      wirePrivacyPassed: true,
      serverFinishReceived: true,
      responseModel: 'ama-artifact-test',
      toolSequence: [],
    },
  })
  try {
    const current = await runAmaEvalSuite({
      partition: 'selection',
      profile: 'production',
      useJudge: false,
      writeArtifacts: false,
    })
    const metadata = current.metadata!
    expect(metadata.selectionFixtureSha256).toBe(
      await hashFiles([new URL('../../evals/ama/fixtures.ts', import.meta.url)]),
    )
    expect(metadata.finalFixtureSha256).toBe(
      await hashFiles([
        new URL('../../evals/ama/final-release.json', import.meta.url),
        new URL('../../evals/ama/release.ts', import.meta.url),
      ]),
    )
    expect(metadata.fixtureSha256).toBe(metadata.selectionFixtureSha256)
    expect(metadata.openaiCompatibleSdkVersion).toMatch(/^\d+\.\d+\.\d+/)

    const { policy } = buildTrainingEvalManifests()
    const payload = {
      schema_version: 1,
      kind: 'ama_selection_decision',
      policy,
      winner: {
        candidate_id: 'cand-1',
        checkpoint_path: 'tinker://cand-1',
        model_artifact_sha256: 'a'.repeat(64),
        serving_config_sha256: 'b'.repeat(64),
        evaluation_configuration: {
          promptSha256: metadata.promptSha256,
          promptManifestSha256: metadata.promptManifestSha256,
          scorerSha256: metadata.scorerSha256,
          transportSha256: metadata.transportSha256,
          selectionFixtureSha256: metadata.selectionFixtureSha256,
          finalFixtureSha256: metadata.finalFixtureSha256,
          sdkVersion: metadata.sdkVersion,
          openaiCompatibleSdkVersion: metadata.openaiCompatibleSdkVersion,
          judgeModelConfig: { model: 'openai/gpt-5-mini' },
          judgeCallSettings: metadata.judgeCallSettings,
        },
        serving: {
          endpoint: 'https://candidate.example.com/v1',
          model: 'ama-artifact-test',
          config: {
            call_settings: metadata.callSettings,
            reasoning_effort: null,
          },
        },
      },
    }
    const decision = { ...payload, artifact_sha256: sha256(payload) }
    const decisionPath = join(dir, 'decision.json')
    const unusedOutputPath = join(dir, 'not-written', 'final-behavior.json')
    await writeFile(decisionPath, JSON.stringify(decision))

    vi.stubEnv('AMA_EVAL_COMMAND', 'verify-decision')
    vi.stubEnv('AMA_EVAL_SUITE', 'final')
    vi.stubEnv('AMA_EVAL_PROFILE', 'production')
    vi.stubEnv('AMA_EVAL_USE_JUDGE', '1')
    vi.stubEnv('AMA_EVAL_REQUIRE_BINDINGS', '1')
    vi.stubEnv('AMA_EVAL_CANDIDATE_ID', 'cand-1')
    vi.stubEnv('AMA_EVAL_CHECKPOINT_PATH', 'tinker://cand-1')
    vi.stubEnv('AMA_EVAL_MODEL_ARTIFACT_SHA256', 'a'.repeat(64))
    vi.stubEnv('AMA_EVAL_SERVING_CONFIG_SHA256', 'b'.repeat(64))
    vi.stubEnv('AMA_EVAL_SELECTION_DECISION_SHA256', decision.artifact_sha256)
    vi.stubEnv('AMA_EVAL_CHECKPOINT_DECISION', decisionPath)
    vi.stubEnv('AMA_EVAL_FINAL_ATTEMPT_ID', '')
    vi.stubEnv('AMA_EVAL_OUTPUT_PATH', unusedOutputPath)
    vi.mocked(generatePublicEvalCase).mockClear()

    await expect(verifyAmaFinalDecisionOnly()).resolves.toBeUndefined()
    expect(generatePublicEvalCase).not.toHaveBeenCalled()
    await expect(access(unusedOutputPath)).rejects.toThrow()

    // Missing judge credentials must fail pre-claim.
    vi.stubEnv('AI_GATEWAY_API_KEY', '')
    vi.stubEnv('VERCEL_OIDC_TOKEN', '')
    await expect(verifyAmaFinalDecisionOnly()).rejects.toThrow('AI_GATEWAY_API_KEY')

    // Invalid cost env var must fail pre-claim.
    vi.stubEnv('AI_GATEWAY_API_KEY', 'test-gateway-key')
    vi.stubEnv('AMA_EVAL_INPUT_USD_PER_MILLION', '-1')
    await expect(verifyAmaFinalDecisionOnly()).rejects.toThrow('nonnegative')
    vi.stubEnv('AMA_EVAL_INPUT_USD_PER_MILLION', '')

    // Invalid inference headers must fail pre-claim.
    vi.stubEnv('AMA_INFERENCE_HEADERS', '{bad-json')
    await expect(verifyAmaFinalDecisionOnly()).rejects.toThrow('AMA_INFERENCE_HEADERS')
    vi.stubEnv('AMA_INFERENCE_HEADERS', '')

    // Selection partition must be rejected by verify-decision.
    await expect(verifyAmaFinalDecisionOnly({ partition: 'selection' })).rejects.toThrow('final')
    expect(generatePublicEvalCase).not.toHaveBeenCalled()
  } finally {
    log.mockRestore()
    await rm(dir, { recursive: true })
  }
})

it('rejects a sealed budget decision from another selection dataset before final generation', async () => {
  for (const variable of [
    'AMA_EVAL_REQUIRE_BINDINGS',
    'AMA_EVAL_CANDIDATE_ID',
    'AMA_EVAL_CHECKPOINT_PATH',
    'AMA_EVAL_MODEL_ARTIFACT_SHA256',
    'AMA_EVAL_SERVING_CONFIG_SHA256',
    'AMA_EVAL_SELECTION_REPORT',
    'AMA_EVAL_CHECKPOINT_DECISION',
    'AMA_EVAL_SELECTION_DECISION_SHA256',
    'AMA_EVAL_FINAL_ATTEMPT_ID',
    'AMA_EVAL_MODEL',
    'AMA_EVAL_PROVIDERS',
    'AMA_EVAL_MAX_OUTPUT_TOKENS',
    'AMA_INFERENCE_BASE_URL',
    'AMA_DEPLOYMENT_MODEL',
    'AMA_CHAT_PROVIDERS',
  ]) {
    vi.stubEnv(variable, '')
  }
  vi.stubEnv('AMA_CHAT_MODEL', 'openai/test-model')
  vi.stubEnv('AMA_MAX_OUTPUT_TOKENS', '1536')
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  const dir = await mkdtemp(join(tmpdir(), 'ama-budget-final-guard-'))
  vi.mocked(generatePublicEvalCase).mockResolvedValue({
    output: 'Mocked answer for offline configuration checks.',
    toolCalls: [],
    diagnostics: {
      stepCount: 1,
      stepFinishReasons: ['stop'],
      finishReason: 'stop',
      protocolPassed: true,
      wirePrivacyPassed: true,
      serverFinishReceived: true,
      toolSequence: [],
    },
  })
  try {
    // Obtain current hashes/settings through the actual runner, with generation
    // mocked and judges disabled. The stale dataset is the sole configuration drift.
    const current = await runAmaEvalSuite({
      partition: 'selection',
      profile: 'production',
      useJudge: false,
      writeArtifacts: false,
    })
    const configuration = getComparisonConfiguration(current)
    const payload = {
      schema_version: 1,
      report_type: 'ama_budget_selection',
      passed: true,
      selected_budget: 1536,
      configuration: { ...configuration, datasetSha256: sha256('previous selection dataset') },
    }
    const report = { ...payload, selection_decision_sha256: sha256(payload) }
    expect(() => validateSelectionReport(report)).not.toThrow()
    expect(report.configuration.datasetSha256).not.toBe(current.metadata!.selectionDatasetSha256)
    const file = join(dir, 'selection.json')
    await writeFile(file, JSON.stringify(report))
    vi.stubEnv('AMA_EVAL_SELECTION_REPORT', file)
    vi.mocked(generatePublicEvalCase).mockClear()

    await expect(
      runAmaEvalSuite({
        partition: 'final',
        profile: 'production',
        useJudge: false,
        writeArtifacts: false,
      }),
    ).rejects.toThrow('does not match the frozen selection decision')
    expect(generatePublicEvalCase).not.toHaveBeenCalled()
  } finally {
    log.mockRestore()
    await rm(dir, { recursive: true })
  }
})
