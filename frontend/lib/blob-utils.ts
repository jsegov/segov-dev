export const BLOB_REQUEST_TIMEOUT_MS = 10_000

export function createBlobTimeoutSignal(timeoutMs = BLOB_REQUEST_TIMEOUT_MS): AbortSignal {
  return AbortSignal.timeout(timeoutMs)
}

export function getSanitizedErrorInfo(error: unknown): {
  errorName: string
  errorCode: string | null
} {
  const isErrorLike =
    error instanceof Error || (typeof DOMException !== 'undefined' && error instanceof DOMException)
  const errorName = isErrorLike && error.name ? error.name : 'UnknownError'
  const rawCode =
    error !== null && typeof error === 'object' && 'code' in error
      ? (error as { code?: unknown }).code
      : undefined
  const errorCode = typeof rawCode === 'string' && rawCode ? rawCode : null
  return { errorName, errorCode }
}

export async function readStreamWithinLimit(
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
