import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { get as getBlob, list } from '@vercel/blob'
import type * as AmaContextModule from '@/lib/ama-context'
import { BLOB_REQUEST_TIMEOUT_MS } from '@/lib/blob-utils'

const { getBlobMock, listBlobMock } = vi.hoisted(() => ({
  getBlobMock: vi.fn<typeof getBlob>(),
  listBlobMock: vi.fn<typeof list>(),
}))

vi.mock('@vercel/blob', () => ({
  get: getBlobMock,
  list: listBlobMock,
}))

const MAX_AMA_CONTEXT_BLOB_BYTES = 512 * 1024
const AMA_CONTEXT_CACHE_TTL_MS = 60_000
const AMA_CONTEXT_BLOB_CACHE_TTL_MS = 30 * 60_000
const AMA_CONTEXT_BLOB_CACHE_MAX_ENTRIES = 64

const consoleErrorMock = vi.spyOn(console, 'error').mockImplementation(() => {})
const consoleWarnMock = vi.spyOn(console, 'warn').mockImplementation(() => {})

afterAll(() => {
  consoleErrorMock.mockRestore()
  consoleWarnMock.mockRestore()
})

function createListBlob(
  pathname: string,
  uploadedAt = '2025-01-01T00:00:00.000Z',
  overrides: Partial<{ size: number; etag: string }> = {},
) {
  return {
    pathname,
    url: `https://blob.example/${pathname}`,
    downloadUrl: `https://blob.example/download/${pathname}`,
    size: overrides.size ?? 123,
    uploadedAt: new Date(uploadedAt),
    etag: overrides.etag ?? `${pathname}-etag`,
  }
}

function createBlobResponse(content: string) {
  return {
    statusCode: 200,
    stream: new Response(content).body,
  } as Awaited<ReturnType<typeof getBlob>>
}

describe('AMA context search', () => {
  let AMA_CONTEXT_UNAVAILABLE_MESSAGE: string
  let searchWorkContextFromBlob: typeof AmaContextModule.searchWorkContextFromBlob
  let searchPersonalContextFromBlob: typeof AmaContextModule.searchPersonalContextFromBlob

  beforeEach(async () => {
    vi.resetModules()
    getBlobMock.mockReset()
    listBlobMock.mockReset()
    consoleErrorMock.mockClear()
    consoleWarnMock.mockClear()
    ;({
      AMA_CONTEXT_UNAVAILABLE_MESSAGE,
      searchPersonalContextFromBlob,
      searchWorkContextFromBlob,
    } = await import('@/lib/ama-context'))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it.each([
    { label: 'work', prefix: 'work/' },
    { label: 'personal', prefix: 'personal/' },
  ] as const)(
    '[$label] lists paginated supported text blobs recursively and returns ranked matches',
    async ({ label, prefix }) => {
      const search = label === 'work' ? searchWorkContextFromBlob : searchPersonalContextFromBlob
      listBlobMock
        .mockResolvedValueOnce({
          blobs: [
            createListBlob(`${prefix}design-doc.md`),
            createListBlob(`${prefix}screenshot.png`),
            createListBlob(`${prefix}notes.txt`),
          ],
          cursor: 'page-2',
          hasMore: true,
        })
        .mockResolvedValueOnce({
          blobs: [
            createListBlob(`${prefix}projects/autoresearch.MDX`),
            createListBlob('other-folder/skip.md'),
          ],
          hasMore: false,
        })

      getBlobMock.mockImplementation(async (pathname) => {
        if (pathname === `${prefix}design-doc.md`) {
          return createBlobResponse('Realtime sync architecture used queues and conflict handling.')
        }

        if (pathname === `${prefix}notes.txt`) {
          return createBlobResponse('Additional notes about UI polish.')
        }

        if (pathname === `${prefix}projects/autoresearch.MDX`) {
          return createBlobResponse(
            'Autoresearch architecture architecture architecture used retrieval and ranking.',
          )
        }

        return null
      })

      const result = await search('Tell me about architecture retrieval')

      expect(listBlobMock).toHaveBeenNthCalledWith(1, {
        prefix,
        cursor: undefined,
        abortSignal: expect.any(AbortSignal),
      })
      expect(listBlobMock).toHaveBeenNthCalledWith(2, {
        prefix,
        cursor: 'page-2',
        abortSignal: expect.any(AbortSignal),
      })
      expect(getBlobMock).toHaveBeenCalledTimes(3)
      expect(getBlobMock).toHaveBeenCalledWith(`${prefix}design-doc.md`, {
        access: 'private',
        useCache: false,
        abortSignal: expect.any(AbortSignal),
      })
      expect(getBlobMock).toHaveBeenCalledWith(`${prefix}projects/autoresearch.MDX`, {
        access: 'private',
        useCache: false,
        abortSignal: expect.any(AbortSignal),
      })
      expect(result.available).toBe(true)
      expect(result.source).toBe('blob')
      expect(result.matches).toHaveLength(2)
      expect(result.matches[0]?.pathname).toBe(`${prefix}projects/autoresearch.MDX`)
      expect(result.content).toContain(`Source 1: ${prefix}projects/autoresearch.MDX`)
      expect(result.content).toContain('retrieval and ranking')
      expect(result.content).not.toContain('Uploaded:')
      expect(result.content).not.toContain('Size:')
    },
  )

  it('isolates cached listings and blobs between work and personal prefixes', async () => {
    listBlobMock.mockImplementation(async (options) => {
      if (options?.prefix === 'work/') {
        return {
          blobs: [createListBlob('work/shared-doc.md', undefined, { etag: 'work-etag' })],
          hasMore: false,
        }
      }
      return {
        blobs: [createListBlob('personal/shared-doc.md', undefined, { etag: 'personal-etag' })],
        hasMore: false,
      }
    })
    getBlobMock.mockImplementation(async (pathname) => {
      if (pathname === 'work/shared-doc.md') {
        return createBlobResponse('Work scheduler architecture note.')
      }
      return createBlobResponse('Personal scheduler side project note.')
    })

    const workFirst = await searchWorkContextFromBlob('scheduler')
    const personalFirst = await searchPersonalContextFromBlob('scheduler')
    const workCached = await searchWorkContextFromBlob('scheduler')
    const personalCached = await searchPersonalContextFromBlob('scheduler')

    expect(workFirst.content).toContain('Work scheduler architecture note.')
    expect(workFirst.content).not.toContain('Personal scheduler')
    expect(personalFirst.content).toContain('Personal scheduler side project note.')
    expect(personalFirst.content).not.toContain('Work scheduler')
    expect(workCached.content).toBe(workFirst.content)
    expect(personalCached.content).toBe(personalFirst.content)
    expect(listBlobMock).toHaveBeenCalledTimes(2)
    expect(getBlobMock).toHaveBeenCalledTimes(2)
  })

  it('returns no_supported_files when listed blobs have unsupported extensions', async () => {
    listBlobMock.mockResolvedValueOnce({
      blobs: [createListBlob('work/design.pdf'), createListBlob('work/image.png')],
      hasMore: false,
    })

    const result = await searchWorkContextFromBlob('design')

    expect(result).toMatchObject({
      available: false,
      source: 'no_supported_files',
      content: AMA_CONTEXT_UNAVAILABLE_MESSAGE,
    })
    expect(getBlobMock).not.toHaveBeenCalled()
  })

  it('returns list_failed and logs a sanitized JSON error when Vercel Blob listing fails', async () => {
    listBlobMock.mockRejectedValueOnce(
      Object.assign(new Error('secret list failure for work/confidential.md'), {
        code: 'ETIMEDOUT',
      }),
    )

    const result = await searchWorkContextFromBlob('design')

    expect(result).toMatchObject({
      available: false,
      source: 'list_failed',
      content: AMA_CONTEXT_UNAVAILABLE_MESSAGE,
    })
    expect(consoleErrorMock).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'ama_context_list_failed',
        prefix: 'work/',
        errorName: 'Error',
        errorCode: 'ETIMEDOUT',
      }),
    )
    expect(JSON.stringify(consoleErrorMock.mock.calls)).not.toContain('secret list failure')
    expect(JSON.stringify(consoleErrorMock.mock.calls)).not.toContain('confidential.md')
  })

  it('returns empty_files when supported blobs are missing or empty', async () => {
    listBlobMock.mockResolvedValueOnce({
      blobs: [createListBlob('work/empty.md'), createListBlob('work/missing.txt')],
      hasMore: false,
    })
    getBlobMock.mockImplementation(async (pathname) => {
      if (pathname === 'work/empty.md') {
        return createBlobResponse('   ')
      }

      return null
    })

    const result = await searchWorkContextFromBlob('design')

    expect(result).toMatchObject({
      available: false,
      source: 'empty_files',
      content: AMA_CONTEXT_UNAVAILABLE_MESSAGE,
    })
  })

  it('returns surviving matches when only a subset of blob fetches fail', async () => {
    listBlobMock.mockResolvedValueOnce({
      blobs: [createListBlob('work/broken.md'), createListBlob('work/healthy.md')],
      hasMore: false,
    })
    getBlobMock.mockImplementation(async (pathname) => {
      if (pathname === 'work/broken.md') {
        throw Object.assign(new Error('transient upstream failure'), { code: 'ECONNRESET' })
      }
      return createBlobResponse('Healthy scheduler architecture details.')
    })

    const result = await searchWorkContextFromBlob('scheduler')

    expect(result.available).toBe(true)
    expect(result.source).toBe('blob')
    expect(result.matches).toHaveLength(1)
    expect(result.matches[0]?.pathname).toBe('work/healthy.md')
    expect(result.content).toContain('Healthy scheduler architecture details.')
    expect(consoleErrorMock).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'ama_context_blob_fetch_failed',
        prefix: 'work/',
        errorName: 'Error',
        errorCode: 'ECONNRESET',
      }),
    )
  })

  it('returns no_matches when readable context does not match the query', async () => {
    listBlobMock.mockResolvedValueOnce({
      blobs: [createListBlob('work/design.md')],
      hasMore: false,
    })
    getBlobMock.mockResolvedValueOnce(createBlobResponse('A note about unrelated portfolio copy.'))

    const result = await searchWorkContextFromBlob('distributed scheduler')

    expect(result).toMatchObject({
      available: false,
      source: 'no_matches',
      content: 'No matching AMA context was found for that question.',
    })
  })

  it('limits returned matches to the top five scored chunks', async () => {
    listBlobMock.mockResolvedValueOnce({
      blobs: Array.from({ length: 7 }, (_, index) => {
        return createListBlob(`work/project-${index + 1}.md`)
      }),
      hasMore: false,
    })
    getBlobMock.mockImplementation(async (pathname) => {
      return createBlobResponse(`${pathname} scheduler scheduler scheduler`)
    })

    const result = await searchWorkContextFromBlob('scheduler')

    expect(result.available).toBe(true)
    expect(result.matches).toHaveLength(5)
    expect(result.content).toContain('Source 5:')
    expect(result.content).not.toContain('Source 6:')
  })

  it('truncates long excerpts at 1200 chars and total formatted content at 6000 chars', async () => {
    listBlobMock.mockResolvedValueOnce({
      blobs: Array.from({ length: 5 }, (_, index) => createListBlob(`work/long-${index + 1}.md`)),
      hasMore: false,
    })
    const longChunk = `scheduler ${'a'.repeat(1450)}`
    getBlobMock.mockImplementation(async () => createBlobResponse(longChunk))

    const result = await searchWorkContextFromBlob('scheduler')

    expect(result.available).toBe(true)
    expect(result.matches).toHaveLength(5)
    for (const match of result.matches) {
      expect(match.excerpt.endsWith('...')).toBe(true)
      expect(match.excerpt.length).toBeLessThanOrEqual(1203)
    }
    expect(result.content.endsWith('...')).toBe(true)
    expect(result.content.length).toBeLessThanOrEqual(6003)
  })

  it('stops paginating once the file cap is reached', async () => {
    listBlobMock.mockResolvedValueOnce({
      blobs: Array.from({ length: 25 }, (_, index) => {
        return createListBlob(`work/doc-${String(index).padStart(2, '0')}.md`)
      }),
      cursor: 'page-2',
      hasMore: true,
    })
    getBlobMock.mockImplementation(async (pathname) => {
      return createBlobResponse(`${pathname} scheduler`)
    })

    const result = await searchWorkContextFromBlob('scheduler')

    expect(listBlobMock).toHaveBeenCalledTimes(1)
    expect(result.available).toBe(true)
  })

  it('matches short technical acronyms like go, ai, and c#', async () => {
    listBlobMock.mockResolvedValueOnce({
      blobs: [createListBlob('work/stack.md')],
      hasMore: false,
    })
    getBlobMock.mockResolvedValueOnce(
      createBlobResponse('Jonathan shipped services in go and c# with ai-assisted tooling.'),
    )

    const result = await searchWorkContextFromBlob('Has Jonathan worked with Go, C#, or AI?')

    expect(result.available).toBe(true)
    expect(result.matches).toHaveLength(1)
    expect(result.matches[0]?.score).toBeGreaterThanOrEqual(3)
  })

  it('does not match short technical terms inside longer English words', async () => {
    listBlobMock.mockResolvedValueOnce({
      blobs: [createListBlob('work/irrelevant.md')],
      hasMore: false,
    })
    getBlobMock.mockResolvedValueOnce(
      createBlobResponse(
        'He was going to maintain the most available endpoints regardless of cost.',
      ),
    )

    const result = await searchWorkContextFromBlob('Jonathan Go AI OS')

    expect(result).toMatchObject({
      available: false,
      source: 'no_matches',
    })
  })

  it('caches listings and blob contents for 60s and refreshes after expiration', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))

    listBlobMock
      .mockResolvedValueOnce({
        blobs: [createListBlob('work/cache-doc.md', undefined, { etag: 'etag-1' })],
        hasMore: false,
      })
      .mockResolvedValueOnce({
        blobs: [createListBlob('work/cache-doc.md', undefined, { etag: 'etag-2' })],
        hasMore: false,
      })
    getBlobMock
      .mockResolvedValueOnce(createBlobResponse('First cached scheduler architecture note.'))
      .mockResolvedValueOnce(createBlobResponse('Updated scheduler architecture note.'))

    const first = await searchWorkContextFromBlob('scheduler')
    vi.advanceTimersByTime(AMA_CONTEXT_CACHE_TTL_MS - 1)
    const second = await searchWorkContextFromBlob('architecture')

    expect(first.available).toBe(true)
    expect(second.available).toBe(true)
    expect(listBlobMock).toHaveBeenCalledTimes(1)
    expect(getBlobMock).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(2)

    const third = await searchWorkContextFromBlob('scheduler')
    expect(third.available).toBe(true)
    expect(third.content).toContain('Updated scheduler architecture note.')
    expect(listBlobMock).toHaveBeenCalledTimes(2)
    expect(getBlobMock).toHaveBeenCalledTimes(2)
  })

  it('skips blobs exceeding 512 KiB before downloading and logs a sanitized warning', async () => {
    listBlobMock.mockResolvedValueOnce({
      blobs: [
        createListBlob('work/secret-huge-doc.md', undefined, {
          size: MAX_AMA_CONTEXT_BLOB_BYTES + 1,
        }),
        createListBlob('work/normal-doc.md', undefined, { size: 64 }),
      ],
      hasMore: false,
    })
    getBlobMock.mockResolvedValueOnce(createBlobResponse('Normal scheduler architecture note.'))

    const result = await searchWorkContextFromBlob('scheduler')

    expect(result.available).toBe(true)
    expect(getBlobMock).toHaveBeenCalledTimes(1)
    expect(getBlobMock).toHaveBeenCalledWith('work/normal-doc.md', {
      access: 'private',
      useCache: false,
      abortSignal: expect.any(AbortSignal),
    })
    expect(consoleWarnMock).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'ama_context_blob_skipped_too_large',
        prefix: 'work/',
        sizeBytes: MAX_AMA_CONTEXT_BLOB_BYTES + 1,
        maxBytes: MAX_AMA_CONTEXT_BLOB_BYTES,
      }),
    )
    expect(JSON.stringify(consoleWarnMock.mock.calls)).not.toContain('secret-huge-doc.md')
  })

  it('cancels and skips blobs whose response header size exceeds 512 KiB', async () => {
    const cancelMock = vi.fn().mockResolvedValue(undefined)
    listBlobMock.mockResolvedValueOnce({
      blobs: [createListBlob('work/header-huge.md', undefined, { size: 64 })],
      hasMore: false,
    })
    getBlobMock.mockResolvedValueOnce({
      statusCode: 200,
      blob: { size: MAX_AMA_CONTEXT_BLOB_BYTES + 1 },
      stream: { cancel: cancelMock },
    } as unknown as Awaited<ReturnType<typeof getBlob>>)

    const result = await searchWorkContextFromBlob('scheduler')

    expect(result).toMatchObject({
      available: false,
      source: 'empty_files',
      content: AMA_CONTEXT_UNAVAILABLE_MESSAGE,
    })
    expect(cancelMock).toHaveBeenCalledTimes(1)
    expect(consoleWarnMock).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'ama_context_blob_skipped_too_large',
        prefix: 'work/',
        sizeBytes: MAX_AMA_CONTEXT_BLOB_BYTES + 1,
        maxBytes: MAX_AMA_CONTEXT_BLOB_BYTES,
      }),
    )
    expect(JSON.stringify(consoleWarnMock.mock.calls)).not.toContain('header-huge.md')

    // Negative skip decision is cached across subsequent reads within TTL.
    await searchWorkContextFromBlob('scheduler')
    expect(getBlobMock).toHaveBeenCalledTimes(1)
  })

  it('skips streamed blobs whose decoded payload exceeds 512 KiB', async () => {
    listBlobMock.mockResolvedValueOnce({
      blobs: [createListBlob('work/stream-huge.md', undefined, { size: 64 })],
      hasMore: false,
    })
    getBlobMock.mockResolvedValueOnce(
      createBlobResponse('a'.repeat(MAX_AMA_CONTEXT_BLOB_BYTES + 10)),
    )

    const result = await searchWorkContextFromBlob('aaaa')

    expect(result).toMatchObject({
      available: false,
      source: 'empty_files',
    })
    expect(consoleWarnMock).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'ama_context_blob_skipped_too_large',
        prefix: 'work/',
        sizeBytes: MAX_AMA_CONTEXT_BLOB_BYTES + 10,
        maxBytes: MAX_AMA_CONTEXT_BLOB_BYTES,
      }),
    )
    expect(JSON.stringify(consoleWarnMock.mock.calls)).not.toContain('stream-huge.md')
  })

  it('emits a sanitized warning when MAX_FILES_TO_READ truncates the listing', async () => {
    listBlobMock.mockResolvedValueOnce({
      blobs: Array.from({ length: 26 }, (_, index) =>
        createListBlob(`work/private-doc-${index}.md`),
      ),
      hasMore: false,
    })
    getBlobMock.mockImplementation(async () => createBlobResponse('scheduler details'))

    const result = await searchWorkContextFromBlob('scheduler')

    expect(result.available).toBe(true)
    expect(getBlobMock).toHaveBeenCalledTimes(25)
    expect(consoleWarnMock).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'ama_context_list_truncated',
        prefix: 'work/',
        maxFiles: 25,
      }),
    )
    expect(JSON.stringify(consoleWarnMock.mock.calls)).not.toContain('private-doc-')
  })

  it('does not let zero-hit chunks score from pathname matches alone', async () => {
    listBlobMock.mockResolvedValueOnce({
      blobs: [createListBlob('work/scheduler.md'), createListBlob('work/other.md')],
      hasMore: false,
    })
    const filler = 'x'.repeat(1700)
    getBlobMock.mockImplementation(async (pathname) => {
      if (pathname === 'work/scheduler.md') {
        return createBlobResponse(
          `Unrelated intro paragraph.\n\n${filler}\n\nActual scheduler architecture details.`,
        )
      }
      return createBlobResponse('Another scheduler note in a differently named file.')
    })

    const result = await searchWorkContextFromBlob('scheduler')

    expect(result.available).toBe(true)
    expect(result.matches).toHaveLength(2)
    expect(result.matches[0]?.pathname).toBe('work/scheduler.md')
    expect(result.matches[0]?.excerpt).toContain('Actual scheduler architecture details.')
    expect(result.matches[1]?.pathname).toBe('work/other.md')
    expect(result.content).not.toContain('Unrelated intro paragraph.')
  })

  it('returns blob_fetch_failed and logs sanitized structured JSON errors without private pathnames or raw messages', async () => {
    listBlobMock.mockResolvedValueOnce({
      blobs: [createListBlob('work/confidential-customer.md')],
      hasMore: false,
    })
    getBlobMock.mockRejectedValueOnce(
      Object.assign(new Error('secret token leaked in upstream message'), { code: 'ECONNRESET' }),
    )

    const result = await searchWorkContextFromBlob('customer')

    expect(result).toMatchObject({
      available: false,
      source: 'blob_fetch_failed',
      content: AMA_CONTEXT_UNAVAILABLE_MESSAGE,
    })
    expect(consoleErrorMock).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'ama_context_blob_fetch_failed',
        prefix: 'work/',
        errorName: 'Error',
        errorCode: 'ECONNRESET',
      }),
    )
    expect(JSON.stringify(consoleErrorMock.mock.calls)).not.toContain('confidential-customer.md')
    expect(JSON.stringify(consoleErrorMock.mock.calls)).not.toContain('secret token leaked')
  })

  it('keeps unchanged versioned blobs cached for 30 minutes across list refreshes', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))

    const unchangedBlob = createListBlob('work/stable-doc.md', undefined, {
      etag: 'stable-etag',
    })
    listBlobMock.mockResolvedValue({
      blobs: [unchangedBlob],
      hasMore: false,
    })
    getBlobMock
      .mockResolvedValueOnce(createBlobResponse('Stable scheduler architecture note.'))
      .mockResolvedValueOnce(createBlobResponse('Reloaded scheduler architecture note.'))

    const first = await searchWorkContextFromBlob('scheduler')
    expect(first.content).toContain('Stable scheduler architecture note.')
    expect(listBlobMock).toHaveBeenCalledTimes(1)
    expect(getBlobMock).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(AMA_CONTEXT_BLOB_CACHE_TTL_MS - 1)

    const second = await searchWorkContextFromBlob('scheduler')
    expect(second.content).toContain('Stable scheduler architecture note.')
    expect(listBlobMock).toHaveBeenCalledTimes(2)
    expect(getBlobMock).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(2)

    const third = await searchWorkContextFromBlob('scheduler')
    expect(third.content).toContain('Reloaded scheduler architecture note.')
    expect(listBlobMock).toHaveBeenCalledTimes(2)
    expect(getBlobMock).toHaveBeenCalledTimes(2)
  })

  it('evicts least-recently-used blobCache entries once 64 entries are exceeded', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))

    const makeDoc = (index: number) =>
      createListBlob(`work/lru-${String(index).padStart(2, '0')}.md`, undefined, {
        etag: `etag-${index}`,
      })
    const batch1 = Array.from({ length: 25 }, (_, i) => makeDoc(i))
    const batch2 = Array.from({ length: 25 }, (_, i) => makeDoc(i + 25))
    const batch3 = Array.from({ length: AMA_CONTEXT_BLOB_CACHE_MAX_ENTRIES - 50 }, (_, i) =>
      makeDoc(i + 50),
    )

    listBlobMock
      .mockResolvedValueOnce({ blobs: batch1, hasMore: false })
      .mockResolvedValueOnce({ blobs: batch2, hasMore: false })
      .mockResolvedValueOnce({ blobs: batch3, hasMore: false })
      .mockResolvedValueOnce({ blobs: [makeDoc(0)], hasMore: false })
      .mockResolvedValueOnce({
        blobs: [makeDoc(AMA_CONTEXT_BLOB_CACHE_MAX_ENTRIES)],
        hasMore: false,
      })
      .mockResolvedValueOnce({ blobs: [makeDoc(0), makeDoc(1)], hasMore: false })

    getBlobMock.mockImplementation(async (pathname) =>
      createBlobResponse(`scheduler details for ${pathname}`),
    )

    await searchWorkContextFromBlob('scheduler')
    vi.advanceTimersByTime(AMA_CONTEXT_CACHE_TTL_MS + 1)
    await searchWorkContextFromBlob('scheduler')
    vi.advanceTimersByTime(AMA_CONTEXT_CACHE_TTL_MS + 1)
    await searchWorkContextFromBlob('scheduler')
    expect(getBlobMock).toHaveBeenCalledTimes(AMA_CONTEXT_BLOB_CACHE_MAX_ENTRIES)

    // Access entry 0 so it becomes most-recently-used; entry 1 is now least-recently-used.
    vi.advanceTimersByTime(AMA_CONTEXT_CACHE_TTL_MS + 1)
    await searchWorkContextFromBlob('scheduler')
    expect(getBlobMock).toHaveBeenCalledTimes(AMA_CONTEXT_BLOB_CACHE_MAX_ENTRIES)

    // Inserting entry 64 must evict entry 1 (LRU), not entry 0.
    vi.advanceTimersByTime(AMA_CONTEXT_CACHE_TTL_MS + 1)
    await searchWorkContextFromBlob('scheduler')
    expect(getBlobMock).toHaveBeenCalledTimes(AMA_CONTEXT_BLOB_CACHE_MAX_ENTRIES + 1)

    vi.advanceTimersByTime(AMA_CONTEXT_CACHE_TTL_MS + 1)
    getBlobMock.mockClear()
    await searchWorkContextFromBlob('scheduler')

    expect(getBlobMock).toHaveBeenCalledTimes(1)
    expect(getBlobMock).toHaveBeenCalledWith('work/lru-01.md', {
      access: 'private',
      useCache: false,
      abortSignal: expect.any(AbortSignal),
    })
  })

  it('coalesces concurrent in-flight list and blob requests', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout')
    try {
      let resolveList: ((value: Awaited<ReturnType<typeof list>>) => void) | undefined
      let resolveBlob: ((value: Awaited<ReturnType<typeof getBlob>>) => void) | undefined

      listBlobMock.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveList = resolve
          }),
      )
      getBlobMock.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveBlob = resolve
          }),
      )

      const firstPromise = searchWorkContextFromBlob('scheduler')
      const secondPromise = searchWorkContextFromBlob('architecture')

      expect(listBlobMock).toHaveBeenCalledTimes(1)

      resolveList?.({
        blobs: [createListBlob('work/coalesced.md')],
        hasMore: false,
      })

      await vi.waitFor(() => {
        expect(getBlobMock).toHaveBeenCalledTimes(1)
      })

      resolveBlob?.(createBlobResponse('Coalesced scheduler architecture details.'))

      const [first, second] = await Promise.all([firstPromise, secondPromise])
      expect(first.available).toBe(true)
      expect(second.available).toBe(true)
      expect(listBlobMock).toHaveBeenCalledTimes(1)
      expect(getBlobMock).toHaveBeenCalledTimes(1)
      expect(timeoutSpy).toHaveBeenCalledWith(BLOB_REQUEST_TIMEOUT_MS)
    } finally {
      timeoutSpy.mockRestore()
    }
  })

  it('cleans up in-flight state and retries cleanly after a coalesced blob timeout failure', async () => {
    let rejectBlob: ((reason: unknown) => void) | undefined
    listBlobMock.mockResolvedValue({
      blobs: [createListBlob('work/timeout-doc.md')],
      hasMore: false,
    })
    getBlobMock
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectBlob = reject
          }),
      )
      .mockResolvedValueOnce(createBlobResponse('Recovered scheduler details.'))

    const failingOne = searchWorkContextFromBlob('scheduler')
    const failingTwo = searchWorkContextFromBlob('scheduler')

    await vi.waitFor(() => {
      expect(getBlobMock).toHaveBeenCalledTimes(1)
    })

    rejectBlob?.(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))

    const [failedOne, failedTwo] = await Promise.all([failingOne, failingTwo])
    expect(failedOne.source).toBe('blob_fetch_failed')
    expect(failedTwo.source).toBe('blob_fetch_failed')
    expect(consoleErrorMock).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'ama_context_blob_fetch_failed',
        prefix: 'work/',
        errorName: 'TimeoutError',
        errorCode: null,
      }),
    )

    const recovered = await searchWorkContextFromBlob('scheduler')
    expect(getBlobMock).toHaveBeenCalledTimes(2)
    expect(recovered.available).toBe(true)
    expect(recovered.content).toContain('Recovered scheduler details.')
  })

  it('does not direct users to retired Career or Projects pages in AMA_CONTEXT_UNAVAILABLE_MESSAGE', () => {
    expect(AMA_CONTEXT_UNAVAILABLE_MESSAGE).not.toMatch(
      /\b(?:career|projects)\s+(?:and\s+(?:career|projects)\s+)?pages?\b|\/(?:ama|career|projects)\b/i,
    )
    expect(AMA_CONTEXT_UNAVAILABLE_MESSAGE).toContain('public background here')
    expect(AMA_CONTEXT_UNAVAILABLE_MESSAGE).toContain('https://github.com/jsegov')
  })
})
