import { expect, test as base, type Page } from '@playwright/test'

export const storageKey = 'segov-dev:ama:v1'

export type WakeFixtureStatus = 'warmed' | 'warming' | 'skipped' | 'failed'

export interface ChatFixtureOptions {
  responses?: string[]
  finishDelayMs?: number
  manualFinish?: boolean
  wakeStatus?: WakeFixtureStatus
  wakeDelayMs?: number
  stepCount?: number
  stepDelayMs?: number
  manualSteps?: boolean
}

export interface ChatFixtureCounts {
  chatRequests: number
  wakeRequests: number
}

type FixtureWindow = Window & {
  __amaFinishFixtureResponse?: () => void
  __amaAdvanceFixtureStep?: () => void
  __amaFixtureCounts?: ChatFixtureCounts
}

export async function completeChatFixture(page: Page) {
  await expect
    .poll(() => page.evaluate(() => !!(window as FixtureWindow).__amaFinishFixtureResponse))
    .toBe(true)
  await page.evaluate(() => (window as FixtureWindow).__amaFinishFixtureResponse?.())
}

export async function advanceChatFixtureStep(page: Page) {
  await expect
    .poll(() => page.evaluate(() => !!(window as FixtureWindow).__amaAdvanceFixtureStep))
    .toBe(true)
  await page.evaluate(() => (window as FixtureWindow).__amaAdvanceFixtureStep?.())
}

export async function getChatFixtureCounts(page: Page): Promise<ChatFixtureCounts> {
  return page.evaluate(
    () => (window as FixtureWindow).__amaFixtureCounts ?? { chatRequests: 0, wakeRequests: 0 },
  )
}

export const test = base.extend<{ pageErrors: Error[] }>({
  pageErrors: [
    async ({ page }, use) => {
      const errors: Error[] = []
      page.on('pageerror', (error) => errors.push(error))
      await use(errors)
      expect(errors, 'No uncaught browser errors').toEqual([])
    },
    { auto: true },
  ],
})

// Exercise the real chat transport and UI with deterministic browser-side SSE.
// Only chat/wake requests are replaced; no model or private content is accessed.
export async function installChatFixture(page: Page, options: ChatFixtureOptions = {}) {
  await page.addInitScript(
    ({
      responses,
      finishDelayMs,
      manualFinish,
      wakeStatus,
      wakeDelayMs,
      stepCount,
      stepDelayMs,
      manualSteps,
    }) => {
      const originalFetch = window.fetch.bind(window)
      const fixtureWindow = window as FixtureWindow
      const counts: ChatFixtureCounts = { chatRequests: 0, wakeRequests: 0 }
      fixtureWindow.__amaFixtureCounts = counts
      let requestCount = 0

      const waitWithAbort = (delayMs: number, signal?: AbortSignal) =>
        new Promise<void>((resolve, reject) => {
          if (signal?.aborted) {
            reject(new DOMException('The request was aborted', 'AbortError'))
            return
          }
          const onAbort = () => {
            clearTimeout(timer)
            reject(new DOMException('The request was aborted', 'AbortError'))
          }
          const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort)
            resolve()
          }, delayMs)
          signal?.addEventListener('abort', onAbort, { once: true })
        })

      const waitForPreResponseGate = (signal?: AbortSignal) =>
        new Promise<void>((resolve, reject) => {
          if (signal?.aborted) {
            reject(new DOMException('The request was aborted', 'AbortError'))
            return
          }
          const onAbort = () => {
            delete fixtureWindow.__amaAdvanceFixtureStep
            reject(new DOMException('The request was aborted', 'AbortError'))
          }
          signal?.addEventListener('abort', onAbort, { once: true })
          fixtureWindow.__amaAdvanceFixtureStep = () => {
            delete fixtureWindow.__amaAdvanceFixtureStep
            signal?.removeEventListener('abort', onAbort)
            resolve()
          }
        })

      window.fetch = async (input, init) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
          window.location.href,
        )
        if (url.origin !== window.location.origin) {
          return originalFetch(input, init)
        }

        const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)

        if (url.pathname === '/api/chat/wake') {
          counts.wakeRequests += 1
          if (wakeDelayMs > 0) {
            await waitWithAbort(wakeDelayMs, signal)
          }
          return Response.json(
            { status: wakeStatus },
            { status: 200, headers: { 'Cache-Control': 'no-store' } },
          )
        }
        if (url.pathname !== '/api/chat') {
          return originalFetch(input, init)
        }

        counts.chatRequests += 1
        if (manualSteps) {
          await waitForPreResponseGate(signal)
        }

        const text = responses[Math.min(requestCount++, responses.length - 1)]
        const textId = `text-${requestCount}`
        const totalSteps = Math.max(1, stepCount)
        const splitIndex = Math.min(16, text.length)
        const firstDelta = text.slice(0, splitIndex)
        const remainingDelta = text.slice(splitIndex)
        const encoder = new TextEncoder()
        let cleanup = () => {}
        let markEnded = () => {}

        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            let ended = false
            const timers: ReturnType<typeof setTimeout>[] = []
            let cancelPendingWait: (() => void) | null = null

            const emit = (chunk: unknown) => {
              if (!ended) {
                controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`))
              }
            }

            const abort = () => {
              if (ended) {
                return
              }
              ended = true
              cleanup()
              controller.error(new DOMException('The request was aborted', 'AbortError'))
            }

            markEnded = () => {
              ended = true
            }

            cleanup = () => {
              timers.forEach(clearTimeout)
              timers.length = 0
              cancelPendingWait?.()
              cancelPendingWait = null
              signal?.removeEventListener('abort', abort)
              delete fixtureWindow.__amaFinishFixtureResponse
              delete fixtureWindow.__amaAdvanceFixtureStep
            }

            const waitStreamDelay = (delayMs: number) =>
              new Promise<boolean>((resolve) => {
                if (ended) {
                  resolve(false)
                  return
                }
                const timer = setTimeout(() => {
                  cancelPendingWait = null
                  resolve(!ended)
                }, delayMs)
                timers.push(timer)
                cancelPendingWait = () => {
                  clearTimeout(timer)
                  resolve(false)
                }
              })

            const waitStreamGate = () =>
              new Promise<boolean>((resolve) => {
                if (ended) {
                  resolve(false)
                  return
                }
                const finishGate = (proceed: boolean) => {
                  delete fixtureWindow.__amaAdvanceFixtureStep
                  cancelPendingWait = null
                  resolve(proceed && !ended)
                }
                fixtureWindow.__amaAdvanceFixtureStep = () => finishGate(true)
                cancelPendingWait = () => finishGate(false)
              })

            signal?.addEventListener('abort', abort, { once: true })
            if (signal?.aborted) {
              abort()
              return
            }

            const finish = () => {
              if (ended) {
                return
              }
              if (remainingDelta) {
                emit({ type: 'text-delta', id: textId, delta: remainingDelta })
              }
              emit({ type: 'text-end', id: textId })
              emit({ type: 'finish-step' })
              emit({ type: 'finish', finishReason: 'stop' })
              controller.enqueue(encoder.encode('data: [DONE]\n\n'))
              ended = true
              cleanup()
              controller.close()
            }

            const runStream = async () => {
              emit({ type: 'start' })
              emit({ type: 'start-step' })

              for (let step = 2; step <= totalSteps; step += 1) {
                const ok = manualSteps ? await waitStreamGate() : await waitStreamDelay(stepDelayMs)
                if (!ok || ended) {
                  return
                }
                emit({ type: 'finish-step' })
                emit({ type: 'start-step' })
              }

              const okBeforeText = manualSteps
                ? await waitStreamGate()
                : await waitStreamDelay(stepDelayMs)
              if (!okBeforeText || ended) {
                return
              }

              emit({ type: 'text-start', id: textId })
              if (firstDelta) {
                emit({ type: 'text-delta', id: textId, delta: firstDelta })
              }

              if (manualFinish) {
                fixtureWindow.__amaFinishFixtureResponse = finish
              } else {
                timers.push(setTimeout(finish, finishDelayMs))
              }
            }

            void runStream()
          },
          cancel() {
            markEnded()
            cleanup()
          },
        })

        return new Response(body, {
          headers: {
            'Content-Type': 'text/event-stream',
            'x-vercel-ai-ui-message-stream': 'v1',
          },
        })
      }
    },
    {
      responses: options.responses ?? ['A complete answer about engineering.'],
      finishDelayMs: options.finishDelayMs ?? 250,
      manualFinish: options.manualFinish ?? false,
      wakeStatus: options.wakeStatus ?? 'warmed',
      wakeDelayMs: options.wakeDelayMs ?? 0,
      stepCount: options.stepCount ?? 1,
      stepDelayMs: options.stepDelayMs ?? 40,
      manualSteps: options.manualSteps ?? false,
    },
  )
}
