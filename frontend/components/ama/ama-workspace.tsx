'use client'

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { DefaultChatTransport } from 'ai'
import { type UIMessage, useChat } from '@ai-sdk/react'
import { AlertCircle, ArrowDown, RotateCcw } from 'lucide-react'
import {
  AgentActivityStrip,
  INITIAL_AGENT_ACTIVITY_STATE,
  formatActivitySummary,
  type AgentActivityState,
} from '@/components/ama/agent-activity-strip'
import { AmaComposer } from '@/components/ama/ama-composer'
import { AmaMessage, getMessageText, type AmaTruncationNotice } from '@/components/ama/ama-message'
import { IntroBriefing } from '@/components/ama/intro-briefing'
import {
  SLASH_HELP_MESSAGE,
  getSlashCommandPrompt,
  parseSlashCommand,
  type SlashCommandName,
} from '@/components/ama/slash-commands'
import { Navbar } from '@/components/navbar'
import { useToast } from '@/hooks/use-toast'
import type { AmaIntroData } from '@/lib/ama-intro'
import { observeAmaSseResponse, type AmaSsePhaseEvent } from '@/lib/ama-sse-diagnostics'
import {
  getAmaErrorPresentation,
  getAmaStreamErrorDetails,
  sanitizeAmaChatHttpResponse,
  summarizeAmaUiMessage,
} from '@/lib/ama-stream-diagnostics'
import { wakeAmaInference, type AmaWakeUiState } from '@/lib/ama-wake-client'

// Mirrors MAX_CHAT_TEXT_PART_CHARS and MAX_CHAT_MESSAGES in frontend/lib/ama-request-guard.ts
// (not imported directly because that server module imports node:crypto).
const MAX_CHAT_TEXT_PART_CHARS = 8_000
const MAX_CHAT_MESSAGES = 40

const AMA_STORAGE_KEY = 'segov-dev:ama:v1'
const COLD_START_PROMOTION_MS = 2_500
const PIN_TO_BOTTOM_THRESHOLD_PX = 64
const WAKE_HOVER_DWELL_MS = 200
const WARMING_INDICATOR_DELAY_MS = 400
const WAKE_POLL_INTERVAL_MS = 2_000
const WAKE_POLL_MAX_DURATION_MS = 60_000
const WAKE_REARM_IDLE_MS = 9 * 60 * 1_000
const WAKE_FAILURE_COOLDOWN_MS = 30_000

const LEGACY_INITIAL_ASSISTANT_MESSAGES = new Set([
  'segov@terminal:~$ ./ama \nAsk me anything about Jonathan.',
  'segov@terminal:~$ ./ama \nAsk me anything about my work and projects.',
])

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

interface LocalTerminalEntry {
  id: string
  afterMessageId: string | null
  command?: string
  output: string
}

interface InlineErrorState {
  title: string
  description: string
  action: 'retry' | 'reset' | 'dismiss'
}

interface ActiveRunTracker {
  startedAt: number
  stepIndex: number
  completedSummary: string | null
}

function createMessageId(): string {
  return `local-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

function isLegacyInitialAssistantMessage(message: UIMessage, text: string): boolean {
  if (message.role !== 'assistant') {
    return false
  }
  if (message.id === 'initial') {
    return true
  }

  const trimmed = text.trim()
  return (
    trimmed.startsWith('segov@terminal:~$ ./ama') ||
    LEGACY_INITIAL_ASSISTANT_MESSAGES.has(text) ||
    LEGACY_INITIAL_ASSISTANT_MESSAGES.has(trimmed)
  )
}

function sanitizeMessages(messages: UIMessage[]): UIMessage[] {
  return messages.flatMap((message) => {
    if (!message || (message.role !== 'user' && message.role !== 'assistant')) {
      return []
    }
    if (!Array.isArray(message.parts)) {
      return []
    }

    const text = getMessageText(message.parts)
    if (!text.trim() || isLegacyInitialAssistantMessage(message, text)) {
      return []
    }

    return [
      {
        id: typeof message.id === 'string' && message.id.trim() ? message.id : createMessageId(),
        role: message.role,
        parts: [{ type: 'text', text }],
      } satisfies UIMessage,
    ]
  })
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
      return []
    }

    return sanitizeMessages(parsedMessages as UIMessage[])
  } catch {
    return []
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

  let candidates: string[]
  if (/(?:\b(?:projects?|sites?|websites?|built|build|ai|side)\b|segov\.dev)/.test(combinedText)) {
    candidates = PROJECT_FOLLOW_UPS
  } else if (
    /\b(?:career|work|jobs?|compan(?:y|ies)|resume|engineers?|engineering|backend|platform)\b/.test(
      combinedText,
    )
  ) {
    candidates = CAREER_FOLLOW_UPS
  } else {
    candidates = DEFAULT_FOLLOW_UPS
  }

  const askedPrompts = new Set(
    messages
      .filter((message) => message.role === 'user')
      .map((message) => getMessageText(message.parts).trim().toLowerCase()),
  )

  return candidates.filter((prompt) => !askedPrompts.has(prompt.trim().toLowerCase()))
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false
  }
  const tagName = target.tagName
  return (
    tagName === 'INPUT' ||
    tagName === 'TEXTAREA' ||
    tagName === 'SELECT' ||
    target.isContentEditable
  )
}

export interface AmaWorkspaceProps {
  intro: AmaIntroData
}

export function AmaWorkspace({ intro }: AmaWorkspaceProps) {
  const [input, setInput] = useState('')
  const [localEntries, setLocalEntries] = useState<LocalTerminalEntry[]>([])
  const [hasHydratedMessages, setHasHydratedMessages] = useState(false)
  const [completedAnnouncement, setCompletedAnnouncement] = useState('')
  const [wakeState, setWakeState] = useState<AmaWakeUiState>('idle')
  const [activityState, setActivityState] = useState<AgentActivityState>(
    INITIAL_AGENT_ACTIVITY_STATE,
  )
  const [activeStreamSummary, setActiveStreamSummary] = useState<string | null>(null)
  const [stepSummariesById, setStepSummariesById] = useState<Record<string, string>>({})
  const [truncationNoticesById, setTruncationNoticesById] = useState<
    Record<string, AmaTruncationNotice>
  >({})
  const [inlineError, setInlineError] = useState<InlineErrorState | null>(null)
  const [skipIntroSignal, setSkipIntroSignal] = useState(0)
  const [showJumpToBottom, setShowJumpToBottom] = useState(false)

  const scrollRef = useRef<HTMLDivElement>(null)
  const messagesEndRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const isPinnedToBottomRef = useRef(true)
  const hasReportedStorageError = useRef(false)
  const wakeStateRef = useRef<AmaWakeUiState>('idle')
  const isLoadingRef = useRef(false)
  const chatSubmitInFlightRef = useRef(false)
  const wakeGenerationRef = useRef(0)
  const wakeInFlightRef = useRef(false)
  const wakePollAttemptRef = useRef(0)
  const wakeAbortRef = useRef<AbortController | null>(null)
  const wakeHoverTimerRef = useRef<number | null>(null)
  const wakeIndicatorTimerRef = useRef<number | null>(null)
  const wakePollTimerRef = useRef<number | null>(null)
  const wakeStaleTimerRef = useRef<number | null>(null)
  const wakePollDeadlineRef = useRef(0)
  const lastServerActivityAtRef = useRef(0)
  const lastWakeFailureAtRef = useRef(0)
  const isMountedRef = useRef(true)
  const wasLoadingRef = useRef(false)
  const activeRunRef = useRef<ActiveRunTracker | null>(null)
  const messagesRef = useRef<UIMessage[]>([])

  const { toast } = useToast()

  const updateWakeState = useCallback((next: AmaWakeUiState) => {
    wakeStateRef.current = next
    setWakeState(next)
  }, [])

  const isChatActive = useCallback(() => {
    return isLoadingRef.current || chatSubmitInFlightRef.current
  }, [])

  const cancelHoverWake = useCallback(() => {
    if (wakeHoverTimerRef.current !== null) {
      window.clearTimeout(wakeHoverTimerRef.current)
      wakeHoverTimerRef.current = null
    }
  }, [])

  const clearWakeIndicatorTimer = useCallback(() => {
    if (wakeIndicatorTimerRef.current !== null) {
      window.clearTimeout(wakeIndicatorTimerRef.current)
      wakeIndicatorTimerRef.current = null
    }
  }, [])

  const clearWakePollTimer = useCallback(() => {
    if (wakePollTimerRef.current !== null) {
      window.clearTimeout(wakePollTimerRef.current)
      wakePollTimerRef.current = null
    }
  }, [])

  const clearWakeStaleTimer = useCallback(() => {
    if (wakeStaleTimerRef.current !== null) {
      window.clearTimeout(wakeStaleTimerRef.current)
      wakeStaleTimerRef.current = null
    }
  }, [])

  const abortActiveWakeProbe = useCallback(() => {
    if (wakeAbortRef.current) {
      wakeAbortRef.current.abort()
      wakeAbortRef.current = null
    }
    wakeInFlightRef.current = false
  }, [])

  const markServerWarmed = useCallback(() => {
    if (!isMountedRef.current || wakeStateRef.current === 'skipped') {
      return
    }
    wakeGenerationRef.current += 1
    cancelHoverWake()
    clearWakeIndicatorTimer()
    clearWakePollTimer()
    abortActiveWakeProbe()
    lastServerActivityAtRef.current = Date.now()
    updateWakeState('warmed')
    clearWakeStaleTimer()
    wakeStaleTimerRef.current = window.setTimeout(() => {
      wakeStaleTimerRef.current = null
      if (!isMountedRef.current || isChatActive()) {
        return
      }
      if (
        wakeStateRef.current === 'warmed' &&
        Date.now() - lastServerActivityAtRef.current >= WAKE_REARM_IDLE_MS
      ) {
        updateWakeState('idle')
      }
    }, WAKE_REARM_IDLE_MS)
  }, [
    abortActiveWakeProbe,
    cancelHoverWake,
    clearWakeIndicatorTimer,
    clearWakePollTimer,
    clearWakeStaleTimer,
    isChatActive,
    updateWakeState,
  ])

  const pauseBackgroundWakePolling = useCallback(() => {
    cancelHoverWake()
    clearWakePollTimer()
    if (wakeInFlightRef.current && wakePollAttemptRef.current > 0) {
      wakeGenerationRef.current += 1
      clearWakeIndicatorTimer()
      abortActiveWakeProbe()
    }
  }, [abortActiveWakeProbe, cancelHoverWake, clearWakeIndicatorTimer, clearWakePollTimer])

  const clearStuckWarmingAfterError = useCallback(() => {
    if (
      wakeStateRef.current === 'warming' &&
      !wakeInFlightRef.current &&
      wakePollTimerRef.current === null
    ) {
      updateWakeState('idle')
    }
  }, [updateWakeState])

  useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
      wakeGenerationRef.current += 1
      cancelHoverWake()
      clearWakeIndicatorTimer()
      clearWakePollTimer()
      clearWakeStaleTimer()
      abortActiveWakeProbe()
    }
  }, [
    abortActiveWakeProbe,
    cancelHoverWake,
    clearWakeIndicatorTimer,
    clearWakePollTimer,
    clearWakeStaleTimer,
  ])

  const handleSsePhase = useCallback(
    (event: AmaSsePhaseEvent) => {
      if (!isMountedRef.current) {
        return
      }

      if (event.type === 'connected') {
        markServerWarmed()
        setActivityState((prev) => {
          if (prev.phase === 'streaming' || prev.phase === 'done') {
            return prev
          }
          return {
            ...prev,
            phase: 'step',
            startedAt: prev.startedAt ?? Date.now(),
          }
        })
        return
      }

      if (event.type === 'step') {
        if (activeRunRef.current) {
          activeRunRef.current.stepIndex = event.stepIndex
        }
        setActivityState((prev) => {
          if (prev.phase === 'streaming' || prev.phase === 'done') {
            return prev
          }
          return {
            ...prev,
            phase: 'step',
            stepIndex: event.stepIndex,
            startedAt: prev.startedAt ?? Date.now(),
          }
        })
        return
      }

      if (event.type === 'streaming') {
        const effectiveSteps = Math.max(event.stepIndex, activeRunRef.current?.stepIndex ?? 0)
        const durationMs = activeRunRef.current
          ? Math.max(0, Date.now() - activeRunRef.current.startedAt)
          : undefined
        const summary = formatActivitySummary(effectiveSteps, durationMs)
        if (activeRunRef.current) {
          activeRunRef.current.stepIndex = effectiveSteps
          activeRunRef.current.completedSummary = summary
        }
        setActiveStreamSummary(summary)
        setActivityState((prev) => ({
          ...prev,
          phase: 'streaming',
          stepIndex: effectiveSteps,
        }))
        return
      }

      if (event.type === 'terminal') {
        if (event.outcome === 'upstream_closed') {
          setActivityState((prev) => (prev.phase === 'idle' ? prev : { ...prev, phase: 'done' }))
        } else {
          setActivityState(INITIAL_AGENT_ACTIVITY_STATE)
        }
      }
    },
    [markServerWarmed],
  )

  const phaseHandlerRef = useRef<(event: AmaSsePhaseEvent) => void>(handleSsePhase)
  phaseHandlerRef.current = handleSsePhase

  const transport = useMemo(
    () =>
      new DefaultChatTransport({
        fetch: async (inputArg, init) => {
          const response = sanitizeAmaChatHttpResponse(await fetch(inputArg, init))
          return observeAmaSseResponse(response, {
            onPhase: (phaseEvent) => {
              phaseHandlerRef.current(phaseEvent)
            },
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
      }),
    [],
  )

  const runWakeProbe = useCallback(
    (generation: number, attempt: number) => {
      if (!isMountedRef.current || wakeGenerationRef.current !== generation) {
        return
      }

      const controller = new AbortController()
      wakeAbortRef.current = controller
      wakeInFlightRef.current = true
      wakePollAttemptRef.current = attempt

      void wakeAmaInference({ signal: controller.signal }).then((nextState) => {
        if (wakeAbortRef.current === controller) {
          wakeAbortRef.current = null
          wakeInFlightRef.current = false
        }
        if (
          !isMountedRef.current ||
          controller.signal.aborted ||
          wakeGenerationRef.current !== generation
        ) {
          return
        }

        clearWakeIndicatorTimer()

        if (nextState === 'warmed') {
          markServerWarmed()
          return
        }

        if (nextState === 'skipped') {
          clearWakePollTimer()
          clearWakeStaleTimer()
          updateWakeState('skipped')
          return
        }

        if (nextState === 'failed') {
          clearWakePollTimer()
          lastWakeFailureAtRef.current = Date.now()
          updateWakeState('failed')
          return
        }

        updateWakeState('warming')
        if (isChatActive()) {
          return
        }

        if (Date.now() + WAKE_POLL_INTERVAL_MS <= wakePollDeadlineRef.current) {
          clearWakePollTimer()
          wakePollTimerRef.current = window.setTimeout(() => {
            wakePollTimerRef.current = null
            if (
              !isMountedRef.current ||
              wakeGenerationRef.current !== generation ||
              isChatActive()
            ) {
              return
            }
            runWakeProbe(generation, attempt + 1)
          }, WAKE_POLL_INTERVAL_MS)
          return
        }

        clearWakePollTimer()
        updateWakeState('idle')
      })
    },
    [
      clearWakeIndicatorTimer,
      clearWakePollTimer,
      clearWakeStaleTimer,
      isChatActive,
      markServerWarmed,
      updateWakeState,
    ],
  )

  const triggerWake = useCallback(() => {
    cancelHoverWake()

    if (!isMountedRef.current || isChatActive()) {
      return
    }

    if (
      wakeStateRef.current === 'warmed' &&
      Date.now() - lastServerActivityAtRef.current >= WAKE_REARM_IDLE_MS
    ) {
      clearWakeStaleTimer()
      updateWakeState('idle')
    }

    if (
      wakeInFlightRef.current ||
      wakePollTimerRef.current !== null ||
      wakeStateRef.current === 'skipped' ||
      wakeStateRef.current === 'warmed'
    ) {
      return
    }

    if (
      wakeStateRef.current === 'failed' &&
      Date.now() - lastWakeFailureAtRef.current < WAKE_FAILURE_COOLDOWN_MS
    ) {
      return
    }

    const generation = wakeGenerationRef.current + 1
    wakeGenerationRef.current = generation
    wakePollDeadlineRef.current = Date.now() + WAKE_POLL_MAX_DURATION_MS

    clearWakeIndicatorTimer()
    const indicatorTimerId = window.setTimeout(() => {
      if (wakeIndicatorTimerRef.current === indicatorTimerId) {
        wakeIndicatorTimerRef.current = null
      }
      if (
        !isMountedRef.current ||
        wakeGenerationRef.current !== generation ||
        !wakeInFlightRef.current
      ) {
        return
      }
      if (wakeStateRef.current === 'idle') {
        updateWakeState('warming')
      }
    }, WARMING_INDICATOR_DELAY_MS)
    wakeIndicatorTimerRef.current = indicatorTimerId

    runWakeProbe(generation, 0)
  }, [
    cancelHoverWake,
    clearWakeIndicatorTimer,
    clearWakeStaleTimer,
    isChatActive,
    runWakeProbe,
    updateWakeState,
  ])

  const scheduleHoverWake = useCallback(() => {
    if (
      !isMountedRef.current ||
      isChatActive() ||
      wakeInFlightRef.current ||
      wakePollTimerRef.current !== null ||
      wakeStateRef.current === 'skipped' ||
      wakeHoverTimerRef.current !== null
    ) {
      return
    }

    const timerId = window.setTimeout(() => {
      if (wakeHoverTimerRef.current === timerId) {
        wakeHoverTimerRef.current = null
      }
      triggerWake()
    }, WAKE_HOVER_DWELL_MS)
    wakeHoverTimerRef.current = timerId
  }, [isChatActive, triggerWake])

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
      messages: [],
      transport,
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

        const completedSummary = activeRunRef.current?.completedSummary ?? null
        if (completedSummary && message.id) {
          setStepSummariesById((prev) => ({ ...prev, [message.id]: completedSummary }))
        }
        activeRunRef.current = null
        setActiveStreamSummary(null)
        setActivityState(INITIAL_AGENT_ACTIVITY_STATE)

        if (isAbort || isDisconnect || isError) {
          clearStuckWarmingAfterError()
          return
        }

        if (finishReason && finishReason !== 'error' && messageSummary.trimmedTextLength > 0) {
          markServerWarmed()
          setCompletedAnnouncement(getMessageText(message.parts).trim())
        } else {
          clearStuckWarmingAfterError()
        }

        if (finishReason === 'length') {
          setTruncationNoticesById((prev) => ({ ...prev, [message.id]: 'length' }))
        } else if (finishReason === 'content-filter') {
          setTruncationNoticesById((prev) => ({ ...prev, [message.id]: 'content-filter' }))
        } else if (finishReason === 'error') {
          setInlineError({
            title: 'Response interrupted',
            description: 'The model response could not be completed. Please retry.',
            action: 'retry',
          })
        } else if (finishReason === undefined) {
          setInlineError({
            title: 'Response interrupted',
            description: 'The response ended before its completion status arrived. Please retry.',
            action: 'retry',
          })
        } else if (messageSummary.trimmedTextLength === 0) {
          setInlineError({
            title: 'No answer generated',
            description: 'The model did not produce a usable answer. Please retry.',
            action: 'retry',
          })
        }
      },
      onError: (chatError) => {
        activeRunRef.current = null
        setActiveStreamSummary(null)
        setActivityState(INITIAL_AGENT_ACTIVITY_STATE)
        clearStuckWarmingAfterError()
        console.error(
          JSON.stringify({
            event: 'ama_client_ui_stream_error',
            ...getAmaStreamErrorDetails(chatError, 'client_stream'),
          }),
        )
      },
    })

  messagesRef.current = messages

  const isLoading = status === 'submitted' || status === 'streaming'
  isLoadingRef.current = isLoading
  const canRetry = !isLoading && hasUserMessage(messages)
  const canClear = !isLoading && (messages.length > 0 || localEntries.length > 0)
  const hasConversation = messages.length > 0 || localEntries.length > 0
  const isAtTurnLimit = messages.length >= MAX_CHAT_MESSAGES
  const followUpSuggestions = isLoading || inlineError ? [] : getFollowUpSuggestions(messages)

  useEffect(() => {
    if (wasLoadingRef.current && !isLoading) {
      setActivityState(INITIAL_AGENT_ACTIVITY_STATE)
      setActiveStreamSummary(null)
      activeRunRef.current = null
    }
    wasLoadingRef.current = isLoading
  }, [isLoading])

  const isActivityTicking =
    activityState.phase === 'connecting' ||
    activityState.phase === 'waking' ||
    activityState.phase === 'step'

  useEffect(() => {
    if (!isActivityTicking || activityState.startedAt === null) {
      return
    }
    const startedAt = activityState.startedAt
    const intervalId = window.setInterval(() => {
      const elapsedMs = Date.now() - startedAt
      const elapsedSec = Math.floor(elapsedMs / 1000)
      setActivityState((prev) => {
        if (prev.phase === 'idle' || prev.phase === 'streaming' || prev.phase === 'done') {
          return prev
        }
        const nextPhase =
          prev.phase === 'connecting' && elapsedMs >= COLD_START_PROMOTION_MS
            ? 'waking'
            : prev.phase
        if (nextPhase === prev.phase && elapsedSec === prev.elapsedSec) {
          return prev
        }
        return {
          ...prev,
          phase: nextPhase,
          elapsedSec,
        }
      })
    }, 500)

    return () => {
      window.clearInterval(intervalId)
    }
  }, [isActivityTicking, activityState.startedAt])

  useEffect(() => {
    const storedMessages = loadStoredMessages(reportStorageError)
    if (storedMessages !== null) {
      setMessages(storedMessages)
      if (storedMessages.length === 0) {
        clearStoredMessages(reportStorageError)
      }
    }
    setHasHydratedMessages(true)
  }, [setMessages, reportStorageError])

  useEffect(() => {
    if (!hasHydratedMessages || isLoading) {
      return
    }

    const sanitizedMessages = sanitizeMessages(messages)
    if (sanitizedMessages.length === 0) {
      clearStoredMessages(reportStorageError)
    } else {
      persistSanitizedMessages(sanitizedMessages, reportStorageError)
    }
  }, [hasHydratedMessages, isLoading, messages, reportStorageError])

  useEffect(() => {
    if (!error) {
      return
    }
    const details = getAmaStreamErrorDetails(error, 'client_stream')
    if (details.errorKind === 'aborted') {
      return
    }
    const presentation = getAmaErrorPresentation(error)
    setInlineError({
      ...presentation,
      action: details.errorKind === 'invalid_request' ? 'reset' : 'retry',
    })
  }, [error])

  useEffect(() => {
    const el = scrollRef.current
    if (!el || !isPinnedToBottomRef.current) {
      return
    }
    el.scrollTop = el.scrollHeight
  }, [messages, localEntries, activityState.phase, inlineError])

  useEffect(() => {
    const handleGlobalKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        inputRef.current?.focus()
        return
      }

      if (
        event.key === '/' &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !isEditableElement(event.target)
      ) {
        event.preventDefault()
        inputRef.current?.focus()
        return
      }

      if (event.key === 'Escape') {
        setSkipIntroSignal((count) => count + 1)
      }
    }

    window.addEventListener('keydown', handleGlobalKeyDown)
    return () => {
      window.removeEventListener('keydown', handleGlobalKeyDown)
    }
  }, [])

  const handleScroll = useCallback(() => {
    const el = scrollRef.current
    if (!el) {
      return
    }
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    const pinned = distanceFromBottom <= PIN_TO_BOTTOM_THRESHOLD_PX
    isPinnedToBottomRef.current = pinned
    setShowJumpToBottom(!pinned && el.scrollHeight > el.clientHeight + PIN_TO_BOTTOM_THRESHOLD_PX)
  }, [])

  const jumpToBottom = useCallback(() => {
    const el = scrollRef.current
    isPinnedToBottomRef.current = true
    setShowJumpToBottom(false)
    if (el) {
      el.scrollTop = el.scrollHeight
    }
  }, [])

  function startActivityRun() {
    pauseBackgroundWakePolling()
    const startedAt = Date.now()
    activeRunRef.current = { startedAt, stepIndex: 0, completedSummary: null }
    setActiveStreamSummary(null)
    setActivityState({
      phase: wakeStateRef.current === 'warming' ? 'waking' : 'connecting',
      stepIndex: 0,
      startedAt,
      elapsedSec: 0,
    })
  }

  function handleSendFailure(sendError: unknown) {
    activeRunRef.current = null
    setActiveStreamSummary(null)
    setActivityState(INITIAL_AGENT_ACTIVITY_STATE)
    clearStuckWarmingAfterError()
    const details = getAmaStreamErrorDetails(sendError, 'client_stream')
    if (details.errorKind === 'aborted') {
      return
    }
    const presentation = getAmaErrorPresentation(sendError)
    setInlineError({
      ...presentation,
      action: details.errorKind === 'invalid_request' ? 'reset' : 'retry',
    })
  }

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
    activeRunRef.current = null
    setMessages([])
    setLocalEntries([])
    setInlineError(null)
    setCompletedAnnouncement('')
    setActivityState(INITIAL_AGENT_ACTIVITY_STATE)
    setActiveStreamSummary(null)
    setStepSummariesById({})
    setTruncationNoticesById({})
    setShowJumpToBottom(false)
    isPinnedToBottomRef.current = true
  }

  function handleStop() {
    activeRunRef.current = null
    setActivityState(INITIAL_AGENT_ACTIVITY_STATE)
    setActiveStreamSummary(null)
    clearStuckWarmingAfterError()
    stop()
  }

  async function retryLastResponse() {
    clearError()
    setInlineError(null)
    setCompletedAnnouncement('')
    setSkipIntroSignal((count) => count + 1)
    triggerWake()
    startActivityRun()
    isPinnedToBottomRef.current = true
    setShowJumpToBottom(false)
    chatSubmitInFlightRef.current = true
    try {
      await regenerate()
    } catch (retryError) {
      handleSendFailure(retryError)
    } finally {
      chatSubmitInFlightRef.current = false
    }
  }

  async function submitText(
    text: string,
    options?: { clearInput?: boolean; restoreInputOnFailure?: boolean },
  ): Promise<boolean> {
    const trimmedText = text.trim()
    if (!trimmedText) {
      return false
    }

    setSkipIntroSignal((count) => count + 1)
    const slashCommand = parseSlashCommand(trimmedText)
    clearError()
    setInlineError(null)

    if (slashCommand === 'stop') {
      if (options?.clearInput) {
        setInput('')
      }
      if (isLoading) {
        handleStop()
      } else {
        appendLocalOutput('No active response.', trimmedText)
      }
      return true
    }

    if (isLoading) {
      return false
    }

    if (slashCommand === 'help') {
      if (options?.clearInput) {
        setInput('')
      }
      appendLocalOutput(SLASH_HELP_MESSAGE, trimmedText)
      return true
    }

    if (slashCommand === 'clear') {
      if (options?.clearInput) {
        setInput('')
      }
      resetSession()
      return true
    }

    if (slashCommand === 'retry') {
      if (options?.clearInput) {
        setInput('')
      }
      if (canRetry) {
        await retryLastResponse()
      } else {
        appendLocalOutput('No previous prompt to retry.', trimmedText)
      }
      return true
    }

    const expandedPrompt = slashCommand ? getSlashCommandPrompt(slashCommand) : null
    const outboundText = expandedPrompt ?? trimmedText

    if (outboundText.length > MAX_CHAT_TEXT_PART_CHARS) {
      setInlineError({
        title: 'Message too long',
        description: `Please keep messages under ${MAX_CHAT_TEXT_PART_CHARS.toLocaleString()} characters.`,
        action: 'dismiss',
      })
      return false
    }

    if (messages.length >= MAX_CHAT_MESSAGES) {
      setInlineError({
        title: 'Conversation limit reached',
        description: 'Run /clear to start a fresh session.',
        action: 'reset',
      })
      return false
    }

    if (options?.clearInput) {
      setInput('')
    }

    if (expandedPrompt) {
      triggerWake()
    }

    const messageCountBeforeSend = messagesRef.current.length
    startActivityRun()
    isPinnedToBottomRef.current = true
    setShowJumpToBottom(false)
    chatSubmitInFlightRef.current = true

    try {
      setCompletedAnnouncement('')
      await sendMessage({ text: outboundText })
    } catch (sendError) {
      if (options?.restoreInputOnFailure && messagesRef.current.length <= messageCountBeforeSend) {
        setInput((current) => (current ? current : trimmedText))
      }
      handleSendFailure(sendError)
      return false
    } finally {
      chatSubmitInFlightRef.current = false
    }

    return true
  }

  function handleComposerSubmit() {
    const trimmedText = input.trim()
    if (!trimmedText) {
      return
    }
    const slashCommand = parseSlashCommand(trimmedText)
    if (isLoading && slashCommand !== 'stop') {
      return
    }
    void submitText(trimmedText, { clearInput: true, restoreInputOnFailure: true })
  }

  function handleSelectSlashCommand(command: SlashCommandName) {
    setInput('')
    if (getSlashCommandPrompt(command) !== null) {
      triggerWake()
    }
    void submitText(`/${command}`)
  }

  const renderedMessageIds = new Set(messages.map((message) => message.id))
  const unanchoredLocalEntries = localEntries.filter(
    (entry) => !entry.afterMessageId || !renderedMessageIds.has(entry.afterMessageId),
  )

  const latestRenderedAssistantId = useMemo(() => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const candidate = messages[index]
      if (candidate?.role === 'assistant' && getMessageText(candidate.parts).trim()) {
        return candidate.id
      }
    }
    return null
  }, [messages])

  function renderLocalEntry(entry: LocalTerminalEntry) {
    return (
      <div
        key={entry.id}
        data-local-entry="true"
        className="space-y-1.5 rounded-r-lg border-l-2 border-border bg-card/70 px-4 py-3 font-mono text-xs leading-relaxed text-muted-foreground"
      >
        {entry.command && <div className="font-medium text-foreground">{entry.command}</div>}
        <div className="whitespace-pre-line">{entry.output}</div>
      </div>
    )
  }

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-background font-sans text-foreground">
      <Navbar />

      <main id="main-content" className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          role="region"
          aria-label="Conversation"
          className="min-h-0 flex-1 overflow-y-auto px-4 pb-8 pt-6 sm:px-6"
        >
          <div className="mx-auto w-full max-w-3xl space-y-6">
            <IntroBriefing
              intro={intro}
              skipSignal={skipIntroSignal}
              hasConversation={hasConversation}
              onWakeIntent={triggerWake}
              onWakeHoverStart={scheduleHoverWake}
              onWakeHoverEnd={cancelHoverWake}
              onSelectPrompt={(prompt) => {
                triggerWake()
                void submitText(prompt)
              }}
            />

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

              const isLatestAssistant =
                message.role === 'assistant' && message.id === latestRenderedAssistantId
              const activitySummary =
                message.role === 'assistant'
                  ? (stepSummariesById[message.id] ??
                    (isStreamingAssistantMessage ? (activeStreamSummary ?? undefined) : undefined))
                  : undefined

              return (
                <React.Fragment key={message.id}>
                  {shouldRenderMessage && (
                    <AmaMessage
                      message={message}
                      isLatestAssistant={isLatestAssistant}
                      isStreaming={isStreamingAssistantMessage}
                      activitySummary={activitySummary}
                      truncationNotice={truncationNoticesById[message.id]}
                      onRetry={
                        isLatestAssistant && canRetry && !inlineError
                          ? () => void retryLastResponse()
                          : undefined
                      }
                    />
                  )}
                  {attachedLocalEntries.map(renderLocalEntry)}
                </React.Fragment>
              )
            })}

            {unanchoredLocalEntries.map(renderLocalEntry)}

            <AgentActivityStrip state={activityState} />

            {inlineError && (
              <div
                role="alert"
                className="flex flex-col gap-3 rounded-xl border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-foreground sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="flex items-start gap-2.5">
                  <AlertCircle
                    className="mt-0.5 h-4 w-4 shrink-0 text-destructive"
                    aria-hidden="true"
                  />
                  <div className="space-y-0.5">
                    <p className="font-medium text-foreground">{inlineError.title}</p>
                    <p className="text-xs text-muted-foreground">{inlineError.description}</p>
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  {inlineError.action === 'reset' && (
                    <button
                      type="button"
                      onClick={resetSession}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:border-foreground/35 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Clear session</span>
                    </button>
                  )}
                  {inlineError.action === 'retry' && canRetry && (
                    <button
                      type="button"
                      onClick={() => void retryLastResponse()}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:border-foreground/35 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Retry</span>
                    </button>
                  )}
                </div>
              </div>
            )}

            {followUpSuggestions.length > 0 && (
              <div className="flex flex-wrap gap-2 pt-1" data-testid="follow-up-suggestions">
                {followUpSuggestions.map((suggestion) => (
                  <button
                    key={suggestion}
                    type="button"
                    onPointerEnter={(event) => {
                      if (event.pointerType !== 'touch') {
                        scheduleHoverWake()
                      }
                    }}
                    onPointerLeave={cancelHoverWake}
                    onPointerDown={triggerWake}
                    onFocus={triggerWake}
                    onClick={() => {
                      triggerWake()
                      void submitText(suggestion)
                    }}
                    className="rounded-full border border-border bg-card px-3 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:border-foreground/35 hover:bg-accent/40 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {suggestion}
                  </button>
                ))}
              </div>
            )}

            <div ref={messagesEndRef} />
          </div>
        </div>

        <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
          {completedAnnouncement}
        </div>

        <div className="relative shrink-0 bg-gradient-to-t from-background via-background to-background/0 px-4 pb-3 pt-3 sm:px-6">
          {showJumpToBottom && (
            <div className="pointer-events-none absolute bottom-full left-1/2 z-10 mb-2 -translate-x-1/2">
              <button
                type="button"
                onClick={jumpToBottom}
                aria-label="Jump to bottom"
                className="pointer-events-auto inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1.5 font-mono text-xs text-foreground shadow-md transition-colors hover:border-foreground/35 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Jump to bottom</span>
              </button>
            </div>
          )}

          <div className="mx-auto w-full max-w-3xl">
            <AmaComposer
              value={input}
              onChange={(nextValue) => {
                setSkipIntroSignal((count) => count + 1)
                setInput(nextValue)
              }}
              onSubmit={handleComposerSubmit}
              onStop={handleStop}
              onWakeIntent={triggerWake}
              onWakeHoverStart={scheduleHoverWake}
              onWakeHoverEnd={cancelHoverWake}
              onSelectSlashCommand={handleSelectSlashCommand}
              isLoading={isLoading}
              wakeState={wakeState}
              canRetry={canRetry}
              canClear={canClear}
              maxChars={MAX_CHAT_TEXT_PART_CHARS}
              isAtTurnLimit={isAtTurnLimit}
              inputRef={inputRef}
            />
          </div>
        </div>
      </main>
    </div>
  )
}
