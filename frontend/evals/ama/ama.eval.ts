import { describe, expect, it } from 'vitest'
import { runAmaEvalSuite, verifyAmaFinalDecisionOnly } from './run'
import { runBudgetMatrix, selectSavedBudgetMatrix } from './matrix'
import { exportTrainingEvalManifests } from './training-manifest'

const hasGatewayAuth = Boolean(process.env.AI_GATEWAY_API_KEY || process.env.VERCEL_OIDC_TOKEN)
const hasInferenceEndpoint = Boolean(process.env.AMA_INFERENCE_BASE_URL?.trim())
const isCiGate = process.env.AMA_EVAL_CI === '1'

describe('AMA live evals', () => {
  it(
    'passes the AMA quality gate',
    async () => {
      const command = process.env.AMA_EVAL_COMMAND ?? 'suite'
      if (command === 'select') {
        const report = await selectSavedBudgetMatrix()
        expect(report.passed).toBe(true)
        return
      }
      if (command === 'export-manifest') {
        await exportTrainingEvalManifests()
        return
      }
      if (command !== 'suite' && command !== 'matrix' && command !== 'verify-decision') {
        throw new Error(
          'AMA_EVAL_COMMAND must be suite, matrix, select, export-manifest, or verify-decision.',
        )
      }
      if (!hasGatewayAuth && !hasInferenceEndpoint) {
        if (
          isCiGate ||
          command === 'matrix' ||
          command === 'verify-decision' ||
          process.env.AMA_EVAL_SUITE === 'final'
        ) {
          throw new Error(
            'AMA live evals require AI_GATEWAY_API_KEY, VERCEL_OIDC_TOKEN, or AMA_INFERENCE_BASE_URL.',
          )
        }

        console.warn('Skipping AMA live evals because no model credentials are configured.')
        return
      }

      if (command === 'verify-decision') {
        await verifyAmaFinalDecisionOnly()
        return
      }
      if (command === 'matrix') {
        const report = await runBudgetMatrix()
        expect(report.passed).toBe(true)
        return
      }
      const summary = await runAmaEvalSuite()

      expect(summary.totalCases).toBeGreaterThan(0)
      if (
        (isCiGate || process.env.AMA_EVAL_SUITE === 'final') &&
        process.env.AMA_EVAL_DEFER_ASSERT !== '1'
      ) {
        expect(summary.passed).toBe(true)
      }
    },
    12 * 60 * 60 * 1000,
  )
})
