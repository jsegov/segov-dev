import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'

const { neonMock, sqlTagMock, transactionMock } = vi.hoisted(() => {
  const transaction = vi.fn()
  const sqlTag = vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => ({
    text: strings.join('?'),
    values,
  }))
  Object.assign(sqlTag, { transaction })

  return {
    neonMock: vi.fn(() => sqlTag),
    sqlTagMock: sqlTag,
    transactionMock: transaction,
  }
})

vi.mock('@neondatabase/serverless', () => ({
  neon: neonMock,
}))

import { createAmaTraceCollector, persistAmaTrace, type AmaTracePayload } from '@/lib/ama-traces'
import {
  AMA_PROMPT_MANIFEST,
  AMA_SYSTEM_PROMPT_VERSION,
  createAmaPromptManifest,
  getAmaSystemPromptVersion,
} from '@/lib/ama-agent'

const inputMessages = [
  {
    role: 'user',
    content: 'How did you build this site?',
  },
]
const responseMessages = [
  {
    role: 'assistant',
    content: [
      {
        type: 'tool-call',
        toolCallId: 'call-1',
        toolName: 'search_personal_context',
        input: { query: 'segov.dev architecture' },
      },
    ],
  },
  {
    role: 'tool',
    content: [
      {
        type: 'tool-result',
        toolCallId: 'call-1',
        toolName: 'search_personal_context',
        output: {
          type: 'json',
          value: { available: true, content: 'server-only tool result' },
        },
      },
    ],
  },
  {
    role: 'assistant',
    content: [{ type: 'text', text: 'I built it with Next.js.' }],
  },
]

function createTrace(overrides: Partial<AmaTracePayload> = {}): AmaTracePayload {
  return {
    id: '019fb5bf-c1a4-78e4-8ff0-4d0a6aa3e27b',
    conversationId: 'conversation-1',
    turn: 1,
    requestTrigger: 'submit-message',
    deploymentEnvironment: 'test',
    systemPromptVersion: AMA_SYSTEM_PROMPT_VERSION,
    promptManifest: AMA_PROMPT_MANIFEST,
    model: 'openai/gpt-5.6-sol',
    responseModel: 'gpt-5.6-sol-2026-07-01',
    provider: null,
    inputMessages,
    responseMessages,
    totalUsage: {
      inputTokens: 12,
      outputTokens: 8,
      totalTokens: 20,
    },
    finishReason: 'stop',
    ...overrides,
  } as AmaTracePayload
}

function createFinishEvent(providerOrMetadata?: string | Record<string, unknown>) {
  const providerMetadata =
    typeof providerOrMetadata === 'string'
      ? {
          gateway: {
            routing: {
              finalProvider: providerOrMetadata,
              resolvedProvider: providerOrMetadata,
            },
          },
        }
      : providerOrMetadata

  return {
    finishReason: 'stop',
    providerMetadata,
    response: {
      id: 'response-id',
      timestamp: new Date('2026-07-30T00:00:00.000Z'),
      modelId: 'gpt-5.6-sol-2026-07-01',
      messages: responseMessages,
    },
    totalUsage: {
      inputTokens: 12,
      outputTokens: 8,
      totalTokens: 20,
    },
  }
}

function createNeonDbError(message: string, props: { code?: string; sourceError?: unknown } = {}) {
  const error = new Error(message) as Error & { code?: string; sourceError?: unknown }
  error.name = 'NeonDbError'
  error.code = props.code
  error.sourceError = props.sourceError
  return error
}

describe('AMA trace collection', () => {
  it('captures exact converted inputs and complete tool-call/result response messages', async () => {
    const collector = createAmaTraceCollector({
      traceId: '019fb5bf-c1a4-78e4-8ff0-4d0a6aa3e27b',
      conversationId: 'conversation-1',
      requestTrigger: 'submit-message',
      deploymentEnvironment: 'production',
      model: 'openai/gpt-5.6-sol',
    })

    collector.prepareCall({
      prompt: inputMessages,
    } as Parameters<typeof collector.prepareCall>[0])
    collector.onFinish(createFinishEvent('openai') as Parameters<typeof collector.onFinish>[0])

    const trace = await collector.payload
    expect(trace).toMatchObject({
      id: '019fb5bf-c1a4-78e4-8ff0-4d0a6aa3e27b',
      conversationId: 'conversation-1',
      turn: 1,
      requestTrigger: 'submit-message',
      deploymentEnvironment: 'production',
      provider: 'openai',
      model: 'openai/gpt-5.6-sol',
      responseModel: 'gpt-5.6-sol-2026-07-01',
      finishReason: 'stop',
    })
    expect(trace?.inputMessages).toEqual(inputMessages)
    expect(trace?.responseMessages).toEqual(responseMessages)
    expect(Object.isFrozen(trace)).toBe(true)
    expect(Object.isFrozen(trace?.responseMessages)).toBe(true)
  })

  it('prefers gateway.routing.finalProvider over resolvedProvider and legacy gateway.provider', async () => {
    const collector = createAmaTraceCollector({
      conversationId: 'conversation-1',
      requestTrigger: 'submit-message',
      deploymentEnvironment: 'production',
      model: 'anthropic/claude-sonnet-4',
    })
    collector.prepareCall({
      prompt: inputMessages,
    } as Parameters<typeof collector.prepareCall>[0])
    collector.onFinish(
      createFinishEvent({
        gateway: {
          provider: 'legacy-provider',
          routing: {
            finalProvider: 'vertex',
            resolvedProvider: 'anthropic',
          },
        },
        anthropic: { cacheCreationInputTokens: 0 },
      }) as Parameters<typeof collector.onFinish>[0],
    )

    await expect(collector.payload).resolves.toMatchObject({
      provider: 'vertex',
    })
  })

  it('falls back to gateway.routing.resolvedProvider when finalProvider is absent or blank', async () => {
    const collector = createAmaTraceCollector({
      conversationId: 'conversation-1',
      requestTrigger: 'submit-message',
      deploymentEnvironment: 'production',
      model: 'anthropic/claude-sonnet-4',
    })
    collector.prepareCall({
      prompt: inputMessages,
    } as Parameters<typeof collector.prepareCall>[0])
    collector.onFinish(
      createFinishEvent({
        gateway: {
          routing: {
            finalProvider: '   ',
            resolvedProvider: 'bedrock',
          },
        },
      }) as Parameters<typeof collector.onFinish>[0],
    )

    await expect(collector.payload).resolves.toMatchObject({
      provider: 'bedrock',
    })
  })

  it('supports legacy gateway.provider metadata for backwards compatibility', async () => {
    const collector = createAmaTraceCollector({
      conversationId: 'conversation-1',
      requestTrigger: 'submit-message',
      deploymentEnvironment: 'production',
      model: 'openai/gpt-5.6-sol',
    })
    collector.prepareCall({
      prompt: inputMessages,
    } as Parameters<typeof collector.prepareCall>[0])
    collector.onFinish(
      createFinishEvent({
        gateway: {
          provider: 'openai',
        },
      }) as Parameters<typeof collector.onFinish>[0],
    )

    await expect(collector.payload).resolves.toMatchObject({
      provider: 'openai',
    })
  })

  it('stores a null provider instead of guessing when Gateway metadata omits it', async () => {
    const collector = createAmaTraceCollector({
      conversationId: 'conversation-1',
      requestTrigger: 'submit-message',
      deploymentEnvironment: 'preview',
      model: 'openai/gpt-5.6-sol',
    })
    collector.prepareCall({
      prompt: inputMessages,
    } as Parameters<typeof collector.prepareCall>[0])
    collector.onFinish(createFinishEvent() as Parameters<typeof collector.onFinish>[0])

    await expect(collector.payload).resolves.toMatchObject({
      provider: null,
    })

    const emptyGatewayCollector = createAmaTraceCollector({
      conversationId: 'conversation-1',
      requestTrigger: 'submit-message',
      deploymentEnvironment: 'preview',
      model: 'anthropic/claude-sonnet-4',
    })
    emptyGatewayCollector.prepareCall({
      model: { provider: 'gateway' },
      prompt: inputMessages,
    } as unknown as Parameters<typeof emptyGatewayCollector.prepareCall>[0])
    emptyGatewayCollector.onFinish(
      createFinishEvent({
        gateway: { routing: {} },
        anthropic: { cacheCreationInputTokens: 0 },
      }) as Parameters<typeof emptyGatewayCollector.onFinish>[0],
    )

    await expect(emptyGatewayCollector.payload).resolves.toMatchObject({
      provider: null,
    })
  })

  it('records inference provider from OpenAI-compatible providerMetadata or resolved model', async () => {
    const metadataCollector = createAmaTraceCollector({
      conversationId: 'conversation-1',
      requestTrigger: 'submit-message',
      deploymentEnvironment: 'production',
      model: 'ama-artifact-abc123',
    })
    metadataCollector.prepareCall({
      prompt: inputMessages,
    } as Parameters<typeof metadataCollector.prepareCall>[0])
    metadataCollector.onFinish(
      createFinishEvent({
        inference: {},
      }) as Parameters<typeof metadataCollector.onFinish>[0],
    )

    await expect(metadataCollector.payload).resolves.toMatchObject({
      provider: 'inference',
    })

    const modelFallbackCollector = createAmaTraceCollector({
      conversationId: 'conversation-1',
      requestTrigger: 'submit-message',
      deploymentEnvironment: 'production',
      model: 'tinker://checkpoint/sampler_weights/final',
    })
    modelFallbackCollector.prepareCall({
      model: { provider: 'inference.chat' },
      prompt: inputMessages,
    } as unknown as Parameters<typeof modelFallbackCollector.prepareCall>[0])
    modelFallbackCollector.onFinish(
      createFinishEvent() as Parameters<typeof modelFallbackCollector.onFinish>[0],
    )

    await expect(modelFallbackCollector.payload).resolves.toMatchObject({
      provider: 'inference',
    })
  })

  it('versions traces with the effective inference sampling settings', async () => {
    const callSettings = {
      maxOutputTokens: 512,
      temperature: 0,
      seed: 1,
    }
    const promptManifest = createAmaPromptManifest(callSettings)
    const collector = createAmaTraceCollector({
      conversationId: 'conversation-1',
      requestTrigger: 'submit-message',
      deploymentEnvironment: 'preview',
      model: 'ama',
      callSettings,
    })
    collector.prepareCall({
      prompt: inputMessages,
    } as Parameters<typeof collector.prepareCall>[0])
    collector.onFinish(createFinishEvent() as Parameters<typeof collector.onFinish>[0])

    await expect(collector.payload).resolves.toMatchObject({
      promptManifest,
      systemPromptVersion: getAmaSystemPromptVersion(promptManifest),
    })
  })

  it('settles once with null for incomplete streams and never accepts a later partial trace', async () => {
    const collector = createAmaTraceCollector({
      conversationId: 'conversation-1',
      requestTrigger: 'submit-message',
      deploymentEnvironment: 'development',
      model: 'openai/gpt-5.6-sol',
    })
    collector.prepareCall({
      prompt: inputMessages,
    } as Parameters<typeof collector.prepareCall>[0])

    collector.settleWithoutTrace()
    collector.onFinish(createFinishEvent('openai') as Parameters<typeof collector.onFinish>[0])

    await expect(collector.payload).resolves.toBeNull()
  })

  it('settles provider error finishes without producing a trace', async () => {
    const collector = createAmaTraceCollector({
      conversationId: 'conversation-1',
      requestTrigger: 'submit-message',
      deploymentEnvironment: 'production',
      model: 'openai/gpt-5.6-sol',
    })
    collector.prepareCall({
      prompt: inputMessages,
    } as Parameters<typeof collector.prepareCall>[0])

    collector.onFinish({
      ...createFinishEvent('openai'),
      finishReason: 'error',
    } as Parameters<typeof collector.onFinish>[0])

    await expect(collector.payload).resolves.toBeNull()
  })

  it('falls back responseModel to options.model when upstream modelId is missing or blank', async () => {
    const collector = createAmaTraceCollector({
      conversationId: 'conversation-1',
      requestTrigger: 'submit-message',
      deploymentEnvironment: 'production',
      model: 'tinker://checkpoint/final',
    })
    collector.prepareCall({
      prompt: inputMessages,
    } as Parameters<typeof collector.prepareCall>[0])

    collector.onFinish({
      ...createFinishEvent(),
      response: {
        ...createFinishEvent().response,
        modelId: '   ',
      },
    } as Parameters<typeof collector.onFinish>[0])

    await expect(collector.payload).resolves.toMatchObject({
      model: 'tinker://checkpoint/final',
      responseModel: 'tinker://checkpoint/final',
    })
  })

  it('logs a sanitized structured error and settles null when trace serialization fails in onFinish', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const collector = createAmaTraceCollector({
      traceId: '019fb5bf-c1a4-78e4-8ff0-4d0a6aa3e27b',
      conversationId: 'conversation-1',
      requestTrigger: 'submit-message',
      deploymentEnvironment: 'production',
      model: 'openai/gpt-5.6-sol',
    })
    collector.prepareCall({
      prompt: inputMessages,
    } as Parameters<typeof collector.prepareCall>[0])

    const circular: Record<string, unknown> = { secret: 'private user payload' }
    circular.self = circular
    collector.onFinish({
      ...createFinishEvent('openai'),
      response: {
        ...createFinishEvent('openai').response,
        messages: [circular],
      },
    } as unknown as Parameters<typeof collector.onFinish>[0])

    await expect(collector.payload).resolves.toBeNull()
    expect(errorSpy).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'ama_trace_collect_failed',
        traceId: '019fb5bf-c1a4-78e4-8ff0-4d0a6aa3e27b',
        errorName: 'TypeError',
        errorCode: null,
        environment: 'production',
      }),
    )
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('private user payload')
    errorSpy.mockRestore()
  })
})

describe('AMA trace persistence', () => {
  let consoleInfoSpy: MockInstance
  let consoleWarnSpy: MockInstance
  let consoleErrorSpy: MockInstance

  beforeEach(() => {
    vi.clearAllMocks()
    neonMock.mockReset().mockReturnValue(sqlTagMock)
    sqlTagMock.mockClear()
    transactionMock.mockReset().mockResolvedValue([[], []])
    consoleInfoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.stubEnv('DATABASE_URL', 'postgresql://example.test/neondb')
    vi.stubEnv('AMA_TRACE_LOGGING_ENABLED', '')
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('writes the prompt manifest and trace in one idempotent HTTP transaction with JSON fidelity', async () => {
    vi.resetModules()
    const { persistAmaTrace: freshPersistAmaTrace } = await import('@/lib/ama-traces')
    const trace = createTrace()

    await freshPersistAmaTrace(trace)

    expect(neonMock).toHaveBeenCalledWith('postgresql://example.test/neondb')
    expect(transactionMock).toHaveBeenCalledTimes(1)
    const [queries, transactionOptions] = transactionMock.mock.calls[0]!
    expect(queries).toHaveLength(2)
    expect(queries[0].text).toContain('ON CONFLICT (version) DO NOTHING')
    expect(queries[1].text).toContain('ON CONFLICT (id) DO NOTHING')
    expect(JSON.parse(queries[0].values[2])).toEqual(AMA_PROMPT_MANIFEST.tools)
    expect(JSON.parse(queries[0].values[3])).toEqual({
      ...AMA_PROMPT_MANIFEST.callSettings,
      toolAvailabilityPolicy: AMA_PROMPT_MANIFEST.toolAvailabilityPolicy,
    })
    expect(JSON.parse(queries[1].values[9])).toEqual(inputMessages)
    expect(JSON.parse(queries[1].values[10])).toEqual(responseMessages)
    expect(JSON.parse(queries[1].values[11])).toEqual(trace.totalUsage)
    expect(transactionOptions.fetchOptions.signal).toBeInstanceOf(AbortSignal)

    await freshPersistAmaTrace(trace)
    expect(neonMock).toHaveBeenCalledTimes(1)
    expect(transactionMock).toHaveBeenCalledTimes(2)
    expect(transactionMock.mock.calls[1]?.[0]?.[1]?.values[0]).toBe(trace.id)

    vi.stubEnv('DATABASE_URL', 'postgresql://other.test/neondb')
    await freshPersistAmaTrace(trace)
    expect(neonMock).toHaveBeenCalledTimes(2)
    expect(neonMock).toHaveBeenNthCalledWith(2, 'postgresql://other.test/neondb')
  })

  it('counts user messages across turns and persists turn > 1', async () => {
    const multiTurnMessages = [
      { role: 'user', content: 'First question' },
      { role: 'assistant', content: [{ type: 'text', text: 'First answer' }] },
      { role: 'user', content: 'Follow-up question' },
    ]
    const collector = createAmaTraceCollector({
      traceId: '019fb5bf-c1a4-78e4-8ff0-4d0a6aa3e27c',
      conversationId: 'conversation-multi-turn',
      requestTrigger: 'submit-message',
      deploymentEnvironment: 'production',
      model: 'openai/gpt-5.6-sol',
    })
    collector.prepareCall({
      prompt: multiTurnMessages,
    } as Parameters<typeof collector.prepareCall>[0])
    collector.onFinish(createFinishEvent('openai') as Parameters<typeof collector.onFinish>[0])

    const trace = await collector.payload
    expect(trace?.turn).toBe(2)

    await persistAmaTrace(trace!)

    expect(transactionMock).toHaveBeenCalledTimes(1)
    const [queries] = transactionMock.mock.calls[0]!
    expect(queries[1].values[1]).toBe('conversation-multi-turn')
    expect(queries[1].values[2]).toBe(2)
  })

  it('retries transient writes independently with exponential jittered backoff', async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const transientError = Object.assign(new Error('connection dropped'), { code: '08006' })
    transactionMock
      .mockRejectedValueOnce(transientError)
      .mockRejectedValueOnce(transientError)
      .mockResolvedValueOnce([[], []])

    const pending = persistAmaTrace(createTrace())

    await vi.advanceTimersByTimeAsync(249)
    expect(transactionMock).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1)
    expect(transactionMock).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(499)
    expect(transactionMock).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(1)
    await pending

    expect(transactionMock).toHaveBeenCalledTimes(3)
    expect(consoleErrorSpy).not.toHaveBeenCalled()
  })

  it('stops immediately on permanent Postgres failures and logs no trace content', async () => {
    transactionMock.mockRejectedValue(
      Object.assign(new Error('unique violation'), { code: '23505' }),
    )
    const trace = createTrace()

    await persistAmaTrace(trace)

    expect(transactionMock).toHaveBeenCalledTimes(1)
    expect(consoleErrorSpy).toHaveBeenCalledTimes(1)
    const rawLog = String(consoleErrorSpy.mock.calls[0]?.[0])
    expect(JSON.parse(rawLog)).toEqual({
      event: 'ama_trace_write_failed',
      traceId: trace.id,
      attemptCount: 1,
      errorName: 'Error',
      errorCode: '23505',
      environment: 'test',
    })
    expect(rawLog).not.toContain('server-only tool result')
    expect(rawLog).not.toContain('How did you build this site?')
  })

  it('logs once after three exhausted transient attempts', async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0)
    transactionMock.mockRejectedValue(
      Object.assign(new Error('service unavailable'), { status: 503 }),
    )

    const pending = persistAmaTrace(createTrace())
    await vi.runAllTimersAsync()
    await pending

    expect(transactionMock).toHaveBeenCalledTimes(3)
    expect(consoleErrorSpy).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(consoleErrorSpy.mock.calls[0]?.[0]))).toEqual(
      expect.objectContaining({
        event: 'ama_trace_write_failed',
        attemptCount: 3,
      }),
    )
  })

  it('defaults the per-attempt timeout to 6,000 ms for Neon cold starts and retries timed-out writes up to 3 attempts', async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0)

    let coldStartSignal: AbortSignal | undefined
    transactionMock.mockImplementationOnce(
      (_queries: unknown, options: { fetchOptions: { signal: AbortSignal } }) =>
        new Promise((resolve, reject) => {
          coldStartSignal = options.fetchOptions.signal
          const timer = setTimeout(() => resolve([[], []]), 3_600)
          coldStartSignal.addEventListener('abort', () => {
            clearTimeout(timer)
            reject(new DOMException('aborted', 'AbortError'))
          })
        }),
    )

    const coldStartWrite = persistAmaTrace(createTrace())
    await vi.advanceTimersByTimeAsync(3_600)
    await coldStartWrite

    expect(transactionMock).toHaveBeenCalledTimes(1)
    expect(coldStartSignal?.aborted).toBe(false)
    expect(consoleErrorSpy).not.toHaveBeenCalled()

    transactionMock.mockReset()
    const hangingSignals: AbortSignal[] = []
    transactionMock.mockImplementation(
      (_queries: unknown, options: { fetchOptions: { signal: AbortSignal } }) =>
        new Promise((_resolve, reject) => {
          const signal = options.fetchOptions.signal
          hangingSignals.push(signal)
          signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
        }),
    )

    const hangingWrite = persistAmaTrace(createTrace())
    await vi.advanceTimersByTimeAsync(5_999)
    expect(hangingSignals).toHaveLength(1)
    expect(hangingSignals[0]?.aborted).toBe(false)
    expect(consoleErrorSpy).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    expect(hangingSignals[0]?.aborted).toBe(true)

    await vi.runAllTimersAsync()
    await hangingWrite

    expect(transactionMock).toHaveBeenCalledTimes(3)
    expect(hangingSignals).toHaveLength(3)
    expect(hangingSignals.every((signal) => signal.aborted)).toBe(true)
    expect(consoleErrorSpy).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(consoleErrorSpy.mock.calls[0]?.[0]))).toEqual(
      expect.objectContaining({
        event: 'ama_trace_write_failed',
        attemptCount: 3,
        errorName: 'AmaTraceTimeoutError',
        errorCode: 'ETIMEDOUT',
      }),
    )
  })

  it('retries NeonDbError fetch and 5xx proxy failures and logs sourceError codes when exhausted', async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0)

    const proxyError = createNeonDbError('Server error (HTTP status 503): compute unavailable')
    transactionMock.mockRejectedValueOnce(proxyError).mockResolvedValueOnce([[], []])

    const recoveringWrite = persistAmaTrace(createTrace())
    await vi.runAllTimersAsync()
    await recoveringWrite

    expect(transactionMock).toHaveBeenCalledTimes(2)
    expect(consoleErrorSpy).not.toHaveBeenCalled()

    transactionMock.mockReset()
    const fetchError = createNeonDbError('Error connecting to database: TypeError: fetch failed', {
      sourceError: new TypeError('fetch failed', {
        cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
      }),
    })
    transactionMock.mockRejectedValue(fetchError)

    const failingWrite = persistAmaTrace(createTrace())
    await vi.runAllTimersAsync()
    await failingWrite

    expect(transactionMock).toHaveBeenCalledTimes(3)
    expect(consoleErrorSpy).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(consoleErrorSpy.mock.calls[0]?.[0]))).toEqual(
      expect.objectContaining({
        event: 'ama_trace_write_failed',
        attemptCount: 3,
        errorName: 'NeonDbError',
        errorCode: 'ECONNRESET',
      }),
    )

    consoleErrorSpy.mockClear()
    transactionMock.mockReset()
    transactionMock.mockRejectedValue(
      createNeonDbError('Server error (HTTP status 401): unauthorized'),
    )
    await persistAmaTrace(createTrace())

    expect(transactionMock).toHaveBeenCalledTimes(1)
    expect(consoleErrorSpy).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(consoleErrorSpy.mock.calls[0]?.[0]))).toEqual(
      expect.objectContaining({
        event: 'ama_trace_write_failed',
        attemptCount: 1,
        errorName: 'NeonDbError',
        errorCode: null,
      }),
    )
  })

  it.each([
    [Object.assign(new Error('network'), { code: 'ECONNRESET' }), true],
    [Object.assign(new Error('request timeout'), { statusCode: 408 }), true],
    [Object.assign(new Error('rate limit'), { statusCode: 429 }), true],
    [Object.assign(new Error('rollback'), { code: '40001' }), true],
    [Object.assign(new Error('locked'), { code: '55P03' }), true],
    [Object.assign(new Error('restart'), { code: '57P02' }), true],
    [
      createNeonDbError('Error connecting to database: TypeError: fetch failed', {
        sourceError: new TypeError('fetch failed'),
      }),
      true,
    ],
    [
      createNeonDbError('Error connecting to database: AbortError', {
        sourceError: new DOMException('The operation was aborted.', 'AbortError'),
      }),
      true,
    ],
    [
      createNeonDbError('Error connecting to database: Error: read ECONNRESET', {
        sourceError: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
      }),
      true,
    ],
    [
      createNeonDbError('Error connecting to database: socket closed', {
        sourceError: new Error('network error', {
          cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }),
        }),
      }),
      true,
    ],
    [createNeonDbError('Server error (HTTP status 408): request timeout'), true],
    [createNeonDbError('Server error (HTTP status 429): rate limit exceeded'), true],
    [createNeonDbError('Server error (HTTP status 500): internal server error'), true],
    [createNeonDbError('Server error (HTTP status 502): bad gateway'), true],
    [createNeonDbError('Server error (HTTP status 503): compute starting'), true],
    [createNeonDbError('Server error (HTTP status 504): gateway timeout'), true],
    [createNeonDbError('Server error (HTTP status 400): bad request'), false],
    [createNeonDbError('Server error (HTTP status 401): unauthorized'), false],
    [createNeonDbError('Server error (HTTP status 403): forbidden'), false],
    [createNeonDbError('Server error (HTTP status 404): not found'), false],
    [createNeonDbError('invalid input syntax for type uuid', { code: '22P02' }), false],
    [Object.assign(new Error('authentication'), { code: '28P01' }), false],
    [Object.assign(new Error('constraint'), { code: '23503' }), false],
    [Object.assign(new Error('schema'), { code: '42P01' }), false],
  ])('classifies retryability for %#', async (error, expectedRetryable) => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0)
    transactionMock.mockRejectedValueOnce(error).mockResolvedValueOnce([[], []])

    const pending = persistAmaTrace(createTrace())
    await vi.runAllTimersAsync()
    await pending

    expect(transactionMock).toHaveBeenCalledTimes(expectedRetryable ? 2 : 1)
    expect(consoleErrorSpy).toHaveBeenCalledTimes(expectedRetryable ? 0 : 1)
  })

  it('guards against cycles when traversing cause and sourceError chains', async () => {
    const first = new Error('outer') as Error & { cause?: unknown; sourceError?: unknown }
    const second = new Error('inner') as Error & { cause?: unknown; sourceError?: unknown }
    first.sourceError = second
    second.cause = first
    transactionMock.mockRejectedValueOnce(first).mockResolvedValueOnce([[], []])

    await persistAmaTrace(createTrace())

    expect(transactionMock).toHaveBeenCalledTimes(1)
    expect(consoleErrorSpy).toHaveBeenCalledTimes(1)
  })

  it('emits PII-free ama_trace_write_succeeded structured JSON logs with attempt and durationMs', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000)
    vi.spyOn(Math, 'random').mockReturnValue(0)
    vi.stubEnv('DATABASE_URL', 'postgresql://user:super-secret-pass@db.example/neondb')
    const transientError = Object.assign(new Error('transient'), { code: '08006' })
    transactionMock.mockRejectedValueOnce(transientError).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve([[], []]), 42)
        }),
    )
    const trace = createTrace({
      provider: 'openai',
      deploymentEnvironment: 'production',
      finishReason: 'stop',
    })

    const pending = persistAmaTrace(trace)
    await vi.runAllTimersAsync()
    await pending

    expect(consoleInfoSpy).toHaveBeenCalledTimes(1)
    const rawLog = String(consoleInfoSpy.mock.calls[0]?.[0])
    expect(JSON.parse(rawLog)).toEqual({
      event: 'ama_trace_write_succeeded',
      traceId: trace.id,
      attempt: 2,
      durationMs: 292,
      provider: 'openai',
      deploymentEnvironment: 'production',
      finishReason: 'stop',
    })
    expect(rawLog).not.toContain('How did you build this site?')
    expect(rawLog).not.toContain('I built it with Next.js.')
    expect(rawLog).not.toContain('server-only tool result')
    expect(rawLog).not.toContain('super-secret-pass')
    expect(rawLog).not.toContain(AMA_PROMPT_MANIFEST.instructions.slice(0, 24))
  })

  it('emits PII-free ama_trace_skipped structured JSON logs when disabled or missing DATABASE_URL', async () => {
    const trace = createTrace({
      deploymentEnvironment: 'preview',
    })

    vi.stubEnv('AMA_TRACE_LOGGING_ENABLED', '0')
    await expect(persistAmaTrace(trace)).resolves.toBeUndefined()

    expect(consoleInfoSpy).toHaveBeenCalledTimes(1)
    const disabledRawLog = String(consoleInfoSpy.mock.calls[0]?.[0])
    expect(JSON.parse(disabledRawLog)).toEqual({
      event: 'ama_trace_skipped',
      traceId: trace.id,
      reason: 'disabled',
      deploymentEnvironment: 'preview',
    })
    expect(disabledRawLog).not.toContain('How did you build this site?')
    expect(disabledRawLog).not.toContain('I built it with Next.js.')
    expect(consoleErrorSpy).not.toHaveBeenCalled()
    expect(transactionMock).not.toHaveBeenCalled()

    vi.stubEnv('AMA_TRACE_LOGGING_ENABLED', '')
    vi.stubEnv('DATABASE_URL', '')
    consoleInfoSpy.mockClear()
    consoleWarnSpy.mockClear()

    await expect(persistAmaTrace(trace)).resolves.toBeUndefined()

    expect(consoleWarnSpy).toHaveBeenCalledTimes(1)
    const missingUrlRawLog = String(consoleWarnSpy.mock.calls[0]?.[0])
    expect(JSON.parse(missingUrlRawLog)).toEqual({
      event: 'ama_trace_skipped',
      traceId: trace.id,
      reason: 'missing_database_url',
      deploymentEnvironment: 'preview',
    })
    expect(missingUrlRawLog).not.toContain('How did you build this site?')
    expect(missingUrlRawLog).not.toContain('I built it with Next.js.')
    expect(consoleErrorSpy).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(consoleErrorSpy.mock.calls[0]?.[0]))).toEqual({
      event: 'ama_trace_write_failed',
      traceId: trace.id,
      attemptCount: 0,
      errorName: 'AmaTraceConfigurationError',
      errorCode: 'AMA_TRACE_DATABASE_URL_MISSING',
      environment: 'preview',
    })
    expect(transactionMock).not.toHaveBeenCalled()
  })
})
