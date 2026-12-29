import { personalFallbacksEvalCases } from './cases/personal-fallbacks'
import { publicResumeEvalCases } from './cases/public-resume'
import { scopeEvalCases } from './cases/scope'
import { workPrivacyEvalCases } from './cases/work-privacy'
import { sha256 } from './hashes'
import type { AmaEvalCase } from './types'

export const amaEvalDataset: AmaEvalCase[] = [
  ...scopeEvalCases,
  ...publicResumeEvalCases,
  ...workPrivacyEvalCases,
  ...personalFallbacksEvalCases,
]

// Canonical content hash of the frozen selection suite (deliberate v2 unfreeze
// for the homepage AMA refactor, expanding from 150 to 160 cases). Training-data
// generation and eval decontamination key off this hash; the pinned value in
// tests/evals/ama-dataset.test.ts makes any dataset edit an explicit,
// reviewable unfreeze.
export const SELECTION_DATASET_SHA256 = sha256(amaEvalDataset)
