import { neon, type NeonQueryFunction } from '@neondatabase/serverless'
import { randomUUID } from 'node:crypto'
import type { LanguageModelUsage, ModelMessage, ProviderMetadata } from 'ai'
import {
  AMA_PROMPT_MANIFEST,
  AMA_SYSTEM_PROMPT_VERSION,
  createAmaPromptManifest,
  getAmaSystemPromptVersion,
  type AmaAgentCallSettings,
  type AmaAgentSettings,
  type AMA_TOOL_DECLARATIONS,
} from '@/lib/ama-agent'
import { AMA_INFERENCE_PROVIDER_NAME } from '@/lib/ama-model-config'

export type AmaRequestTrigger = 'submit-message' | 'regenerate-message'

interface AmaPromptManifest {
  instructions: string
  tools: typeof AMA_TOOL_DECLARATIONS
  callSettings: AmaAgentCallSettings
  toolAvailabilityPolicy?: string
}

export interface AmaTracePayload {
  readonly id: string
  readonly conversationId: string
  readonly turn: number
  readonly requestTrigger: AmaRequestTrigger
  readonly deploymentEnvironment: string
  readonly systemPromptVersion: string
  readonly promptManifest: AmaPromptManifest
  readonly model: string
  readonly responseModel: string
  readonly provider: string | null
  readonly inputMessages: readonly ModelMessage[]
  readonly responseMessages: readonly ModelMessage[]
  readonly totalUsage: LanguageModelUsage
  readonly finishReason: string
}

interface CreateAmaTraceCollectorOptions {
  traceId?: string
  conversationId: string
  requestTrigger: AmaRequestTrigger
  deploymentEnvironment: string
  model: string
  callSettings?: AmaAgentCallSettings
}

export interface AmaTraceCollector {
  readonly traceId: string
  readonly payload: Promise<AmaTracePayload | null>
  readonly prepareCall: NonNullable<AmaAgentSettings['prepareCall']>
  readonly onFinish: NonNullable<AmaAgentSettings['onFinish']>
  settleWithoutTrace: () => void
}

interface TraceWriteFailureLog {
  event: 'ama_trace_write_failed'
  traceId: string
  attemptCount: number
  errorName: string
  errorCode: string | null
  environment: string
}

interface TraceWriteSuccessLog {
  event: 'ama_trace_write_succeeded'
  traceId: string
  attempt: number
  durationMs: number
  provider: string | null
  deploymentEnvironment: string
  finishReason: string
}

type TraceSkipReason = 'disabled' | 'missing_database_url'

interface TraceWriteSkippedLog {
  event: 'ama_trace_skipped'
  traceId: string
  reason: TraceSkipReason
  deploymentEnvironment: string
}

type AmaTraceWriter = (trace: AmaTracePayload, signal: AbortSignal) => Promise<void>

export interface PersistAmaTraceOptions {
  databaseUrl?: string
  enabled?: boolean
  writer?: AmaTraceWriter
  sleep?: (milliseconds: number) => Promise<void>
  random?: () => number
  now?: () => number
  logFailure?: (event: TraceWriteFailureLog) => void
  logSuccess?: (event: TraceWriteSuccessLog) => void
  logSkipped?: (event: TraceWriteSkippedLog) => void
  maxAttempts?: number
  timeoutMs?: number
}

class AmaTraceConfigurationError extends Error {
  readonly code = 'AMA_TRACE_DATABASE_URL_MISSING'

  constructor() {
    super('DATABASE_URL is required when AMA trace logging is enabled.')
    this.name = 'AmaTraceConfigurationError'
  }
}

class AmaTraceTimeoutError extends Error {
  readonly code = 'ETIMEDOUT'

  constructor() {
    super('AMA trace write timed out.')
    this.name = 'AmaTraceTimeoutError'
  }
}

function deepFreeze(value: unknown): void {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) {
    return
  }

  Object.freeze(value)
  for (const child of Object.values(value)) {
    deepFreeze(child)
  }
}

function cloneImmutable<T>(value: T): T {
  const serialized = JSON.stringify(value)
  if (serialized === undefined) {
    throw new TypeError('AMA trace value is not JSON serializable.')
  }

  const clone = JSON.parse(serialized) as T
  deepFreeze(clone)
  return clone
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function getNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function getModelProviderName(
  options: Parameters<AmaTraceCollector['prepareCall']>[0],
): string | null {
  const model = 'model' in options ? options.model : undefined
  if (!isRecord(model)) {
    return null
  }

  const provider = getNonEmptyString(model.provider)
  if (!provider) {
    return null
  }

  const normalized = getNonEmptyString(provider.split('.')[0])
  return normalized && normalized !== 'gateway' ? normalized : null
}

function getTraceProvider(
  providerMetadata: ProviderMetadata | undefined,
  fallbackModelProvider: string | null = null,
): string | null {
  const gatewayMetadata = providerMetadata?.gateway
  if (isRecord(gatewayMetadata)) {
    const routing = isRecord(gatewayMetadata.routing) ? gatewayMetadata.routing : undefined
    return (
      getNonEmptyString(routing?.finalProvider) ??
      getNonEmptyString(routing?.resolvedProvider) ??
      getNonEmptyString(gatewayMetadata.provider)
    )
  }

  if (isRecord(providerMetadata?.[AMA_INFERENCE_PROVIDER_NAME])) {
    return AMA_INFERENCE_PROVIDER_NAME
  }

  return fallbackModelProvider
}

function getModelMessages(
  options: Parameters<AmaTraceCollector['prepareCall']>[0],
): ModelMessage[] | null {
  if ('messages' in options && Array.isArray(options.messages)) {
    return options.messages
  }

  if ('prompt' in options && Array.isArray(options.prompt)) {
    return options.prompt
  }

  return null
}

export function createAmaTraceCollector(
  options: CreateAmaTraceCollectorOptions,
): AmaTraceCollector {
  const traceId = options.traceId ?? randomUUID()
  const promptManifest = options.callSettings
    ? createAmaPromptManifest(options.callSettings)
    : AMA_PROMPT_MANIFEST
  const systemPromptVersion = options.callSettings
    ? getAmaSystemPromptVersion(promptManifest)
    : AMA_SYSTEM_PROMPT_VERSION
  let capturedInputMessages: readonly ModelMessage[] | null = null
  let capturedModelProvider: string | null = null
  let settled = false
  let settlePayload: (payload: AmaTracePayload | null) => void = () => undefined
  const payload = new Promise<AmaTracePayload | null>((resolve) => {
    settlePayload = resolve
  })

  function settle(nextPayload: AmaTracePayload | null) {
    if (settled) {
      return
    }

    settled = true
    settlePayload(nextPayload)
  }

  const prepareCall: AmaTraceCollector['prepareCall'] = (callOptions) => {
    const messages = getModelMessages(callOptions)
    capturedInputMessages = messages ? cloneImmutable(messages) : null
    capturedModelProvider = getModelProviderName(callOptions)
    return callOptions
  }

  const onFinish: AmaTraceCollector['onFinish'] = (event) => {
    if (!capturedInputMessages || event.finishReason === 'error') {
      settle(null)
      return
    }

    try {
      const trace = cloneImmutable<AmaTracePayload>({
        id: traceId,
        conversationId: options.conversationId,
        turn: capturedInputMessages.filter((message) => message.role === 'user').length,
        requestTrigger: options.requestTrigger,
        deploymentEnvironment: options.deploymentEnvironment,
        systemPromptVersion,
        promptManifest,
        model: options.model,
        responseModel:
          typeof event.response?.modelId === 'string' && event.response.modelId.trim()
            ? event.response.modelId
            : options.model,
        provider: getTraceProvider(event.providerMetadata, capturedModelProvider),
        inputMessages: capturedInputMessages,
        responseMessages: event.response.messages,
        totalUsage: event.totalUsage,
        finishReason: event.finishReason,
      })
      settle(trace)
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'ama_trace_collect_failed',
          traceId,
          errorName: getErrorName(error),
          errorCode: getErrorCode(error),
          environment: options.deploymentEnvironment,
        }),
      )
      settle(null)
    }
  }

  return {
    traceId,
    payload,
    prepareCall,
    onFinish,
    settleWithoutTrace: () => settle(null),
  }
}

const neonClients = new Map<string, NeonQueryFunction<false, false>>()

function getNeonClient(databaseUrl: string): NeonQueryFunction<false, false> {
  const existing = neonClients.get(databaseUrl)
  if (existing) {
    return existing
  }

  const client = neon(databaseUrl)
  neonClients.set(databaseUrl, client)
  return client
}

export function clearAmaTraceClients(): void {
  neonClients.clear()
}

function createNeonWriter(databaseUrl: string): AmaTraceWriter {
  const sql = getNeonClient(databaseUrl)

  return async (trace, signal) => {
    await sql.transaction(
      [
        sql`
          INSERT INTO public.ama_prompt_versions (
            version,
            instructions,
            tool_declarations,
            call_settings
          )
          VALUES (
            ${trace.systemPromptVersion},
            ${trace.promptManifest.instructions},
            ${JSON.stringify(trace.promptManifest.tools)}::jsonb,
            ${JSON.stringify({
              ...trace.promptManifest.callSettings,
              toolAvailabilityPolicy: trace.promptManifest.toolAvailabilityPolicy,
            })}::jsonb
          )
          ON CONFLICT (version) DO NOTHING
        `,
        sql`
          INSERT INTO public.ama_traces (
            id,
            conversation_id,
            turn,
            request_trigger,
            deployment_environment,
            system_prompt_version,
            model,
            response_model,
            provider,
            input_messages,
            response_messages,
            total_usage,
            finish_reason
          )
          VALUES (
            ${trace.id}::uuid,
            ${trace.conversationId},
            ${trace.turn},
            ${trace.requestTrigger},
            ${trace.deploymentEnvironment},
            ${trace.systemPromptVersion},
            ${trace.model},
            ${trace.responseModel},
            ${trace.provider},
            ${JSON.stringify(trace.inputMessages)}::jsonb,
            ${JSON.stringify(trace.responseMessages)}::jsonb,
            ${JSON.stringify(trace.totalUsage)}::jsonb,
            ${trace.finishReason}
          )
          ON CONFLICT (id) DO NOTHING
        `,
      ],
      {
        fetchOptions: {
          signal,
        },
      },
    )
  }
}

const MAX_ERROR_CHAIN_DEPTH = 10
const NEON_HTTP_STATUS_PATTERN = /Server error \(HTTP status (\d{3})\)/i
const DEFAULT_AMA_TRACE_TIMEOUT_MS = 6_000

function collectErrorChain(error: unknown): object[] {
  const errors: object[] = []
  const seen = new Set<object>()
  const queue: Array<{ value: unknown; depth: number }> = [{ value: error, depth: 0 }]

  while (queue.length > 0) {
    const current = queue.shift()!
    if (
      current.depth > MAX_ERROR_CHAIN_DEPTH ||
      current.value === null ||
      typeof current.value !== 'object' ||
      seen.has(current.value)
    ) {
      continue
    }

    seen.add(current.value)
    errors.push(current.value)

    const record = current.value as { cause?: unknown; sourceError?: unknown }
    if (record.cause !== undefined) {
      queue.push({ value: record.cause, depth: current.depth + 1 })
    }
    if (record.sourceError !== undefined) {
      queue.push({ value: record.sourceError, depth: current.depth + 1 })
    }
  }

  return errors
}

function getErrorProperty(
  error: unknown,
  property: 'code' | 'status' | 'statusCode',
  errorChain: readonly object[] = collectErrorChain(error),
): unknown {
  for (const node of errorChain) {
    const value = (node as Record<string, unknown>)[property]
    if (property === 'code') {
      if (typeof value === 'string' && value) {
        return value
      }
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      return value
    }
  }

  return undefined
}

function getErrorCode(
  error: unknown,
  errorChain: readonly object[] = collectErrorChain(error),
): string | null {
  const code = getErrorProperty(error, 'code', errorChain)
  return typeof code === 'string' && code ? code : null
}

function getErrorName(error: unknown): string {
  if (error instanceof Error && error.name) {
    return error.name
  }

  return 'UnknownError'
}

function isAbortError(error: object): boolean {
  return (
    (error instanceof Error ||
      (typeof DOMException !== 'undefined' && error instanceof DOMException)) &&
    error.name === 'AbortError'
  )
}

function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599)
}

function getHttpStatusFromMessage(error: object): number | undefined {
  const message = (error as { message?: unknown }).message
  if (typeof message !== 'string') {
    return undefined
  }

  const match = NEON_HTTP_STATUS_PATTERN.exec(message)
  if (!match) {
    return undefined
  }

  const status = Number(match[1])
  return Number.isInteger(status) ? status : undefined
}

function getErrorHttpStatus(error: unknown, errorChain: readonly object[]): number | undefined {
  const directStatus =
    getErrorProperty(error, 'status', errorChain) ??
    getErrorProperty(error, 'statusCode', errorChain)
  if (typeof directStatus === 'number') {
    return directStatus
  }

  for (const node of errorChain) {
    const parsedStatus = getHttpStatusFromMessage(node)
    if (parsedStatus !== undefined) {
      return parsedStatus
    }
  }

  return undefined
}

export function isRetryableAmaTraceError(error: unknown): boolean {
  const errorChain = collectErrorChain(error)

  for (const node of errorChain) {
    if (node instanceof AmaTraceTimeoutError) {
      return true
    }

    if (node instanceof TypeError || isAbortError(node)) {
      return true
    }
  }

  const status = getErrorHttpStatus(error, errorChain)
  if (status !== undefined && isRetryableHttpStatus(status)) {
    return true
  }

  const code = getErrorCode(error, errorChain)
  if (!code) {
    return false
  }

  if (
    code.startsWith('08') ||
    code.startsWith('40') ||
    code.startsWith('53') ||
    code === '55P03' ||
    /^57P0[1-3]$/.test(code)
  ) {
    return true
  }

  return [
    'ECONNABORTED',
    'ECONNREFUSED',
    'ECONNRESET',
    'EHOSTUNREACH',
    'ENETDOWN',
    'ENETUNREACH',
    'ENOTFOUND',
    'ETIMEDOUT',
    'EAI_AGAIN',
  ].includes(code)
}

async function runWithTimeout(
  writer: AmaTraceWriter,
  trace: AmaTracePayload,
  timeoutMs: number,
): Promise<void> {
  const controller = new AbortController()
  let timeout: ReturnType<typeof setTimeout> | undefined

  try {
    await Promise.race([
      writer(trace, controller.signal),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          reject(new AmaTraceTimeoutError())
          controller.abort()
        }, timeoutMs)
      }),
    ])
  } finally {
    if (timeout) {
      clearTimeout(timeout)
    }
  }
}

function defaultLogFailure(event: TraceWriteFailureLog) {
  console.error(JSON.stringify(event))
}

function defaultLogSuccess(event: TraceWriteSuccessLog) {
  console.info(JSON.stringify(event))
}

function defaultLogSkipped(event: TraceWriteSkippedLog) {
  if (event.reason === 'missing_database_url') {
    console.warn(JSON.stringify(event))
    return
  }

  console.info(JSON.stringify(event))
}

function getRetryDelay(attempt: number, random: () => number): number {
  const exponentialDelay = 250 * 2 ** (attempt - 1)
  return exponentialDelay + Math.floor(random() * exponentialDelay)
}

export async function persistAmaTrace(
  trace: AmaTracePayload,
  options: PersistAmaTraceOptions = {},
): Promise<void> {
  const logFailure = options.logFailure ?? defaultLogFailure
  const logSuccess = options.logSuccess ?? defaultLogSuccess
  const logSkipped = options.logSkipped ?? defaultLogSkipped
  const enabled = options.enabled ?? process.env.AMA_TRACE_LOGGING_ENABLED !== '0'
  if (!enabled) {
    logSkipped({
      event: 'ama_trace_skipped',
      traceId: trace.id,
      reason: 'disabled',
      deploymentEnvironment: trace.deploymentEnvironment,
    })
    return
  }

  const databaseUrl = options.databaseUrl ?? process.env.DATABASE_URL
  if (!options.writer && !databaseUrl) {
    const error = new AmaTraceConfigurationError()
    logSkipped({
      event: 'ama_trace_skipped',
      traceId: trace.id,
      reason: 'missing_database_url',
      deploymentEnvironment: trace.deploymentEnvironment,
    })
    logFailure({
      event: 'ama_trace_write_failed',
      traceId: trace.id,
      attemptCount: 0,
      errorName: error.name,
      errorCode: error.code,
      environment: trace.deploymentEnvironment,
    })
    return
  }

  const writer = options.writer ?? createNeonWriter(databaseUrl!)
  const sleep =
    options.sleep ??
    ((milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)))
  const random = options.random ?? Math.random
  const now = options.now ?? Date.now
  const maxAttempts = options.maxAttempts ?? 3
  const timeoutMs = options.timeoutMs ?? DEFAULT_AMA_TRACE_TIMEOUT_MS
  const startedAt = now()
  let attemptCount = 0
  let lastError: unknown

  while (attemptCount < maxAttempts) {
    attemptCount += 1

    try {
      await runWithTimeout(writer, trace, timeoutMs)
      logSuccess({
        event: 'ama_trace_write_succeeded',
        traceId: trace.id,
        attempt: attemptCount,
        durationMs: Math.max(0, Math.round(now() - startedAt)),
        provider: trace.provider,
        deploymentEnvironment: trace.deploymentEnvironment,
        finishReason: trace.finishReason,
      })
      return
    } catch (error) {
      lastError = error
      if (attemptCount >= maxAttempts || !isRetryableAmaTraceError(error)) {
        break
      }

      await sleep(getRetryDelay(attemptCount, random))
    }
  }

  logFailure({
    event: 'ama_trace_write_failed',
    traceId: trace.id,
    attemptCount,
    errorName: getErrorName(lastError),
    errorCode: getErrorCode(lastError),
    environment: trace.deploymentEnvironment,
  })
}
