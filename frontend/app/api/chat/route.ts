import { consumeStream, createAgentUIStreamResponse, type UIMessage } from 'ai'
import { randomUUID } from 'node:crypto'
import { after } from 'next/server'
import { createAmaAgent, getAmaCallSettings } from '@/lib/ama-agent'
import { getAmaModelConfig } from '@/lib/ama-model-config'
import { AMA_TRACE_ID_HEADER, createAmaSseWireCollector } from '@/lib/ama-sse-diagnostics'
import {
  AMA_ERROR_KIND_HEADER,
  createAmaErrorTokenForKind,
  createAmaPublicErrorToken,
  getAmaStreamErrorDetails,
  summarizeAmaUiMessage,
  type AmaStreamErrorKind,
} from '@/lib/ama-stream-diagnostics'
import { createAmaTraceCollector, persistAmaTrace, type AmaRequestTrigger } from '@/lib/ama-traces'
import { prepareAmaGeneration } from '@/lib/ama-request-budget'
import {
  createCrossOriginErrorResponse,
  createUnsupportedMediaTypeResponse,
  hasJsonContentType,
  isSameOriginRequest,
  MAX_CHAT_BODY_BYTES,
  MAX_CHAT_MESSAGE_ID_CHARS,
  MAX_CHAT_MESSAGES,
  MAX_CHAT_TEXT_PART_CHARS,
  MAX_CHAT_TOTAL_USER_TEXT_CHARS,
  readJsonBodyWithLimit,
  sanitizeAmaConversationId,
} from '@/lib/ama-request-guard'
import { createAmaPublicStreamResponse } from '@/lib/ama-public-stream'

export const runtime = 'nodejs'
export const maxDuration = 300

function createErrorResponse(kind: AmaStreamErrorKind, status: number): Response {
  return new Response(createAmaErrorTokenForKind(kind), {
    status,
    headers: {
      [AMA_ERROR_KIND_HEADER]: kind,
      'Cache-Control': 'no-store',
      'Content-Type': 'text/plain; charset=utf-8',
    },
  })
}

function getHttpStatusForError(kind: AmaStreamErrorKind): number {
  switch (kind) {
    case 'invalid_request':
      return 400
    case 'rate_limit':
      return 429
    case 'timeout':
      return 504
    case 'provider_unavailable':
      return 503
    case 'network':
    case 'provider_response':
    case 'empty_response':
    case 'ui_stream_protocol':
      return 502
    default:
      return 500
  }
}

function getRequestTrigger(value: unknown): AmaRequestTrigger | null {
  if (value === undefined) {
    return 'submit-message'
  }

  return value === 'submit-message' || value === 'regenerate-message' ? value : null
}

function getFirstUserMessageId(messages: unknown[]): string | null {
  for (const message of messages) {
    if (
      message !== null &&
      typeof message === 'object' &&
      (message as { role?: unknown }).role === 'user'
    ) {
      const id = (message as { id?: unknown }).id
      if (typeof id === 'string' && id.trim()) {
        return id
      }
    }
  }

  return null
}

/** The public AMA accepts conversation text, never client-supplied tools or files. */
function parsePublicMessages(value: unknown): UIMessage[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_CHAT_MESSAGES) {
    return null
  }
  const messages: UIMessage[] = []
  let totalUserTextChars = 0
  for (const raw of value) {
    if (
      raw === null ||
      typeof raw !== 'object' ||
      Array.isArray(raw) ||
      typeof raw.id !== 'string' ||
      !raw.id.trim() ||
      raw.id.length > MAX_CHAT_MESSAGE_ID_CHARS ||
      (raw.role !== 'user' && raw.role !== 'assistant') ||
      !Array.isArray(raw.parts)
    ) {
      return null
    }
    const parts: UIMessage['parts'] = []
    for (const part of raw.parts) {
      if (part === null || typeof part !== 'object' || Array.isArray(part)) {
        return null
      }
      // The SDK retains these public lifecycle markers on previous assistant turns.
      if (raw.role === 'assistant' && part.type === 'step-start') {
        continue
      }
      if (part.type !== 'text' || typeof part.text !== 'string') {
        return null
      }
      if (part.text.length > MAX_CHAT_TEXT_PART_CHARS) {
        return null
      }
      if (raw.role === 'user') {
        totalUserTextChars += part.text.length
        if (totalUserTextChars > MAX_CHAT_TOTAL_USER_TEXT_CHARS) {
          return null
        }
      }
      parts.push({ type: 'text', text: part.text })
    }
    if (!parts.some((part) => part.type === 'text' && part.text.trim())) {
      if (raw.role === 'user') {
        return null
      }
      // An aborted response can leave an empty assistant message in live UI state.
      continue
    }
    messages.push({ id: raw.id, role: raw.role, parts })
  }
  return messages.at(-1)?.role === 'user' ? messages : null
}

export async function POST(req: Request) {
  if (!isSameOriginRequest(req)) {
    return createCrossOriginErrorResponse({ includeErrorKind: true })
  }

  if (!hasJsonContentType(req)) {
    return createUnsupportedMediaTypeResponse()
  }

  const requestStartedAt = Date.now()
  const parsedBody = await readJsonBodyWithLimit(req, MAX_CHAT_BODY_BYTES)
  if (!parsedBody.ok) {
    return createErrorResponse(
      'invalid_request',
      parsedBody.reason === 'payload_too_large' ? 413 : 400,
    )
  }
  const body = parsedBody.body

  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return createErrorResponse('invalid_request', 400)
  }
  const requestBody = body as { id?: unknown; messages?: unknown; trigger?: unknown }
  const messages = parsePublicMessages(requestBody.messages)
  if (!messages) {
    return createErrorResponse('invalid_request', 400)
  }

  const requestTrigger = getRequestTrigger(requestBody.trigger)
  if (!requestTrigger) {
    return createErrorResponse('invalid_request', 400)
  }

  const traceId = randomUUID()
  let traceCollector: ReturnType<typeof createAmaTraceCollector> | undefined

  try {
    const modelConfig = getAmaModelConfig()
    const rawConversationId =
      getFirstUserMessageId(messages) ??
      (typeof requestBody.id === 'string' &&
      requestBody.id.trim() &&
      requestBody.id.length <= MAX_CHAT_MESSAGE_ID_CHARS
        ? requestBody.id
        : traceId)
    const activeTraceCollector = createAmaTraceCollector({
      traceId,
      conversationId: sanitizeAmaConversationId(rawConversationId, req),
      requestTrigger,
      deploymentEnvironment: process.env.VERCEL_ENV ?? 'development',
      model: modelConfig.model,
      callSettings: getAmaCallSettings(modelConfig),
    })
    traceCollector = activeTraceCollector

    const agentTimeoutMs = await prepareAmaGeneration({
      inference: Boolean(modelConfig.inference),
      requestStartedAt,
      signal: req.signal,
      onReadiness: (readiness) =>
        console.info(
          JSON.stringify({
            event: 'ama_inference_readiness',
            traceId,
            readiness,
          }),
        ),
    })

    const agent = createAmaAgent({
      modelConfig,
      prepareCall: activeTraceCollector.prepareCall,
      onFinish: activeTraceCollector.onFinish,
    })
    const streamOptions = {
      agent,
      uiMessages: messages,
      abortSignal: req.signal,
      timeout: { totalMs: agentTimeoutMs },
      sendReasoning: false,
      sendSources: false,
      onFinish: ({
        responseMessage,
        finishReason,
        isAborted,
        isContinuation,
      }: {
        responseMessage: Parameters<typeof summarizeAmaUiMessage>[0]
        finishReason?: string
        isAborted: boolean
        isContinuation: boolean
      }) => {
        console.info(
          JSON.stringify({
            event: 'ama_ui_stream_finish',
            traceId,
            finishReason,
            isAborted,
            isContinuation,
            responseMessage: summarizeAmaUiMessage(responseMessage),
          }),
        )
      },
      onError: (error: unknown) => {
        const errorDetails = getAmaStreamErrorDetails(error, 'server_stream')
        console.error(
          JSON.stringify({
            event: 'ama_ui_stream_error',
            traceId,
            ...errorDetails,
          }),
        )
        return createAmaPublicErrorToken(error, 'server_stream')
      },
      consumeSseStream: async ({ stream }: { stream: ReadableStream<string> }) => {
        const collector = createAmaSseWireCollector()
        let outcome: 'complete' | 'error' = 'complete'
        try {
          await consumeStream({
            stream: stream.pipeThrough(
              new TransformStream<string, string>({
                transform(chunk, controller) {
                  collector.push(chunk)
                  controller.enqueue(chunk)
                },
              }),
            ),
            onError: (error) => {
              outcome = 'error'
              console.error(
                JSON.stringify({
                  event: 'ama_sse_consumer_error',
                  traceId,
                  ...getAmaStreamErrorDetails(error, 'server_stream'),
                }),
              )
            },
          })
        } finally {
          console.info(
            JSON.stringify({
              event: 'ama_sse_wire_finish',
              streamBoundary: 'internal',
              traceId,
              outcome,
              summary: collector.finish(),
            }),
          )
          activeTraceCollector.settleWithoutTrace()
        }
      },
    }
    const response = await createAgentUIStreamResponse(streamOptions)
    response.headers.set(AMA_TRACE_ID_HEADER, traceId)

    after(async () => {
      const trace = await activeTraceCollector.payload
      if (trace) {
        await persistAmaTrace(trace)
      }
    })

    return createAmaPublicStreamResponse(response)
  } catch (error) {
    traceCollector?.settleWithoutTrace()
    const errorDetails = getAmaStreamErrorDetails(error, 'request')
    console.error(
      JSON.stringify({
        event: 'ama_chat_route_error',
        traceId,
        ...errorDetails,
      }),
    )
    return createErrorResponse(
      errorDetails.errorKind,
      getHttpStatusForError(errorDetails.errorKind),
    )
  }
}
