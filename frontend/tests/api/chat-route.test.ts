// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { get as getBlob, list } from '@vercel/blob'
import { get as getEdgeConfig } from '@vercel/edge-config'
import { createAgentUIStreamResponse } from 'ai'
import type * as AiModule from 'ai'
import type * as AmaTracesModule from '@/lib/ama-traces'

const { afterCallbacks, persistAmaTraceMock, waitForAmaInferenceEndpointMock, toolOutputs } =
  vi.hoisted(() => ({
    afterCallbacks: [] as Array<() => Promise<void>>,
    toolOutputs: [] as unknown[],
    persistAmaTraceMock: vi.fn(),
    waitForAmaInferenceEndpointMock: vi.fn(),
  }))

vi.mock('@vercel/blob', () => ({
  get: vi.fn(),
  list: vi.fn(),
}))

vi.mock('@vercel/edge-config', () => ({
  get: vi.fn(),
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

vi.mock('ai', async (importOriginal) => {
  const actual = await importOriginal<typeof AiModule>()

  function publicResponse() {
    return actual.createUIMessageStreamResponse({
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

  class ToolLoopAgent {
    settings: Record<string, unknown>
    tools: Record<string, { execute?: (...args: unknown[]) => Promise<unknown> | unknown }>

    constructor(
      settings: Record<string, unknown> & {
        tools?: Record<string, { execute?: (...args: unknown[]) => Promise<unknown> | unknown }>
      },
    ) {
      this.settings = settings
      this.tools = settings.tools ?? {}
    }
  }

  return {
    ...actual,
    gateway: (id: string) => id,
    tool: (definition: unknown) => definition,
    ToolLoopAgent,
    consumeStream: vi.fn(
      async ({
        stream,
        onError,
      }: {
        stream: ReadableStream<string>
        onError?: (error: unknown) => void
      }) => {
        const reader = stream.getReader()
        try {
          while (!(await reader.read()).done) {
            // Drain the stream.
          }
        } catch (error) {
          onError?.(error)
        }
      },
    ),
    createAgentUIStreamResponse: vi.fn(
      async ({
        agent,
        messages,
        uiMessages,
        consumeSseStream,
      }: {
        agent: ToolLoopAgent
        messages?: unknown[]
        uiMessages?: unknown[]
        consumeSseStream?: (options: { stream: ReadableStream<string> }) => Promise<void>
      }) => {
        const requestMessages = uiMessages ?? messages ?? []
        const firstMessage = requestMessages[0] as
          | { role?: string; parts?: Array<{ type?: string; text?: string }> }
          | undefined
        const firstText = firstMessage?.parts?.find((part) => part.type === 'text')?.text

        if (firstText === 'TRACE_COMPLETE' || firstText === 'TRACE_STREAM_ERROR') {
          const modelMessages = requestMessages.map((message) => {
            const uiMessage = message as {
              role: string
              parts?: Array<{ type?: string; text?: string }>
            }
            return {
              role: uiMessage.role,
              content:
                uiMessage.parts?.find((part) => part.type === 'text')?.text ?? 'message content',
            }
          })
          const prepareCall = agent.settings.prepareCall as
            | ((options: Record<string, unknown>) => unknown)
            | undefined
          prepareCall?.({
            ...agent.settings,
            prompt: modelMessages,
          })

          if (firstText === 'TRACE_COMPLETE') {
            const onFinish = agent.settings.onFinish as
              | ((event: Record<string, unknown>) => void)
              | undefined
            onFinish?.({
              finishReason: 'stop',
              providerMetadata: {
                gateway: {
                  provider: 'openai',
                },
              },
              response: {
                id: 'response-id',
                timestamp: new Date('2026-07-30T00:00:00.000Z'),
                modelId: 'openai/gpt-5.6-sol',
                messages: [
                  {
                    role: 'assistant',
                    content: [
                      {
                        type: 'tool-call',
                        toolCallId: 'call-1',
                        toolName: 'get_public_site_content',
                        input: { reason: 'answer the question' },
                      },
                    ],
                  },
                  {
                    role: 'tool',
                    content: [
                      {
                        type: 'tool-result',
                        toolCallId: 'call-1',
                        toolName: 'get_public_site_content',
                        output: {
                          type: 'json',
                          value: { available: true, content: 'Public context' },
                        },
                      },
                    ],
                  },
                  {
                    role: 'assistant',
                    content: [{ type: 'text', text: 'I build AI tools.' }],
                  },
                ],
              },
              totalUsage: {
                inputTokens: 12,
                outputTokens: 8,
                totalTokens: 20,
              },
            })
          }

          const stream =
            firstText === 'TRACE_STREAM_ERROR'
              ? new ReadableStream<string>({
                  start(controller) {
                    controller.error(new Error('provider stream failed'))
                  },
                })
              : new ReadableStream<string>({
                  start(controller) {
                    controller.close()
                  },
                })
          void consumeSseStream?.({ stream })
        }

        if (firstText === 'RUN_GET_PUBLIC_SITE_CONTENT_TOOL') {
          const toolOutput = await agent.tools.get_public_site_content.execute?.({})
          toolOutputs.push(toolOutput)
          return publicResponse()
        }

        if (firstText === 'RUN_GET_RESUME_TOOL') {
          const toolOutput = await agent.tools.get_resume.execute?.({})
          toolOutputs.push(toolOutput)
          return publicResponse()
        }

        if (firstText === 'RUN_SEARCH_WORK_CONTEXT_TOOL') {
          const toolOutput = await agent.tools.search_work_context.execute?.({
            query: 'realtime architecture',
          })
          toolOutputs.push(toolOutput)
          return publicResponse()
        }

        if (firstText === 'RUN_SEARCH_PERSONAL_CONTEXT_TOOL') {
          const toolOutput = await agent.tools.search_personal_context.execute?.({
            query: 'side project build',
          })
          toolOutputs.push(toolOutput)
          return publicResponse()
        }

        return publicResponse()
      },
    ),
  }
})

const getBlobMock = vi.mocked(getBlob)
const getEdgeConfigMock = vi.mocked(getEdgeConfig)
const listBlobMock = vi.mocked(list)
const createAgentUIStreamResponseMock = vi.mocked(createAgentUIStreamResponse)

function createListBlob(pathname: string) {
  return {
    pathname,
    url: `https://blob.example/${pathname}`,
    downloadUrl: `https://blob.example/download/${pathname}`,
    size: 123,
    uploadedAt: new Date('2025-01-01T00:00:00.000Z'),
    etag: `${pathname}-etag`,
  }
}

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
    toolOutputs.length = 0
    persistAmaTraceMock.mockResolvedValue(undefined)
    waitForAmaInferenceEndpointMock.mockResolvedValue('skipped')
    delete process.env.BLOB_RESUME_PATH
    delete process.env.AMA_INFERENCE_BASE_URL
    delete process.env.AMA_DEPLOYMENT_MODEL
    delete process.env.AMA_INFERENCE_HEADERS
    delete process.env.VERCEL_ENV
    delete process.env.AMA_SYNTH_TRACE_SECRET
    process.env.EDGE_CONFIG = 'https://edge-config.example'
    getEdgeConfigMock.mockResolvedValue({
      about: {
        description: 'Public about copy',
      },
      career: [
        {
          title: 'Software Engineer',
          companyName: 'Example Co',
          startDate: '2024-01-01',
          endDate: null,
          description: 'Built systems.',
          skills: ['TypeScript'],
        },
      ],
      projects: [
        {
          name: 'segov.dev',
          description: 'Portfolio site',
          skills: ['Next.js'],
          githubUrl: 'https://github.com/jsegov/segov-dev',
          websiteUrl: 'https://segov.dev',
        },
      ],
    })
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
    process.env.AMA_INFERENCE_BASE_URL = 'https://inference.example/v1'
    process.env.AMA_DEPLOYMENT_MODEL = 'ama'
    waitForAmaInferenceEndpointMock.mockResolvedValueOnce('warmed')
    const { POST } = await import('@/app/api/chat/route')
    const request = createChatRequest({
      messages: [{ id: '1', role: 'user', parts: [{ type: 'text', text: 'Hello' }] }],
    })

    const response = await POST(request)

    expect(response.status).toBe(200)
    expect(waitForAmaInferenceEndpointMock).toHaveBeenCalledWith({
      timeoutMs: 135_000,
      signal: request.signal,
    })
    const streamOptions = createAgentUIStreamResponseMock.mock.calls[0]?.[0] as unknown as {
      timeout: { totalMs: number }
    }
    expect(streamOptions.timeout.totalMs).toBeGreaterThan(0)
    expect(streamOptions.timeout.totalMs).toBeLessThanOrEqual(285_000)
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

  it('returns the response before the after callback and Neon write finish', async () => {
    let finishWrite: (() => void) | undefined
    persistAmaTraceMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishWrite = resolve
        }),
    )
    const { POST } = await import('@/app/api/chat/route')

    const response = await POST(
      createChatRequest({
        id: 'chat-id',
        trigger: 'submit-message',
        messages: [
          {
            id: 'conversation-user',
            role: 'user',
            parts: [{ type: 'text', text: 'TRACE_COMPLETE' }],
          },
        ],
      }),
    )

    expect(response.status).toBe(200)
    expect(await response.text()).toContain('"delta":"stream-ok"')
    expect(afterCallbacks).toHaveLength(1)
    expect(persistAmaTraceMock).not.toHaveBeenCalled()

    let afterFinished = false
    const afterPromise = afterCallbacks[0]().then(() => {
      afterFinished = true
    })
    await vi.waitFor(() => {
      expect(persistAmaTraceMock).toHaveBeenCalledTimes(1)
    })
    expect(afterFinished).toBe(false)

    const trace = persistAmaTraceMock.mock.calls[0]?.[0]
    expect(trace).toMatchObject({
      conversationId: 'conversation-user',
      turn: 1,
      requestTrigger: 'submit-message',
      provider: 'openai',
      responseModel: 'openai/gpt-5.6-sol',
    })
    expect(trace.responseMessages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'assistant',
          content: expect.arrayContaining([expect.objectContaining({ type: 'tool-call' })]),
        }),
        expect.objectContaining({
          role: 'tool',
          content: expect.arrayContaining([expect.objectContaining({ type: 'tool-result' })]),
        }),
      ]),
    )

    finishWrite?.()
    await afterPromise
    expect(afterFinished).toBe(true)
  })

  it('settles stream errors without attempting a partial trace write', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { POST } = await import('@/app/api/chat/route')

    const response = await POST(
      createChatRequest({
        messages: [
          {
            id: 'conversation-user',
            role: 'user',
            parts: [{ type: 'text', text: 'TRACE_STREAM_ERROR' }],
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
  })

  it('creates distinct trace IDs for regenerations of the same turn', async () => {
    const { POST } = await import('@/app/api/chat/route')
    const requestBody = {
      id: 'chat-id',
      trigger: 'regenerate-message',
      messages: [
        {
          id: 'conversation-user',
          role: 'user',
          parts: [{ type: 'text', text: 'TRACE_COMPLETE' }],
        },
      ],
    }

    await POST(createChatRequest(requestBody))
    await POST(createChatRequest(requestBody))
    await Promise.all(afterCallbacks.map((callback) => callback()))

    const firstTrace = persistAmaTraceMock.mock.calls[0]?.[0]
    const secondTrace = persistAmaTraceMock.mock.calls[1]?.[0]
    expect(firstTrace).toMatchObject({
      conversationId: 'conversation-user',
      turn: 1,
      requestTrigger: 'regenerate-message',
    })
    expect(secondTrace).toMatchObject({
      conversationId: 'conversation-user',
      turn: 1,
      requestTrigger: 'regenerate-message',
    })
    expect(firstTrace.id).not.toBe(secondTrace.id)
  })

  it('exercises public site content through the chat agent tool', async () => {
    const { POST } = await import('@/app/api/chat/route')

    const response = await POST(
      createChatRequest({
        messages: [
          {
            id: '1',
            role: 'user',
            parts: [{ type: 'text', text: 'RUN_GET_PUBLIC_SITE_CONTENT_TOOL' }],
          },
        ],
      }),
    )

    expect(response.status).toBe(200)
    const result = toolOutputs.at(-1)
    expect(result).toMatchObject({
      available: true,
      source: 'edge_config',
      content: expect.stringContaining('Public about copy'),
    })
  })

  it('handles missing BLOB_RESUME_PATH via deterministic fallback', async () => {
    const { POST } = await import('@/app/api/chat/route')

    const response = await POST(
      createChatRequest({
        messages: [
          {
            id: '1',
            role: 'user',
            parts: [{ type: 'text', text: 'RUN_GET_RESUME_TOOL' }],
          },
        ],
      }),
    )

    expect(response.status).toBe(200)
    const result = toolOutputs.at(-1)
    expect(result).toMatchObject({
      available: false,
      source: 'missing_path',
    })
  })

  it('handles blob retrieval failure via deterministic fallback', async () => {
    process.env.BLOB_RESUME_PATH = 'resume/current.md'
    getBlobMock.mockRejectedValueOnce(new Error('blob unavailable'))

    const { POST } = await import('@/app/api/chat/route')

    const response = await POST(
      createChatRequest({
        messages: [
          {
            id: '1',
            role: 'user',
            parts: [{ type: 'text', text: 'RUN_GET_RESUME_TOOL' }],
          },
        ],
      }),
    )

    expect(response.status).toBe(200)
    const result = toolOutputs.at(-1)
    expect(result).toMatchObject({
      available: false,
      source: 'blob_fetch_failed',
    })
  })

  it('exercises work context search through the chat agent tool', async () => {
    listBlobMock.mockResolvedValueOnce({
      blobs: [createListBlob('work/design-doc.md')],
      hasMore: false,
    })
    getBlobMock.mockResolvedValueOnce({
      statusCode: 200,
      stream: new Response('Realtime architecture details for Jonathan employer.').body,
    } as Awaited<ReturnType<typeof getBlob>>)

    const { POST } = await import('@/app/api/chat/route')

    const response = await POST(
      createChatRequest({
        messages: [
          {
            id: '1',
            role: 'user',
            parts: [{ type: 'text', text: 'RUN_SEARCH_WORK_CONTEXT_TOOL' }],
          },
        ],
      }),
    )

    expect(response.status).toBe(200)
    expect(listBlobMock).toHaveBeenCalledWith({
      prefix: 'work/',
      cursor: undefined,
      abortSignal: expect.any(AbortSignal),
    })
    const result = toolOutputs.at(-1)
    expect(result).toMatchObject({
      available: true,
      source: 'blob',
      matches: [
        expect.objectContaining({
          pathname: 'work/design-doc.md',
        }),
      ],
    })
  })

  it('exercises personal context search through the chat agent tool', async () => {
    listBlobMock.mockResolvedValueOnce({
      blobs: [createListBlob('personal/side-project.md')],
      hasMore: false,
    })
    getBlobMock.mockResolvedValueOnce({
      statusCode: 200,
      stream: new Response('Side project build notes including scheduler details.').body,
    } as Awaited<ReturnType<typeof getBlob>>)

    const { POST } = await import('@/app/api/chat/route')

    const response = await POST(
      createChatRequest({
        messages: [
          {
            id: '1',
            role: 'user',
            parts: [{ type: 'text', text: 'RUN_SEARCH_PERSONAL_CONTEXT_TOOL' }],
          },
        ],
      }),
    )

    expect(response.status).toBe(200)
    expect(listBlobMock).toHaveBeenCalledWith({
      prefix: 'personal/',
      cursor: undefined,
      abortSignal: expect.any(AbortSignal),
    })
    const result = toolOutputs.at(-1)
    expect(result).toMatchObject({
      available: true,
      source: 'blob',
      matches: [
        expect.objectContaining({
          pathname: 'personal/side-project.md',
        }),
      ],
    })
  })

  it('returns 400 for invalid payloads', async () => {
    const { POST } = await import('@/app/api/chat/route')

    const response = await POST(createChatRequest({}))

    expect(response.status).toBe(400)
    expect(await response.text()).toBe('AMA_ERROR:invalid_request')
  })

  it('returns 400 for unknown AI SDK request triggers', async () => {
    const { POST } = await import('@/app/api/chat/route')

    const response = await POST(
      createChatRequest({
        trigger: 'unknown-trigger',
        messages: [],
      }),
    )

    expect(response.status).toBe(400)
    expect(await response.text()).toBe('AMA_ERROR:invalid_request')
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

  it('accepts case-insensitive application/json Content-Type with charset parameters', async () => {
    const { POST } = await import('@/app/api/chat/route')

    const response = await POST(
      createChatRequest(
        {
          messages: [{ id: '1', role: 'user', parts: [{ type: 'text', text: 'Hello' }] }],
        },
        {
          headers: { 'Content-Type': 'Application/JSON; charset=utf-8' },
        },
      ),
    )

    expect(response.status).toBe(200)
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

  it('prevents public visitors from spoofing synth- conversation IDs in production', async () => {
    process.env.VERCEL_ENV = 'production'
    const { POST } = await import('@/app/api/chat/route')

    await POST(
      createChatRequest({
        messages: [
          {
            id: 'synth-spoof-1',
            role: 'user',
            parts: [{ type: 'text', text: 'TRACE_COMPLETE' }],
          },
        ],
      }),
    )
    await POST(
      createChatRequest({
        messages: [
          {
            id: '  SYNTH-spoof-2',
            role: 'user',
            parts: [{ type: 'text', text: 'TRACE_COMPLETE' }],
          },
        ],
      }),
    )
    await POST(
      createChatRequest({
        messages: [
          {
            id: 'regular-visitor-id',
            role: 'user',
            parts: [{ type: 'text', text: 'TRACE_COMPLETE' }],
          },
        ],
      }),
    )
    await Promise.all(afterCallbacks.map((callback) => callback()))

    const firstTrace = persistAmaTraceMock.mock.calls[0]?.[0]
    const secondTrace = persistAmaTraceMock.mock.calls[1]?.[0]
    const thirdTrace = persistAmaTraceMock.mock.calls[2]?.[0]

    expect(firstTrace.conversationId).toMatch(
      /^visitor-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    )
    expect(secondTrace.conversationId).toMatch(
      /^visitor-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    )
    expect(thirdTrace.conversationId).toBe('regular-visitor-id')
  })

  it('preserves synth- conversation IDs in non-production and with matching secret in production', async () => {
    const { POST } = await import('@/app/api/chat/route')

    process.env.VERCEL_ENV = 'preview'
    await POST(
      createChatRequest({
        messages: [
          {
            id: 'synth-preview-1',
            role: 'user',
            parts: [{ type: 'text', text: 'TRACE_COMPLETE' }],
          },
        ],
      }),
    )

    process.env.VERCEL_ENV = 'production'
    process.env.AMA_SYNTH_TRACE_SECRET = 'trusted-synth-token'
    await POST(
      createChatRequest(
        {
          messages: [
            {
              id: 'synth-trusted-1',
              role: 'user',
              parts: [{ type: 'text', text: 'TRACE_COMPLETE' }],
            },
          ],
        },
        {
          headers: { 'X-Ama-Synth-Secret': 'trusted-synth-token' },
        },
      ),
    )
    await POST(
      createChatRequest(
        {
          messages: [
            {
              id: 'synth-wrong-secret',
              role: 'user',
              parts: [{ type: 'text', text: 'TRACE_COMPLETE' }],
            },
          ],
        },
        {
          headers: { 'X-Ama-Synth-Secret': 'wrong-token' },
        },
      ),
    )

    await Promise.all(afterCallbacks.map((callback) => callback()))

    expect(persistAmaTraceMock.mock.calls[0]?.[0].conversationId).toBe('synth-preview-1')
    expect(persistAmaTraceMock.mock.calls[1]?.[0].conversationId).toBe('synth-trusted-1')
    expect(persistAmaTraceMock.mock.calls[2]?.[0].conversationId).toMatch(/^visitor-/)
  })
})
