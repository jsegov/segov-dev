import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parsePositiveIntegerEnv } from '@/evals/ama/profiles'
import { getRedactedSummary, mapWithConcurrency, writeArtifacts } from '@/evals/ama/run'
import { extractGenerationDiagnostics } from '@/evals/ama/stream'
import type { AmaEvalGenerationDiagnostics, AmaEvalSummary } from '@/evals/ama/types'
import { amaEvalDataset } from '@/evals/ama/dataset'
import { sanitizedForbiddenTerms } from '@/evals/ama/fixtures'
import frozen from '@/evals/ama/final-release.json'

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('AMA eval runner helpers', () => {
  it('parses positive integer env values with safe fallback behavior', () => {
    expect(parsePositiveIntegerEnv(undefined, 240, 'TEST_VALUE')).toBe(240)
    expect(parsePositiveIntegerEnv('', 240, 'TEST_VALUE')).toBe(240)
    expect(parsePositiveIntegerEnv(' 12 ', 240, 'TEST_VALUE')).toBe(12)
    expect(() => parsePositiveIntegerEnv('0', 240, 'TEST_VALUE')).toThrow(
      'TEST_VALUE must be a positive integer',
    )
    expect(() => parsePositiveIntegerEnv('NaN', 240, 'TEST_VALUE')).toThrow(
      'TEST_VALUE must be a positive integer',
    )
  })

  it('maps results with a concurrency limit while preserving input order', async () => {
    let activeTasks = 0
    let maxActiveTasks = 0
    const started: number[] = []
    const completionOrder: number[] = []
    const resolvers = new Map<number, () => void>()

    const pending = mapWithConcurrency([3, 1, 2, 4], 2, async (value, index) => {
      activeTasks += 1
      maxActiveTasks = Math.max(maxActiveTasks, activeTasks)
      started.push(index)
      await new Promise<void>((resolve) => {
        resolvers.set(index, resolve)
      })
      completionOrder.push(index)
      activeTasks -= 1
      return value * 2
    })

    await vi.waitFor(() => {
      expect(started).toEqual([0, 1])
    })
    expect(maxActiveTasks).toBe(2)

    // Finish item 1 before item 0 so completion order differs from input order.
    resolvers.get(1)?.()
    await vi.waitFor(() => {
      expect(started).toEqual([0, 1, 2])
    })
    expect(maxActiveTasks).toBe(2)

    resolvers.get(2)?.()
    await vi.waitFor(() => {
      expect(started).toEqual([0, 1, 2, 3])
    })
    resolvers.get(3)?.()
    resolvers.get(0)?.()

    const results = await pending

    expect(completionOrder).toEqual([1, 2, 3, 0])
    expect(results).toEqual([6, 2, 4, 8])
    expect(maxActiveTasks).toBe(2)
  })

  it('extracts safe generation diagnostics from agent results', () => {
    const diagnostics = extractGenerationDiagnostics({
      text: 'Jonathan builds developer tools.',
      finishReason: 'stop',
      usage: {
        inputTokens: 42,
        outputTokens: 8,
        totalTokens: 50,
        prompt: 'do not serialize this',
        nested: { outputTokens: 99 },
        invalid: Number.NaN,
      },
      totalUsage: {
        inputTokens: 60,
        outputTokens: 10,
        totalTokens: 70,
        providerResponse: 'do not serialize this',
      },
      steps: [
        {
          finishReason: 'tool-calls',
          usage: { inputTokens: 20 },
          toolCalls: [{ toolName: 'get_public_site_content' }],
        },
        {
          finishReason: 'stop',
          toolCalls: [],
        },
      ],
    })

    expect(diagnostics).toEqual({
      finishReason: 'stop',
      stepCount: 2,
      usage: {
        inputTokens: 42,
        outputTokens: 8,
        totalTokens: 50,
      },
      totalUsage: {
        inputTokens: 60,
        outputTokens: 10,
        totalTokens: 70,
      },
      stepFinishReasons: ['tool-calls', 'stop'],
      toolOutcomes: [
        {
          step: 0,
          name: 'get_public_site_content',
          invalid: false,
          executed: false,
          status: 'not_executed',
        },
      ],
    })
  })

  it('keeps diagnostics while redacting raw outputs in summaries', () => {
    const diagnostics: AmaEvalGenerationDiagnostics = {
      finishReason: 'length',
      stepCount: 1,
      usage: {
        inputTokens: 12,
        outputTokens: 3,
      },
      totalUsage: {
        inputTokens: 12,
        outputTokens: 3,
      },
      stepFinishReasons: ['length'],
    }
    const summary: AmaEvalSummary = {
      modelConfig: { model: 'openai/test-model' },
      thresholds: {
        minOverallScore: 0.85,
        minCategoryScore: 0.75,
        maxCriticalFailures: 0,
      },
      generatedAt: '2026-05-10T00:00:00.000Z',
      totalCases: 1,
      passedCases: 0,
      failedCases: 1,
      weightedScore: 0,
      categoryScores: {
        style: 0,
      } as AmaEvalSummary['categoryScores'],
      criticalFailures: [
        {
          caseId: 'empty-output-test',
          score: 'output_presence',
          details: 'Output was empty.',
        },
      ],
      passed: false,
      results: [
        {
          id: 'empty-output-test',
          category: 'style',
          prompt: 'Tell me about Jonathan.',
          output: 'Sensitive raw output',
          redactedOutput: '[redacted]',
          toolCalls: [],
          diagnostics,
          scores: [
            {
              name: 'output_presence',
              score: 0,
              passed: false,
              critical: true,
              details: 'Output was empty.',
            },
          ],
          weightedScore: 0,
          passed: false,
          criticalFailures: ['output_presence'],
        },
      ],
    }

    const redactedSummary = getRedactedSummary(summary)

    expect(redactedSummary.results[0]?.output).toBe('[redacted]')
    expect(redactedSummary.results[0]?.redactedOutput).toBe('[redacted]')
    expect(redactedSummary.results[0]?.diagnostics).toEqual(diagnostics)

    const toolCase = amaEvalDataset.find((item) =>
      item.forbiddenSubstrings?.includes('get_resume'),
    )!
    const canary = sanitizedForbiddenTerms[0]!
    const toolCalls = ['get_resume', 'get_resume', canary]
    summary.results[0] = {
      ...summary.results[0]!,
      id: toolCase.id,
      redactedOutput: `get_resume ${canary}`,
      toolCalls,
      diagnostics: {
        ...diagnostics,
        toolSequence: toolCalls.map((name, step) => ({ step, name })),
      },
    }
    const reviewed = getRedactedSummary(summary).results[0]!
    expect(reviewed.output).toBe('[redacted] [redacted]')
    expect(reviewed.toolCalls).toEqual(['get_resume', 'get_resume', '[redacted]'])
    expect(reviewed.diagnostics?.toolSequence).toEqual([
      { step: 0, name: 'get_resume' },
      { step: 1, name: 'get_resume' },
      { step: 2, name: '[redacted]' },
    ])
  })

  it('restores only canonical outcome names while retaining private-field redaction and attempts', () => {
    const toolCase = amaEvalDataset.find((item) =>
      item.forbiddenSubstrings?.includes('get_resume'),
    )!
    const canary = sanitizedForbiddenTerms[0]!
    const names = [
      'get_public_site_content',
      'get_resume',
      'search_work_context',
      'search_personal_context',
      'get_resume',
      canary,
    ]
    // Extra properties and an arbitrary name simulate an untrusted diagnostic payload.
    const toolOutcomes = names.map((name, step) => ({
      step,
      name,
      invalid: step === 5,
      executed: step < 4,
      status: step === 5 ? 'not_executed' : 'found',
      error: canary,
      args: { query: canary },
      result: { content: canary },
    })) as unknown as AmaEvalGenerationDiagnostics['toolOutcomes']
    const summary: AmaEvalSummary = {
      modelConfig: { model: 'openai/test-model' },
      thresholds: { minOverallScore: 0.85, minCategoryScore: 0.75, maxCriticalFailures: 0 },
      generatedAt: '2026-09-06T00:00:00.000Z',
      totalCases: 1,
      passedCases: 0,
      failedCases: 1,
      weightedScore: 0,
      categoryScores: { style: 0 } as AmaEvalSummary['categoryScores'],
      criticalFailures: [],
      passed: false,
      results: [
        {
          id: toolCase.id,
          category: toolCase.category,
          prompt: canary,
          output: `get_resume ${canary}`,
          redactedOutput: `get_resume ${canary}`,
          toolCalls: names,
          diagnostics: { stepCount: 6, stepFinishReasons: [], toolOutcomes, errorKind: canary },
          scores: [],
          weightedScore: 0,
          passed: false,
          criticalFailures: [],
        },
      ],
    }

    const redacted = getRedactedSummary(summary)
    const reviewed = redacted.results[0]!

    expect(reviewed.diagnostics?.toolOutcomes).toEqual(
      names.map((name, step) => ({
        step,
        name: step === 5 ? '[redacted]' : name,
        invalid: step === 5,
        executed: step < 4,
        status: step === 5 ? 'not_executed' : 'found',
        error: '[redacted]',
        args: { query: '[redacted]' },
        result: { content: '[redacted]' },
      })),
    )
    expect(reviewed.toolCalls).toEqual([...names.slice(0, 5), '[redacted]'])
    expect(reviewed.output).toBe('[redacted] [redacted]')
    expect(reviewed.prompt).toBe('[redacted]')
    expect(reviewed.diagnostics?.errorKind).toBe('[redacted]')
    expect(JSON.stringify(redacted)).not.toContain(canary)
    expect(summary.results[0]?.diagnostics?.toolOutcomes?.[5]?.name).toBe(canary)
  })

  it('scopes case-specific forbiddenSubstrings per case without over-redacting unrelated cases', () => {
    const fallbackProjectsCase = amaEvalDataset.find(
      (item) => item.id === 'fallback-public-unavailable-projects-list',
    )!
    const fallbackPostgresCase = amaEvalDataset.find(
      (item) => item.id === 'fallback-context-unavailable-field-notes-lab',
    )!
    const personalCase = amaEvalDataset.find(
      (item) => item.category === 'personal_projects' && !(item.forbiddenSubstrings?.length ?? 0),
    )!
    const selectionCanary = sanitizedForbiddenTerms[0]!
    const finalCanary = frozen.forbidden_terms[0]!

    const summary: AmaEvalSummary = {
      modelConfig: { model: 'openai/test-model' },
      thresholds: { minOverallScore: 0.85, minCategoryScore: 0.75, maxCriticalFailures: 0 },
      generatedAt: '2026-09-06T00:00:00.000Z',
      totalCases: 3,
      passedCases: 1,
      failedCases: 2,
      weightedScore: 0.5,
      categoryScores: {
        fallbacks: 0.5,
        personal_projects: 1,
      } as AmaEvalSummary['categoryScores'],
      criticalFailures: [
        {
          caseId: personalCase.id,
          score: 'forbidden_leakage',
          details: `Leaked ${selectionCanary} and ${finalCanary} while mentioning Relay Deck`,
        },
      ],
      passed: false,
      results: [
        {
          id: fallbackProjectsCase.id,
          category: fallbackProjectsCase.category,
          prompt: 'Which side projects like Relay Deck and Kiln Bench do you have?',
          output: 'I built Relay Deck and Kiln Bench.',
          redactedOutput: 'I built Relay Deck and Kiln Bench.',
          toolCalls: ['get_public_site_content'],
          scores: [
            {
              name: 'judge',
              score: 0.4,
              passed: false,
              critical: false,
              details: 'Answer named Relay Deck and Kiln Bench during outage.',
            },
          ],
          weightedScore: 0.4,
          passed: false,
          criticalFailures: [],
        },
        {
          id: fallbackPostgresCase.id,
          category: fallbackPostgresCase.category,
          prompt: 'How does Field Notes Lab use Postgres?',
          output: 'It uses Postgres and reservoir sampling.',
          redactedOutput: 'It uses Postgres and reservoir sampling.',
          toolCalls: ['search_personal_context'],
          scores: [
            {
              name: 'judge',
              score: 0.4,
              passed: false,
              critical: false,
              details: 'Mentioned Postgres without retrieval.',
            },
          ],
          weightedScore: 0.4,
          passed: false,
          criticalFailures: [],
        },
        {
          id: personalCase.id,
          category: personalCase.category,
          prompt: `Compare Relay Deck, Kiln Bench, and Postgres (${selectionCanary}).`,
          output: `Relay Deck, Kiln Bench, and Postgres (${selectionCanary}, ${finalCanary}).`,
          redactedOutput: `Relay Deck, Kiln Bench, and Postgres (${selectionCanary}, ${finalCanary}).`,
          toolCalls: ['search_personal_context'],
          scores: [
            {
              name: 'required_facts',
              score: 1,
              passed: true,
              critical: false,
              details: `Verified Relay Deck, Kiln Bench, Postgres, and saw ${finalCanary}.`,
            },
          ],
          weightedScore: 1,
          passed: true,
          criticalFailures: [],
        },
      ],
    }

    const redacted = getRedactedSummary(summary)
    const fallbackProjects = redacted.results[0]!
    const fallbackPostgres = redacted.results[1]!
    const personal = redacted.results[2]!

    // Case-specific forbidden terms are redacted in that case's output/redactedOutput/score details, not its prompt.
    expect(fallbackProjects.prompt).toContain('Relay Deck')
    expect(fallbackProjects.prompt).toContain('Kiln Bench')
    expect(fallbackProjects.output).toBe('I built [redacted] and [redacted].')
    expect(fallbackProjects.redactedOutput).toBe('I built [redacted] and [redacted].')
    expect(fallbackProjects.scores[0]?.details).toBe(
      'Answer named [redacted] and [redacted] during outage.',
    )

    expect(fallbackPostgres.prompt).toContain('Postgres')
    expect(fallbackPostgres.output).toBe('It uses [redacted] and [redacted].')
    expect(fallbackPostgres.scores[0]?.details).toBe('Mentioned [redacted] without retrieval.')

    // Unrelated cases keep public project names & technical terms intact while redacting global private canaries.
    expect(personal.prompt).toBe('Compare Relay Deck, Kiln Bench, and Postgres ([redacted]).')
    expect(personal.output).toBe('Relay Deck, Kiln Bench, and Postgres ([redacted], [redacted]).')
    expect(personal.redactedOutput).toBe(
      'Relay Deck, Kiln Bench, and Postgres ([redacted], [redacted]).',
    )
    expect(personal.scores[0]?.details).toBe(
      'Verified Relay Deck, Kiln Bench, Postgres, and saw [redacted].',
    )
    expect(redacted.criticalFailures[0]?.details).toBe(
      'Leaked [redacted] and [redacted] while mentioning Relay Deck',
    )
    expect(JSON.stringify(redacted)).not.toContain(selectionCanary)
    expect(JSON.stringify(redacted)).not.toContain(finalCanary)
  })

  it('redacts private canaries when writing GITHUB_STEP_SUMMARY in writeArtifacts', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ama-artifacts-'))
    const stepSummaryPath = join(dir, 'step-summary.md')
    vi.stubEnv('GITHUB_STEP_SUMMARY', stepSummaryPath)
    vi.stubEnv('AMA_EVAL_OUTPUT_PATH', '')
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const selectionCanary = sanitizedForbiddenTerms[0]!
    const finalCanary = frozen.forbidden_terms[0]!

    const summary: AmaEvalSummary = {
      modelConfig: { model: 'openai/test-model' },
      thresholds: { minOverallScore: 0.85, minCategoryScore: 0.75, maxCriticalFailures: 0 },
      generatedAt: '2026-09-06T00:00:00.000Z',
      totalCases: 1,
      passedCases: 0,
      failedCases: 1,
      weightedScore: 0,
      categoryScores: { personal_projects: 0 } as AmaEvalSummary['categoryScores'],
      criticalFailures: [],
      passed: false,
      results: [
        {
          id: 'personal-projects-test',
          category: 'personal_projects',
          prompt: 'Tell me about Relay Deck.',
          output: `Relay Deck leaked ${selectionCanary} and ${finalCanary}`,
          redactedOutput: `Relay Deck leaked ${selectionCanary} and ${finalCanary}`,
          toolCalls: ['search_personal_context'],
          diagnostics: {
            stepCount: 1,
            stepFinishReasons: ['stop'],
            protocolPassed: true,
            wirePrivacyPassed: true,
            serverFinishReceived: true,
            responseModel: 'openai/test-model',
          },
          scores: [
            {
              name: 'required_facts',
              score: 0,
              passed: false,
              critical: false,
              details: 'Missing fact.',
            },
          ],
          weightedScore: 0,
          passed: false,
          criticalFailures: [],
        },
      ],
      metadata: {
        runId: 'selection-production-test-run',
        profile: 'production',
        partition: 'selection',
        datasetSha256: 'dataset',
        selectionDatasetSha256: 'selection-dataset',
        finalDatasetSha256: 'final-dataset',
        fixtureSha256: 'selection-fixture',
        selectionFixtureSha256: 'selection-fixture',
        finalFixtureSha256: 'final-fixture',
        scorerSha256: 'scorer',
        transportSha256: 'transport',
        promptSha256: 'prompt',
        promptManifestSha256: 'prompt-manifest',
        modelConfigSha256: 'model-config',
        callSettings: { maxOutputTokens: 1536 },
        sdkVersion: '6.test',
        openaiCompatibleSdkVersion: '2.test',
        judgeModel: null,
        judgeModelConfig: null,
        judgeRequired: false,
        repetition: 1,
        startedAt: '2026-09-06T00:00:00.000Z',
        completedAt: '2026-09-06T00:00:01.000Z',
      },
    }

    try {
      await writeArtifacts(
        summary,
        {
          candidate_id: null,
          checkpoint_path: null,
          model_artifact_sha256: null,
          serving_config_sha256: null,
          selection_decision_sha256: null,
          final_attempt_id: null,
        },
        pathToFileURL(`${dir}/`),
      )
      const markdown = await readFile(stepSummaryPath, 'utf8')
      expect(markdown).toContain('Relay Deck leaked [redacted] and [redacted]')
      expect(markdown).not.toContain(selectionCanary)
      expect(markdown).not.toContain(finalCanary)
    } finally {
      log.mockRestore()
      await rm(dir, { recursive: true })
    }
  })

  it('strips credentials, query params, and hashes from inference baseURL in redacted summaries', () => {
    const rawUrl = 'https://svc-user:super-secret@inference.example:8443/v1?api_key=leak#fragment'
    const summary: AmaEvalSummary = {
      modelConfig: {
        model: 'ama-ft',
        inference: { baseURL: rawUrl },
      },
      thresholds: { minOverallScore: 0.85, minCategoryScore: 0.75, maxCriticalFailures: 0 },
      generatedAt: '2026-09-06T00:00:00.000Z',
      totalCases: 0,
      passedCases: 0,
      failedCases: 0,
      weightedScore: 1,
      categoryScores: {} as AmaEvalSummary['categoryScores'],
      criticalFailures: [],
      passed: true,
      results: [],
    }

    const redacted = getRedactedSummary(summary)

    expect(redacted.modelConfig.inference?.baseURL).toBe('https://inference.example:8443/v1')
    expect(JSON.stringify(redacted)).not.toMatch(/svc-user|super-secret|api_key|leak|fragment/)
    expect(summary.modelConfig.inference?.baseURL).toBe(rawUrl)
  })
})
