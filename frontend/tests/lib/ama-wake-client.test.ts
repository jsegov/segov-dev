import { afterEach, describe, expect, it, vi } from 'vitest'
import { wakeAmaInference, type AmaWakeFetch } from '@/lib/ama-wake-client'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('wakeAmaInference', () => {
  it.each(['warmed', 'warming', 'skipped', 'failed'] as const)(
    'returns %s when POST /api/chat/wake responds with JSON status',
    async (status) => {
      const fetchMock = vi
        .fn<AmaWakeFetch>()
        .mockResolvedValue(Response.json({ status }, { status: 200 }))

      const result = await wakeAmaInference(fetchMock)

      expect(result).toBe(status)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(fetchMock).toHaveBeenCalledWith('/api/chat/wake', { method: 'POST' })
    },
  )

  it('passes an optional AbortSignal to fetch when provided', async () => {
    const controller = new AbortController()
    const fetchMock = vi
      .fn<AmaWakeFetch>()
      .mockResolvedValue(Response.json({ status: 'warmed' }, { status: 200 }))

    const result = await wakeAmaInference(fetchMock, { signal: controller.signal })

    expect(result).toBe('warmed')
    expect(fetchMock).toHaveBeenCalledWith('/api/chat/wake', {
      method: 'POST',
      signal: controller.signal,
    })
  })

  it('uses globalThis.fetch when no fetchImpl is provided', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ status: 'warmed' }, { status: 200 }))

    const result = await wakeAmaInference()

    expect(result).toBe('warmed')
    expect(fetchSpy).toHaveBeenCalledWith('/api/chat/wake', { method: 'POST' })
  })

  it('returns skipped for 204 No Content responses', async () => {
    const fetchMock = vi.fn<AmaWakeFetch>().mockResolvedValue(new Response(null, { status: 204 }))

    await expect(wakeAmaInference(fetchMock)).resolves.toBe('skipped')
  })

  it('returns skipped for non-JSON 200 responses', async () => {
    const plainTextFetch = vi
      .fn<AmaWakeFetch>()
      .mockResolvedValue(
        new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } }),
      )
    const emptyBodyFetch = vi
      .fn<AmaWakeFetch>()
      .mockResolvedValue(new Response(null, { status: 200 }))

    await expect(wakeAmaInference(plainTextFetch)).resolves.toBe('skipped')
    await expect(wakeAmaInference(emptyBodyFetch)).resolves.toBe('skipped')
  })

  it('returns skipped for malformed JSON or unrecognized status values', async () => {
    const malformedJsonFetch = vi.fn<AmaWakeFetch>().mockResolvedValue(
      new Response('{not-json', {
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      }),
    )
    const unknownStatusFetch = vi
      .fn<AmaWakeFetch>()
      .mockResolvedValue(Response.json({ status: 'idle' }, { status: 200 }))
    const nullBodyFetch = vi
      .fn<AmaWakeFetch>()
      .mockResolvedValue(Response.json(null, { status: 200 }))

    await expect(wakeAmaInference(malformedJsonFetch)).resolves.toBe('skipped')
    await expect(wakeAmaInference(unknownStatusFetch)).resolves.toBe('skipped')
    await expect(wakeAmaInference(nullBodyFetch)).resolves.toBe('skipped')
  })

  it.each([403, 500, 503])('returns failed for non-OK HTTP %s responses', async (status) => {
    const fetchMock = vi
      .fn<AmaWakeFetch>()
      .mockResolvedValue(Response.json({ status: 'warming' }, { status }))

    await expect(wakeAmaInference(fetchMock)).resolves.toBe('failed')
  })

  it('returns failed when fetch rejects with a network error', async () => {
    const fetchMock = vi.fn<AmaWakeFetch>().mockRejectedValue(new TypeError('Failed to fetch'))

    await expect(wakeAmaInference(fetchMock)).resolves.toBe('failed')
  })
})
