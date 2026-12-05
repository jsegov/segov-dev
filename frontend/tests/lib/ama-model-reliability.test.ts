import { wrapLanguageModel } from 'ai'
import { MockLanguageModelV3, convertReadableStreamToArray, simulateReadableStream } from 'ai/test'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAmaEmptyCompletionRetryMiddleware } from '@/lib/ama-model-reliability'

type StreamResult = Awaited<ReturnType<MockLanguageModelV3['doStream']>>
type StreamPart = StreamResult['stream'] extends ReadableStream<infer Part> ? Part : never
type GenerateResult = Awaited<ReturnType<MockLanguageModelV3['doGenerate']>>

const usage = {
  inputTokens: {
    total: 10,
    noCache: 10,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: {
    total: 1,
    text: 1,
    reasoning: 0,
  },
}

function streamResult(chunks: StreamPart[]): StreamResult {
  return {
    stream: simulateReadableStream({ chunks, chunkDelayInMs: null }),
  }
}

function emptyStreamResult(): StreamResult {
  return streamResult([
    { type: 'stream-start', warnings: [] },
    { type: 'response-metadata', id: 'empty-response' },
    {
      type: 'finish',
      finishReason: { unified: 'stop', raw: 'stop' },
      usage,
    },
  ])
}

function textStreamResult(text: string): StreamResult {
  return streamResult([
    { type: 'stream-start', warnings: [] },
    { type: 'response-metadata', id: 'text-response' },
    { type: 'text-start', id: 'text-1' },
    { type: 'text-delta', id: 'text-1', delta: text },
    { type: 'text-end', id: 'text-1' },
    {
      type: 'finish',
      finishReason: { unified: 'stop', raw: 'stop' },
      usage,
    },
  ])
}

function emptyGenerateResult(): GenerateResult {
  return {
    content: [],
    finishReason: { unified: 'stop', raw: 'stop' },
    usage,
    warnings: [],
  }
}

function textGenerateResult(text: string): GenerateResult {
  return {
    content: [{ type: 'text', text }],
    finishReason: { unified: 'stop', raw: 'stop' },
    usage,
    warnings: [],
  }
}

describe('AMA empty completion retry middleware', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('retries an empty successful stream before exposing provider chunks', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    let callCount = 0
    const model = new MockLanguageModelV3({
      provider: 'inference',
      modelId: 'ama',
      doStream: async () => {
        callCount += 1
        return callCount === 1 ? emptyStreamResult() : textStreamResult('Recovered answer')
      },
    })
    const wrapped = wrapLanguageModel({
      model,
      middleware: createAmaEmptyCompletionRetryMiddleware(),
    })

    const result = await wrapped.doStream({ prompt: [] })
    const parts = await convertReadableStreamToArray(result.stream)

    expect(callCount).toBe(2)
    expect(parts).toContainEqual({ type: 'text-delta', id: 'text-1', delta: 'Recovered answer' })
    expect(parts).not.toContainEqual(
      expect.objectContaining({ type: 'response-metadata', id: 'empty-response' }),
    )
  })

  it('emits an error instead of completing with a blank turn after retry exhaustion', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const model = new MockLanguageModelV3({
      provider: 'inference',
      modelId: 'ama',
      doStream: async () => emptyStreamResult(),
    })
    const wrapped = wrapLanguageModel({
      model,
      middleware: createAmaEmptyCompletionRetryMiddleware(),
    })

    const result = await wrapped.doStream({ prompt: [] })
    const parts = await convertReadableStreamToArray(result.stream)

    expect(model.doStreamCalls).toHaveLength(2)
    expect(parts).toHaveLength(1)
    expect(parts[0]).toMatchObject({
      type: 'error',
      error: expect.objectContaining({ name: 'AI_NoOutputGeneratedError' }),
    })
  })

  it('also retries non-streaming agent generations used by evals', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    let callCount = 0
    const model = new MockLanguageModelV3({
      provider: 'inference',
      modelId: 'ama',
      doGenerate: async () => {
        callCount += 1
        return callCount === 1 ? emptyGenerateResult() : textGenerateResult('Recovered answer')
      },
    })
    const wrapped = wrapLanguageModel({
      model,
      middleware: createAmaEmptyCompletionRetryMiddleware(),
    })

    const result = await wrapped.doGenerate({ prompt: [] })

    expect(callCount).toBe(2)
    expect(result.content).toEqual([{ type: 'text', text: 'Recovered answer' }])
  })

  it('propagates mid-stream cancellation cleanly without double-closing or retrying', async () => {
    const upstreamCancel = vi.fn()
    let upstreamController: ReadableStreamDefaultController<StreamPart> | undefined
    const model = new MockLanguageModelV3({
      provider: 'inference',
      modelId: 'ama',
      doStream: async () => ({
        stream: new ReadableStream<StreamPart>({
          start(controller) {
            upstreamController = controller
            controller.enqueue({ type: 'stream-start', warnings: [] })
            controller.enqueue({ type: 'text-start', id: 'text-1' })
            controller.enqueue({ type: 'text-delta', id: 'text-1', delta: 'Partial' })
          },
          cancel(reason) {
            upstreamCancel(reason)
          },
        }),
      }),
    })
    const wrapped = wrapLanguageModel({
      model,
      middleware: createAmaEmptyCompletionRetryMiddleware(),
    })

    const result = await wrapped.doStream({ prompt: [] })
    const reader = result.stream.getReader()
    const first = await reader.read()
    expect(first.done).toBe(false)

    await reader.cancel('client-aborted')
    expect(upstreamController).toBeDefined()
    expect(upstreamCancel).toHaveBeenCalledExactlyOnceWith('client-aborted')
    expect(model.doStreamCalls).toHaveLength(1)
  })

  it('cancels the newly resolved retry stream when cancelled while retry doStream is in flight', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const retryStreamCancel = vi.fn()
    let resolveRetryStream: ((result: StreamResult) => void) | undefined
    let callCount = 0

    const model = new MockLanguageModelV3({
      provider: 'inference',
      modelId: 'ama',
      doStream: async () => {
        callCount += 1
        if (callCount === 1) {
          return emptyStreamResult()
        }

        return new Promise<StreamResult>((resolve) => {
          resolveRetryStream = resolve
        })
      },
    })
    const wrapped = wrapLanguageModel({
      model,
      middleware: createAmaEmptyCompletionRetryMiddleware(),
    })

    const result = await wrapped.doStream({ prompt: [] })
    await vi.waitFor(() => {
      expect(resolveRetryStream).toBeDefined()
    })

    const reader = result.stream.getReader()
    await reader.cancel('aborted-during-retry')

    resolveRetryStream!({
      stream: new ReadableStream<StreamPart>({
        start(controller) {
          controller.enqueue({ type: 'stream-start', warnings: [] })
          controller.enqueue({ type: 'text-delta', id: 'text-1', delta: 'Late retry' })
        },
        cancel(reason) {
          retryStreamCancel(reason)
        },
      }),
    })

    await vi.waitFor(() => {
      expect(retryStreamCancel).toHaveBeenCalledExactlyOnceWith('aborted-during-retry')
    })
  })

  it('does not throw when an in-flight retry rejects after cancellation', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    let rejectRetryStream: ((error: Error) => void) | undefined
    let callCount = 0

    const model = new MockLanguageModelV3({
      provider: 'inference',
      modelId: 'ama',
      doStream: async () => {
        callCount += 1
        if (callCount === 1) {
          return emptyStreamResult()
        }

        return new Promise<StreamResult>((_, reject) => {
          rejectRetryStream = reject
        })
      },
    })
    const wrapped = wrapLanguageModel({
      model,
      middleware: createAmaEmptyCompletionRetryMiddleware(),
    })

    const result = await wrapped.doStream({ prompt: [] })
    await vi.waitFor(() => {
      expect(rejectRetryStream).toBeDefined()
    })

    const reader = result.stream.getReader()
    await reader.cancel('aborted-before-reject')
    rejectRetryStream!(new Error('upstream aborted'))

    await Promise.resolve()
    await Promise.resolve()
    expect(callCount).toBe(2)
  })
})
