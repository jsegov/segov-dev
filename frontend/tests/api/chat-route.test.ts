// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAgentUIStreamResponse, createUIMessageStreamResponse } from 'ai'
import type * as AiModule from 'ai'
import type * as AmaTracesModule from '@/lib/ama-traces'

const { afterCallbacks, persistAmaTraceMock, waitForAmaInferenceEndpointMock } = vi.hoisted(() => ({
  afterCallbacks: [] as Array<() => Promise<void>>,
  persistAmaTraceMock: vi.fn(),
  waitForAmaInferenceEndpointMock: vi.fn(),
}))

vi.mock('next/server', () => ({
  after: vi.fn((callback: () => Promise<void>) => {
    afterCallbacks.push(callback)
  }),
}))

vi.mock('@/lib/ama-traces', async (importOriginal) => {
  const actual = await importOriginal<typeof AmaTracesModule>()
  return {
    ...actual,
    persistAmaTrace: persistAmaTraceMock,
  }
})

vi.mock('@/lib/ama-wake', () => ({
  waitForAmaInferenceEndpoint: waitForAmaInferenceEndpointMock,
}))

function createPublicStreamResponse() {
  return createUIMessageStreamResponse({
    stream: new ReadableStream({
      start(controller) {
        controller.enqueue({ type: 'text-start', id: 'answer' })
        controller.enqueue({ type: 'text-delta', id: 'answer', delta: 'stream-ok' })
        controller.enqueue({ type: 'text-end', id: 'answer' })
        controller.enqueue({ type: 'finish', finishReason: 'stop' })
        controller.close()
      },
    }),
  })
}

vi.mock('ai', async (importOriginal) => {
  const actual = await importOriginal<typeof AiModule>()

  class ToolLoopAgent {
    settings: Record<string, unknown>

    constructor(settings: Record<string, unknown>) {
      this.settings = settings
    }
  }

  return {
    ...actual,
    gateway: (id: string) => id,
    tool: (definition: unknown) => definition,
    ToolLoopAgent,
    createAgentUIStreamResponse: vi.fn(async () => createPublicStreamResponse()),
  }
})

const createAgentUIStreamResponseMock = vi.mocked(createAgentUIStreamResponse)

function createChatRequest(
  body: unknown,
  options: {
    url?: string
    headers?: HeadersInit
  } = {},
) {
  const headers = new Headers(options.headers)
  if (!headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json')
  }
  return new Request(options.url ?? 'http://localhost/api/chat', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  })
}

describe('/api/chat route', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    afterCallbacks.length = 0
    persistAmaTraceMock.mockResolvedValue(undefined)
    waitForAmaInferenceEndpointMock.mockResolvedValue('skipped')
    delete process.env.AMA_INFERENCE_BASE_URL
    delete process.env.AMA_DEPLOYMENT_MODEL
    delete process.env.AMA_INFERENCE_HEADERS
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('returns stream response for valid messages payload', async () => {
    const { POST } = await import('@/app/api/chat/route')
    const request = createChatRequest({
      messages: [
        {
          id: '1',
          role: 'user',
          parts: [{ type: 'text', text: 'Hello' }],
        },
      ],
    })

    const response = await POST(request)

    expect(response.status).toBe(200)
    expect(response.headers.get('X-Ama-Trace-Id')).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    )
    expect(await response.text()).toContain('"delta":"stream-ok"')
    expect(createAgentUIStreamResponseMock).toHaveBeenCalledWith(
      expect.objectContaining({
        uiMessages: [
          {
            id: '1',
            role: 'user',
            parts: [{ type: 'text', text: 'Hello' }],
          },
        ],
        abortSignal: request.signal,
        timeout: { totalMs: 285_000 },
      }),
    )
    expect(createAgentUIStreamResponseMock.mock.calls[0]?.[0]).not.toHaveProperty('messages')
  })

  it('returns a safe 400 when AI SDK message validation fails before streaming', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    createAgentUIStreamResponseMock.mockRejectedValueOnce(
      Object.assign(new Error('private invalid message content'), {
        name: 'AI_TypeValidationError',
      }),
    )
    const { POST } = await import('@/app/api/chat/route')

    const response = await POST(
      createChatRequest({
        messages: [{ id: 'invalid', role: 'user', parts: [{ type: 'text', text: 'Hello' }] }],
      }),
    )

    expect(response.status).toBe(400)
    expect(response.headers.get('X-Ama-Error-Kind')).toBe('invalid_request')
    expect(await response.text()).toBe('AMA_ERROR:invalid_request')
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('"errorKind":"invalid_request"'))
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('private invalid message content')
    errorSpy.mockRestore()
  })

  it('returns a safe configuration error when inference settings are incomplete', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    process.env.AMA_INFERENCE_BASE_URL = 'https://inference.example/v1'
    const { POST } = await import('@/app/api/chat/route')

    const response = await POST(
      createChatRequest({
        messages: [{ id: '1', role: 'user', parts: [{ type: 'text', text: 'Hello' }] }],
      }),
    )

    expect(response.status).toBe(500)
    expect(await response.text()).toBe('AMA_ERROR:configuration')
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('"errorKind":"configuration"'))
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('AMA_DEPLOYMENT_MODEL is required')
    errorSpy.mockRestore()
  })

  it('waits for a scale-to-zero inference endpoint before starting the agent', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    process.env.AMA_INFERENCE_BASE_URL = 'https://inference.example/v1'
    process.env.AMA_DEPLOYMENT_MODEL = 'ama'
    let markReadinessStarted: (() => void) | undefined
    const readinessStarted = new Promise<void>((resolve) => {
      markReadinessStarted = resolve
    })
    let resolveReadiness: ((result: 'warmed') => void) | undefined
    waitForAmaInferenceEndpointMock.mockImplementationOnce(
      () =>
        new Promise<'warmed'>((resolve) => {
          resolveReadiness = resolve
          markReadinessStarted?.()
        }),
    )
    const { POST } = await import('@/app/api/chat/route')
    const request = createChatRequest({
      messages: [{ id: '1', role: 'user', parts: [{ type: 'text', text: 'Hello' }] }],
    })

    const responsePromise = POST(request)
    await readinessStarted
    expect(waitForAmaInferenceEndpointMock).toHaveBeenCalledWith({
      timeoutMs: 135_000,
      signal: request.signal,
    })
    expect(createAgentUIStreamResponseMock).not.toHaveBeenCalled()

    vi.advanceTimersByTime(10_000)
    resolveReadiness?.('warmed')
    const response = await responsePromise

    expect(response.status).toBe(200)
    expect(createAgentUIStreamResponseMock).toHaveBeenCalledTimes(1)
    const streamOptions = createAgentUIStreamResponseMock.mock.calls[0]?.[0] as unknown as {
      timeout: { totalMs: number }
    }
    expect(streamOptions.timeout.totalMs).toBe(275_000)
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining('"event":"ama_inference_readiness"'),
    )
    expect(infoSpy).toHaveBeenCalledWith(expect.stringContaining('"readiness":"warmed"'))
    infoSpy.mockRestore()
  })

  it('returns a safe timeout when cold restoration exceeds its readiness budget', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    process.env.AMA_INFERENCE_BASE_URL = 'https://inference.example/v1'
    process.env.AMA_DEPLOYMENT_MODEL = 'ama'
    waitForAmaInferenceEndpointMock.mockResolvedValueOnce('timed_out')
    const { POST } = await import('@/app/api/chat/route')

    const response = await POST(
      createChatRequest({
        messages: [{ id: '1', role: 'user', parts: [{ type: 'text', text: 'Hello' }] }],
      }),
    )

    expect(response.status).toBe(504)
    expect(await response.text()).toBe('AMA_ERROR:timeout')
    expect(createAgentUIStreamResponseMock).not.toHaveBeenCalled()
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('"errorKind":"timeout"'))
    errorSpy.mockRestore()
  })

  it('logs UI stream completion and errors without response text or tool payloads', async () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { POST } = await import('@/app/api/chat/route')

    await POST(
      createChatRequest({
        messages: [
          {
            id: 'conversation-user',
            role: 'user',
            parts: [{ type: 'text', text: 'Hello' }],
          },
        ],
      }),
    )

    const streamOptions = createAgentUIStreamResponseMock.mock.calls[0]?.[0] as unknown as {
      onFinish?: (event: {
        responseMessage: {
          id: string
          role: 'assistant'
          parts: Array<
            | { type: 'text'; text: string }
            | {
                type: 'dynamic-tool'
                toolName: string
                toolCallId: string
                state: 'output-available'
                input: unknown
                output: unknown
              }
          >
        }
        finishReason: 'stop'
        isAborted: boolean
        isContinuation: boolean
      }) => void
      onError?: (error: unknown) => string
    }
    streamOptions.onFinish?.({
      responseMessage: {
        id: 'assistant-response',
        role: 'assistant',
        parts: [
          { type: 'text', text: 'private response text' },
          {
            type: 'dynamic-tool',
            toolName: 'search_personal_context',
            toolCallId: 'tool-1',
            state: 'output-available',
            input: { query: 'private query' },
            output: { content: 'private context' },
          },
        ],
      },
      finishReason: 'stop',
      isAborted: false,
      isContinuation: false,
    })
    const providerError = Object.assign(new Error('private provider failure'), {
      name: 'AI_APICallError',
      statusCode: 503,
      isRetryable: true,
    })
    expect(streamOptions.onError?.(providerError)).toBe('AMA_ERROR:provider_unavailable')

    expect(infoSpy).toHaveBeenCalledWith(expect.stringContaining('"event":"ama_ui_stream_finish"'))
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('"errorKind":"provider_unavailable"'),
    )
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('"statusCode":503'))
    expect(JSON.stringify(infoSpy.mock.calls)).not.toContain('private')
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('provider failure')

    infoSpy.mockRestore()
    errorSpy.mockRestore()
  })

  it('settles stream errors without attempting a partial trace write', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    createAgentUIStreamResponseMock.mockImplementationOnce(async ({ consumeSseStream }) => {
      void consumeSseStream?.({
        stream: new ReadableStream<string>({
          start(controller) {
            controller.error(new Error('provider stream failed'))
          },
        }),
      })
      return createPublicStreamResponse()
    })
    const { POST } = await import('@/app/api/chat/route')

    const response = await POST(
      createChatRequest({
        messages: [
          {
            id: 'conversation-user',
            role: 'user',
            parts: [{ type: 'text', text: 'Hello' }],
          },
        ],
      }),
    )

    expect(await response.text()).toContain('"delta":"stream-ok"')
    await afterCallbacks[0]()
    expect(persistAmaTraceMock).not.toHaveBeenCalled()
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('"event":"ama_sse_consumer_error"'),
    )
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('provider stream failed')
    errorSpy.mockRestore()
    infoSpy.mockRestore()
  })

  it('returns 415 JSON error when Content-Type is missing or not application/json', async () => {
    const { POST } = await import('@/app/api/chat/route')
    const validBody = JSON.stringify({
      messages: [{ id: '1', role: 'user', parts: [{ type: 'text', text: 'Hello' }] }],
    })

    const textPlainResponse = await POST(
      new Request('http://localhost/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: validBody,
      }),
    )
    expect(textPlainResponse.status).toBe(415)
    expect(textPlainResponse.headers.get('X-Ama-Error-Kind')).toBe('invalid_request')
    expect(textPlainResponse.headers.get('Cache-Control')).toBe('no-store')
    expect(await textPlainResponse.json()).toEqual({
      error: 'Content-Type must be application/json.',
    })

    const missingHeaderResponse = await POST(
      new Request('http://localhost/api/chat', {
        method: 'POST',
      }),
    )
    expect(missingHeaderResponse.status).toBe(415)
    expect(await missingHeaderResponse.json()).toEqual({
      error: 'Content-Type must be application/json.',
    })
    expect(createAgentUIStreamResponseMock).not.toHaveBeenCalled()
  })

  it('rejects cross-site browser requests with 403 and accepts matching origins', async () => {
    const { POST } = await import('@/app/api/chat/route')
    const validPayload = {
      messages: [{ id: '1', role: 'user', parts: [{ type: 'text', text: 'Hello' }] }],
    }

    const crossSiteResponse = await POST(
      createChatRequest(validPayload, {
        url: 'https://www.segov.dev/api/chat',
        headers: { 'Sec-Fetch-Site': 'cross-site' },
      }),
    )
    expect(crossSiteResponse.status).toBe(403)
    expect(crossSiteResponse.headers.get('X-Ama-Error-Kind')).toBe('authentication')
    expect(crossSiteResponse.headers.get('Cache-Control')).toBe('no-store')
    expect(await crossSiteResponse.json()).toEqual({
      error: 'Cross-site requests are not allowed.',
    })

    const mismatchedOriginResponse = await POST(
      createChatRequest(validPayload, {
        url: 'https://www.segov.dev/api/chat',
        headers: { Origin: 'https://evil.example' },
      }),
    )
    expect(mismatchedOriginResponse.status).toBe(403)
    expect(mismatchedOriginResponse.headers.get('X-Ama-Error-Kind')).toBe('authentication')
    expect(await mismatchedOriginResponse.json()).toEqual({
      error: 'Cross-site requests are not allowed.',
    })
    expect(createAgentUIStreamResponseMock).not.toHaveBeenCalled()

    const forwardedPreviewResponse = await POST(
      createChatRequest(validPayload, {
        url: 'http://localhost:3000/api/chat',
        headers: {
          Origin: 'https://segov-dev-git-feature.vercel.app',
          'Sec-Fetch-Site': 'same-origin',
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-Host': 'segov-dev-git-feature.vercel.app',
        },
      }),
    )
    expect(forwardedPreviewResponse.status).toBe(200)
  })

  it('returns 413 when request body exceeds the 200KB byte limit', async () => {
    const { POST } = await import('@/app/api/chat/route')

    const declaredOversized = await POST(
      createChatRequest(
        {
          messages: [{ id: '1', role: 'user', parts: [{ type: 'text', text: 'Hello' }] }],
        },
        {
          headers: { 'Content-Length': String(200 * 1024 + 1) },
        },
      ),
    )
    expect(declaredOversized.status).toBe(413)
    expect(declaredOversized.headers.get('X-Ama-Error-Kind')).toBe('invalid_request')
    expect(await declaredOversized.text()).toBe('AMA_ERROR:invalid_request')

    const actualOversized = await POST(
      createChatRequest({
        messages: [{ id: '1', role: 'user', parts: [{ type: 'text', text: 'a'.repeat(210_000) }] }],
      }),
    )
    expect(actualOversized.status).toBe(413)
    expect(actualOversized.headers.get('X-Ama-Error-Kind')).toBe('invalid_request')
    expect(await actualOversized.text()).toBe('AMA_ERROR:invalid_request')
    expect(createAgentUIStreamResponseMock).not.toHaveBeenCalled()
  })

  it('enforces message count, id length, part length, and total user text length caps', async () => {
    const { POST } = await import('@/app/api/chat/route')

    const tooManyMessages = Array.from({ length: 41 }, (_, index) => ({
      id: `m-${index}`,
      role: index % 2 === 0 ? 'assistant' : 'user',
      parts: [{ type: 'text', text: 'hi' }],
    }))
    tooManyMessages[40] = { id: 'm-40', role: 'user', parts: [{ type: 'text', text: 'hi' }] }

    const tooManyRes = await POST(createChatRequest({ messages: tooManyMessages }))
    expect(tooManyRes.status).toBe(400)

    const longIdRes = await POST(
      createChatRequest({
        messages: [
          {
            id: 'x'.repeat(129),
            role: 'user',
            parts: [{ type: 'text', text: 'Hello' }],
          },
        ],
      }),
    )
    expect(longIdRes.status).toBe(400)

    const longPartRes = await POST(
      createChatRequest({
        messages: [
          {
            id: 'u1',
            role: 'user',
            parts: [{ type: 'text', text: 'a'.repeat(8_001) }],
          },
        ],
      }),
    )
    expect(longPartRes.status).toBe(400)

    const tooMuchUserTextRes = await POST(
      createChatRequest({
        messages: [
          { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'a'.repeat(8_000) }] },
          { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'ok' }] },
          { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'b'.repeat(8_000) }] },
          { id: 'a2', role: 'assistant', parts: [{ type: 'text', text: 'ok' }] },
          { id: 'u3', role: 'user', parts: [{ type: 'text', text: 'c'.repeat(8_000) }] },
          { id: 'a3', role: 'assistant', parts: [{ type: 'text', text: 'ok' }] },
          { id: 'u4', role: 'user', parts: [{ type: 'text', text: 'd'.repeat(8_000) }] },
          { id: 'a4', role: 'assistant', parts: [{ type: 'text', text: 'ok' }] },
          { id: 'u5', role: 'user', parts: [{ type: 'text', text: 'e' }] },
        ],
      }),
    )
    expect(tooMuchUserTextRes.status).toBe(400)
    expect(createAgentUIStreamResponseMock).not.toHaveBeenCalled()
  })
})
