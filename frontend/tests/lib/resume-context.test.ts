import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { get as getBlob } from '@vercel/blob'
import {
  clearResumeContextCache,
  getResumeContextFromBlob,
  MAX_RESUME_BLOB_BYTES,
  RESUME_CACHE_TTL_MS,
  RESUME_UNAVAILABLE_MESSAGE,
} from '@/lib/resume-context'

vi.mock('@vercel/blob', () => ({
  get: vi.fn(),
}))

const getBlobMock = vi.mocked(getBlob)

describe('getResumeContextFromBlob', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearResumeContextCache()
    delete process.env.BLOB_RESUME_PATH
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('returns deterministic fallback when BLOB_RESUME_PATH is missing', async () => {
    const result = await getResumeContextFromBlob()

    expect(result).toEqual({
      available: false,
      source: 'missing_path',
      content: RESUME_UNAVAILABLE_MESSAGE,
    })
  })

  it('returns deterministic fallback and logs a sanitized warning when blob lookup fails', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    process.env.BLOB_RESUME_PATH = 'resume/private-latest.md'
    getBlobMock.mockRejectedValueOnce(
      Object.assign(new Error('raw blob secret error'), { code: 'ECONNRESET' }),
    )

    const result = await getResumeContextFromBlob()

    expect(result).toEqual({
      available: false,
      source: 'blob_fetch_failed',
      content: RESUME_UNAVAILABLE_MESSAGE,
    })
    expect(getBlobMock).toHaveBeenCalledWith('resume/private-latest.md', {
      access: 'private',
      useCache: false,
    })
    expect(warnSpy).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'ama_resume_blob_fetch_failed',
        errorName: 'Error',
        errorCode: 'ECONNRESET',
      }),
    )
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('private-latest.md')
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('raw blob secret error')
  })

  it('returns deterministic fallback when blob is missing', async () => {
    process.env.BLOB_RESUME_PATH = 'resume/latest.md'
    getBlobMock.mockResolvedValueOnce(null)

    const result = await getResumeContextFromBlob()

    expect(result).toEqual({
      available: false,
      source: 'missing_blob',
      content: RESUME_UNAVAILABLE_MESSAGE,
    })
  })

  it('returns parsed blob content when available and passes useCache: false', async () => {
    process.env.BLOB_RESUME_PATH = 'resume/latest.md'
    getBlobMock.mockResolvedValueOnce({
      statusCode: 200,
      stream: new Response('  Jonathan resume content  ').body,
    } as Awaited<ReturnType<typeof getBlob>>)

    const result = await getResumeContextFromBlob()

    expect(getBlobMock).toHaveBeenCalledWith('resume/latest.md', {
      access: 'private',
      useCache: false,
    })
    expect(result).toEqual({
      available: true,
      source: 'blob',
      content: 'Jonathan resume content',
    })
  })

  it('caches successful resume lookups for the TTL and refreshes once expired', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))
    process.env.BLOB_RESUME_PATH = 'resume/latest.md'
    getBlobMock
      .mockResolvedValueOnce({
        statusCode: 200,
        stream: new Response('Initial resume').body,
      } as Awaited<ReturnType<typeof getBlob>>)
      .mockResolvedValueOnce({
        statusCode: 200,
        stream: new Response('Refreshed resume').body,
      } as Awaited<ReturnType<typeof getBlob>>)

    const first = await getResumeContextFromBlob()
    const second = await getResumeContextFromBlob()

    expect(first.content).toBe('Initial resume')
    expect(second.content).toBe('Initial resume')
    expect(getBlobMock).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(RESUME_CACHE_TTL_MS + 1)

    const third = await getResumeContextFromBlob()
    expect(third.content).toBe('Refreshed resume')
    expect(getBlobMock).toHaveBeenCalledTimes(2)
  })

  it('rejects oversized resume blobs with a sanitized warning', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    process.env.BLOB_RESUME_PATH = 'resume/huge.md'
    getBlobMock.mockResolvedValueOnce({
      statusCode: 200,
      stream: new Response('x'.repeat(MAX_RESUME_BLOB_BYTES + 16)).body,
    } as Awaited<ReturnType<typeof getBlob>>)

    const result = await getResumeContextFromBlob()

    expect(result).toEqual({
      available: false,
      source: 'blob_fetch_failed',
      content: RESUME_UNAVAILABLE_MESSAGE,
    })
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('"event":"ama_resume_blob_too_large"'),
    )
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('resume/huge.md')
  })
})
