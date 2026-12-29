import React, { Profiler } from 'react'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AmaWorkspace } from '@/components/ama/ama-workspace'
import { FALLBACK_AMA_INTRO, type AmaIntroData } from '@/lib/ama-intro'

vi.mock('@/components/navbar', () => ({
  Navbar: () => <div data-testid="navbar" />,
}))

const INTRO_FIXTURE: AmaIntroData = {
  ...FALLBACK_AMA_INTRO,
  source: 'edge_config',
  headline: 'Senior Software Engineer',
  careerSummary: 'Currently Senior Software Engineer at Acme Corp (since Jan 2024).',
}

function createMemoryStorage() {
  const store = new Map<string, string>()
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value)
    },
    removeItem: (key: string) => {
      store.delete(key)
    },
    clear: () => {
      store.clear()
    },
  }
}

function mockReducedMotion(matches: boolean) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)' ? matches : false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  })
}

function encodeSseEvents(events: Array<Record<string, unknown>>, done = false): Uint8Array {
  const wire = `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}${done ? 'data: [DONE]\n\n' : ''}`
  return new TextEncoder().encode(wire)
}

function createHighChunkTextStreamResponse(
  pacedChunkCount: number,
  burstChunkCount: number,
): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      void (async () => {
        controller.enqueue(
          encodeSseEvents([
            { type: 'start', messageId: 'assistant-high-chunk' },
            { type: 'start-step' },
            { type: 'text-start', id: 'answer-text' },
          ]),
        )

        // Emit rapid chunks across separate macrotask turns inside a single 50ms
        // throttle window so unthrottled subscribers commit once per chunk while
        // experimental_throttle: 50 coalesces them.
        for (let index = 0; index < pacedChunkCount; index += 1) {
          await new Promise<void>((resolve) => {
            setImmediate(resolve)
          })
          controller.enqueue(
            encodeSseEvents([{ type: 'text-delta', id: 'answer-text', delta: 'p' }]),
          )
        }

        // Follow with >60 text-delta events in a single network buffer.
        controller.enqueue(
          encodeSseEvents(
            [
              ...Array.from({ length: burstChunkCount }, () => ({
                type: 'text-delta',
                id: 'answer-text',
                delta: 'b',
              })),
              { type: 'text-delta', id: 'answer-text', delta: ' Final answer survived.' },
              { type: 'text-end', id: 'answer-text' },
              { type: 'finish-step' },
              { type: 'finish', finishReason: 'stop' },
            ],
            true,
          ),
        )
        controller.close()
      })()
    },
  })

  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream',
      'X-Ama-Trace-Id': '11111111-1111-4111-8111-111111111111',
    },
  })
}

function createErroredSseResponse(): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        encodeSseEvents([
          { type: 'start', messageId: 'assistant-wire-error' },
          { type: 'start-step' },
          { type: 'text-start', id: 'answer-text' },
          { type: 'text-delta', id: 'answer-text', delta: 'Partial before drop' },
        ]),
      )
      setImmediate(() => {
        controller.error(new TypeError('network socket lost: secret-upstream-token'))
      })
    },
  })

  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream',
      'X-Ama-Trace-Id': '22222222-2222-4222-8222-222222222222',
    },
  })
}

describe('AmaWorkspace real useChat transport stream regressions', () => {
  const originalFetch = globalThis.fetch
  const originalMatchMedia = window.matchMedia

  beforeEach(() => {
    Object.defineProperty(window, 'localStorage', {
      value: createMemoryStorage(),
      configurable: true,
    })
    Object.defineProperty(window, 'sessionStorage', {
      value: createMemoryStorage(),
      configurable: true,
    })
    mockReducedMotion(true)
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    globalThis.fetch = originalFetch
    Object.defineProperty(window, 'matchMedia', {
      value: originalMatchMedia,
      writable: true,
      configurable: true,
    })
  })

  it('coalesces rapid and >60-chunk text-delta bursts through real useChat and logs wire finish telemetry', async () => {
    const pacedChunkCount = 24
    const burstChunkCount = 64
    const expectedAnswer = `${'p'.repeat(pacedChunkCount)}${'b'.repeat(burstChunkCount)} Final answer survived.`

    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    globalThis.fetch = vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input)
      if (url === '/api/chat/wake') {
        return Promise.resolve(Response.json({ status: 'warmed' }, { status: 200 }))
      }
      if (url === '/api/chat') {
        return Promise.resolve(createHighChunkTextStreamResponse(pacedChunkCount, burstChunkCount))
      }
      throw new Error(`Unexpected fetch URL: ${url}`)
    })

    let countingRenders = false
    let streamUpdateCount = 0
    const { container } = render(
      <Profiler
        id="ama-workspace"
        onRender={(_id, phase) => {
          if (countingRenders && phase === 'update') {
            streamUpdateCount += 1
          }
        }}
      >
        <AmaWorkspace intro={INTRO_FIXTURE} />
      </Profiler>,
    )

    const input = screen.getByRole('textbox', { name: 'Ask a question' })
    fireEvent.change(input, { target: { value: 'Test high-frequency stream' } })

    countingRenders = true
    fireEvent.submit(input.closest('form')!)

    await waitFor(() => {
      const assistantBubble = container.querySelector('[data-message-role="assistant"]')
      expect(assistantBubble).toHaveTextContent(expectedAnswer)
      expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument()
    })

    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(errorSpy).not.toHaveBeenCalled()
    // Without experimental_throttle: 50, the 24 macrotask-paced deltas trigger
    // 24+ React commits before the final burst even arrives.
    expect(streamUpdateCount).toBeLessThan(pacedChunkCount)

    const wireFinishLog = infoSpy.mock.calls
      .map(([entry]) => JSON.parse(String(entry)) as Record<string, unknown>)
      .find((entry) => entry.event === 'ama_client_sse_wire_finish')
    expect(wireFinishLog).toEqual(
      expect.objectContaining({
        event: 'ama_client_sse_wire_finish',
        streamBoundary: 'public',
        traceId: '11111111-1111-4111-8111-111111111111',
        outcome: 'upstream_closed',
      }),
    )
    expect(JSON.stringify(infoSpy.mock.calls)).not.toContain('Final answer survived.')
  })

  it.each([
    [429, 'rate_limit'],
    [500, 'provider_unavailable'],
    [503, 'provider_unavailable'],
  ] as const)(
    'sanitizes HTTP %s error responses through DefaultChatTransport without leaking upstream bodies',
    async (status, expectedErrorKind) => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      vi.spyOn(console, 'info').mockImplementation(() => undefined)

      globalThis.fetch = vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input)
        if (url === '/api/chat/wake') {
          return Promise.resolve(Response.json({ status: 'warmed' }, { status: 200 }))
        }
        if (url === '/api/chat') {
          return Promise.resolve(
            new Response('<html>upstream secret stack trace</html>', {
              status,
              headers: { 'Content-Type': 'text/html' },
            }),
          )
        }
        throw new Error(`Unexpected fetch URL: ${url}`)
      })

      render(<AmaWorkspace intro={INTRO_FIXTURE} />)

      const input = screen.getByRole('textbox', { name: 'Ask a question' })
      fireEvent.change(input, { target: { value: 'Trigger HTTP error' } })
      fireEvent.submit(input.closest('form')!)

      const alert = await screen.findByRole('alert')
      expect(alert).toHaveTextContent('Model temporarily unavailable')
      expect(within(alert).getByRole('button', { name: 'Retry' })).toBeInTheDocument()
      expect(alert.textContent).not.toContain('upstream secret stack trace')

      const uiErrorLog = errorSpy.mock.calls
        .map(([entry]) => JSON.parse(String(entry)) as Record<string, unknown>)
        .find((entry) => entry.event === 'ama_client_ui_stream_error')
      expect(uiErrorLog).toEqual(
        expect.objectContaining({
          event: 'ama_client_ui_stream_error',
          errorKind: expectedErrorKind,
          retryable: true,
        }),
      )
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('upstream secret stack trace')
    },
  )

  it('logs sanitized ama_client_sse_wire_error and shows retryable alert when an active SSE stream errors', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'info').mockImplementation(() => undefined)

    globalThis.fetch = vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input)
      if (url === '/api/chat/wake') {
        return Promise.resolve(Response.json({ status: 'warmed' }, { status: 200 }))
      }
      if (url === '/api/chat') {
        return Promise.resolve(createErroredSseResponse())
      }
      throw new Error(`Unexpected fetch URL: ${url}`)
    })

    render(<AmaWorkspace intro={INTRO_FIXTURE} />)

    const input = screen.getByRole('textbox', { name: 'Ask a question' })
    fireEvent.change(input, { target: { value: 'Trigger mid-stream error' } })
    fireEvent.submit(input.closest('form')!)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Connection interrupted')
    expect(within(alert).getByRole('button', { name: 'Retry' })).toBeInTheDocument()
    expect(alert.textContent).not.toContain('secret-upstream-token')

    const wireErrorLog = errorSpy.mock.calls
      .map(([entry]) => JSON.parse(String(entry)) as Record<string, unknown>)
      .find((entry) => entry.event === 'ama_client_sse_wire_error')
    expect(wireErrorLog).toEqual(
      expect.objectContaining({
        event: 'ama_client_sse_wire_error',
        streamBoundary: 'public',
        traceId: '22222222-2222-4222-8222-222222222222',
        outcome: 'upstream_errored',
        errorKind: 'network',
        retryable: true,
      }),
    )
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('secret-upstream-token')
  })
})
