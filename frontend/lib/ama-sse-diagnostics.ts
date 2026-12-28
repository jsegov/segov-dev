export const AMA_TRACE_ID_HEADER = 'X-Ama-Trace-Id'

const AMA_SSE_EVENT_TYPES = [
  'start',
  'start-step',
  'text-start',
  'text-delta',
  'text-end',
  'reasoning-start',
  'reasoning-delta',
  'reasoning-end',
  'tool-input-start',
  'tool-input-delta',
  'tool-input-available',
  'tool-input-error',
  'tool-output-available',
  'tool-output-error',
  'finish-step',
  'finish',
  'abort',
  'error',
] as const

const AMA_FINISH_REASONS = new Set([
  'stop',
  'length',
  'content-filter',
  'tool-calls',
  'error',
  'other',
  'unknown',
])

export type AmaSseEventType = (typeof AMA_SSE_EVENT_TYPES)[number]

export interface AmaSseWireCollectorOptions {
  onEvent?: (type: AmaSseEventType) => void
}

export interface AmaSseWireSummary {
  byteLength: number
  eventCount: number
  eventCounts: Record<AmaSseEventType, number>
  unknownEventCount: number
  invalidJsonCount: number
  textDeltaLength: number
  finishReason?: string
  sawDone: boolean
  truncatedFrame: boolean
}

export interface AmaSseWireObservation {
  traceId?: string
  summary: AmaSseWireSummary
}

export type AmaSseTerminalEvent =
  | {
      outcome: 'upstream_closed'
      observation: AmaSseWireObservation
    }
  | {
      outcome: 'upstream_errored'
      error: unknown
      observation: AmaSseWireObservation
    }
  | {
      outcome: 'downstream_canceled'
      reason: unknown
      observation: AmaSseWireObservation
    }

export type AmaSsePhaseEvent =
  | { type: 'connected' }
  | { type: 'step'; stepIndex: number }
  | { type: 'streaming'; stepIndex: number }
  | { type: 'terminal'; outcome: AmaSseTerminalEvent['outcome'] }

export interface AmaSseResponseObserver {
  onPhase?: (event: AmaSsePhaseEvent) => void
  onTerminal?: (event: AmaSseTerminalEvent) => void
}

const EVENT_TYPE_SET = new Set<string>(AMA_SSE_EVENT_TYPES)

function createEventCounts(): Record<AmaSseEventType, number> {
  return Object.fromEntries(AMA_SSE_EVENT_TYPES.map((type) => [type, 0])) as Record<
    AmaSseEventType,
    number
  >
}

function getSafeTraceId(response: Response): string | undefined {
  const traceId = response.headers.get(AMA_TRACE_ID_HEADER)
  return traceId &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(traceId)
    ? traceId
    : undefined
}

function notifySafely(callback: (() => void) | undefined) {
  try {
    callback?.()
  } catch {
    // Diagnostics must never interrupt the chat stream.
  }
}

/**
 * Incrementally summarizes AI SDK SSE frames without retaining event payloads.
 */
export function createAmaSseWireCollector(options?: AmaSseWireCollectorOptions) {
  const encoder = new TextEncoder()
  const eventCounts = createEventCounts()
  let buffer = ''
  let byteLength = 0
  let eventCount = 0
  let unknownEventCount = 0
  let invalidJsonCount = 0
  let textDeltaLength = 0
  let finishReason: string | undefined
  let sawDone = false
  let finishedSummary: AmaSseWireSummary | undefined

  function consumeFrame(frame: string) {
    const data = frame
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''))
      .join('\n')

    if (!data) {
      return
    }

    if (data === '[DONE]') {
      sawDone = true
      return
    }

    let event: unknown
    try {
      event = JSON.parse(data)
    } catch {
      invalidJsonCount += 1
      return
    }

    eventCount += 1
    if (typeof event !== 'object' || event === null) {
      unknownEventCount += 1
      return
    }

    const eventRecord = event as Record<string, unknown>
    const type = eventRecord.type
    if (typeof type !== 'string' || !EVENT_TYPE_SET.has(type)) {
      unknownEventCount += 1
      return
    }

    const eventType = type as AmaSseEventType
    eventCounts[eventType] += 1
    if (eventType === 'text-delta' && typeof eventRecord.delta === 'string') {
      textDeltaLength += eventRecord.delta.length
    }
    if (eventType === 'finish' && typeof eventRecord.finishReason === 'string') {
      finishReason = AMA_FINISH_REASONS.has(eventRecord.finishReason)
        ? eventRecord.finishReason
        : 'unknown'
    }
    notifySafely(() => options?.onEvent?.(eventType))
  }

  function drainFrames() {
    while (true) {
      const separator = buffer.match(/\r?\n\r?\n/)
      if (!separator || separator.index === undefined) {
        return
      }

      const frame = buffer.slice(0, separator.index)
      buffer = buffer.slice(separator.index + separator[0].length)
      consumeFrame(frame)
    }
  }

  function summarize(truncatedFrame: boolean): AmaSseWireSummary {
    return {
      byteLength,
      eventCount,
      eventCounts: { ...eventCounts },
      unknownEventCount,
      invalidJsonCount,
      textDeltaLength,
      ...(finishReason ? { finishReason } : {}),
      sawDone,
      truncatedFrame,
    }
  }

  return {
    push(chunk: string, chunkByteLength = encoder.encode(chunk).byteLength) {
      if (finishedSummary) {
        return
      }

      byteLength += chunkByteLength
      buffer += chunk
      drainFrames()
    },
    finish(): AmaSseWireSummary {
      if (!finishedSummary) {
        finishedSummary = summarize(buffer.trim().length > 0)
        buffer = ''
      }

      return finishedSummary
    },
  }
}

/**
 * Observes the browser's exact response body while forwarding every byte with
 * the original stream's backpressure and error behavior.
 */
export function observeAmaSseResponse(
  response: Response,
  observer: AmaSseResponseObserver,
): Response {
  if (!response.ok || !response.body) {
    return response
  }

  notifySafely(() => observer.onPhase?.({ type: 'connected' }))

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let stepIndex = 0
  let sawTextStart = false
  const collector = createAmaSseWireCollector({
    onEvent(type) {
      if (type === 'start-step') {
        stepIndex += 1
        if (!sawTextStart) {
          notifySafely(() => observer.onPhase?.({ type: 'step', stepIndex }))
        }
        return
      }

      if ((type === 'text-start' || type === 'text-delta') && !sawTextStart) {
        sawTextStart = true
        notifySafely(() => observer.onPhase?.({ type: 'streaming', stepIndex }))
      }
    },
  })
  const traceId = getSafeTraceId(response)
  let diagnosticsActive = true
  let terminalOutcome: AmaSseTerminalEvent['outcome'] | undefined
  let finishedObservation: AmaSseWireObservation | undefined

  function collectChunk(chunk: Uint8Array) {
    if (!diagnosticsActive) {
      return
    }

    try {
      collector.push(decoder.decode(chunk, { stream: true }), chunk.byteLength)
    } catch {
      diagnosticsActive = false
    }
  }

  function finishObservation(): AmaSseWireObservation {
    if (finishedObservation) {
      return finishedObservation
    }

    let summary: AmaSseWireSummary
    try {
      if (diagnosticsActive) {
        collector.push(decoder.decode(), 0)
      }
      summary = collector.finish()
    } catch {
      diagnosticsActive = false
      summary = createAmaSseWireCollector().finish()
    }

    finishedObservation = { ...(traceId ? { traceId } : {}), summary }
    return finishedObservation
  }

  function claimTerminal(event: AmaSseTerminalEvent): boolean {
    if (terminalOutcome) {
      return false
    }

    terminalOutcome = event.outcome
    notifySafely(() => observer.onPhase?.({ type: 'terminal', outcome: event.outcome }))
    notifySafely(() => observer.onTerminal?.(event))
    return true
  }

  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        let result: ReadableStreamReadResult<Uint8Array>
        try {
          result = await reader.read()
        } catch (error) {
          if (terminalOutcome) {
            return
          }

          claimTerminal({
            outcome: 'upstream_errored',
            error,
            observation: finishObservation(),
          })
          controller.error(error)
          return
        }

        if (terminalOutcome) {
          return
        }

        if (result.done) {
          claimTerminal({
            outcome: 'upstream_closed',
            observation: finishObservation(),
          })
          controller.close()
          return
        }

        collectChunk(result.value)
        controller.enqueue(result.value)
      },
      async cancel(reason) {
        claimTerminal({
          outcome: 'downstream_canceled',
          reason,
          observation: finishObservation(),
        })
        await reader.cancel(reason)
      },
    },
    { highWaterMark: 0 },
  )

  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  })
}
