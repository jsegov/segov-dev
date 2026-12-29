import type { wrapLanguageModel } from 'ai'
import { MockLanguageModelV3, convertReadableStreamToArray, simulateReadableStream } from 'ai/test'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  markRetryableEmptyStructuredOutputError,
  withAmaInferenceReliability,
} from '@/lib/ama-model-reliability'

type Model = Parameters<typeof wrapLanguageModel>[0]['model']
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

function withReliability(model: MockLanguageModelV3): Model {
  const wrapped = withAmaInferenceReliability(model)
  if (typeof wrapped === 'string' || wrapped.specificationVersion !== 'v3') {
    throw new Error('Expected a v3 inference model')
  }
  return wrapped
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

describe('AMA inference reliability wrapper', () => {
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
    const wrapped = withReliability(model)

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
    const wrapped = withReliability(model)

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
    const wrapped = withReliability(model)

    const result = await wrapped.doGenerate({ prompt: [] })

    expect(callCount).toBe(2)
    expect(result.content).toEqual([{ type: 'text', text: 'Recovered answer' }])
  })

  it('throws NoOutputGeneratedError after doGenerate empty exhaustion and retries reasoning-only responses', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const exhaustedModel = new MockLanguageModelV3({
      provider: 'inference',
      modelId: 'ama',
      doGenerate: async () => emptyGenerateResult(),
    })
    await expect(withReliability(exhaustedModel).doGenerate({ prompt: [] })).rejects.toMatchObject({
      name: 'AI_NoOutputGeneratedError',
    })
    expect(exhaustedModel.doGenerateCalls).toHaveLength(2)

    let reasoningCalls = 0
    const reasoningOnlyModel = new MockLanguageModelV3({
      provider: 'inference',
      modelId: 'ama',
      doGenerate: async () => {
        reasoningCalls += 1
        if (reasoningCalls === 1) {
          return {
            content: [{ type: 'reasoning', text: 'Internal chain of thought without answer' }],
            finishReason: { unified: 'stop', raw: 'stop' },
            usage,
            warnings: [],
          }
        }
        return textGenerateResult('Visible answer')
      },
    })
    const recovered = await withReliability(reasoningOnlyModel).doGenerate({ prompt: [] })
    expect(reasoningCalls).toBe(2)
    expect(recovered.content).toEqual([{ type: 'text', text: 'Visible answer' }])
  })

  it('does not retry non-stop empty completions in doGenerate or doStream', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const lengthFinish = { unified: 'length' as const, raw: 'max_tokens' }
    const model = new MockLanguageModelV3({
      provider: 'inference',
      modelId: 'ama',
      doGenerate: async () => ({
        ...emptyGenerateResult(),
        finishReason: lengthFinish,
      }),
      doStream: async () =>
        streamResult([
          { type: 'stream-start', warnings: [] },
          { type: 'finish', finishReason: lengthFinish, usage },
        ]),
    })
    const wrapped = withReliability(model)

    await expect(wrapped.doGenerate({ prompt: [] })).rejects.toMatchObject({
      name: 'AI_NoOutputGeneratedError',
    })
    expect(model.doGenerateCalls).toHaveLength(1)

    const streamRes = await wrapped.doStream({ prompt: [] })
    const parts = await convertReadableStreamToArray(streamRes.stream)
    expect(model.doStreamCalls).toHaveLength(1)
    expect(parts).toHaveLength(1)
    expect(parts[0]).toMatchObject({
      type: 'error',
      error: expect.objectContaining({ name: 'AI_NoOutputGeneratedError' }),
    })
  })

  it('passes incomplete streams without a finish chunk through without retrying', async () => {
    const incompleteChunks: StreamPart[] = [
      { type: 'stream-start', warnings: [] },
      { type: 'response-metadata', id: 'incomplete-response' },
    ]
    const model = new MockLanguageModelV3({
      provider: 'inference',
      modelId: 'ama',
      doStream: async () => streamResult(incompleteChunks),
    })

    const result = await withReliability(model).doStream({ prompt: [] })
    const parts = await convertReadableStreamToArray(result.stream)

    expect(model.doStreamCalls).toHaveLength(1)
    expect(parts).toEqual(incompleteChunks)
  })

  it('returns gateway string model ids unchanged', () => {
    expect(withAmaInferenceReliability('openai/gpt-5-mini')).toBe('openai/gpt-5-mini')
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
    const wrapped = withReliability(model)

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
    const wrapped = withReliability(model)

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
    const wrapped = withReliability(model)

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

  it('retries doGenerate when a retryable empty structured output error is thrown and does not retry non-retryable errors', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const retryable = markRetryableEmptyStructuredOutputError(
      new Error('AMA_ERROR:provider_response'),
    )
    const nonRetryable = new Error('AMA_ERROR:provider_response')

    let retryableCalls = 0
    const recoveringModel = new MockLanguageModelV3({
      provider: 'inference',
      modelId: 'ama',
      doGenerate: async () => {
        retryableCalls += 1
        if (retryableCalls === 1) {
          throw retryable
        }
        return textGenerateResult('Recovered answer')
      },
    })
    const wrappedRecovering = withReliability(recoveringModel)

    const recovered = await wrappedRecovering.doGenerate({ prompt: [] })
    expect(retryableCalls).toBe(2)
    expect(recovered.content).toEqual([{ type: 'text', text: 'Recovered answer' }])

    const exhaustedModel = new MockLanguageModelV3({
      provider: 'inference',
      modelId: 'ama',
      doGenerate: async () => {
        throw retryable
      },
    })
    const wrappedExhausted = withReliability(exhaustedModel)
    await expect(wrappedExhausted.doGenerate({ prompt: [] })).rejects.toBe(retryable)
    expect(exhaustedModel.doGenerateCalls).toHaveLength(2)

    const nonRetryableModel = new MockLanguageModelV3({
      provider: 'inference',
      modelId: 'ama',
      doGenerate: async () => {
        throw nonRetryable
      },
    })
    const wrappedNonRetryable = withReliability(nonRetryableModel)
    await expect(wrappedNonRetryable.doGenerate({ prompt: [] })).rejects.toBe(nonRetryable)
    expect(nonRetryableModel.doGenerateCalls).toHaveLength(1)

    for (const nonError of ['not-an-error', null]) {
      const nonErrorModel = new MockLanguageModelV3({
        provider: 'inference',
        modelId: 'ama',
        doGenerate: () => Promise.reject(nonError),
      })
      const wrappedNonError = withReliability(nonErrorModel)
      await expect(wrappedNonError.doGenerate({ prompt: [] })).rejects.toBe(nonError)
      expect(nonErrorModel.doGenerateCalls).toHaveLength(1)
    }
  })

  it('retries doStream on retryable error parts or thrown stream errors before visible text is flushed', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const retryable = markRetryableEmptyStructuredOutputError(
      new Error('AMA_ERROR:provider_response'),
    )
    const nonRetryable = new Error('AMA_ERROR:provider_response')

    let errorPartCalls = 0
    const errorPartModel = new MockLanguageModelV3({
      provider: 'inference',
      modelId: 'ama',
      doStream: async () => {
        errorPartCalls += 1
        if (errorPartCalls === 1) {
          return streamResult([
            { type: 'stream-start', warnings: [] },
            { type: 'response-metadata', id: 'failed-attempt' },
            { type: 'error', error: retryable },
            { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage },
          ])
        }
        return textStreamResult('Recovered from error part')
      },
    })
    const errorPartResult = await withReliability(errorPartModel).doStream({ prompt: [] })
    const errorPartChunks = await convertReadableStreamToArray(errorPartResult.stream)
    expect(errorPartCalls).toBe(2)
    expect(errorPartChunks).toContainEqual({
      type: 'text-delta',
      id: 'text-1',
      delta: 'Recovered from error part',
    })
    expect(errorPartChunks).not.toContainEqual(
      expect.objectContaining({ type: 'response-metadata', id: 'failed-attempt' }),
    )

    let thrownCalls = 0
    const thrownModel = new MockLanguageModelV3({
      provider: 'inference',
      modelId: 'ama',
      doStream: async () => {
        thrownCalls += 1
        if (thrownCalls === 1) {
          return {
            stream: new ReadableStream<StreamPart>({
              start(controller) {
                controller.enqueue({ type: 'stream-start', warnings: [] })
                controller.enqueue({ type: 'text-start', id: 'whitespace-only' })
                controller.enqueue({ type: 'text-delta', id: 'whitespace-only', delta: '   ' })
                controller.error(retryable)
              },
            }),
          }
        }
        return textStreamResult('Recovered from thrown stream error')
      },
    })
    const thrownResult = await withReliability(thrownModel).doStream({ prompt: [] })
    const thrownChunks = await convertReadableStreamToArray(thrownResult.stream)
    expect(thrownCalls).toBe(2)
    expect(thrownChunks).toContainEqual({
      type: 'text-delta',
      id: 'text-1',
      delta: 'Recovered from thrown stream error',
    })
    expect(thrownChunks).not.toContainEqual(
      expect.objectContaining({ type: 'text-start', id: 'whitespace-only' }),
    )

    const afterVisibleTextModel = new MockLanguageModelV3({
      provider: 'inference',
      modelId: 'ama',
      doStream: async () =>
        streamResult([
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: 'text-1' },
          { type: 'text-delta', id: 'text-1', delta: 'Visible' },
          { type: 'error', error: retryable },
        ]),
    })
    const afterVisibleResult = await withReliability(afterVisibleTextModel).doStream({ prompt: [] })
    const afterVisibleChunks = await convertReadableStreamToArray(afterVisibleResult.stream)
    expect(afterVisibleTextModel.doStreamCalls).toHaveLength(1)
    expect(afterVisibleChunks).toContainEqual({ type: 'error', error: retryable })

    const nonRetryableStreamModel = new MockLanguageModelV3({
      provider: 'inference',
      modelId: 'ama',
      doStream: async () =>
        streamResult([
          { type: 'stream-start', warnings: [] },
          { type: 'error', error: nonRetryable },
        ]),
    })
    const nonRetryableResult = await withReliability(nonRetryableStreamModel).doStream({
      prompt: [],
    })
    const nonRetryableChunks = await convertReadableStreamToArray(nonRetryableResult.stream)
    expect(nonRetryableStreamModel.doStreamCalls).toHaveLength(1)
    expect(nonRetryableChunks).toContainEqual({ type: 'error', error: nonRetryable })
  })
})
