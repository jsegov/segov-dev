import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { AmaWorkspace } from '@/components/ama/ama-workspace'
import { FALLBACK_AMA_INTRO, type AmaIntroData } from '@/lib/ama-intro'

const {
  clearErrorMock,
  regenerateMock,
  sendMessageMock,
  setMessagesMock,
  stopMock,
  toastMock,
  useChatMock,
} = vi.hoisted(() => ({
  clearErrorMock: vi.fn(),
  regenerateMock: vi.fn(),
  sendMessageMock: vi.fn(),
  setMessagesMock: vi.fn(),
  stopMock: vi.fn(),
  toastMock: vi.fn(),
  useChatMock: vi.fn(),
}))

vi.mock('@ai-sdk/react', () => ({
  useChat: useChatMock,
}))

vi.mock('@/components/navbar', () => ({
  Navbar: () => <div data-testid="navbar" />,
}))

vi.mock('@/hooks/use-toast', () => ({
  useToast: () => ({
    toast: toastMock,
  }),
}))

const INTRO_FIXTURE: AmaIntroData = {
  ...FALLBACK_AMA_INTRO,
  source: 'edge_config',
  headline: 'Senior Software Engineer @ Acme Corp',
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

function mockChatReturn(overrides: Record<string, unknown> = {}) {
  useChatMock.mockReturnValue({
    status: 'ready',
    error: undefined,
    clearError: clearErrorMock,
    regenerate: regenerateMock,
    sendMessage: sendMessageMock,
    setMessages: setMessagesMock,
    stop: stopMock,
    messages: [],
    ...overrides,
  })
}

describe('AmaWorkspace', () => {
  const storageKey = 'segov-dev:ama:v1'
  const introSeenStorageKey = 'segov-dev:intro-seen:v1'
  const originalFetch = globalThis.fetch
  const originalMatchMedia = window.matchMedia

  beforeEach(() => {
    vi.clearAllMocks()
    globalThis.fetch = vi.fn().mockImplementation(() =>
      Promise.resolve(
        Response.json(
          { status: 'warmed' },
          {
            status: 200,
          },
        ),
      ),
    )

    Object.defineProperty(window, 'localStorage', {
      value: createMemoryStorage(),
      configurable: true,
    })
    Object.defineProperty(window, 'sessionStorage', {
      value: createMemoryStorage(),
      configurable: true,
    })
    window.localStorage.clear()
    window.sessionStorage.clear()
    mockReducedMotion(true)

    mockChatReturn({
      messages: [
        {
          id: 'assistant-1',
          role: 'assistant',
          parts: [
            {
              type: 'text',
              text: 'Error: Query outside permitted scope. This terminal only responds to questions about me, Jonathan Segovia.',
            },
          ],
        },
      ],
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    globalThis.fetch = originalFetch
    Object.defineProperty(window, 'matchMedia', {
      value: originalMatchMedia,
      writable: true,
      configurable: true,
    })
    cleanup()
  })

  it('marks only the active assistant response as streaming and clears the flag when ready', () => {
    const streamedMessages = [
      {
        id: 'assistant-0',
        role: 'assistant',
        parts: [{ type: 'text', text: 'Completed response' }],
      },
      {
        id: 'assistant-1',
        role: 'assistant',
        parts: [{ type: 'text', text: 'Streaming response' }],
      },
    ]
    mockChatReturn({
      status: 'streaming',
      messages: streamedMessages,
    })

    const { container, rerender } = render(<AmaWorkspace intro={INTRO_FIXTURE} />)

    let markdownBlocks = Array.from(container.querySelectorAll('.ama-markdown'))
    expect(markdownBlocks).toHaveLength(2)
    expect(markdownBlocks[0]).toHaveAttribute('data-streaming', 'false')
    expect(markdownBlocks[1]).toHaveAttribute('data-streaming', 'true')

    mockChatReturn({
      status: 'ready',
      messages: streamedMessages,
    })
    rerender(<AmaWorkspace intro={INTRO_FIXTURE} />)

    markdownBlocks = Array.from(container.querySelectorAll('.ama-markdown'))
    expect(markdownBlocks).toHaveLength(2)
    expect(markdownBlocks[0]).toHaveAttribute('data-streaming', 'false')
    expect(markdownBlocks[1]).toHaveAttribute('data-streaming', 'false')
  })

  it('logs only sanitized client stream diagnostics', () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    render(<AmaWorkspace intro={INTRO_FIXTURE} />)

    const chatOptions = useChatMock.mock.calls[0]?.[0] as {
      onFinish?: (event: {
        message: {
          id: string
          role: 'assistant'
          parts: Array<{ type: 'text'; text: string }>
        }
        finishReason: 'stop'
        isAbort: boolean
        isDisconnect: boolean
        isError: boolean
      }) => void
      onError?: (error: Error) => void
    }

    act(() => {
      chatOptions.onFinish?.({
        message: {
          id: 'assistant-1',
          role: 'assistant',
          parts: [{ type: 'text', text: 'private response text' }],
        },
        finishReason: 'stop',
        isAbort: false,
        isDisconnect: false,
        isError: false,
      })
      chatOptions.onError?.(new TypeError('Failed to fetch private browser response'))
    })

    expect(infoSpy).toHaveBeenCalledTimes(1)
    expect(infoSpy.mock.calls[0]).toHaveLength(1)
    expect(JSON.parse(String(infoSpy.mock.calls[0]?.[0]))).toEqual({
      event: 'ama_client_ui_stream_finish',
      finishReason: 'stop',
      isAbort: false,
      isDisconnect: false,
      isError: false,
      message: {
        id: 'assistant-1',
        role: 'assistant',
        partTypes: ['text'],
        textLength: 21,
        trimmedTextLength: 21,
      },
    })
    expect(errorSpy).toHaveBeenCalledTimes(1)
    expect(errorSpy.mock.calls[0]).toHaveLength(1)
    expect(JSON.parse(String(errorSpy.mock.calls[0]?.[0]))).toEqual({
      event: 'ama_client_ui_stream_error',
      errorType: 'TypeError',
      errorKind: 'network',
      retryable: true,
    })
    expect(JSON.stringify(infoSpy.mock.calls)).not.toContain('private')
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('browser response')

    infoSpy.mockRestore()
    errorSpy.mockRestore()
  })

  it.each([
    ['length', 'Response truncated — reached the length limit.'],
    ['content-filter', 'Response filtered — the provider stopped this response.'],
  ] as const)(
    'renders an inline truncation badge for %s completion',
    (finishReason, expectedCopy) => {
      mockChatReturn({
        messages: [
          {
            id: 'user-1',
            role: 'user',
            parts: [{ type: 'text', text: 'Tell me everything' }],
          },
          {
            id: 'assistant-outcome',
            role: 'assistant',
            parts: [{ type: 'text', text: 'Partial answer' }],
          },
        ],
      })

      render(<AmaWorkspace intro={INTRO_FIXTURE} />)

      const chatOptions = useChatMock.mock.calls.at(-1)?.[0] as {
        onFinish?: (event: {
          message: {
            id: string
            role: 'assistant'
            parts: Array<{ type: 'text'; text: string }>
          }
          finishReason?: 'length' | 'content-filter'
          isAbort: boolean
          isDisconnect: boolean
          isError: boolean
        }) => void
      }

      act(() => {
        chatOptions.onFinish?.({
          message: {
            id: 'assistant-outcome',
            role: 'assistant',
            parts: [{ type: 'text', text: 'Partial answer' }],
          },
          finishReason,
          isAbort: false,
          isDisconnect: false,
          isError: false,
        })
      })

      expect(screen.getByText(new RegExp(expectedCopy))).toBeInTheDocument()
      expect(toastMock).not.toHaveBeenCalled()
    },
  )

  it.each([
    [
      'error',
      'partial answer',
      'Response interrupted',
      'The model response could not be completed. Please retry.',
    ],
    [
      'stop',
      '   ',
      'No answer generated',
      'The model did not produce a usable answer. Please retry.',
    ],
    [
      undefined,
      'partial answer',
      'Response interrupted',
      'The response ended before its completion status arrived. Please retry.',
    ],
  ] as const)(
    'renders an inline alert for %s completion outcome',
    (finishReason, text, expectedTitle, expectedDescription) => {
      mockChatReturn({
        messages: [
          {
            id: 'user-1',
            role: 'user',
            parts: [{ type: 'text', text: 'Tell me about your work' }],
          },
        ],
      })

      render(<AmaWorkspace intro={INTRO_FIXTURE} />)

      const chatOptions = useChatMock.mock.calls.at(-1)?.[0] as {
        onFinish?: (event: {
          message: {
            id: string
            role: 'assistant'
            parts: Array<{ type: 'text'; text: string }>
          }
          finishReason?: 'stop' | 'error'
          isAbort: boolean
          isDisconnect: boolean
          isError: boolean
        }) => void
      }

      act(() => {
        chatOptions.onFinish?.({
          message: {
            id: 'assistant-outcome',
            role: 'assistant',
            parts: [{ type: 'text', text }],
          },
          finishReason,
          isAbort: false,
          isDisconnect: false,
          isError: false,
        })
      })

      const alert = screen.getByRole('alert')
      expect(alert).toHaveTextContent(expectedTitle)
      expect(alert).toHaveTextContent(expectedDescription)
      expect(within(alert).getByRole('button', { name: 'Retry' })).toBeInTheDocument()
    },
  )

  it('shows the server-side storage and sensitive-information notice', () => {
    render(<AmaWorkspace intro={INTRO_FIXTURE} />)

    expect(
      screen.getByText(
        /Conversations are stored server-side and may be reviewed or used to improve this chatbot/,
      ),
    ).toBeInTheDocument()
    expect(screen.getByText(/Do not submit sensitive personal information/)).toBeInTheDocument()
  })

  it('renders assistant markdown headings, bold text, and code blocks with copy button', async () => {
    const writeTextMock = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: writeTextMock },
      configurable: true,
    })

    mockChatReturn({
      messages: [
        {
          id: 'assistant-1',
          role: 'assistant',
          parts: [
            {
              type: 'text',
              text: '## Career\n\nJonathan builds **AI tools** for developers.\n\n```ts\nconst answer = 42\n```',
            },
          ],
        },
      ],
    })

    render(<AmaWorkspace intro={INTRO_FIXTURE} />)

    expect(screen.getByRole('heading', { level: 2, name: 'Career' })).toBeInTheDocument()
    expect(screen.queryByText('## Career')).not.toBeInTheDocument()
    expect(screen.getByText('AI tools').closest('strong')).toBeInTheDocument()
    expect(screen.queryByText('**AI tools**')).not.toBeInTheDocument()
    expect(screen.getByText('ts')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Copy code' }))
    await waitFor(() => {
      expect(writeTextMock).toHaveBeenCalledWith('const answer = 42')
    })
  })

  it('copies full assistant response text and shows temporary Copied confirmation', async () => {
    vi.useFakeTimers()
    const writeTextMock = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: writeTextMock },
      configurable: true,
    })

    const responseText = 'Jonathan builds **distributed systems** and AI tooling.'
    mockChatReturn({
      messages: [
        {
          id: 'assistant-copy',
          role: 'assistant',
          parts: [{ type: 'text', text: responseText }],
        },
      ],
    })

    render(<AmaWorkspace intro={INTRO_FIXTURE} />)

    const copyButton = screen.getByRole('button', { name: 'Copy' })
    await act(async () => {
      fireEvent.click(copyButton)
      await Promise.resolve()
    })

    expect(writeTextMock).toHaveBeenCalledWith(responseText)
    expect(screen.getByRole('button', { name: 'Copied' })).toBeInTheDocument()

    act(() => {
      vi.advanceTimersByTime(1_600)
    })
    expect(screen.getByRole('button', { name: 'Copy' })).toBeInTheDocument()
  })

  it('strips images, skips raw HTML, blocks unsafe hrefs, renders internal /blog links, and renders inline GitHub pills only', () => {
    mockChatReturn({
      messages: [
        {
          id: 'assistant-1',
          role: 'assistant',
          parts: [
            {
              type: 'text',
              text: [
                '![private](https://example.com/private.png)',
                '<span data-testid="raw-html">raw</span>',
                '[bad link](javascript:alert(1))',
                '[data link](data:text/html,evil)',
                '[proto rel](//evil.example.com/phish)',
                '[GitHub Profile](https://github.com/jsegov)',
                '[segov-dev](https://github.com/jsegov/segov-dev)',
                'https://github.com/jsegov/orbit-cli',
                '[GitHub Features](https://github.com/features)',
                '[GitHub Pricing](https://github.com/pricing)',
                '[External Docs](https://example.com/docs)',
                '[Blog](/blog)',
              ].join('\n\n'),
            },
          ],
        },
      ],
    })

    const { container } = render(<AmaWorkspace intro={INTRO_FIXTURE} />)

    expect(screen.queryByRole('img', { name: 'private' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('raw-html')).not.toBeInTheDocument()
    expect(screen.getByText(/bad link/).closest('a')).toBeNull()
    expect(screen.getByText(/data link/).closest('a')).toBeNull()
    expect(screen.getByText(/proto rel/).closest('a')).toBeNull()

    const profilePill = screen.getByRole('link', { name: 'GitHub Profile' })
    expect(profilePill).toHaveAttribute('href', 'https://github.com/jsegov')
    expect(profilePill).toHaveAttribute('target', '_blank')
    expect(profilePill).toHaveAttribute('rel', 'noopener noreferrer')
    expect(profilePill).toHaveAttribute('data-github-pill', 'true')

    const repoPill = screen.getByRole('link', { name: 'segov-dev' })
    expect(repoPill).toHaveAttribute('href', 'https://github.com/jsegov/segov-dev')
    expect(repoPill).toHaveAttribute('data-github-pill', 'true')

    const condensedRepoPill = screen.getByRole('link', { name: 'jsegov/orbit-cli' })
    expect(condensedRepoPill).toHaveAttribute('href', 'https://github.com/jsegov/orbit-cli')
    expect(condensedRepoPill).toHaveAttribute('data-github-pill', 'true')

    // Reserved GitHub paths render as normal external links, NOT GitHub pills.
    const featuresLink = screen.getByRole('link', { name: 'GitHub Features' })
    expect(featuresLink).toHaveAttribute('href', 'https://github.com/features')
    expect(featuresLink).not.toHaveAttribute('data-github-pill')

    const pricingLink = screen.getByRole('link', { name: 'GitHub Pricing' })
    expect(pricingLink).toHaveAttribute('href', 'https://github.com/pricing')
    expect(pricingLink).not.toHaveAttribute('data-github-pill')

    const externalDocs = screen.getByRole('link', { name: 'External Docs' })
    expect(externalDocs).toHaveAttribute('href', 'https://example.com/docs')
    expect(externalDocs).toHaveAttribute('target', '_blank')
    expect(externalDocs).toHaveAttribute('rel', 'noopener noreferrer')
    expect(externalDocs).not.toHaveAttribute('data-github-pill')

    const blogLink = screen.getByRole('link', { name: 'Blog' })
    expect(blogLink).toHaveAttribute('href', '/blog')
    expect(blogLink).not.toHaveAttribute('target')

    // Inline pills only — no extracted footer repo-card row duplicating the 3 pills.
    expect(container.querySelectorAll('[data-github-pill="true"]')).toHaveLength(3)
  })

  it('submits user prompt through useChat sendMessage and clears input immediately', async () => {
    let resolveSend!: () => void
    sendMessageMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveSend = resolve
        }),
    )

    render(<AmaWorkspace intro={INTRO_FIXTURE} />)

    const input = screen.getByRole('textbox', { name: 'Ask a question' })
    fireEvent.change(input, { target: { value: 'Tell me about your work.' } })
    fireEvent.submit(input.closest('form')!)

    expect(sendMessageMock).toHaveBeenCalledWith({ text: 'Tell me about your work.' })
    expect(input).toHaveValue('')

    await act(async () => {
      resolveSend()
    })
  })

  it('restores the user draft when sendMessage rejects before appending a turn', async () => {
    sendMessageMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))

    mockChatReturn({ messages: [] })
    render(<AmaWorkspace intro={INTRO_FIXTURE} />)

    const input = screen.getByRole('textbox', { name: 'Ask a question' })
    fireEvent.change(input, { target: { value: 'Draft that should survive failure' } })
    fireEvent.submit(input.closest('form')!)

    await waitFor(() => {
      expect(input).toHaveValue('Draft that should survive failure')
    })
    expect(screen.getByRole('alert')).toHaveTextContent('Connection interrupted')
  })

  it('exposes semantic h1 with intro name and supports submitting via the Send button', () => {
    mockChatReturn({ messages: [] })
    render(<AmaWorkspace intro={INTRO_FIXTURE} />)

    expect(screen.getByRole('heading', { level: 1, name: 'Jonathan Segovia' })).toBeInTheDocument()
    expect(screen.getByText('Senior Software Engineer @ Acme Corp')).toBeInTheDocument()

    const sendButton = screen.getByRole('button', { name: 'Send' })
    expect(sendButton).toBeDisabled()

    const input = screen.getByRole('textbox', { name: 'Ask a question' })
    fireEvent.change(input, { target: { value: 'Tell me about your projects.' } })
    expect(sendButton).toBeEnabled()

    fireEvent.click(sendButton)

    expect(sendMessageMock).toHaveBeenCalledWith({ text: 'Tell me about your projects.' })
    expect(input).toHaveValue('')
  })

  it('shows a character counter near the limit and refuses over-limit sends without clearing draft', () => {
    mockChatReturn({ messages: [] })
    render(<AmaWorkspace intro={INTRO_FIXTURE} />)

    const input = screen.getByRole('textbox', { name: 'Ask a question' })
    const nearLimit = 'a'.repeat(6_600)
    fireEvent.change(input, { target: { value: nearLimit } })
    expect(screen.getByText(/6,600\/8,000/)).toBeInTheDocument()

    const overLimit = 'a'.repeat(8_050)
    fireEvent.change(input, { target: { value: overLimit } })
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()

    fireEvent.submit(input.closest('form')!)
    expect(sendMessageMock).not.toHaveBeenCalled()
    expect(input).toHaveValue(overLimit)
    expect(screen.getByRole('alert')).toHaveTextContent('Message too long')
  })

  it('blocks new prompts at the 40-message conversation limit and recovers via /clear', () => {
    const maxedMessages = Array.from({ length: 40 }, (_, index) => ({
      id: `msg-${index}`,
      role: index % 2 === 0 ? 'user' : 'assistant',
      parts: [{ type: 'text', text: `Turn ${index}` }],
    }))
    mockChatReturn({ messages: maxedMessages })
    window.localStorage.setItem(storageKey, JSON.stringify(maxedMessages))

    render(<AmaWorkspace intro={INTRO_FIXTURE} />)

    const input = screen.getByRole('textbox', { name: 'Ask a question' })
    expect(input).toHaveAttribute(
      'placeholder',
      'Conversation limit reached — type /clear to reset',
    )

    fireEvent.change(input, { target: { value: 'One more question' } })
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()

    fireEvent.submit(input.closest('form')!)
    expect(sendMessageMock).not.toHaveBeenCalled()

    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('Conversation limit reached')
    expect(within(alert).getByRole('button', { name: 'Clear session' })).toBeInTheDocument()

    // Prompt slash commands are disabled at the limit, while /clear stays enabled and resets.
    fireEvent.change(input, { target: { value: '/career' } })
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    expect(
      within(screen.getByRole('listbox', { name: 'Slash commands' })).getByText('turn limit'),
    ).toBeInTheDocument()

    fireEvent.change(input, { target: { value: '/clear' } })
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled()
    fireEvent.submit(input.closest('form')!)

    expect(setMessagesMock).toHaveBeenCalledWith([])
    expect(window.localStorage.getItem(storageKey)).toBeNull()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shows an inline alert when the chat hook reports a retryable error or invalid_request', () => {
    mockChatReturn({
      error: new Error('AMA_ERROR:timeout'),
      messages: [
        {
          id: 'user-1',
          role: 'user',
          parts: [{ type: 'text', text: 'Tell me about your work' }],
        },
      ],
    })

    const { rerender } = render(<AmaWorkspace intro={INTRO_FIXTURE} />)

    const timeoutAlert = screen.getByRole('alert')
    expect(timeoutAlert).toHaveTextContent('Response timed out')
    expect(timeoutAlert).toHaveTextContent('The model took too long to respond. Please retry.')
    expect(within(timeoutAlert).getByRole('button', { name: 'Retry' })).toBeInTheDocument()

    mockChatReturn({
      error: new Error('AMA_ERROR:invalid_request'),
      messages: [
        {
          id: 'user-1',
          role: 'user',
          parts: [{ type: 'text', text: 'Tell me about your work' }],
        },
      ],
    })
    rerender(<AmaWorkspace intro={INTRO_FIXTURE} />)

    const invalidAlert = screen.getByRole('alert')
    expect(invalidAlert).toHaveTextContent('Conversation could not be processed')
    expect(within(invalidAlert).getByRole('button', { name: 'Clear session' })).toBeInTheDocument()
  })

  it('does not render empty assistant bubbles for tool-only parts', () => {
    mockChatReturn({
      status: 'streaming',
      messages: [
        {
          id: 'assistant-1',
          role: 'assistant',
          parts: [
            {
              type: 'tool-get_resume',
              state: 'output-available',
              input: {},
              output: { available: true },
            },
          ],
        },
      ],
    })

    const { container } = render(<AmaWorkspace intro={INTRO_FIXTURE} />)

    expect(screen.queryByText('segov@terminal:~$ processing...')).not.toBeInTheDocument()
    expect(container.querySelector('[data-message-role="assistant"]')).toBeNull()
  })

  it('submits /career and /projects quick command cards and typed slash commands through useChat sendMessage', () => {
    mockChatReturn({ messages: [] })

    render(<AmaWorkspace intro={INTRO_FIXTURE} />)

    fireEvent.click(screen.getByRole('button', { name: /\/career/i }))

    expect(sendMessageMock).toHaveBeenCalledWith({
      text: 'Walk me through your career history, roles, and key skills.',
    })

    sendMessageMock.mockClear()
    const input = screen.getByRole('textbox', { name: 'Ask a question' })
    fireEvent.change(input, { target: { value: '/projects' } })
    fireEvent.submit(input.closest('form')!)

    expect(input).toHaveValue('')
    expect(sendMessageMock).toHaveBeenCalledWith({
      text: 'What projects have you built? Include GitHub links.',
    })
  })

  it('handles /help locally without mutating useChat history or storage and clears via /clear', () => {
    mockChatReturn({ messages: [] })

    render(<AmaWorkspace intro={INTRO_FIXTURE} />)

    const input = screen.getByRole('textbox', { name: 'Ask a question' })
    fireEvent.change(input, { target: { value: '/help' } })
    fireEvent.submit(input.closest('form')!)

    expect(input).toHaveValue('')
    expect(sendMessageMock).not.toHaveBeenCalled()
    expect(setMessagesMock).not.toHaveBeenCalled()
    expect(window.localStorage.getItem(storageKey)).toBeNull()
    expect(screen.getByRole('region', { name: 'Conversation' })).toHaveTextContent('Commands:')
    expect(screen.getByRole('region', { name: 'Conversation' })).toHaveTextContent('/career')
    expect(screen.getByRole('region', { name: 'Conversation' })).toHaveTextContent('/projects')
    expect(screen.getByRole('region', { name: 'Conversation' })).toHaveTextContent('/clear')
    expect(screen.getByRole('status')).toHaveTextContent('Commands:')
    expect(screen.queryByRole('button', { name: 'New chat' })).not.toBeInTheDocument()

    fireEvent.change(input, { target: { value: '/clear' } })
    fireEvent.submit(input.closest('form')!)
    expect(screen.getByRole('region', { name: 'Conversation' })).not.toHaveTextContent('Commands:')
  })

  it('keeps local /retry error output out of useChat history when there is no prior prompt', () => {
    render(<AmaWorkspace intro={INTRO_FIXTURE} />)

    const input = screen.getByRole('textbox', { name: 'Ask a question' })
    fireEvent.change(input, { target: { value: '/retry' } })
    fireEvent.submit(input.closest('form')!)

    expect(regenerateMock).not.toHaveBeenCalled()
    expect(sendMessageMock).not.toHaveBeenCalled()
    expect(setMessagesMock).not.toHaveBeenCalled()
    expect(screen.getByRole('region', { name: 'Conversation' })).toHaveTextContent(
      'No previous prompt to retry.',
    )
  })

  it('clears local session state with /clear and /reset commands', () => {
    window.localStorage.setItem(storageKey, JSON.stringify([{ id: 'saved' }]))
    render(<AmaWorkspace intro={INTRO_FIXTURE} />)

    const input = screen.getByRole('textbox', { name: 'Ask a question' })
    fireEvent.change(input, { target: { value: '/clear' } })
    fireEvent.submit(input.closest('form')!)

    expect(window.localStorage.getItem(storageKey)).toBeNull()
    expect(setMessagesMock).toHaveBeenCalledWith([])

    setMessagesMock.mockClear()
    fireEvent.change(input, { target: { value: '/reset' } })
    fireEvent.submit(input.closest('form')!)
    expect(setMessagesMock).toHaveBeenCalledWith([])
  })

  it('passes bare English words through to sendMessage instead of intercepting as slash commands', () => {
    mockChatReturn({ messages: [] })
    render(<AmaWorkspace intro={INTRO_FIXTURE} />)

    const input = screen.getByRole('textbox', { name: 'Ask a question' })
    for (const bareWord of [
      'career',
      'projects',
      'help',
      'clear',
      'reset',
      'retry',
      'again',
      'stop',
    ]) {
      sendMessageMock.mockClear()
      fireEvent.change(input, { target: { value: bareWord } })
      fireEvent.submit(input.closest('form')!)
      expect(sendMessageMock).toHaveBeenCalledWith({ text: bareWord })
    }
  })

  it('opens keyboard-navigable slash command palette when typing / and executes selected command', () => {
    mockChatReturn({ messages: [] })
    render(<AmaWorkspace intro={INTRO_FIXTURE} />)

    const input = screen.getByRole('textbox', { name: 'Ask a question' })
    fireEvent.change(input, { target: { value: '/' } })

    const listbox = screen.getByRole('listbox', { name: 'Slash commands' })
    const options = within(listbox).getAllByRole('option')
    expect(options).toHaveLength(6)
    expect(options[0]).toHaveAttribute('aria-selected', 'true')
    expect(options[1]).toHaveAttribute('aria-selected', 'false')

    // ArrowDown moves selection to /projects; ArrowUp returns to /career and wraps to the last item.
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(options[0]).toHaveAttribute('aria-selected', 'false')
    expect(options[1]).toHaveAttribute('aria-selected', 'true')

    fireEvent.keyDown(input, { key: 'ArrowUp' })
    expect(options[0]).toHaveAttribute('aria-selected', 'true')

    fireEvent.keyDown(input, { key: 'ArrowUp' })
    expect(options[5]).toHaveAttribute('aria-selected', 'true')

    // Wrap back to /projects and Tab-autocomplete without submitting.
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(options[1]).toHaveAttribute('aria-selected', 'true')

    fireEvent.keyDown(input, { key: 'Tab' })
    expect(input).toHaveValue('/projects')
    expect(sendMessageMock).not.toHaveBeenCalled()

    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByRole('listbox', { name: 'Slash commands' })).not.toBeInTheDocument()

    // Execute a navigated non-zero item via ArrowDown + Enter.
    fireEvent.change(input, { target: { value: '/' } })
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(sendMessageMock).toHaveBeenCalledWith({
      text: 'What projects have you built? Include GitHub links.',
    })

    sendMessageMock.mockClear()
    fireEvent.change(input, { target: { value: '/he' } })
    expect(screen.getByRole('listbox', { name: 'Slash commands' })).toBeInTheDocument()
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(screen.getByRole('region', { name: 'Conversation' })).toHaveTextContent('Commands:')
    expect(sendMessageMock).not.toHaveBeenCalled()
  })

  it('keeps textarea enabled while streaming, morphs Send to Stop, and supports Escape and /stop', () => {
    mockChatReturn({
      status: 'streaming',
      messages: [
        {
          id: 'user-1',
          role: 'user',
          parts: [{ type: 'text', text: 'Tell me about work' }],
        },
      ],
    })

    render(<AmaWorkspace intro={INTRO_FIXTURE} />)

    const input = screen.getByRole('textbox', { name: 'Ask a question' })
    expect(input).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument()

    const stopButton = screen.getByRole('button', { name: 'Stop' })
    fireEvent.click(stopButton)
    expect(stopMock).toHaveBeenCalledTimes(1)

    fireEvent.keyDown(input, { key: 'Escape' })
    expect(stopMock).toHaveBeenCalledTimes(2)

    fireEvent.change(input, { target: { value: '/stop' } })
    fireEvent.submit(input.closest('form')!)
    expect(stopMock).toHaveBeenCalledTimes(3)
  })

  it('regenerates the previous response from /retry and /again commands', () => {
    mockChatReturn({
      messages: [
        {
          id: 'user-1',
          role: 'user',
          parts: [{ type: 'text', text: 'Tell me about work' }],
        },
      ],
    })

    render(<AmaWorkspace intro={INTRO_FIXTURE} />)

    const input = screen.getByRole('textbox', { name: 'Ask a question' })
    fireEvent.change(input, { target: { value: '/retry' } })
    fireEvent.submit(input.closest('form')!)

    expect(regenerateMock).toHaveBeenCalledTimes(1)
    expect(sendMessageMock).not.toHaveBeenCalled()

    fireEvent.change(input, { target: { value: '/again' } })
    fireEvent.submit(input.closest('form')!)
    expect(regenerateMock).toHaveBeenCalledTimes(2)
  })

  it('clears stale errors before retrying from the visible Retry control', () => {
    mockChatReturn({
      error: new Error('chat unavailable'),
      messages: [
        {
          id: 'user-1',
          role: 'user',
          parts: [{ type: 'text', text: 'Tell me about work' }],
        },
      ],
    })

    render(<AmaWorkspace intro={INTRO_FIXTURE} />)

    expect(screen.getByRole('alert')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(clearErrorMock).toHaveBeenCalledTimes(1)
    expect(regenerateMock).toHaveBeenCalledTimes(1)
    expect(clearErrorMock.mock.invocationCallOrder[0]).toBeLessThan(
      regenerateMock.mock.invocationCallOrder[0]!,
    )
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('focuses the composer via / and Cmd/Ctrl+K shortcuts', () => {
    mockChatReturn({ messages: [] })
    render(<AmaWorkspace intro={INTRO_FIXTURE} />)

    const input = screen.getByRole('textbox', { name: 'Ask a question' })
    expect(input).not.toHaveFocus()

    fireEvent.keyDown(window, { key: '/' })
    expect(input).toHaveFocus()

    input.blur()
    expect(input).not.toHaveFocus()

    fireEvent.keyDown(window, { key: 'k', metaKey: true })
    expect(input).toHaveFocus()
  })

  it('strips legacy initial and terminal greetings during localStorage migration', async () => {
    window.localStorage.setItem(
      storageKey,
      JSON.stringify([
        {
          id: 'initial',
          role: 'assistant',
          parts: [
            {
              type: 'text',
              text: 'segov@terminal:~$ ./ama \nAsk me anything about Jonathan.',
            },
          ],
        },
        {
          id: 'legacy-greeting',
          role: 'assistant',
          parts: [
            {
              type: 'text',
              text: 'segov@terminal:~$ ./ama \nAsk me anything about my work and projects.',
            },
          ],
        },
        {
          id: 'real-user',
          role: 'user',
          parts: [{ type: 'text', text: 'Keep this message' }],
        },
      ]),
    )

    render(<AmaWorkspace intro={INTRO_FIXTURE} />)

    await waitFor(() => {
      expect(setMessagesMock).toHaveBeenCalledWith([
        {
          id: 'real-user',
          role: 'user',
          parts: [{ type: 'text', text: 'Keep this message' }],
        },
      ])
    })
  })

  it('clears storage to empty array when only a legacy greeting or corrupt JSON is stored', async () => {
    mockChatReturn({ messages: [] })
    window.localStorage.setItem(
      storageKey,
      JSON.stringify([
        {
          id: 'initial',
          role: 'assistant',
          parts: [
            {
              type: 'text',
              text: 'segov@terminal:~$ ./ama \nAsk me anything about Jonathan.',
            },
          ],
        },
      ]),
    )

    const { unmount } = render(<AmaWorkspace intro={INTRO_FIXTURE} />)

    await waitFor(() => {
      expect(setMessagesMock).toHaveBeenCalledWith([])
      expect(window.localStorage.getItem(storageKey)).toBeNull()
    })
    unmount()

    setMessagesMock.mockClear()
    window.localStorage.setItem(storageKey, '{bad json')

    render(<AmaWorkspace intro={INTRO_FIXTURE} />)

    await waitFor(() => {
      expect(setMessagesMock).toHaveBeenCalledWith([])
      expect(window.localStorage.getItem(storageKey)).toBeNull()
    })
  })

  it('does not persist tool parts to local storage or strip live message state', async () => {
    mockChatReturn({
      messages: [
        {
          id: 'assistant-1',
          role: 'assistant',
          parts: [
            { type: 'text', text: 'Public text only.' },
            {
              type: 'tool-get_resume',
              state: 'output-available',
              input: {},
              output: { content: 'private context' },
            },
          ],
        },
      ],
    })

    render(<AmaWorkspace intro={INTRO_FIXTURE} />)

    await waitFor(() => {
      const persistedMessages = JSON.parse(window.localStorage.getItem(storageKey) ?? '[]')
      expect(persistedMessages).toEqual([
        {
          id: 'assistant-1',
          role: 'assistant',
          parts: [{ type: 'text', text: 'Public text only.' }],
        },
      ])
      expect(setMessagesMock).not.toHaveBeenCalledWith([
        {
          id: 'assistant-1',
          role: 'assistant',
          parts: [{ type: 'text', text: 'Public text only.' }],
        },
      ])
    })
  })

  it('renders deterministic deduplicated follow-up suggestions and sends them when clicked', () => {
    mockChatReturn({
      messages: [
        {
          id: 'user-1',
          role: 'user',
          parts: [{ type: 'text', text: 'What are your most notable projects?' }],
        },
        {
          id: 'assistant-1',
          role: 'assistant',
          parts: [{ type: 'text', text: 'Jonathan has worked on AI projects and segov.dev.' }],
        },
      ],
    })

    render(<AmaWorkspace intro={INTRO_FIXTURE} />)

    expect(screen.queryByText('What are your most notable projects?')).toBeInTheDocument()
    const followUps = screen.getByTestId('follow-up-suggestions')
    expect(
      within(followUps).queryByText('What are your most notable projects?'),
    ).not.toBeInTheDocument()

    fireEvent.click(within(followUps).getByText('Which of your projects use AI?'))

    expect(sendMessageMock).toHaveBeenCalledWith({ text: 'Which of your projects use AI?' })
  })

  it.each([
    [
      'ai',
      'project',
      "Tell me about Jonathan's career",
      'Available details explain how he maintains reliable systems.',
      'What backend or platform work have you done?',
      'Which of your projects use AI?',
    ],
    [
      'work',
      'career',
      'Tell me more',
      'The framework uses reliable network patterns.',
      'Tell me about your career',
      'What backend or platform work have you done?',
    ],
  ] as const)(
    'does not classify %s substrings as %s follow-ups',
    (_substring, _category, userText, assistantText, expectedFollowUp, excludedFollowUp) => {
      mockChatReturn({
        messages: [
          {
            id: 'user-1',
            role: 'user',
            parts: [{ type: 'text', text: userText }],
          },
          {
            id: 'assistant-1',
            role: 'assistant',
            parts: [{ type: 'text', text: assistantText }],
          },
        ],
      })

      render(<AmaWorkspace intro={INTRO_FIXTURE} />)

      expect(screen.getByText(expectedFollowUp)).toBeInTheDocument()
      expect(screen.queryByText(excludedFollowUp)).not.toBeInTheDocument()
    },
  )

  it.each([
    [
      'input focus',
      () => {
        const input = screen.getByRole('textbox', { name: 'Ask a question' })
        fireEvent.focus(input)
      },
      () => {
        const input = screen.getByRole('textbox', { name: 'Ask a question' })
        fireEvent.focus(input)
        fireEvent.change(input, { target: { value: 'Tell me about your career' } })
        fireEvent.change(input, { target: { value: 'Tell me about your career?' } })
      },
    ],
    [
      'input change without prior focus',
      () => {
        const input = screen.getByRole('textbox', { name: 'Ask a question' })
        fireEvent.change(input, { target: { value: 'Hi' } })
      },
      () => {
        const input = screen.getByRole('textbox', { name: 'Ask a question' })
        fireEvent.change(input, { target: { value: 'Hi there' } })
      },
    ],
    [
      'starter prompt click',
      () => {
        fireEvent.click(screen.getByRole('button', { name: /Career & experience/i }))
      },
      () => {
        fireEvent.focus(screen.getByRole('textbox', { name: 'Ask a question' }))
      },
    ],
  ] as const)(
    'does not wake on mount and wakes at most once on %s',
    async (_triggerLabel, triggerFirstIntent, triggerFollowUpIntent) => {
      const fetchMock = vi.mocked(globalThis.fetch)
      mockChatReturn({ messages: [] })

      render(<AmaWorkspace intro={INTRO_FIXTURE} />)

      expect(fetchMock).not.toHaveBeenCalled()
      expect(screen.getByTestId('wake-readiness')).toHaveTextContent('standby')

      triggerFirstIntent()
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(fetchMock).toHaveBeenCalledWith('/api/chat/wake', {
        method: 'POST',
        signal: expect.any(AbortSignal),
      })

      await waitFor(() => {
        expect(screen.getByTestId('wake-readiness')).toHaveTextContent('ready')
        expect(screen.getByTestId('wake-readiness')).toHaveAttribute('data-wake-state', 'warmed')
      })

      triggerFollowUpIntent()
      expect(fetchMock).toHaveBeenCalledTimes(1)
    },
  )

  it('handles 204, warming, and failed wake responses defensively and promotes warming to ready on stream finish', async () => {
    // 1. 204 No Content -> skipped (ready)
    globalThis.fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 204 }))
    const { unmount } = render(<AmaWorkspace intro={INTRO_FIXTURE} />)

    fireEvent.focus(screen.getByRole('textbox', { name: 'Ask a question' }))
    await waitFor(() => {
      expect(screen.getByTestId('wake-readiness')).toHaveAttribute('data-wake-state', 'skipped')
      expect(screen.getByTestId('wake-readiness')).toHaveTextContent('ready')
    })
    unmount()

    // 2. warming -> transitions to warmed once a chat stream finishes cleanly
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ status: 'warming' }, { status: 200 }))
    const { unmount: unmountWarming } = render(<AmaWorkspace intro={INTRO_FIXTURE} />)

    fireEvent.focus(screen.getByRole('textbox', { name: 'Ask a question' }))
    await waitFor(() => {
      expect(screen.getByTestId('wake-readiness')).toHaveAttribute('data-wake-state', 'warming')
      expect(screen.getByTestId('wake-readiness')).toHaveTextContent('warming…')
    })

    const onFinish = useChatMock.mock.calls.at(-1)?.[0].onFinish
    act(() => {
      onFinish({
        message: {
          id: 'assistant-warmed',
          role: 'assistant',
          parts: [{ type: 'text', text: 'Now ready!' }],
        },
        finishReason: 'stop',
        isAbort: false,
        isDisconnect: false,
        isError: false,
      })
    })
    expect(screen.getByTestId('wake-readiness')).toHaveAttribute('data-wake-state', 'warmed')
    expect(screen.getByTestId('wake-readiness')).toHaveTextContent('ready')
    unmountWarming()

    // 3. Network failure -> failed (standby, no uncaught error or toast)
    globalThis.fetch = vi.fn().mockRejectedValueOnce(new TypeError('Offline'))
    render(<AmaWorkspace intro={INTRO_FIXTURE} />)

    fireEvent.focus(screen.getByRole('textbox', { name: 'Ask a question' }))
    await waitFor(() => {
      expect(screen.getByTestId('wake-readiness')).toHaveAttribute('data-wake-state', 'failed')
      expect(screen.getByTestId('wake-readiness')).toHaveTextContent('standby')
    })
    expect(toastMock).not.toHaveBeenCalled()
  })

  it('wakes after a 200ms desktop hover dwell on starter cards or composer, ignores brief sweeps and touch, and fires immediately on pointerDown', async () => {
    vi.useFakeTimers()
    const fetchMock = vi.mocked(globalThis.fetch)
    mockChatReturn({ messages: [] })

    render(<AmaWorkspace intro={INTRO_FIXTURE} />)

    const starter = screen.getByRole('button', { name: /Career & experience/i })
    const form = screen.getByRole('textbox', { name: 'Ask a question' }).closest('form')!

    // Touch pointerEnter does not schedule a desktop hover dwell.
    fireEvent.pointerEnter(starter, { pointerType: 'touch' })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250)
    })
    expect(fetchMock).not.toHaveBeenCalled()

    // Brief mouse sweep (<200ms) cancelled on pointerLeave sends zero wake calls.
    fireEvent.pointerEnter(starter, { pointerType: 'mouse' })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(199)
    })
    fireEvent.pointerLeave(starter, { pointerType: 'mouse' })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250)
    })
    expect(fetchMock).not.toHaveBeenCalled()

    // Dwelling >=200ms on the composer wakes once and flips to ready.
    fireEvent.pointerEnter(form, { pointerType: 'mouse' })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(199)
    })
    expect(fetchMock).not.toHaveBeenCalled()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('wake-readiness')).toHaveAttribute('data-wake-state', 'warmed')
    expect(screen.getByTestId('wake-readiness')).toHaveTextContent('ready')

    // Separate mount: pointerDown fires immediately without waiting 200ms.
    cleanup()
    fetchMock.mockClear()
    render(<AmaWorkspace intro={INTRO_FIXTURE} />)
    const freshStarter = screen.getByRole('button', { name: /Career & experience/i })
    fireEvent.pointerEnter(freshStarter, { pointerType: 'mouse' })
    fireEvent.pointerDown(freshStarter, { pointerType: 'mouse' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250)
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('polls warming every 2s until ready without submitting, stops at 60s cap, and cancels on chat submit or unmount', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))
    mockChatReturn({ messages: [] })

    // 1. warming -> warming -> warmed across 2s intervals
    const recoveryFetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ status: 'warming' }, { status: 200 }))
      .mockResolvedValueOnce(Response.json({ status: 'warming' }, { status: 200 }))
      .mockResolvedValueOnce(Response.json({ status: 'warmed' }, { status: 200 }))
    globalThis.fetch = recoveryFetch as unknown as typeof fetch

    const { unmount: unmountRecovery } = render(<AmaWorkspace intro={INTRO_FIXTURE} />)
    fireEvent.focus(screen.getByRole('textbox', { name: 'Ask a question' }))
    await act(async () => {
      await Promise.resolve()
    })
    expect(recoveryFetch).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('wake-readiness')).toHaveAttribute('data-wake-state', 'warming')
    expect(screen.getByTestId('wake-readiness')).toHaveTextContent('warming…')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_999)
    })
    expect(recoveryFetch).toHaveBeenCalledTimes(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(recoveryFetch).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('wake-readiness')).toHaveAttribute('data-wake-state', 'warming')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000)
    })
    expect(recoveryFetch).toHaveBeenCalledTimes(3)
    expect(screen.getByTestId('wake-readiness')).toHaveAttribute('data-wake-state', 'warmed')
    expect(screen.getByTestId('wake-readiness')).toHaveTextContent('ready')

    // No further background polls after reaching warmed.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000)
    })
    expect(recoveryFetch).toHaveBeenCalledTimes(3)
    unmountRecovery()

    // 2. Submitting a chat pauses scheduled background wake polling.
    const submitPauseFetch = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(Response.json({ status: 'warming' }, { status: 200 })),
      )
    globalThis.fetch = submitPauseFetch as unknown as typeof fetch
    sendMessageMock.mockImplementationOnce(() => new Promise<void>(() => undefined))

    const { unmount: unmountSubmit } = render(<AmaWorkspace intro={INTRO_FIXTURE} />)
    const input = screen.getByRole('textbox', { name: 'Ask a question' })
    fireEvent.focus(input)
    await act(async () => {
      await Promise.resolve()
    })
    expect(submitPauseFetch).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('wake-readiness')).toHaveAttribute('data-wake-state', 'warming')

    fireEvent.change(input, { target: { value: 'Hello' } })
    fireEvent.submit(input.closest('form')!)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(submitPauseFetch).toHaveBeenCalledTimes(1)
    unmountSubmit()

    // 3. Unmounting aborts an in-flight wake probe and stops future polls.
    let observedSignal: AbortSignal | undefined
    const abortFetch = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
      observedSignal = init?.signal ?? undefined
      return new Promise<Response>(() => undefined)
    })
    globalThis.fetch = abortFetch as unknown as typeof fetch

    const { unmount: unmountAbort } = render(<AmaWorkspace intro={INTRO_FIXTURE} />)
    fireEvent.focus(screen.getByRole('textbox', { name: 'Ask a question' }))
    expect(observedSignal?.aborted).toBe(false)
    unmountAbort()
    expect(observedSignal?.aborted).toBe(true)

    // 4. Persistent warming stops at the 60s cap and returns to standby.
    const capFetch = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(Response.json({ status: 'warming' }, { status: 200 })),
      )
    globalThis.fetch = capFetch as unknown as typeof fetch

    render(<AmaWorkspace intro={INTRO_FIXTURE} />)
    fireEvent.focus(screen.getByRole('textbox', { name: 'Ask a question' }))
    await act(async () => {
      await Promise.resolve()
    })
    expect(capFetch).toHaveBeenCalledTimes(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(58_000)
    })
    expect(screen.getByTestId('wake-readiness')).toHaveAttribute('data-wake-state', 'warming')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000)
    })
    expect(capFetch).toHaveBeenCalledTimes(31)
    expect(screen.getByTestId('wake-readiness')).toHaveAttribute('data-wake-state', 'idle')
    expect(screen.getByTestId('wake-readiness')).toHaveTextContent('standby')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(capFetch).toHaveBeenCalledTimes(31)
  })

  it('re-arms wake after 9 minutes of idle, keeps skipped permanent, and enforces a 30s failure cooldown', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))
    mockChatReturn({ messages: [] })

    // 1. Warmed stays fresh before 9 min, resets to standby at 9 min, and re-wakes on next intent.
    const rearmFetch = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(Response.json({ status: 'warmed' }, { status: 200 })),
      )
    globalThis.fetch = rearmFetch as unknown as typeof fetch

    const { unmount: unmountRearm } = render(<AmaWorkspace intro={INTRO_FIXTURE} />)
    const input = screen.getByRole('textbox', { name: 'Ask a question' })
    fireEvent.focus(input)
    await act(async () => {
      await Promise.resolve()
    })
    expect(rearmFetch).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('wake-readiness')).toHaveAttribute('data-wake-state', 'warmed')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(9 * 60 * 1_000 - 1)
    })
    expect(screen.getByTestId('wake-readiness')).toHaveAttribute('data-wake-state', 'warmed')
    fireEvent.focus(input)
    expect(rearmFetch).toHaveBeenCalledTimes(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(screen.getByTestId('wake-readiness')).toHaveAttribute('data-wake-state', 'idle')
    expect(screen.getByTestId('wake-readiness')).toHaveTextContent('standby')

    fireEvent.focus(input)
    await act(async () => {
      await Promise.resolve()
    })
    expect(rearmFetch).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('wake-readiness')).toHaveAttribute('data-wake-state', 'warmed')

    // Even if background timers are throttled across sleep, jumping wall-clock >= 9 min still re-arms.
    vi.setSystemTime(new Date(Date.now() + 9 * 60 * 1_000))
    fireEvent.focus(input)
    await act(async () => {
      await Promise.resolve()
    })
    expect(rearmFetch).toHaveBeenCalledTimes(3)
    expect(screen.getByTestId('wake-readiness')).toHaveAttribute('data-wake-state', 'warmed')
    unmountRearm()

    // 2. Skipped (gateway mode) never resets or re-arms even after >9 min idle.
    const skippedFetch = vi
      .fn()
      .mockImplementation(() => Promise.resolve(new Response(null, { status: 204 })))
    globalThis.fetch = skippedFetch as unknown as typeof fetch

    const { unmount: unmountSkipped } = render(<AmaWorkspace intro={INTRO_FIXTURE} />)
    const skippedInput = screen.getByRole('textbox', { name: 'Ask a question' })
    fireEvent.focus(skippedInput)
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.getByTestId('wake-readiness')).toHaveAttribute('data-wake-state', 'skipped')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15 * 60 * 1_000)
    })
    expect(screen.getByTestId('wake-readiness')).toHaveAttribute('data-wake-state', 'skipped')
    fireEvent.focus(skippedInput)
    expect(skippedFetch).toHaveBeenCalledTimes(1)
    unmountSkipped()

    // 3. Failed wake enforces a 30s cooldown before retrying on subsequent intent.
    const failThenRecoverFetch = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Offline'))
      .mockResolvedValueOnce(Response.json({ status: 'warmed' }, { status: 200 }))
    globalThis.fetch = failThenRecoverFetch as unknown as typeof fetch

    render(<AmaWorkspace intro={INTRO_FIXTURE} />)
    const retryInput = screen.getByRole('textbox', { name: 'Ask a question' })
    fireEvent.focus(retryInput)
    await act(async () => {
      await Promise.resolve()
    })
    expect(failThenRecoverFetch).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('wake-readiness')).toHaveAttribute('data-wake-state', 'failed')

    fireEvent.change(retryInput, { target: { value: 'Hi' } })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(29_999)
    })
    fireEvent.change(retryInput, { target: { value: 'Hi!' } })
    expect(failThenRecoverFetch).toHaveBeenCalledTimes(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    fireEvent.change(retryInput, { target: { value: 'Hi!!' } })
    await act(async () => {
      await Promise.resolve()
    })
    expect(failThenRecoverFetch).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('wake-readiness')).toHaveAttribute('data-wake-state', 'warmed')
  })

  it('reveals intro in real time via requestAnimationFrame, keeps starters clickable, and persists sessionStorage flag', () => {
    mockReducedMotion(false)
    mockChatReturn({ messages: [] })

    const rafCallbacks: FrameRequestCallback[] = []
    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((cb: FrameRequestCallback) => {
        rafCallbacks.push(cb)
        return rafCallbacks.length
      })
    const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined)

    render(<AmaWorkspace intro={INTRO_FIXTURE} />)

    const briefing = screen.getByTestId('intro-briefing')
    expect(briefing).toHaveAttribute('data-intro-state', 'animating')
    expect(screen.getByTestId('intro-live-layer')).toBeInTheDocument()

    // Starter buttons are immediately enabled and never blocked during reveal.
    expect(screen.getByRole('button', { name: /Career & experience/i })).toBeEnabled()

    // Advance mid-animation then complete.
    act(() => {
      rafCallbacks.shift()?.(0)
    })
    expect(briefing).toHaveAttribute('data-intro-state', 'animating')

    act(() => {
      rafCallbacks.shift()?.(1500)
    })
    expect(briefing).toHaveAttribute('data-intro-state', 'complete')
    expect(screen.queryByTestId('intro-live-layer')).not.toBeInTheDocument()
    expect(window.sessionStorage.getItem(introSeenStorageKey)).toBe('1')

    rafSpy.mockRestore()
    cancelSpy.mockRestore()
  })

  it('skips intro animation on reduced-motion, existing sessionStorage flag, typing, or Escape', () => {
    // 1. prefers-reduced-motion: reduce -> stays complete immediately
    mockReducedMotion(true)
    mockChatReturn({ messages: [] })
    const { unmount: unmountReduced } = render(<AmaWorkspace intro={INTRO_FIXTURE} />)
    expect(screen.getByTestId('intro-briefing')).toHaveAttribute('data-intro-state', 'complete')
    unmountReduced()

    // 2. sessionStorage already seen -> stays complete even with motion enabled
    mockReducedMotion(false)
    window.sessionStorage.setItem(introSeenStorageKey, '1')
    const { unmount: unmountSeen } = render(<AmaWorkspace intro={INTRO_FIXTURE} />)
    expect(screen.getByTestId('intro-briefing')).toHaveAttribute('data-intro-state', 'complete')
    unmountSeen()

    // 3. Escape skips active animation immediately
    window.sessionStorage.clear()
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 1)
    const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined)

    const { unmount: unmountEsc } = render(<AmaWorkspace intro={INTRO_FIXTURE} />)
    expect(screen.getByTestId('intro-briefing')).toHaveAttribute('data-intro-state', 'animating')

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.getByTestId('intro-briefing')).toHaveAttribute('data-intro-state', 'complete')
    expect(window.sessionStorage.getItem(introSeenStorageKey)).toBe('1')
    unmountEsc()

    // 4. Typing into composer skips active animation immediately
    window.sessionStorage.clear()
    render(<AmaWorkspace intro={INTRO_FIXTURE} />)
    expect(screen.getByTestId('intro-briefing')).toHaveAttribute('data-intro-state', 'animating')

    fireEvent.change(screen.getByRole('textbox', { name: 'Ask a question' }), {
      target: { value: 'Hi' },
    })
    expect(screen.getByTestId('intro-briefing')).toHaveAttribute('data-intro-state', 'complete')

    rafSpy.mockRestore()
    cancelSpy.mockRestore()
  })

  it('shows connecting phase and auto-promotes to waking after 2.5s before HTTP headers arrive', () => {
    vi.useFakeTimers()
    sendMessageMock.mockImplementationOnce(() => new Promise<void>(() => undefined))
    mockChatReturn({ messages: [] })

    render(<AmaWorkspace intro={INTRO_FIXTURE} />)

    const input = screen.getByRole('textbox', { name: 'Ask a question' })
    fireEvent.change(input, { target: { value: 'What have you built?' } })
    fireEvent.submit(input.closest('form')!)

    const strip = screen.getByTestId('agent-activity-strip')
    expect(strip).toHaveAttribute('data-activity-phase', 'connecting')
    expect(strip).toHaveTextContent('Connecting…')

    act(() => {
      vi.advanceTimersByTime(3_000)
    })

    expect(strip).toHaveAttribute('data-activity-phase', 'waking')
    expect(strip).toHaveTextContent('Waking inference server…')
    expect(strip).toHaveTextContent('(3s)')
  })
})
