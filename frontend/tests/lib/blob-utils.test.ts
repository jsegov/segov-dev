import { describe, expect, it, vi } from 'vitest'
import {
  BLOB_REQUEST_TIMEOUT_MS,
  createBlobTimeoutSignal,
  getSanitizedErrorInfo,
  readStreamWithinLimit,
} from '@/lib/blob-utils'

describe('blob-utils', () => {
  it('creates an AbortSignal using AbortSignal.timeout with the default 10s limit', () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout')
    try {
      const signal = createBlobTimeoutSignal()
      expect(signal).toBeInstanceOf(AbortSignal)
      expect(timeoutSpy).toHaveBeenCalledWith(BLOB_REQUEST_TIMEOUT_MS)
      expect(BLOB_REQUEST_TIMEOUT_MS).toBe(10_000)

      const customSignal = createBlobTimeoutSignal(2_500)
      expect(customSignal).toBeInstanceOf(AbortSignal)
      expect(timeoutSpy).toHaveBeenCalledWith(2_500)
    } finally {
      timeoutSpy.mockRestore()
    }
  })

  it('extracts sanitized error names and codes without exposing error messages', () => {
    const codedError = Object.assign(new TypeError('sensitive token'), { code: 'ECONNRESET' })
    expect(getSanitizedErrorInfo(codedError)).toEqual({
      errorName: 'TypeError',
      errorCode: 'ECONNRESET',
    })

    const timeoutError = new DOMException('The operation timed out', 'TimeoutError')
    expect(getSanitizedErrorInfo(timeoutError)).toEqual({
      errorName: 'TimeoutError',
      errorCode: null,
    })

    expect(getSanitizedErrorInfo({ code: '503' })).toEqual({
      errorName: 'UnknownError',
      errorCode: '503',
    })

    expect(getSanitizedErrorInfo({ code: '' })).toEqual({
      errorName: 'UnknownError',
      errorCode: null,
    })

    expect(getSanitizedErrorInfo('raw secret string')).toEqual({
      errorName: 'UnknownError',
      errorCode: null,
    })
  })

  it('reads multi-chunk UTF-8 streams within the byte limit', async () => {
    const encoder = new TextEncoder()
    const bytes = encoder.encode('Hello 🌍 world')
    const splitIndex = 8 // splits the 4-byte emoji across chunks
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, splitIndex))
        controller.enqueue(bytes.slice(splitIndex))
        controller.close()
      },
    })

    const result = await readStreamWithinLimit(stream, bytes.byteLength)
    expect(result).toEqual({
      text: 'Hello 🌍 world',
      byteLength: bytes.byteLength,
    })
  })

  it('cancels the stream and reports exceeded when payload size passes maxBytes', async () => {
    const cancelSpy = vi.fn()
    let pulls = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1
        controller.enqueue(new Uint8Array([65, 66, 67]))
        if (pulls >= 3) {
          controller.close()
        }
      },
      cancel: cancelSpy,
    })

    const result = await readStreamWithinLimit(stream, 4)
    expect(result).toEqual({
      exceeded: true,
      byteLength: 6,
    })
    expect(cancelSpy).toHaveBeenCalledTimes(1)
  })
})
