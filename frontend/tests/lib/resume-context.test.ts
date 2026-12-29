import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { get as getBlob } from '@vercel/blob'
import { BLOB_REQUEST_TIMEOUT_MS } from '@/lib/blob-utils'
import type * as ResumeContextModule from '@/lib/resume-context'

const { getBlobMock } = vi.hoisted(() => ({
  getBlobMock: vi.fn<typeof getBlob>(),
}))

vi.mock('@vercel/blob', () => ({
  get: getBlobMock,
}))

const MAX_RESUME_BLOB_BYTES = 512 * 1024
const RESUME_CACHE_TTL_MS = 60_000

describe('getResumeContextFromBlob', () => {
  let getResumeContextFromBlob: typeof ResumeContextModule.getResumeContextFromBlob
  let RESUME_UNAVAILABLE_MESSAGE: string

  beforeEach(async () => {
    vi.resetModules()
    getBlobMock.mockReset()
    delete process.env.BLOB_RESUME_PATH
    ;({ getResumeContextFromBlob, RESUME_UNAVAILABLE_MESSAGE } = await import(
      '@/lib/resume-context'
    ))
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
      abortSignal: expect.any(AbortSignal),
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

  it('returns empty_blob when the resume blob contains only whitespace', async () => {
    process.env.BLOB_RESUME_PATH = 'resume/empty.md'
    getBlobMock.mockResolvedValueOnce({
      statusCode: 200,
      stream: new Response('   \n\t  ').body,
    } as Awaited<ReturnType<typeof getBlob>>)

    const result = await getResumeContextFromBlob()

    expect(result).toEqual({
      available: false,
      source: 'empty_blob',
      content: RESUME_UNAVAILABLE_MESSAGE,
    })
  })

  it('returns parsed blob content when available and passes useCache: false and abortSignal', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout')
    process.env.BLOB_RESUME_PATH = 'resume/latest.md'
    getBlobMock.mockResolvedValueOnce({
      statusCode: 200,
      stream: new Response('  Jonathan resume content  ').body,
    } as Awaited<ReturnType<typeof getBlob>>)

    const result = await getResumeContextFromBlob()

    expect(timeoutSpy).toHaveBeenCalledWith(BLOB_REQUEST_TIMEOUT_MS)
    expect(getBlobMock).toHaveBeenCalledWith('resume/latest.md', {
      access: 'private',
      useCache: false,
      abortSignal: expect.any(AbortSignal),
    })
    expect(result).toEqual({
      available: true,
      source: 'blob',
      content: 'Jonathan resume content',
    })
  })

  it('caches successful resume lookups for 60s and refreshes once expired', async () => {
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
    vi.advanceTimersByTime(RESUME_CACHE_TTL_MS - 1)
    const second = await getResumeContextFromBlob()

    expect(first.content).toBe('Initial resume')
    expect(second.content).toBe('Initial resume')
    expect(getBlobMock).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(2)

    const third = await getResumeContextFromBlob()
    expect(third.content).toBe('Refreshed resume')
    expect(getBlobMock).toHaveBeenCalledTimes(2)
  })

  it('coalesces concurrent in-flight resume fetches', async () => {
    process.env.BLOB_RESUME_PATH = 'resume/latest.md'

    let resolveFetch: ((value: Awaited<ReturnType<typeof getBlob>>) => void) | undefined
    getBlobMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve
        }),
    )

    const firstPromise = getResumeContextFromBlob()
    const secondPromise = getResumeContextFromBlob()

    expect(getBlobMock).toHaveBeenCalledTimes(1)

    resolveFetch?.({
      statusCode: 200,
      stream: new Response('Coalesced resume').body,
    } as Awaited<ReturnType<typeof getBlob>>)

    const [first, second] = await Promise.all([firstPromise, secondPromise])
    expect(first).toEqual({
      available: true,
      source: 'blob',
      content: 'Coalesced resume',
    })
    expect(second).toEqual(first)
  })

  it('cleans up in-flight state and retries cleanly after a coalesced timeout failure', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    process.env.BLOB_RESUME_PATH = 'resume/latest.md'

    let rejectFetch: ((reason: unknown) => void) | undefined
    getBlobMock
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectFetch = reject
          }),
      )
      .mockResolvedValueOnce({
        statusCode: 200,
        stream: new Response('Recovered resume').body,
      } as Awaited<ReturnType<typeof getBlob>>)

    const failedOne = getResumeContextFromBlob()
    const failedTwo = getResumeContextFromBlob()
    expect(getBlobMock).toHaveBeenCalledTimes(1)

    rejectFetch?.(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))

    const [failedResultOne, failedResultTwo] = await Promise.all([failedOne, failedTwo])
    expect(failedResultOne.source).toBe('blob_fetch_failed')
    expect(failedResultTwo.source).toBe('blob_fetch_failed')
    expect(warnSpy).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'ama_resume_blob_fetch_failed',
        errorName: 'TimeoutError',
        errorCode: null,
      }),
    )

    const recovered = await getResumeContextFromBlob()
    expect(getBlobMock).toHaveBeenCalledTimes(2)
    expect(recovered).toEqual({
      available: true,
      source: 'blob',
      content: 'Recovered resume',
    })
  })

  it('cancels and rejects resume blobs whose header size exceeds 512 KiB', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const cancelMock = vi.fn().mockResolvedValue(undefined)
    process.env.BLOB_RESUME_PATH = 'resume/huge-header.md'
    getBlobMock.mockResolvedValueOnce({
      statusCode: 200,
      blob: { size: MAX_RESUME_BLOB_BYTES + 1 },
      stream: { cancel: cancelMock },
    } as unknown as Awaited<ReturnType<typeof getBlob>>)

    const result = await getResumeContextFromBlob()

    expect(result).toEqual({
      available: false,
      source: 'blob_fetch_failed',
      content: RESUME_UNAVAILABLE_MESSAGE,
    })
    expect(cancelMock).toHaveBeenCalledTimes(1)
    expect(warnSpy).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'ama_resume_blob_too_large',
        sizeBytes: MAX_RESUME_BLOB_BYTES + 1,
        maxBytes: MAX_RESUME_BLOB_BYTES,
      }),
    )
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('resume/huge-header.md')
  })

  it('rejects streamed resume blobs exceeding 512 KiB with a sanitized warning', async () => {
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
      JSON.stringify({
        event: 'ama_resume_blob_too_large',
        sizeBytes: MAX_RESUME_BLOB_BYTES + 16,
        maxBytes: MAX_RESUME_BLOB_BYTES,
      }),
    )
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('resume/huge.md')
  })

  it('does not direct users to retired Career or Projects pages in fallback copy', () => {
    expect(RESUME_UNAVAILABLE_MESSAGE).not.toMatch(
      /\b(?:career|projects)\s+(?:and\s+(?:career|projects)\s+)?pages?\b|\/(?:ama|career|projects)\b/i,
    )
    expect(RESUME_UNAVAILABLE_MESSAGE).toContain('public career and projects here')
  })
})
