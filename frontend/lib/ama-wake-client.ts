export type AmaWakeUiState = 'idle' | 'warming' | 'warmed' | 'skipped' | 'failed'

export type AmaWakeFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

const VALID_WAKE_STATES = new Set<AmaWakeUiState>(['skipped', 'warmed', 'warming', 'failed'])

function isWakeResultState(value: unknown): value is Exclude<AmaWakeUiState, 'idle'> {
  return typeof value === 'string' && VALID_WAKE_STATES.has(value as AmaWakeUiState)
}

/**
 * Triggers a best-effort client wake call to `/api/chat/wake` on first user
 * intent. Defensively handles `204`, non-JSON payloads, non-OK HTTP responses,
 * and network errors so UI readiness tracking never throws.
 */
export async function wakeAmaInference(
  fetchImpl: AmaWakeFetch = globalThis.fetch,
  options?: { signal?: AbortSignal },
): Promise<AmaWakeUiState> {
  try {
    const init: RequestInit = options?.signal
      ? { method: 'POST', signal: options.signal }
      : { method: 'POST' }
    const response = await fetchImpl('/api/chat/wake', init)

    if (!response.ok) {
      return 'failed'
    }

    if (response.status === 204) {
      return 'skipped'
    }

    const contentType = response.headers.get('content-type')
    if (!contentType?.toLowerCase().includes('application/json')) {
      return 'skipped'
    }

    let data: unknown
    try {
      data = await response.json()
    } catch {
      return 'skipped'
    }

    if (typeof data === 'object' && data !== null && 'status' in data) {
      const status = (data as { status?: unknown }).status
      if (isWakeResultState(status)) {
        return status
      }
    }

    return 'skipped'
  } catch {
    return 'failed'
  }
}
