import { randomUUID, timingSafeEqual } from 'node:crypto'
import { AMA_ERROR_KIND_HEADER } from '@/lib/ama-stream-diagnostics'

export const MAX_CHAT_BODY_BYTES = 200 * 1024
export const MAX_CHAT_MESSAGES = 40
export const MAX_CHAT_MESSAGE_ID_CHARS = 128
export const MAX_CHAT_TEXT_PART_CHARS = 8_000
export const MAX_CHAT_TOTAL_USER_TEXT_CHARS = 32_000

const SYNTH_CONVERSATION_PREFIX = 'synth-'
const SYNTH_SECRET_HEADER = 'x-ama-synth-secret'
const NO_STORE_HEADER = 'no-store'

function getFirstHeaderValue(value: string | null): string | null {
  if (!value) {
    return null
  }
  const first = value.split(',')[0]?.trim()
  return first ? first : null
}

function parseStrictOrigin(value: string): string | null {
  if (!value || value.endsWith('/')) {
    return null
  }

  try {
    const parsed = new URL(value)
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.origin === 'null' ||
      parsed.pathname !== '/' ||
      parsed.search !== '' ||
      parsed.hash !== '' ||
      parsed.username !== '' ||
      parsed.password !== ''
    ) {
      return null
    }
    return parsed.origin.toLowerCase()
  } catch {
    return null
  }
}

function getAllowedOrigins(req: Request): Set<string> {
  const allowed = new Set<string>()
  let parsedUrl: URL | null = null
  try {
    parsedUrl = new URL(req.url)
  } catch {
    parsedUrl = null
  }

  const forwardedHost = getFirstHeaderValue(req.headers.get('x-forwarded-host'))
  const forwardedProto = getFirstHeaderValue(req.headers.get('x-forwarded-proto'))?.toLowerCase()
  const urlProto = parsedUrl ? parsedUrl.protocol.replace(/:$/, '').toLowerCase() : null

  if (
    parsedUrl &&
    (parsedUrl.protocol === 'http:' || parsedUrl.protocol === 'https:') &&
    parsedUrl.origin !== 'null'
  ) {
    const protoOverriddenForSameHost =
      Boolean(forwardedProto) &&
      forwardedProto !== urlProto &&
      (!forwardedHost || forwardedHost.toLowerCase() === parsedUrl.host.toLowerCase())
    if (!protoOverriddenForSameHost) {
      allowed.add(parsedUrl.origin.toLowerCase())
    }
  }

  const effectiveProto =
    forwardedProto === 'http' || forwardedProto === 'https'
      ? forwardedProto
      : urlProto === 'http' || urlProto === 'https'
        ? urlProto
        : null

  if (effectiveProto) {
    const targetHost =
      forwardedHost ?? getFirstHeaderValue(req.headers.get('host')) ?? parsedUrl?.host ?? null
    if (targetHost) {
      const origin = parseStrictOrigin(`${effectiveProto}://${targetHost}`)
      if (origin) {
        allowed.add(origin)
      }
    }
  }

  return allowed
}

export function isSameOriginRequest(req: Request): boolean {
  const secFetchSite = req.headers.get('sec-fetch-site')?.trim().toLowerCase()
  if (secFetchSite === 'cross-site') {
    return false
  }

  const originHeader = req.headers.get('origin')
  if (originHeader === null) {
    return true
  }

  const requestOrigin = parseStrictOrigin(originHeader.trim())
  if (!requestOrigin) {
    return false
  }

  return getAllowedOrigins(req).has(requestOrigin)
}

export function hasJsonContentType(req: Request): boolean {
  const contentType = req.headers.get('content-type')
  if (!contentType) {
    return false
  }

  const mediaType = contentType.split(';', 1)[0]?.trim().toLowerCase()
  return mediaType === 'application/json'
}

export function createCrossOriginErrorResponse(options?: { includeErrorKind?: boolean }): Response {
  const headers: Record<string, string> = {
    'Cache-Control': NO_STORE_HEADER,
  }
  if (options?.includeErrorKind) {
    headers[AMA_ERROR_KIND_HEADER] = 'authentication'
  }
  return Response.json({ error: 'Cross-site requests are not allowed.' }, { status: 403, headers })
}

export function createUnsupportedMediaTypeResponse(): Response {
  return Response.json(
    { error: 'Content-Type must be application/json.' },
    {
      status: 415,
      headers: {
        [AMA_ERROR_KIND_HEADER]: 'invalid_request',
        'Cache-Control': NO_STORE_HEADER,
      },
    },
  )
}

export type ReadJsonBodyResult =
  | { ok: true; body: unknown }
  | { ok: false; reason: 'payload_too_large' | 'invalid_json' }

export async function readJsonBodyWithLimit(
  req: Request,
  maxBytes: number = MAX_CHAT_BODY_BYTES,
): Promise<ReadJsonBodyResult> {
  const contentLengthHeader = req.headers.get('content-length')
  if (contentLengthHeader !== null) {
    const trimmedLength = contentLengthHeader.trim()
    if (/^\d+$/.test(trimmedLength)) {
      const declaredLength = Number(trimmedLength)
      if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
        void req.body?.cancel().catch(() => undefined)
        return { ok: false, reason: 'payload_too_large' }
      }
    }
  }

  let rawText: string
  if (req.body) {
    const reader = req.body.getReader()
    const chunks: Uint8Array[] = []
    let totalBytes = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) {
          break
        }
        if (value) {
          totalBytes += value.byteLength
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => undefined)
            return { ok: false, reason: 'payload_too_large' }
          }
          chunks.push(value)
        }
      }
    } catch {
      return { ok: false, reason: 'invalid_json' }
    } finally {
      reader.releaseLock()
    }

    const combined = new Uint8Array(totalBytes)
    let offset = 0
    for (const chunk of chunks) {
      combined.set(chunk, offset)
      offset += chunk.byteLength
    }
    rawText = new TextDecoder().decode(combined)
  } else {
    try {
      rawText = await req.text()
    } catch {
      return { ok: false, reason: 'invalid_json' }
    }
    if (new TextEncoder().encode(rawText).byteLength > maxBytes) {
      return { ok: false, reason: 'payload_too_large' }
    }
  }

  try {
    return { ok: true, body: JSON.parse(rawText) as unknown }
  } catch {
    return { ok: false, reason: 'invalid_json' }
  }
}

function hasValidSynthTraceSecret(req: Request, env: Record<string, string | undefined>): boolean {
  const expected = env.AMA_SYNTH_TRACE_SECRET?.trim()
  if (!expected) {
    return false
  }
  const provided = req.headers.get(SYNTH_SECRET_HEADER)?.trim()
  if (!provided) {
    return false
  }

  const expectedBytes = Buffer.from(expected, 'utf8')
  const providedBytes = Buffer.from(provided, 'utf8')
  if (expectedBytes.length !== providedBytes.length) {
    return false
  }
  return timingSafeEqual(expectedBytes, providedBytes)
}

/**
 * Prevents public visitors in production from injecting a `synth-` prefixed
 * conversation ID that would otherwise match the synthetic training export
 * filter (`conversation_id LIKE 'synth-%'`). Non-production environments
 * (local development and Vercel previews) and requests carrying a matching
 * `AMA_SYNTH_TRACE_SECRET` retain `synth-` IDs for synthetic trace collection.
 */
export function sanitizeAmaConversationId(
  candidate: string,
  req: Request,
  env: Record<string, string | undefined> = process.env,
): string {
  const trimmed = candidate.trim()
  if (!trimmed) {
    return `visitor-${randomUUID()}`
  }

  if (
    env.VERCEL_ENV === 'production' &&
    trimmed.toLowerCase().startsWith(SYNTH_CONVERSATION_PREFIX) &&
    !hasValidSynthTraceSecret(req, env)
  ) {
    return `visitor-${randomUUID()}`
  }

  return trimmed
}
