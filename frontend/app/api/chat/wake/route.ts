import { createCrossOriginErrorResponse, isSameOriginRequest } from '@/lib/ama-request-guard'
import { getAmaStreamErrorDetails } from '@/lib/ama-stream-diagnostics'
import { wakeAmaInferenceEndpoint, type AmaWakeResult } from '@/lib/ama-wake'

export const runtime = 'nodejs'
export const maxDuration = 60

interface InFlightWake {
  controller: AbortController
  promise: Promise<AmaWakeResult>
  activeCallers: number
}

let inFlightWake: InFlightWake | null = null

const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store',
} as const

function createAbortedResponse(): Response {
  return new Response(null, {
    status: 499,
    headers: NO_STORE_HEADERS,
  })
}

function getOrStartWake(): InFlightWake {
  if (inFlightWake) {
    inFlightWake.activeCallers += 1
    return inFlightWake
  }

  const controller = new AbortController()
  const entry: InFlightWake = {
    controller,
    activeCallers: 1,
    promise: wakeAmaInferenceEndpoint({ signal: controller.signal }).finally(() => {
      if (inFlightWake === entry) {
        inFlightWake = null
      }
    }),
  }

  entry.promise.catch(() => undefined)
  inFlightWake = entry
  return entry
}

function waitForWake(entry: InFlightWake, signal?: AbortSignal): Promise<AmaWakeResult | null> {
  if (!signal) {
    return entry.promise.finally(() => {
      entry.activeCallers -= 1
    })
  }

  return new Promise<AmaWakeResult | null>((resolve, reject) => {
    let settled = false

    const cleanup = () => {
      signal.removeEventListener('abort', onAbort)
    }

    const onAbort = () => {
      if (settled) {
        return
      }
      settled = true
      cleanup()
      entry.activeCallers -= 1
      if (entry.activeCallers <= 0) {
        if (inFlightWake === entry) {
          inFlightWake = null
        }
        entry.controller.abort(signal.reason)
      }
      resolve(null)
    }

    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) {
      onAbort()
      return
    }

    entry.promise.then(
      (status) => {
        if (settled) {
          return
        }
        settled = true
        cleanup()
        entry.activeCallers -= 1
        resolve(status)
      },
      (error) => {
        if (settled) {
          return
        }
        settled = true
        cleanup()
        entry.activeCallers -= 1
        if (signal.aborted) {
          resolve(null)
          return
        }
        reject(error)
      },
    )
  })
}

/**
 * Fired (fire-and-forget) by the chat UI on first chat intent (input focus,
 * typing, or prompt interaction) so a scale-to-zero inference container boots
 * while the visitor composes their first message.
 * Modal app.server returns 503 as soon as the cold container starts restoring,
 * so this route reports `warming` quickly; the chat route performs the bounded
 * readiness poll if the visitor submits before restoration completes.
 *
 * Exposure note: this is unauthenticated and can spin up a GPU container,
 * but same-origin checks block cross-site browser triggers and Modal proxy
 * auth still rejects anyone hitting the endpoint URL directly.
 */
export async function POST(req: Request) {
  if (!isSameOriginRequest(req)) {
    return createCrossOriginErrorResponse()
  }

  const signal = req.signal
  if (signal?.aborted) {
    return createAbortedResponse()
  }

  const entry = getOrStartWake()
  try {
    const status = await waitForWake(entry, signal)
    if (status === null) {
      return createAbortedResponse()
    }

    return Response.json({ status }, { headers: NO_STORE_HEADERS })
  } catch (error) {
    if (signal?.aborted) {
      return createAbortedResponse()
    }
    console.error(
      JSON.stringify({
        event: 'ama_wake_route_error',
        ...getAmaStreamErrorDetails(error, 'request'),
      }),
    )
    return Response.json({ status: 'failed' }, { status: 500, headers: NO_STORE_HEADERS })
  }
}
