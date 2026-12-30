import { afterEach, describe, expect, it, vi } from 'vitest'
import { wakeAmaInference } from '@/lib/ama-wake-client'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('wakeAmaInference', () => {
  it.each(['warmed', 'warming', 'skipped', 'failed'] as const)(
    'returns %s when POST /api/chat/wake responds with JSON status',
    async (status) => {
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(Response.json({ status }, { status: 200 }))

      const result = await wakeAmaInference()

      expect(result).toBe(status)
      expect(fetchSpy).toHaveBeenCalledTimes(1)
      expect(fetchSpy).toHaveBeenCalledWith('/api/chat/wake', { method: 'POST' })
    },
  )

  it.each([
    ['204 No Content', () => new Response(null, { status: 204 })],
    [
      'text/plain 200',
      () =>
        new Response('{"status":"warmed"}', {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        }),
    ],
    ['empty 200 without content-type', () => new Response(null, { status: 200 })],
    [
      'malformed JSON',
      () =>
        new Response('{not-json', {
          status: 200,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        }),
    ],
    ['unrecognized status value', () => Response.json({ status: 'idle' }, { status: 200 })],
    ['JSON null body', () => Response.json(null, { status: 200 })],
  ] as const)('returns skipped for %s responses', async (_label, createResponse) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(createResponse())

    await expect(wakeAmaInference()).resolves.toBe('skipped')
  })

  it.each([403, 500, 503])('returns failed for non-OK HTTP %s responses', async (status) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ status: 'warming' }, { status }),
    )

    await expect(wakeAmaInference()).resolves.toBe('failed')
  })

  it('returns failed when fetch rejects with a network error', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'))

    await expect(wakeAmaInference()).resolves.toBe('failed')
  })

  it('forwards an optional AbortSignal to fetch and returns failed cleanly when aborted', async () => {
    const controller = new AbortController()
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      const signal = init?.signal
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener(
          'abort',
          () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError')),
          { once: true },
        )
      })
    })

    const wakePromise = wakeAmaInference({ signal: controller.signal })
    expect(fetchSpy).toHaveBeenCalledWith('/api/chat/wake', {
      method: 'POST',
      signal: controller.signal,
    })

    controller.abort(new DOMException('unmounted', 'AbortError'))
    await expect(wakePromise).resolves.toBe('failed')
  })
})
