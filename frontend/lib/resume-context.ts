import { get as getBlob } from '@vercel/blob'

export const RESUME_UNAVAILABLE_MESSAGE =
  'Resume context is unavailable right now. For accurate details, please use the Career and Projects pages on this site.'

export const MAX_RESUME_BLOB_BYTES = 512 * 1024
export const RESUME_CACHE_TTL_MS = 60_000

export interface ResumeContextResult {
  available: boolean
  source: 'blob' | 'missing_path' | 'missing_blob' | 'blob_fetch_failed' | 'empty_blob'
  content: string
}

interface ResumeCacheEntry {
  result: ResumeContextResult
  expiresAt: number
}

const resumeCache = new Map<string, ResumeCacheEntry>()

export function clearResumeContextCache(): void {
  resumeCache.clear()
}

function getSanitizedErrorInfo(error: unknown): { errorName: string; errorCode: string | null } {
  const errorName = error instanceof Error && error.name ? error.name : 'UnknownError'
  const rawCode =
    error !== null && typeof error === 'object' && 'code' in error
      ? (error as { code?: unknown }).code
      : undefined
  const errorCode = typeof rawCode === 'string' && rawCode ? rawCode : null
  return { errorName, errorCode }
}

async function readStreamWithinLimit(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<{ text: string; byteLength: number } | { exceeded: true; byteLength: number }> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let totalBytes = 0
  let text = ''

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }

      const chunkBytes =
        typeof value === 'string' ? Buffer.byteLength(value, 'utf8') : value.byteLength
      totalBytes += chunkBytes
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined)
        return { exceeded: true, byteLength: totalBytes }
      }

      text += typeof value === 'string' ? value : decoder.decode(value, { stream: true })
    }

    text += decoder.decode()
    const decodedBytes = Buffer.byteLength(text, 'utf8')
    if (decodedBytes > maxBytes) {
      return { exceeded: true, byteLength: decodedBytes }
    }

    return { text, byteLength: Math.max(totalBytes, decodedBytes) }
  } finally {
    reader.releaseLock()
  }
}

function unavailable(source: ResumeContextResult['source']): ResumeContextResult {
  return {
    available: false,
    source,
    content: RESUME_UNAVAILABLE_MESSAGE,
  }
}

export async function getResumeContextFromBlob(): Promise<ResumeContextResult> {
  const pathname = process.env.BLOB_RESUME_PATH?.trim()
  if (!pathname) {
    return unavailable('missing_path')
  }

  const cached = resumeCache.get(pathname)
  if (cached) {
    if (cached.expiresAt > Date.now()) {
      return cached.result
    }
    resumeCache.delete(pathname)
  }

  try {
    const blobResult = await getBlob(pathname, { access: 'private', useCache: false })
    if (!blobResult || blobResult.statusCode === 304 || !blobResult.stream) {
      return unavailable('missing_blob')
    }

    const reportedSize = blobResult.blob?.size
    if (typeof reportedSize === 'number' && reportedSize > MAX_RESUME_BLOB_BYTES) {
      await blobResult.stream.cancel().catch(() => undefined)
      console.warn(
        JSON.stringify({
          event: 'ama_resume_blob_too_large',
          sizeBytes: reportedSize,
          maxBytes: MAX_RESUME_BLOB_BYTES,
        }),
      )
      return unavailable('blob_fetch_failed')
    }

    const readResult = await readStreamWithinLimit(blobResult.stream, MAX_RESUME_BLOB_BYTES)
    if ('exceeded' in readResult) {
      console.warn(
        JSON.stringify({
          event: 'ama_resume_blob_too_large',
          sizeBytes: readResult.byteLength,
          maxBytes: MAX_RESUME_BLOB_BYTES,
        }),
      )
      return unavailable('blob_fetch_failed')
    }

    const content = readResult.text.trim()

    if (!content) {
      return unavailable('empty_blob')
    }

    const result: ResumeContextResult = {
      available: true,
      source: 'blob',
      content,
    }
    resumeCache.set(pathname, {
      result,
      expiresAt: Date.now() + RESUME_CACHE_TTL_MS,
    })
    return result
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: 'ama_resume_blob_fetch_failed',
        ...getSanitizedErrorInfo(error),
      }),
    )
    return unavailable('blob_fetch_failed')
  }
}
