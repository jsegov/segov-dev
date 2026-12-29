import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeMessages } from './normalize.mjs'

test('converts assistant tool-calls, strips reasoning and providerOptions, and preserves text', () => {
  const { messages, reordered } = normalizeMessages([
    {
      role: 'user',
      providerOptions: { openai: { cache: true } },
      content: [
        { type: 'text', text: 'Tell me about ' },
        { type: 'reasoning', text: 'ignored user reasoning' },
        { type: 'text', text: 'your projects.' },
      ],
    },
    {
      role: 'assistant',
      providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } },
      content: [
        { type: 'reasoning', text: 'PRIVATE_CHAIN_OF_THOUGHT' },
        {
          type: 'tool-call',
          toolCallId: 'call_1',
          toolName: 'search_personal_context',
          input: { query: 'side projects' },
          providerOptions: { gateway: { tag: 'drop-me' } },
        },
        {
          type: 'tool-call',
          toolCallId: 'call_2',
          toolName: 'get_public_site_content',
        },
      ],
    },
    {
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'more private thought' },
        { type: 'text', text: 'Checking ' },
        { type: 'text', text: 'details.' },
        {
          type: 'tool-call',
          toolCallId: 'call_3',
          toolName: 'get_resume',
          input: null,
        },
      ],
    },
    {
      role: 'assistant',
      content: [{ type: 'reasoning', text: 'reasoning only' }],
    },
    { role: 'assistant', content: 'Final answer.' },
  ])

  assert.equal(reordered, 0)
  assert.deepEqual(messages, [
    { role: 'user', content: 'Tell me about your projects.' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          id: 'call_1',
          type: 'function',
          function: {
            name: 'search_personal_context',
            arguments: '{"query":"side projects"}',
          },
        },
        {
          id: 'call_2',
          type: 'function',
          function: {
            name: 'get_public_site_content',
            arguments: '{}',
          },
        },
      ],
    },
    {
      role: 'assistant',
      content: 'Checking details.',
      tool_calls: [
        {
          id: 'call_3',
          type: 'function',
          function: {
            name: 'get_resume',
            arguments: '{}',
          },
        },
      ],
    },
    { role: 'assistant', content: null },
    { role: 'assistant', content: 'Final answer.' },
  ])
  const serialized = JSON.stringify(messages)
  assert.equal(serialized.includes('PRIVATE_CHAIN_OF_THOUGHT'), false)
  assert.equal(serialized.includes('providerOptions'), false)
})

test('flattens consecutive tool messages and reorders results to match assistant tool_calls (rule 2)', () => {
  const { messages, reordered } = normalizeMessages([
    { role: 'user', content: 'Compare work and personal projects.' },
    {
      role: 'assistant',
      content: [
        { type: 'tool-call', toolCallId: 'call_a', toolName: 'search_work_context', input: { q: 'w' } },
        {
          type: 'tool-call',
          toolCallId: 'call_b',
          toolName: 'search_personal_context',
          input: { q: 'p' },
        },
        { type: 'tool-call', toolCallId: 'call_c', toolName: 'get_resume', input: {} },
      ],
    },
    {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'call_c',
          toolName: 'get_resume',
          output: { type: 'text', value: 'resume-body' },
        },
      ],
    },
    {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'call_unknown',
          toolName: 'other_tool',
          output: { raw: true },
        },
        {
          type: 'tool-result',
          toolCallId: 'call_a',
          toolName: 'search_work_context',
          output: { type: 'json', value: { available: true, items: ['a'] } },
        },
        {
          type: 'tool-result',
          toolCallId: 'call_b',
          toolName: 'search_personal_context',
          output: { type: 'error-text', value: 'timeout' },
        },
      ],
    },
    { role: 'assistant', content: 'Done.' },
  ])

  assert.equal(reordered, 1)
  assert.deepEqual(messages.slice(2, 6), [
    {
      role: 'tool',
      tool_call_id: 'call_a',
      name: 'search_work_context',
      content: '{"available":true,"items":["a"]}',
    },
    {
      role: 'tool',
      tool_call_id: 'call_b',
      name: 'search_personal_context',
      content: 'timeout',
    },
    {
      role: 'tool',
      tool_call_id: 'call_c',
      name: 'get_resume',
      content: 'resume-body',
    },
    {
      role: 'tool',
      tool_call_id: 'call_unknown',
      name: 'other_tool',
      content: '{"raw":true}',
    },
  ])
})

test('preserves ordered tool results with reordered=0 and covers all toolResultContent variants', () => {
  const { messages, reordered } = normalizeMessages([
    {
      role: 'assistant',
      content: [
        { type: 'tool-call', toolCallId: 't1', toolName: 'tool_json', input: {} },
        { type: 'tool-call', toolCallId: 't2', toolName: 'tool_text_value', input: {} },
        { type: 'tool-call', toolCallId: 't3', toolName: 'tool_text_field', input: {} },
        { type: 'tool-call', toolCallId: 't4', toolName: 'tool_error_empty', input: {} },
        { type: 'tool-call', toolCallId: 't5', toolName: 'tool_fallback', input: {} },
      ],
    },
    {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 't1',
          toolName: 'tool_json',
          output: { type: 'json', value: [1, 2] },
        },
        {
          type: 'tool-result',
          toolCallId: 't2',
          toolName: 'tool_text_value',
          output: { type: 'text', value: 'from-value' },
        },
        {
          type: 'tool-result',
          toolCallId: 't3',
          toolName: 'tool_text_field',
          output: { type: 'text', text: 'from-text' },
        },
        {
          type: 'tool-result',
          toolCallId: 't4',
          toolName: 'tool_error_empty',
          output: { type: 'error-text' },
        },
        {
          type: 'tool-result',
          toolCallId: 't5',
          toolName: 'tool_fallback',
          output: { type: 'custom', ok: false },
        },
      ],
    },
  ])

  assert.equal(reordered, 0)
  assert.deepEqual(
    messages.slice(1).map((m) => [m.tool_call_id, m.content]),
    [
      ['t1', '[1,2]'],
      ['t2', 'from-value'],
      ['t3', 'from-text'],
      ['t4', ''],
      ['t5', '{"type":"custom","ok":false}'],
    ],
  )
})

test('preserves system role messages and rejects unknown roles', () => {
  const { messages, reordered } = normalizeMessages([
    { role: 'system', content: 'System instruction.' },
    { role: 'user', content: 'Hello' },
  ])
  assert.equal(reordered, 0)
  assert.deepEqual(messages, [
    { role: 'system', content: 'System instruction.' },
    { role: 'user', content: 'Hello' },
  ])

  assert.throws(
    () => normalizeMessages([{ role: 'developer', content: 'unsupported' }]),
    /unknown role developer/,
  )
})
