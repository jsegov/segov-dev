'use client'

import React, { useCallback, useState, useRef, useEffect } from 'react'
import { Navbar } from '@/components/navbar'
import { useToast } from '@/hooks/use-toast'
import { DefaultChatTransport } from 'ai'
import { type UIMessage, useChat } from '@ai-sdk/react'
import { CornerDownLeft, RotateCcw, Square, Trash2 } from 'lucide-react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { observeAmaSseResponse } from '@/lib/ama-sse-diagnostics'
import {
  getAmaErrorPresentation,
  getAmaStreamErrorDetails,
  sanitizeAmaChatHttpResponse,
  summarizeAmaUiMessage,
} from '@/lib/ama-stream-diagnostics'

const LEGACY_INITIAL_ASSISTANT_MESSAGE = 'segov@terminal:~$ ./ama \nAsk me anything about Jonathan.'
const INITIAL_ASSISTANT_MESSAGE =
  'segov@terminal:~$ ./ama \nAsk me anything about my work and projects.'
const INITIAL_MESSAGES: UIMessage[] = [
  {
    id: 'initial',
    role: 'assistant',
    parts: [{ type: 'text', text: INITIAL_ASSISTANT_MESSAGE }],
  },
]

const AMA_STORAGE_KEY = 'segov-dev:ama:v1'
const HELP_MESSAGE = [
  'Commands:',
  'help - show this help',
  'clear/reset - clear this local session',
  'retry/again - regenerate the last response',
  'Use the Stop button to stop an active response.',
].join('\n')

interface LocalTerminalEntry {
  id: string
  afterMessageId: string | null
  command?: string
  output: string
}
const PROMPT_SUGGESTIONS = [
  'Tell me about your career',
  'What projects best show your AI work?',
  'What kind of engineer are you?',
  'How did you build this website?',
  'What have you built outside work?',
]
const DEFAULT_FOLLOW_UPS = [
  'Tell me about your career',
  'What projects best show your AI work?',
  'What kind of engineer are you?',
]
const CAREER_FOLLOW_UPS = [
  'What backend or platform work have you done?',
  'How do you approach engineering problems?',
  'Which skills show up repeatedly in your work?',
]
const PROJECT_FOLLOW_UPS = [
  'What are your most notable projects?',
  'Which of your projects use AI?',
  'How did you build segov.dev?',
]
const SAFE_MARKDOWN_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'tel:'])
const AMA_CHAT_TRANSPORT = new DefaultChatTransport({
  fetch: async (input, init) => {
    const response = sanitizeAmaChatHttpResponse(await fetch(input, init))
    return observeAmaSseResponse(response, {
      onTerminal: (terminal) => {
        const { traceId, summary } = terminal.observation
        if (terminal.outcome === 'upstream_errored') {
          console.error(
            JSON.stringify({
              event: 'ama_client_sse_wire_error',
              streamBoundary: 'public',
              traceId,
              outcome: terminal.outcome,
              ...getAmaStreamErrorDetails(terminal.error, 'client_stream'),
              summary,
            }),
          )
          return
        }

        console.info(
          JSON.stringify({
            event: 'ama_client_sse_wire_finish',
            streamBoundary: 'public',
            traceId,
            outcome: terminal.outcome,
            summary,
          }),
        )
      },
    })
  },
})

function transformMarkdownUrl(url: string): string | null {
  const trimmedUrl = url.trim()
  if (!trimmedUrl) {
    return null
  }

  const hasProtocol = /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(trimmedUrl)
  if (!hasProtocol && !trimmedUrl.startsWith('//')) {
    return trimmedUrl
  }

  try {
    const parsedUrl = new URL(trimmedUrl)
    return SAFE_MARKDOWN_PROTOCOLS.has(parsedUrl.protocol.toLowerCase()) ? trimmedUrl : null
  } catch {
    return null
  }
}

function getMessageText(parts: UIMessage['parts']): string {
  return parts
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('')
}

function createMessageId(): string {
  return `local-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

function sanitizeMessages(messages: UIMessage[]): UIMessage[] {
  const sanitizedMessages = messages.flatMap((message) => {
    if (message.role !== 'user' && message.role !== 'assistant') {
      return []
    }

    const storedText = getMessageText(message.parts)
    const text =
      message.id === 'initial' &&
      message.role === 'assistant' &&
      storedText === LEGACY_INITIAL_ASSISTANT_MESSAGE
        ? INITIAL_ASSISTANT_MESSAGE
        : storedText
    if (!text.trim()) {
      return []
    }

    return [
      {
        id: typeof message.id === 'string' ? message.id : createMessageId(),
        role: message.role,
        parts: [{ type: 'text', text }],
      } satisfies UIMessage,
    ]
  })

  return sanitizedMessages.length > 0 ? sanitizedMessages : INITIAL_MESSAGES
}

function loadStoredMessages(onStorageError: () => void): UIMessage[] | null {
  let serializedMessages: string | null
  try {
    serializedMessages = window.localStorage.getItem(AMA_STORAGE_KEY)
  } catch {
    onStorageError()
    return null
  }

  if (!serializedMessages) {
    return null
  }

  try {
    const parsedMessages = JSON.parse(serializedMessages)
    if (!Array.isArray(parsedMessages)) {
      return INITIAL_MESSAGES
    }

    return sanitizeMessages(parsedMessages as UIMessage[])
  } catch {
    return INITIAL_MESSAGES
  }
}

function persistSanitizedMessages(sanitizedMessages: UIMessage[], onStorageError: () => void) {
  try {
    window.localStorage.setItem(AMA_STORAGE_KEY, JSON.stringify(sanitizedMessages))
  } catch {
    onStorageError()
  }
}

function clearStoredMessages(onStorageError: () => void) {
  try {
    window.localStorage.removeItem(AMA_STORAGE_KEY)
  } catch {
    onStorageError()
  }
}

function hasUserMessage(messages: UIMessage[]): boolean {
  return messages.some((message) => message.role === 'user' && getMessageText(message.parts).trim())
}

function isInitialMessageSet(sanitizedMessages: UIMessage[]): boolean {
  return (
    sanitizedMessages.length === 1 &&
    sanitizedMessages[0]?.id === 'initial' &&
    getMessageText(sanitizedMessages[0].parts) === INITIAL_ASSISTANT_MESSAGE
  )
}

function isInitialSession(messages: UIMessage[]): boolean {
  return isInitialMessageSet(sanitizeMessages(messages))
}

function getFollowUpSuggestions(messages: UIMessage[]): string[] {
  if (!hasUserMessage(messages)) {
    return []
  }

  const latestAssistant = [...messages]
    .reverse()
    .find(
      (message) =>
        message.role === 'assistant' &&
        message.id !== 'initial' &&
        getMessageText(message.parts).trim(),
    )

  if (!latestAssistant) {
    return []
  }

  const latestUser = [...messages]
    .reverse()
    .find((message) => message.role === 'user' && getMessageText(message.parts).trim())
  const combinedText = `${getMessageText(latestUser?.parts ?? [])} ${getMessageText(
    latestAssistant.parts,
  )}`.toLowerCase()

  if (/(?:\b(?:projects?|sites?|websites?|built|build|ai|side)\b|segov\.dev)/.test(combinedText)) {
    return PROJECT_FOLLOW_UPS
  }

  if (
    /\b(?:career|work|jobs?|compan(?:y|ies)|resume|engineers?|engineering|backend|platform)\b/.test(
      combinedText,
    )
  ) {
    return CAREER_FOLLOW_UPS
  }

  return DEFAULT_FOLLOW_UPS
}

export default function AMAPage() {
  const [input, setInput] = useState('')
  const [localEntries, setLocalEntries] = useState<LocalTerminalEntry[]>([])
  const [hasHydratedMessages, setHasHydratedMessages] = useState(false)
  const [completedAnnouncement, setCompletedAnnouncement] = useState('')
  const messagesEndRef = useRef<HTMLDivElement>(null)
  const hasReportedStorageError = useRef(false)
  const hasWokenRef = useRef(false)
  const { toast } = useToast()
  const triggerWake = useCallback(() => {
    if (hasWokenRef.current) {
      return
    }
    hasWokenRef.current = true
    void fetch('/api/chat/wake', { method: 'POST' }).catch(() => undefined)
  }, [])
  const reportStorageError = useCallback(() => {
    if (hasReportedStorageError.current) {
      return
    }
    hasReportedStorageError.current = true
    toast({
      title: 'Local history unavailable',
      duration: Infinity,
      description:
        'You can keep chatting for this visit, but this conversation may not be saved on this device.',
    })
  }, [toast])
  const { messages, sendMessage, status, error, stop, regenerate, setMessages, clearError } =
    useChat({
      messages: INITIAL_MESSAGES,
      transport: AMA_CHAT_TRANSPORT,
      // AI SDK otherwise publishes every streamed tool-input delta directly to
      // React. A single network chunk can contain more than React's nested
      // update limit, so coalesce those store notifications without changing
      // the wire stream or final message.
      experimental_throttle: 50,
      onFinish: ({ message, finishReason, isAbort, isDisconnect, isError }) => {
        const messageSummary = summarizeAmaUiMessage(message)
        console.info(
          JSON.stringify({
            event: 'ama_client_ui_stream_finish',
            finishReason,
            isAbort,
            isDisconnect,
            isError,
            message: messageSummary,
          }),
        )

        if (isAbort || isDisconnect || isError) {
          return
        }

        if (finishReason && finishReason !== 'error' && messageSummary.trimmedTextLength > 0) {
          setCompletedAnnouncement(getMessageText(message.parts).trim())
        }

        if (finishReason === 'length') {
          toast({
            title: 'Response truncated',
            description: 'The response reached its length limit. Try a narrower question.',
          })
        } else if (finishReason === 'content-filter') {
          toast({
            title: 'Response filtered',
            description: 'The provider stopped this response. Try rephrasing your question.',
          })
        } else if (finishReason === 'error') {
          toast({
            title: 'Response interrupted',
            description: 'The model response could not be completed. Please retry.',
            variant: 'destructive',
          })
        } else if (finishReason === undefined) {
          toast({
            title: 'Response interrupted',
            description: 'The response ended before its completion status arrived. Please retry.',
            variant: 'destructive',
          })
        } else if (messageSummary.trimmedTextLength === 0) {
          toast({
            title: 'No answer generated',
            description: 'The model did not produce a usable answer. Please retry.',
            variant: 'destructive',
          })
        }
      },
      onError: (chatError) => {
        console.error(
          JSON.stringify({
            event: 'ama_client_ui_stream_error',
            ...getAmaStreamErrorDetails(chatError, 'client_stream'),
          }),
        )
      },
    })

  const isLoading = status === 'submitted' || status === 'streaming'
  const canRetry = !isLoading && hasUserMessage(messages)
  const canStop = isLoading
  const canClear = !isLoading && (!isInitialSession(messages) || localEntries.length > 0)
  const followUpSuggestions = isLoading ? [] : getFollowUpSuggestions(messages)
  const promptSuggestions = hasUserMessage(messages) || isLoading ? [] : PROMPT_SUGGESTIONS

  const scrollToBottom = () => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }

  useEffect(() => {
    const storedMessages = loadStoredMessages(reportStorageError)
    if (storedMessages) {
      setMessages(storedMessages)
    }
    setHasHydratedMessages(true)
  }, [setMessages, reportStorageError])

  useEffect(() => {
    scrollToBottom()
  }, [messages, localEntries])

  useEffect(() => {
    if (!hasHydratedMessages || isLoading) {
      return
    }

    const sanitizedMessages = sanitizeMessages(messages)
    if (isInitialMessageSet(sanitizedMessages)) {
      clearStoredMessages(reportStorageError)
    } else {
      persistSanitizedMessages(sanitizedMessages, reportStorageError)
    }
  }, [hasHydratedMessages, isLoading, messages, reportStorageError])

  useEffect(() => {
    if (!error) {
      return
    }
    const presentation = getAmaErrorPresentation(error)
    toast({
      ...presentation,
      variant: 'destructive',
    })
  }, [error, toast])

  function appendLocalOutput(output: string, command?: string) {
    const afterMessageId = messages.at(-1)?.id ?? null
    setLocalEntries((prev) => [
      ...prev,
      {
        id: createMessageId(),
        afterMessageId,
        command,
        output,
      },
    ])
    setCompletedAnnouncement(output)
  }

  function resetSession() {
    clearError()
    clearStoredMessages(reportStorageError)
    setMessages(INITIAL_MESSAGES)
    setLocalEntries([])
    setCompletedAnnouncement('')
  }

  async function retryLastResponse() {
    clearError()
    setCompletedAnnouncement('')
    await regenerate()
  }

  async function submitText(text: string): Promise<boolean> {
    const trimmedText = text.trim()
    if (!trimmedText) {
      return false
    }

    const command = trimmedText.toLowerCase()
    clearError()

    if (command === 'stop') {
      if (isLoading) {
        stop()
      } else {
        appendLocalOutput('No active response.', trimmedText)
      }
      return true
    }

    if (isLoading) {
      return false
    }

    if (command === 'help') {
      appendLocalOutput(HELP_MESSAGE, trimmedText)
      return true
    }

    if (command === 'clear' || command === 'reset') {
      resetSession()
      return true
    }

    if (command === 'retry' || command === 'again') {
      if (canRetry) {
        await retryLastResponse()
      } else {
        appendLocalOutput('No previous prompt to retry.', trimmedText)
      }
      return true
    }

    try {
      setCompletedAnnouncement('')
      await sendMessage({ text: trimmedText })
    } catch {
      toast({
        title: 'API Error',
        description: 'Failed to get a response from the API. Please try again later.',
        variant: 'destructive',
      })
    }
    return true
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()

    const trimmedText = input.trim()
    if (!trimmedText) {
      return
    }

    if (isLoading && trimmedText.toLowerCase() !== 'stop') {
      return
    }

    setInput('')
    await submitText(trimmedText)
  }

  const renderedMessageIds = new Set(messages.map((message) => message.id))
  const unanchoredLocalEntries = localEntries.filter(
    (entry) => !entry.afterMessageId || !renderedMessageIds.has(entry.afterMessageId),
  )

  function renderLocalEntry(entry: LocalTerminalEntry) {
    return (
      <div key={entry.id} className="mb-4">
        {entry.command && (
          <div className="mb-4 text-foreground">
            <span className="text-muted-foreground">segov@terminal:~$ </span>
            <span>{entry.command}</span>
          </div>
        )}
        <div className="ama-markdown whitespace-pre-line text-foreground">{entry.output}</div>
      </div>
    )
  }

  return (
    <div className="min-h-screen flex flex-col">
      <Navbar />

      <main id="main-content" className="flex-1 container mx-auto px-4 py-8 flex flex-col">
        <h1 className="sr-only">Ask Me Anything</h1>
        <div className="terminal-window flex-1 flex flex-col">
          <div
            role="region"
            aria-label="Conversation"
            className="terminal-window-content flex-1 overflow-y-auto font-mono"
          >
            {messages.map((message, messageIndex) => {
              const text = getMessageText(message.parts)
              const isStreamingAssistantMessage =
                status === 'streaming' &&
                message.role === 'assistant' &&
                messageIndex === messages.length - 1
              const attachedLocalEntries = localEntries.filter(
                (entry) => entry.afterMessageId === message.id,
              )
              const shouldRenderMessage = message.role !== 'assistant' || Boolean(text.trim())

              if (!shouldRenderMessage && attachedLocalEntries.length === 0) {
                return null
              }

              return (
                <React.Fragment key={message.id}>
                  {shouldRenderMessage && (
                    <div className="mb-4">
                      {message.role === 'user' ? (
                        <div className="text-foreground">
                          <span className="text-muted-foreground">segov@terminal:~$ </span>
                          <span>{text}</span>
                        </div>
                      ) : (
                        <div
                          className="ama-markdown whitespace-pre-line text-foreground"
                          data-streaming={isStreamingAssistantMessage ? 'true' : 'false'}
                        >
                          <ReactMarkdown
                            remarkPlugins={[remarkGfm]}
                            disallowedElements={['img']}
                            skipHtml
                            urlTransform={(url) => transformMarkdownUrl(url) ?? ''}
                            components={{
                              a: ({ href, children, node: _node, ...props }) => {
                                const safeHref = href ? transformMarkdownUrl(href) : null
                                if (!safeHref) {
                                  return <span>{children}</span>
                                }
                                const isExternal = /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(safeHref)
                                return (
                                  <a
                                    href={safeHref}
                                    {...(isExternal
                                      ? { target: '_blank', rel: 'noopener noreferrer' }
                                      : {})}
                                    {...props}
                                  >
                                    {children}
                                  </a>
                                )
                              },
                            }}
                          >
                            {text}
                          </ReactMarkdown>
                        </div>
                      )}
                    </div>
                  )}
                  {attachedLocalEntries.map(renderLocalEntry)}
                </React.Fragment>
              )
            })}
            {unanchoredLocalEntries.map(renderLocalEntry)}
            {promptSuggestions.length > 0 && (
              <div className="mb-4 flex flex-wrap gap-2">
                {promptSuggestions.map((suggestion) => (
                  <button
                    key={suggestion}
                    type="button"
                    onClick={() => {
                      triggerWake()
                      void submitText(suggestion)
                    }}
                    className="rounded border border-border/30 px-2 py-1 text-left text-xs text-muted-foreground transition-colors hover:border-border hover:text-foreground"
                  >
                    {suggestion}
                  </button>
                ))}
              </div>
            )}
            {followUpSuggestions.length > 0 && (
              <div className="mb-4 flex flex-wrap gap-2">
                {followUpSuggestions.map((suggestion) => (
                  <button
                    key={suggestion}
                    type="button"
                    onClick={() => {
                      triggerWake()
                      void submitText(suggestion)
                    }}
                    className="rounded border border-border/30 px-2 py-1 text-left text-xs text-muted-foreground transition-colors hover:border-border hover:text-foreground"
                  >
                    {suggestion}
                  </button>
                ))}
              </div>
            )}
            <div ref={messagesEndRef} />
          </div>
          <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
            {completedAnnouncement}
          </div>

          <form onSubmit={handleSubmit} className="border-t border-border/30 p-4">
            <div className="flex flex-col gap-3 md:flex-row md:items-center">
              <div className="flex min-w-0 flex-1 items-center">
                <span className="text-foreground mr-2" aria-hidden="true">
                  $
                </span>
                <input
                  aria-label="Ask a question"
                  type="text"
                  value={input}
                  onFocus={triggerWake}
                  onChange={(e) => {
                    triggerWake()
                    setInput(e.target.value)
                  }}
                  className="terminal-input flex-1 font-mono"
                  disabled={isLoading}
                />
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="submit"
                  disabled={isLoading || !input.trim()}
                  className="inline-flex items-center gap-1 rounded border border-border/30 px-2 py-1 text-xs text-muted-foreground transition-colors hover:border-border hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <CornerDownLeft size={12} aria-hidden="true" />
                  Send
                </button>
                <button
                  type="button"
                  onClick={stop}
                  disabled={!canStop}
                  className="inline-flex items-center gap-1 rounded border border-border/30 px-2 py-1 text-xs text-muted-foreground transition-colors hover:border-border hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Square size={12} aria-hidden="true" />
                  Stop
                </button>
                <button
                  type="button"
                  onClick={() => void retryLastResponse()}
                  disabled={!canRetry}
                  className="inline-flex items-center gap-1 rounded border border-border/30 px-2 py-1 text-xs text-muted-foreground transition-colors hover:border-border hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <RotateCcw size={12} aria-hidden="true" />
                  Retry
                </button>
                <button
                  type="button"
                  onClick={resetSession}
                  disabled={!canClear}
                  className="inline-flex items-center gap-1 rounded border border-border/30 px-2 py-1 text-xs text-muted-foreground transition-colors hover:border-border hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Trash2 size={12} aria-hidden="true" />
                  Clear
                </button>
              </div>
            </div>
          </form>
        </div>
        <p className="mt-3 text-xs text-muted-foreground">
          Conversations are stored server-side and may be reviewed or used to improve this chatbot.
          Do not submit sensitive personal information.
        </p>
      </main>
    </div>
  )
}
