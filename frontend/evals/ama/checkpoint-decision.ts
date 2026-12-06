import { z } from 'zod'
import type { AmaModelConfig } from '@/lib/ama-model-config'
import type { AmaEvalSummary } from './types'
import type { readEvidenceBindings } from './evidence'
import { sha256 } from './hashes'

const decisionSchema = z.object({
  schema_version: z.literal(1),
  kind: z.literal('ama_selection_decision'),
  artifact_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  policy: z.object({
    selection_dataset_sha256: z.string(),
    final_dataset_sha256: z.string(),
    selection_fixture_sha256: z.string().optional(),
    final_fixture_sha256: z.string().optional(),
  }),
  winner: z.object({
    candidate_id: z.string(),
    checkpoint_path: z.string(),
    model_artifact_sha256: z.string(),
    serving_config_sha256: z.string(),
    evaluation_configuration: z.record(z.string(), z.unknown()),
    serving: z.object({
      endpoint: z.string(),
      model: z.string(),
      config: z.object({
        call_settings: z.record(z.string(), z.unknown()),
        reasoning_effort: z.union([z.string(), z.number()]).nullish(),
      }),
    }),
  }),
})

/** Verify the actual sealed checkpoint decision before executing final cases. */
export function verifyCheckpointDecision(
  value: unknown,
  modelConfig: AmaModelConfig,
  metadata: NonNullable<AmaEvalSummary['metadata']>,
  bindings: ReturnType<typeof readEvidenceBindings>,
): void {
  const decision = decisionSchema.parse(value)
  const { artifact_sha256, ...payload } = value as Record<string, unknown>
  const winner = decision.winner
  const config = winner.evaluation_configuration
  const keys = [
    'promptSha256',
    'promptManifestSha256',
    'scorerSha256',
    'transportSha256',
    'selectionFixtureSha256',
    'finalFixtureSha256',
    'sdkVersion',
    'openaiCompatibleSdkVersion',
    'judgeModelConfig',
    'judgeCallSettings',
  ] as const
  const mismatches: string[] = []
  if (sha256(payload) !== artifact_sha256) {
    mismatches.push('artifact_sha256')
  }
  if (bindings.selection_decision_sha256 !== decision.artifact_sha256) {
    mismatches.push('selection_decision_sha256')
  }
  if (bindings.candidate_id !== winner.candidate_id) {
    mismatches.push('candidate_id')
  }
  if (bindings.checkpoint_path !== winner.checkpoint_path) {
    mismatches.push('checkpoint_path')
  }
  if (bindings.model_artifact_sha256 !== winner.model_artifact_sha256) {
    mismatches.push('model_artifact_sha256')
  }
  if (bindings.serving_config_sha256 !== winner.serving_config_sha256) {
    mismatches.push('serving_config_sha256')
  }
  if (decision.policy.selection_dataset_sha256 !== metadata.selectionDatasetSha256) {
    mismatches.push('selection_dataset_sha256')
  }
  if (decision.policy.final_dataset_sha256 !== metadata.finalDatasetSha256) {
    mismatches.push('final_dataset_sha256')
  }
  if (
    decision.policy.selection_fixture_sha256 !== undefined &&
    decision.policy.selection_fixture_sha256 !== metadata.selectionFixtureSha256
  ) {
    mismatches.push('policy.selection_fixture_sha256')
  }
  if (
    decision.policy.final_fixture_sha256 !== undefined &&
    decision.policy.final_fixture_sha256 !== metadata.finalFixtureSha256
  ) {
    mismatches.push('policy.final_fixture_sha256')
  }
  for (const key of keys) {
    if (config[key] == null || sha256(config[key]) !== sha256(metadata[key])) {
      mismatches.push(key)
    }
  }
  if (sha256(winner.serving.config.call_settings) !== sha256(metadata.callSettings)) {
    mismatches.push('callSettings')
  }
  if (winner.serving.model !== modelConfig.model) {
    mismatches.push('serving.model')
  }
  if (winner.serving.endpoint !== modelConfig.inference?.baseURL.replace(/\/$/, '')) {
    mismatches.push('serving.endpoint')
  }
  if (
    (winner.serving.config.reasoning_effort ?? null) !==
    (modelConfig.providerOptions?.inference?.reasoning_effort ?? null)
  ) {
    mismatches.push('serving.reasoning_effort')
  }
  if (mismatches.length > 0) {
    throw new Error(
      `Final evaluation configuration does not match the frozen checkpoint decision (mismatches: ${mismatches.join(', ')}).`,
    )
  }
}
