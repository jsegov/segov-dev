import {
  NoOutputGeneratedError,
  wrapLanguageModel,
  type LanguageModel,
  type LanguageModelMiddleware,
} from 'ai'

type WrappableLanguageModel = Parameters<typeof wrapLanguageModel>[0]['model']
type AmaGenerateContent = Awaited<
  ReturnType<WrappableLanguageModel['doGenerate']>
>['content'][number]
type AmaStreamPart =
  Awaited<ReturnType<WrappableLanguageModel['doStream']>>['stream'] extends ReadableStream<
    infer Part
  >
    ? Part
    : never
type AmaFinishPart = Extract<AmaStreamPart, { type: 'finish' }>

const DEFAULT_EMPTY_COMPLETION_RETRIES = 1
const EMPTY_COMPLETION_ERROR_MESSAGE =
  'The inference model returned an empty completion after a semantic retry.'
const RETRYABLE_EMPTY_STRUCTURED_OUTPUT_SYMBOL = Symbol.for(
  'segov.ama.retryableEmptyStructuredOutput',
)

interface RetryableEmptyStructuredOutputError extends Error {
  [RETRYABLE_EMPTY_STRUCTURED_OUTPUT_SYMBOL]?: true
}

export function markRetryableEmptyStructuredOutputError<T extends Error>(error: T): T {
  ;(error as RetryableEmptyStructuredOutputError)[RETRYABLE_EMPTY_STRUCTURED_OUTPUT_SYMBOL] = true
  return error
}

export function isRetryableEmptyStructuredOutputError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as RetryableEmptyStructuredOutputError)[RETRYABLE_EMPTY_STRUCTURED_OUTPUT_SYMBOL] ===
      true
  )
}

function hasGeneratedContent(part: AmaGenerateContent): boolean {
  if (part.type === 'reasoning') {
    return false
  }

  return part.type !== 'text' || part.text.trim().length > 0
}

function hasStreamedContent(part: AmaStreamPart): boolean {
  if (part.type === 'text-delta') {
    return part.delta.trim().length > 0
  }

  return (
    part.type === 'tool-call' ||
    part.type === 'tool-result' ||
    part.type === 'tool-approval-request' ||
    part.type === 'file' ||
    part.type === 'source'
  )
}

function logEmptyCompletion(options: {
  model: WrappableLanguageModel
  attempt: number
  exhausted: boolean
  finishReason: string | undefined
  outputTokens: number | undefined
}) {
  console.warn(
    JSON.stringify({
      event: options.exhausted
        ? 'ama_empty_completion_retry_exhausted'
        : 'ama_empty_completion_retry',
      provider: options.model.provider,
      model: options.model.modelId,
      attempt: options.attempt,
      finishReason: options.finishReason,
      outputTokens: options.outputTokens,
    }),
  )
}

/**
 * Retries a provider response that successfully stops without producing user-
 * visible text or a tool call. Transport retries do not cover this case because
 * the provider returned HTTP 200 and a valid finish chunk.
 */
export function createAmaEmptyCompletionRetryMiddleware(
  maxRetries = DEFAULT_EMPTY_COMPLETION_RETRIES,
): LanguageModelMiddleware {
  return {
    specificationVersion: 'v3',
    wrapGenerate: async ({ doGenerate, model }) => {
      for (let attempt = 0; ; attempt += 1) {
        let result: Awaited<ReturnType<typeof doGenerate>>
        try {
          result = await doGenerate()
        } catch (error) {
          if (!isRetryableEmptyStructuredOutputError(error)) {
            throw error
          }

          if (attempt >= maxRetries) {
            logEmptyCompletion({
              model,
              attempt: attempt + 1,
              exhausted: true,
              finishReason: 'stop',
              outputTokens: undefined,
            })
            throw error
          }

          logEmptyCompletion({
            model,
            attempt: attempt + 1,
            exhausted: false,
            finishReason: 'stop',
            outputTokens: undefined,
          })
          continue
        }

        if (result.content.some(hasGeneratedContent)) {
          return result
        }

        const canRetry = result.finishReason.unified === 'stop' && attempt < maxRetries
        if (!canRetry) {
          logEmptyCompletion({
            model,
            attempt: attempt + 1,
            exhausted: true,
            finishReason: result.finishReason.raw,
            outputTokens: result.usage.outputTokens.total,
          })
          throw new NoOutputGeneratedError({ message: EMPTY_COMPLETION_ERROR_MESSAGE })
        }

        logEmptyCompletion({
          model,
          attempt: attempt + 1,
          exhausted: false,
          finishReason: result.finishReason.raw,
          outputTokens: result.usage.outputTokens.total,
        })
      }
    },
    wrapStream: async ({ doStream, model }) => {
      const initialResult = await doStream()
      let activeReader: ReadableStreamDefaultReader<AmaStreamPart> | undefined
      let cancelled = false
      let cancelReason: unknown

      async function nextRetryStream() {
        const nextResult = await doStream()
        if (cancelled) {
          const retryReader = nextResult.stream.getReader()
          try {
            await retryReader.cancel(cancelReason).catch(() => undefined)
          } finally {
            retryReader.releaseLock()
          }
          return undefined
        }
        return nextResult
      }

      return {
        ...initialResult,
        stream: new ReadableStream<AmaStreamPart>({
          async start(controller) {
            let result = initialResult

            try {
              for (let attempt = 0; !cancelled; attempt += 1) {
                const bufferedParts: AmaStreamPart[] = []
                let hasContent = false
                let hasError = false
                let retryableError: unknown
                let finishPart: AmaFinishPart | undefined
                const reader = result.stream.getReader()
                activeReader = reader

                try {
                  while (!cancelled) {
                    const { done, value } = await reader.read()
                    if (done || cancelled) {
                      break
                    }

                    if (value.type === 'finish') {
                      finishPart = value
                    }

                    if (value.type === 'error') {
                      if (!hasContent && isRetryableEmptyStructuredOutputError(value.error)) {
                        if (attempt < maxRetries) {
                          retryableError = value.error
                          await reader.cancel().catch(() => undefined)
                          break
                        }
                        logEmptyCompletion({
                          model,
                          attempt: attempt + 1,
                          exhausted: true,
                          finishReason: 'stop',
                          outputTokens: undefined,
                        })
                      }
                      hasError = true
                    }

                    if (!hasContent) {
                      bufferedParts.push(value)
                      hasContent = hasStreamedContent(value) || hasError

                      if (hasContent) {
                        for (const bufferedPart of bufferedParts) {
                          if (cancelled) {
                            return
                          }
                          controller.enqueue(bufferedPart)
                        }
                      }
                      continue
                    }

                    if (cancelled) {
                      return
                    }
                    controller.enqueue(value)
                  }
                } catch (error) {
                  if (!cancelled && !hasContent && isRetryableEmptyStructuredOutputError(error)) {
                    if (attempt < maxRetries) {
                      retryableError = error
                    } else {
                      logEmptyCompletion({
                        model,
                        attempt: attempt + 1,
                        exhausted: true,
                        finishReason: 'stop',
                        outputTokens: undefined,
                      })
                      throw error
                    }
                  } else {
                    throw error
                  }
                } finally {
                  if (activeReader === reader) {
                    activeReader = undefined
                    reader.releaseLock()
                  }
                }

                if (cancelled) {
                  return
                }

                if (retryableError !== undefined) {
                  logEmptyCompletion({
                    model,
                    attempt: attempt + 1,
                    exhausted: false,
                    finishReason: 'stop',
                    outputTokens: undefined,
                  })
                  const nextResult = await nextRetryStream()
                  if (!nextResult) {
                    return
                  }
                  result = nextResult
                  continue
                }

                if (hasContent) {
                  controller.close()
                  return
                }

                // Preserve incomplete streams so the AI SDK can classify them
                // separately from the successful-but-empty response handled here.
                if (!finishPart) {
                  for (const bufferedPart of bufferedParts) {
                    if (cancelled) {
                      return
                    }
                    controller.enqueue(bufferedPart)
                  }
                  if (!cancelled) {
                    controller.close()
                  }
                  return
                }

                const canRetry = finishPart.finishReason.unified === 'stop' && attempt < maxRetries
                if (!canRetry) {
                  logEmptyCompletion({
                    model,
                    attempt: attempt + 1,
                    exhausted: true,
                    finishReason: finishPart.finishReason.raw,
                    outputTokens: finishPart.usage.outputTokens.total,
                  })
                  if (!cancelled) {
                    controller.enqueue({
                      type: 'error',
                      error: new NoOutputGeneratedError({
                        message: EMPTY_COMPLETION_ERROR_MESSAGE,
                      }),
                    })
                    controller.close()
                  }
                  return
                }

                logEmptyCompletion({
                  model,
                  attempt: attempt + 1,
                  exhausted: false,
                  finishReason: finishPart.finishReason.raw,
                  outputTokens: finishPart.usage.outputTokens.total,
                })
                const nextResult = await nextRetryStream()
                if (!nextResult) {
                  return
                }
                result = nextResult
              }
            } catch (error) {
              if (!cancelled) {
                controller.error(error)
              }
            }
          },
          cancel(reason) {
            cancelled = true
            cancelReason = reason
            const reader = activeReader
            activeReader = undefined
            if (!reader) {
              return undefined
            }
            return reader.cancel(reason).finally(() => {
              reader.releaseLock()
            })
          },
        }),
      }
    },
  }
}

export function withAmaInferenceReliability(model: LanguageModel): LanguageModel {
  if (typeof model === 'string' || model.specificationVersion !== 'v3') {
    return model
  }

  return wrapLanguageModel({
    model,
    middleware: createAmaEmptyCompletionRetryMiddleware(),
  })
}
