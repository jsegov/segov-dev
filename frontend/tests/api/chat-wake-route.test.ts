// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AmaWakeResult } from '@/lib/ama-wake'

const { wakeAmaInferenceEndpointMock } = vi.hoisted(() => ({
  wakeAmaInferenceEndpointMock: vi.fn(),
}))

vi.mock('@/lib/ama-wake', () => ({
  wakeAmaInferenceEndpoint: wakeAmaInferenceEndpointMock,
}))

import { POST } from '@/app/api/chat/wake/route'

describe('/api/chat/wake route', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns wake status JSON with Cache-Control: no-store', async () => {
    wakeAmaInferenceEndpointMock.mockResolvedValueOnce('warmed')

    const response = await POST(new Request('http://localhost/api/chat/wake', { method: 'POST' }))

    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(await response.json()).toEqual({ status: 'warmed' })
    expect(wakeAmaInferenceEndpointMock).toHaveBeenCalledTimes(1)
    expect(wakeAmaInferenceEndpointMock).toHaveBeenCalledWith({
      signal: expect.any(AbortSignal),
    })
  })

  it('propagates client abort into wakeAmaInferenceEndpoint and returns 499 with no-store', async () => {
    let observedSignal: AbortSignal | undefined
    wakeAmaInferenceEndpointMock.mockImplementationOnce(
      ({ signal }: { signal?: AbortSignal }) =>
        new Promise<AmaWakeResult>((_resolve, reject) => {
          observedSignal = signal
          signal?.addEventListener('abort', () => {
            reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
          })
        }),
    )

    const controller = new AbortController()
    const responsePromise = POST(
      new Request('http://localhost/api/chat/wake', {
        method: 'POST',
        signal: controller.signal,
      }),
    )

    await vi.waitFor(() => {
      expect(observedSignal).toBeDefined()
    })

    controller.abort(new DOMException('client disconnected', 'AbortError'))

    const response = await responsePromise
    expect(response.status).toBe(499)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(observedSignal?.aborted).toBe(true)
  })

  it('returns 499 immediately without probing when the request is already aborted', async () => {
    const controller = new AbortController()
    controller.abort(new DOMException('already aborted', 'AbortError'))

    const response = await POST(
      new Request('http://localhost/api/chat/wake', {
        method: 'POST',
        signal: controller.signal,
      }),
    )

    expect(response.status).toBe(499)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(wakeAmaInferenceEndpointMock).not.toHaveBeenCalled()
  })

  it('coalesces concurrent wake probes and keeps the shared probe alive if only one caller aborts', async () => {
    let resolveWake: ((status: AmaWakeResult) => void) | undefined
    let observedSignal: AbortSignal | undefined
    wakeAmaInferenceEndpointMock.mockImplementationOnce(
      ({ signal }: { signal?: AbortSignal }) =>
        new Promise<AmaWakeResult>((resolve) => {
          observedSignal = signal
          resolveWake = resolve
        }),
    )

    const controllerA = new AbortController()
    const controllerB = new AbortController()

    const responsePromiseA = POST(
      new Request('http://localhost/api/chat/wake', {
        method: 'POST',
        signal: controllerA.signal,
      }),
    )
    const responsePromiseB = POST(
      new Request('http://localhost/api/chat/wake', {
        method: 'POST',
        signal: controllerB.signal,
      }),
    )

    expect(wakeAmaInferenceEndpointMock).toHaveBeenCalledTimes(1)

    controllerA.abort(new DOMException('caller A navigated away', 'AbortError'))
    const responseA = await responsePromiseA
    expect(responseA.status).toBe(499)
    expect(responseA.headers.get('Cache-Control')).toBe('no-store')
    expect(observedSignal?.aborted).toBe(false)

    resolveWake!('warming')
    const responseB = await responsePromiseB
    expect(responseB.status).toBe(200)
    expect(responseB.headers.get('Cache-Control')).toBe('no-store')
    expect(await responseB.json()).toEqual({ status: 'warming' })
  })

  it('aborts the shared probe when all coalesced callers abort and starts fresh on the next request', async () => {
    let firstSignal: AbortSignal | undefined
    wakeAmaInferenceEndpointMock
      .mockImplementationOnce(
        ({ signal }: { signal?: AbortSignal }) =>
          new Promise<AmaWakeResult>((_resolve, reject) => {
            firstSignal = signal
            signal?.addEventListener('abort', () => {
              reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
            })
          }),
      )
      .mockResolvedValueOnce('warmed')

    const controllerA = new AbortController()
    const controllerB = new AbortController()

    const responsePromiseA = POST(
      new Request('http://localhost/api/chat/wake', {
        method: 'POST',
        signal: controllerA.signal,
      }),
    )
    const responsePromiseB = POST(
      new Request('http://localhost/api/chat/wake', {
        method: 'POST',
        signal: controllerB.signal,
      }),
    )

    controllerA.abort()
    expect(firstSignal?.aborted).toBe(false)

    controllerB.abort()
    const [responseA, responseB] = await Promise.all([responsePromiseA, responsePromiseB])
    expect(responseA.status).toBe(499)
    expect(responseB.status).toBe(499)
    expect(firstSignal?.aborted).toBe(true)

    const freshResponse = await POST(
      new Request('http://localhost/api/chat/wake', { method: 'POST' }),
    )
    expect(freshResponse.status).toBe(200)
    expect(await freshResponse.json()).toEqual({ status: 'warmed' })
    expect(wakeAmaInferenceEndpointMock).toHaveBeenCalledTimes(2)
  })

  it('rejects cross-site browser wake requests with 403 before starting a wake probe', async () => {
    const crossSiteFetch = await POST(
      new Request('https://www.segov.dev/api/chat/wake', {
        method: 'POST',
        headers: { 'Sec-Fetch-Site': 'cross-site' },
      }),
    )
    expect(crossSiteFetch.status).toBe(403)
    expect(crossSiteFetch.headers.get('X-Ama-Error-Kind')).toBeNull()
    expect(crossSiteFetch.headers.get('Cache-Control')).toBe('no-store')
    expect(await crossSiteFetch.json()).toEqual({
      error: 'Cross-site requests are not allowed.',
    })

    const mismatchedOrigin = await POST(
      new Request('https://www.segov.dev/api/chat/wake', {
        method: 'POST',
        headers: { Origin: 'https://evil.example' },
      }),
    )
    expect(mismatchedOrigin.status).toBe(403)
    expect(mismatchedOrigin.headers.get('Cache-Control')).toBe('no-store')
    expect(await mismatchedOrigin.json()).toEqual({
      error: 'Cross-site requests are not allowed.',
    })
    expect(wakeAmaInferenceEndpointMock).not.toHaveBeenCalled()
  })

  it('allows same-origin wake requests including proxied production and preview hosts', async () => {
    wakeAmaInferenceEndpointMock.mockResolvedValueOnce('warmed')

    const response = await POST(
      new Request('http://localhost:3000/api/chat/wake', {
        method: 'POST',
        headers: {
          Origin: 'https://www.segov.dev',
          'Sec-Fetch-Site': 'same-origin',
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-Host': 'www.segov.dev',
        },
      }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ status: 'warmed' })
    expect(wakeAmaInferenceEndpointMock).toHaveBeenCalledTimes(1)
  })

  it('logs sanitized structured error details when wake throws unexpectedly', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    wakeAmaInferenceEndpointMock.mockRejectedValueOnce(new TypeError('Failed to fetch secret-url'))

    const response = await POST(new Request('http://localhost/api/chat/wake', { method: 'POST' }))

    expect(response.status).toBe(500)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(await response.json()).toEqual({ status: 'failed' })
    expect(errorSpy).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(errorSpy.mock.calls[0]?.[0]))).toEqual({
      event: 'ama_wake_route_error',
      errorType: 'TypeError',
      errorKind: 'network',
      retryable: true,
    })
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('secret-url')
    errorSpy.mockRestore()
  })
})
