import { get as getBlob } from '@vercel/blob'
import {
  createBlobTimeoutSignal,
  getSanitizedErrorInfo,
  readStreamWithinLimit,
} from '@/lib/blob-utils'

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
const inFlightResumes = new Map<string, Promise<ResumeContextResult>>()

export function clearResumeContextCache(): void {
  resumeCache.clear()
  inFlightResumes.clear()
}

function unavailable(source: ResumeContextResult['source']): ResumeContextResult {
  return {
    available: false,
    source,
    content: RESUME_UNAVAILABLE_MESSAGE,
  }
}

async function loadResumeContextFromBlob(pathname: string): Promise<ResumeContextResult> {
  try {
    const blobResult = await getBlob(pathname, {
      access: 'private',
      useCache: false,
      abortSignal: createBlobTimeoutSignal(),
    })
    if (!blobResult?.stream) {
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

  const existingRequest = inFlightResumes.get(pathname)
  if (existingRequest) {
    return existingRequest
  }

  const request = loadResumeContextFromBlob(pathname)
  inFlightResumes.set(pathname, request)
  try {
    return await request
  } finally {
    if (inFlightResumes.get(pathname) === request) {
      inFlightResumes.delete(pathname)
    }
  }
}
