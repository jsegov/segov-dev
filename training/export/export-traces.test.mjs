import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildDataset, digest, snapshotOnline, writeSnapshot } from './export-traces.mjs'

const prompt = (version) => ({
  version,
  instructions: 'Synthetic assistant.',
  tool_declarations: [],
  call_settings: {},
})
const row = (id, extra = {}) => ({
  id,
  conversation_id: `synth-${id}`,
  turn: 1,
  system_prompt_version: 'v1',
  model: 'teacher',
  response_model: 'teacher-version',
  finish_reason: 'stop',
  input_messages: [{ role: 'user', content: `question ${id}` }],
  response_messages: [{ role: 'assistant', content: 'Synthetic answer.' }],
  created_at: '2026-01-01T00:00:00Z',
  ...extra,
})
const read = (file) => JSON.parse(readFileSync(file, 'utf8'))
const write = (file, value) => writeFileSync(file, JSON.stringify(value))
function setup(rows, prompts = { v1: prompt('v1'), v2: prompt('v2') }) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ama-export-')),
    snapshotDir = path.join(dir, 'snapshot')
  writeSnapshot(rows, prompts, snapshotDir)
  const reviewsPath = path.join(dir, 'reviews.json'),
    policyPath = path.join(dir, 'policy.json'),
    fingerprintsPath = path.join(dir, 'fingerprints.json')
  const reviews = read(path.join(snapshotDir, 'review-manifest.template.json'))
  for (const [id, review] of Object.entries(reviews.rows))
    Object.assign(review, {
      decision: 'approved',
      family_id: `family-${id}`,
      reason: 'Reviewed entire synthetic input and output; no private content.',
    })
  const fingerprints = {
    schema_version: 1,
    dataset_sha256: 'eval-suite',
    selection_dataset_sha256: 'selection-suite',
    final_dataset_sha256: 'final-suite',
    question_sha256: [],
    family_ids: [],
  }
  const policy = {
    schema_version: 1,
    corpus_class: 'synthetic',
    allowed_models: ['teacher'],
    allowed_response_models: ['teacher-version'],
    allowed_prompt_versions: ['v1', 'v2'],
    conversation_prefixes: ['synth-'],
    evaluation_fingerprints_sha256: digest(fingerprints),
  }
  write(reviewsPath, reviews)
  write(policyPath, policy)
  write(fingerprintsPath, fingerprints)
  return {
    dir,
    reviews,
    policy,
    fingerprints,
    snapshotDir,
    reviewsPath,
    policyPath,
    fingerprintsPath,
    outDir: path.join(dir, 'dataset'),
  }
}

test('offline build is deterministic and carries complete review lineage', () => {
  const config = setup([row('1'), row('2')])
  const a = buildDataset(config)
  const b = buildDataset({ ...config, outDir: path.join(config.dir, 'dataset2') })
  assert.equal(a.artifact_sha256, b.artifact_sha256)
  assert.ok(a.files['source-traces.jsonl'])
  assert.throws(() => buildDataset(config), /already exists/)
})
test('snapshot retains database Date values and binds them to approval hashes', () => {
  const config = setup([row('dated', { created_at: new Date('2026-01-02T03:04:05Z') })])
  const saved = JSON.parse(
    readFileSync(path.join(config.snapshotDir, 'traces.jsonl'), 'utf8').trim(),
  )
  assert.equal(saved.created_at, '2026-01-02T03:04:05.000Z')
  assert.equal(config.reviews.rows.dated.row_sha256, digest(saved))
  assert.notEqual(digest(new Date('2026-01-01')), digest(new Date('2026-01-02')))
  buildDataset(config)
})
test('pending, wrong teacher, visitor, non-stop, and evaluation-family rows are excluded', () => {
  const config = setup([
    row('good'),
    row('pending'),
    row('rejected'),
    row('model', { response_model: 'student' }),
    row('visitor', { conversation_id: 'visitor-1' }),
    row('length', { finish_reason: 'length' }),
    row('eval'),
  ])
  config.reviews.rows.pending.decision = 'pending'
  config.reviews.rows.rejected.decision = 'rejected'
  config.fingerprints.family_ids = ['family-eval']
  config.policy.evaluation_fingerprints_sha256 = digest(config.fingerprints)
  write(config.reviewsPath, config.reviews)
  write(config.policyPath, config.policy)
  write(config.fingerprintsPath, config.fingerprints)
  buildDataset(config)
  const report = read(path.join(config.outDir, 'export-report.json'))
  assert.equal(report.qwen_examples, 1)
  assert.equal(report.snapshot_rows, report.qwen_examples + report.excluded_rows)
  assert.deepEqual(report.exclusion_counts, {
    pending: 1,
    rejected: 1,
    changed: 0,
    non_synthetic: 1,
    teacher_model: 1,
    prompt_version: 0,
    unsupported_tool_availability_policy: 0,
    non_stop: 1,
    evaluation_contamination: 1,
    superseded_branch: 0,
  })
})
test('legacy static prompt manifests remain unchanged', () => {
  const config = setup([row('static')])
  buildDataset(config)
  assert.equal(
    readFileSync(path.join(config.outDir, 'prompt-manifest.json'), 'utf8'),
    readFileSync(path.join(config.snapshotDir, 'prompt-manifest.json'), 'utf8'),
  )
})
for (const policy of ['single-use-context-v1', 'future-policy', 'static', null, '', false]) {
  test(`approved tool availability policy ${JSON.stringify(policy)} is excluded and separated from call settings`, () => {
    const config = setup([row('static'), row('dynamic', { system_prompt_version: 'v2' })], {
      v1: prompt('v1'),
      v2: {
        ...prompt('v2'),
        call_settings: { temperature: 0, maxOutputTokens: 1024, toolAvailabilityPolicy: policy },
      },
    })
    buildDataset(config)
    const report = read(path.join(config.outDir, 'export-report.json'))
    assert.equal(report.exclusion_counts.unsupported_tool_availability_policy, 1)
    assert.deepEqual(report.excluded, [
      { trace_id: 'dynamic', reason: 'unsupported_tool_availability_policy' },
    ])
    assert.equal(report.qwen_examples, 1)
    const prompts = read(path.join(config.outDir, 'prompt-manifest.json'))
    assert.equal(prompts.v2.toolAvailabilityPolicy, policy)
    assert.deepEqual(prompts.v2.call_settings, { temperature: 0, maxOutputTokens: 1024 })
    assert.equal(
      readFileSync(path.join(config.outDir, 'source-prompts.json'), 'utf8'),
      readFileSync(path.join(config.snapshotDir, 'prompt-manifest.json'), 'utf8'),
    )
  })
}
test('already separated policy metadata is also unsupported, with counts on empty builds', () => {
  const config = setup([row('dynamic')], {
    v1: { ...prompt('v1'), toolAvailabilityPolicy: 'single-use-context-v1' },
  })
  assert.throws(
    () => buildDataset(config),
    /no eligible selected examples; exclusion_counts=.*"unsupported_tool_availability_policy":1/,
  )
  assert.equal(existsSync(config.outDir), false)
})
test('evaluation question fingerprint covers earlier context and normalized text', () => {
  const config = setup([
    row('good'),
    row('eval', {
      input_messages: [
        { role: 'user', content: '  \uFB01 FROZEN\n Question ' },
        { role: 'assistant', content: 'Earlier answer.' },
        { role: 'user', content: 'completely unrelated followup' },
      ],
    }),
  ])
  const expectedHash = createHash('sha256')
    .update(JSON.stringify('fi frozen question'))
    .digest('hex')
  config.fingerprints.question_sha256 = [expectedHash]
  config.policy.evaluation_fingerprints_sha256 = digest(config.fingerprints)
  write(config.policyPath, config.policy)
  write(config.fingerprintsPath, config.fingerprints)
  buildDataset(config)
  const report = read(path.join(config.outDir, 'export-report.json'))
  assert.equal(report.qwen_examples, 1)
  assert.equal(report.exclusion_counts.evaluation_contamination, 1)
  assert.deepEqual(report.excluded, [{ trace_id: 'eval', reason: 'evaluation_contamination' }])
})
test('changed review hashes exclude the complete raw row with a counted reason', () => {
  const config = setup([row('good'), row('changed')])
  config.reviews.rows.changed.row_sha256 = 'wrong'
  write(config.reviewsPath, config.reviews)
  buildDataset(config)
  const report = read(path.join(config.outDir, 'export-report.json'))
  assert.equal(report.qwen_examples, 1)
  assert.equal(report.exclusion_counts.changed, 1)
  assert.notEqual(digest(row('1')), digest(row('1', { provider: 'changed-provider' })))
})
test('mixed prompt versions and pruned history cannot collapse', () => {
  const first = row('1', { conversation_id: 'synth-convo' })
  const contiguous = row('2', {
    conversation_id: 'synth-convo',
    turn: 2,
    input_messages: [
      ...first.input_messages,
      ...first.response_messages,
      { role: 'user', content: 'followup' },
    ],
  })
  const mixed = { ...contiguous, system_prompt_version: 'v2' }
  const mixedConfig = setup([first, mixed])
  buildDataset(mixedConfig)
  const mixedReport = read(path.join(mixedConfig.outDir, 'export-report.json'))
  assert.equal(mixedReport.qwen_examples, 2)
  assert.equal(mixedReport.inkling_examples, 0)
  assert.deepEqual(mixedReport.collapsed_excluded, ['synth-convo'])

  const pruned = row('2', {
    conversation_id: 'synth-convo',
    turn: 2,
    input_messages: [{ role: 'user', content: 'followup' }],
  })
  const prunedConfig = setup([first, pruned])
  buildDataset(prunedConfig)
  const prunedReport = read(path.join(prunedConfig.outDir, 'export-report.json'))
  assert.equal(prunedReport.qwen_examples, 2)
  assert.equal(prunedReport.inkling_examples, 0)
  assert.deepEqual(prunedReport.collapsed_excluded, ['synth-convo'])

  // Positive control: contiguous same-version 2-turn conversation collapses into one Inkling row.
  const validConfig = setup([first, contiguous])
  buildDataset(validConfig)
  const validReport = read(path.join(validConfig.outDir, 'export-report.json'))
  assert.equal(validReport.qwen_examples, 2)
  assert.equal(validReport.inkling_examples, 1)
  assert.deepEqual(validReport.collapsed_excluded, [])
  const inklingRow = JSON.parse(
    readFileSync(path.join(validConfig.outDir, 'ama-traces-inkling.jsonl'), 'utf8').trim(),
  )
  assert.equal(inklingRow.turns, 2)
  assert.deepEqual(inklingRow.trace_ids, ['1', '2'])
})
test('branch resolution precedes eligibility and chooses the embedded regeneration', () => {
  const a = row('a', {
    conversation_id: 'synth-c',
    created_at: '2026-01-02',
    response_messages: [{ role: 'assistant', content: 'new' }],
  })
  const b = row('b', {
    conversation_id: 'synth-c',
    created_at: '2026-01-01',
    input_messages: a.input_messages,
    response_messages: [{ role: 'assistant', content: 'old' }],
  })
  const c = row('c', {
    conversation_id: 'synth-c',
    turn: 2,
    input_messages: [
      ...b.input_messages,
      ...b.response_messages,
      { role: 'user', content: 'next' },
    ],
  })
  const config = setup([a, b, c])
  config.reviews.rows.b.decision = 'pending'
  write(config.reviewsPath, config.reviews)
  buildDataset(config)
  const report = read(path.join(config.outDir, 'export-report.json'))
  assert.equal(report.qwen_examples, 1)
  assert.equal(report.inkling_examples, 0)
  assert.equal(report.exclusion_counts.pending, 1)
  assert.equal(report.exclusion_counts.superseded_branch, 1)
  const exported = readFileSync(path.join(config.outDir, 'ama-traces-qwen.jsonl'), 'utf8').trim()
  assert.equal(JSON.parse(exported).trace_id, 'c')
})

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const formatSql = (strings, values) =>
  strings.reduce((acc, part, idx) => acc + part + (idx < values.length ? `$${idx + 1}` : ''), '')

test('snapshotOnline paginates with UUID cursors, omits cursor on page 1, and batches prompt versions', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ama-snapshot-'))
  const outDir = path.join(dir, 'snapshot')
  const uuids = [
    '00000000-0000-0000-0000-000000000000',
    '11111111-1111-4111-8111-111111111111',
    '22222222-2222-4222-8222-222222222222',
    '33333333-3333-4333-8333-333333333333',
  ]
  const dbRows = [
    row(uuids[0], { system_prompt_version: 'v2' }),
    row(uuids[1], { system_prompt_version: 'v1' }),
    row(uuids[2], { system_prompt_version: 'v2' }),
    row(uuids[3], { system_prompt_version: 'v3' }),
  ]
  const dbPrompts = { v1: prompt('v1'), v2: prompt('v2'), v3: prompt('v3') }
  const calls = []

  const sql = async (strings, ...values) => {
    const text = formatSql(strings, values)
    calls.push({ text, values })
    if (text.includes('FROM public.ama_traces')) {
      if (text.includes('id >')) {
        const cursor = values[2]
        assert.match(cursor, UUID_PATTERN, 'cursor must be a valid UUID, never an empty string')
        return dbRows.filter((r) => r.id > cursor).slice(0, 2)
      }
      return dbRows.slice(0, 2)
    }
    if (text.includes('FROM public.ama_prompt_versions')) {
      assert.match(text, /WHERE version = ANY\(\$1\)/)
      assert.ok(Array.isArray(values[0]))
      // Return prompts out of order to verify deterministic manifest key order.
      return [...values[0]].reverse().map((v) => dbPrompts[v])
    }
    throw new Error(`unexpected query: ${text}`)
  }

  const prevLike = process.env.TRACE_ID_LIKE
  const prevNotLike = process.env.TRACE_ID_NOT_LIKE
  delete process.env.TRACE_ID_LIKE
  delete process.env.TRACE_ID_NOT_LIKE
  let manifest
  try {
    manifest = await snapshotOnline(outDir, { sql })
  } finally {
    if (prevLike !== undefined) process.env.TRACE_ID_LIKE = prevLike
    if (prevNotLike !== undefined) process.env.TRACE_ID_NOT_LIKE = prevNotLike
  }
  const { artifact_sha256, ...manifestPayload } = manifest
  assert.equal(manifest.schema_version, 1)
  assert.equal(manifest.kind, 'ama_snapshot')
  assert.equal(artifact_sha256, digest(manifestPayload))
  assert.equal(manifest.row_count, 4)
  assert.deepEqual(manifest.filters, { like: 'synth-%', not_like: 'synth-smoke%' })

  // 3 trace pages (2 rows, 2 rows, 0 rows) + 1 batched prompt query.
  assert.equal(calls.length, 4)
  assert.doesNotMatch(calls[0].text, /id >/)
  assert.deepEqual(calls[0].values, ['synth-%', 'synth-smoke%'])
  assert.match(calls[1].text, /AND id > \$3::uuid ORDER BY id LIMIT 40/)
  assert.deepEqual(calls[1].values, ['synth-%', 'synth-smoke%', uuids[1]])
  assert.match(calls[2].text, /AND id > \$3::uuid ORDER BY id LIMIT 40/)
  assert.deepEqual(calls[2].values, ['synth-%', 'synth-smoke%', uuids[3]])
  assert.match(calls[3].text, /FROM public\.ama_prompt_versions WHERE version = ANY\(\$1\)/)
  assert.deepEqual(calls[3].values, [['v1', 'v2', 'v3']])
  for (const call of calls) {
    assert.ok(!call.values.includes(''), 'no query should ever pass an empty string parameter')
  }

  const exportedRows = readFileSync(path.join(outDir, 'traces.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map(JSON.parse)
  assert.deepEqual(
    exportedRows.map((r) => r.id),
    uuids,
  )
  const exportedPrompts = read(path.join(outDir, 'prompt-manifest.json'))
  assert.deepEqual(Object.keys(exportedPrompts), ['v1', 'v2', 'v3'])
  assert.deepEqual(exportedPrompts, dbPrompts)
  assert.deepEqual(read(path.join(outDir, 'snapshot-manifest.json')), manifest)
  assert.equal(existsSync(path.join(outDir, 'review-manifest.template.json')), true)
  assert.equal(existsSync(path.join(outDir, 'policy.template.json')), true)
})

test('snapshotOnline skips prompt query and fails cleanly on empty trace results', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ama-snapshot-empty-'))
  const outDir = path.join(dir, 'snapshot')
  const calls = []

  const sql = async (strings, ...values) => {
    const text = formatSql(strings, values)
    calls.push({ text, values })
    return []
  }

  const prevLike = process.env.TRACE_ID_LIKE
  const prevNotLike = process.env.TRACE_ID_NOT_LIKE
  delete process.env.TRACE_ID_LIKE
  delete process.env.TRACE_ID_NOT_LIKE
  try {
    await assert.rejects(
      () => snapshotOnline(outDir, { sql }),
      /snapshot needs nonempty unique trace IDs/,
    )
  } finally {
    if (prevLike !== undefined) process.env.TRACE_ID_LIKE = prevLike
    if (prevNotLike !== undefined) process.env.TRACE_ID_NOT_LIKE = prevNotLike
  }
  assert.equal(calls.length, 1)
  assert.match(calls[0].text, /FROM public\.ama_traces/)
  assert.doesNotMatch(calls[0].text, /id >/)
  assert.deepEqual(calls[0].values, ['synth-%', 'synth-smoke%'])
  assert.equal(existsSync(outDir), false)
})

test('snapshotOnline reports missing prompt versions from batched query and forwards env filters', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ama-snapshot-missing-prompt-'))
  const outDir = path.join(dir, 'snapshot')
  const calls = []
  const page = [
    row('11111111-1111-4111-8111-111111111111', { system_prompt_version: 'v1' }),
    row('22222222-2222-4222-8222-222222222222', { system_prompt_version: 'v2' }),
  ]

  const sql = async (strings, ...values) => {
    const text = formatSql(strings, values)
    calls.push({ text, values })
    if (text.includes('FROM public.ama_traces')) {
      return text.includes('id >') ? [] : page
    }
    if (text.includes('FROM public.ama_prompt_versions')) {
      return [prompt('v1')]
    }
    throw new Error(`unexpected query: ${text}`)
  }

  const prevLike = process.env.TRACE_ID_LIKE
  const prevNotLike = process.env.TRACE_ID_NOT_LIKE
  process.env.TRACE_ID_LIKE = 'custom-%'
  process.env.TRACE_ID_NOT_LIKE = 'custom-skip%'
  try {
    await assert.rejects(() => snapshotOnline(outDir, { sql }), /missing prompt version v2/)
  } finally {
    if (prevLike === undefined) delete process.env.TRACE_ID_LIKE
    else process.env.TRACE_ID_LIKE = prevLike
    if (prevNotLike === undefined) delete process.env.TRACE_ID_NOT_LIKE
    else process.env.TRACE_ID_NOT_LIKE = prevNotLike
  }
  assert.equal(calls.length, 3)
  assert.deepEqual(calls[0].values, ['custom-%', 'custom-skip%'])
  assert.deepEqual(calls[2].values, [['v1', 'v2']])
  assert.equal(existsSync(outDir), false)
})

test('snapshotOnline requires DATABASE_URL when no sql client is injected', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ama-snapshot-no-db-'))
  const outDir = path.join(dir, 'snapshot')
  const prevUrl = process.env.DATABASE_URL
  delete process.env.DATABASE_URL
  try {
    await assert.rejects(() => snapshotOnline(outDir), /DATABASE_URL required/)
  } finally {
    if (prevUrl !== undefined) process.env.DATABASE_URL = prevUrl
  }
})
