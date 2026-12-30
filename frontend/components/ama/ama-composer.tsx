'use client'

import React, { useEffect, useId, useMemo, useState } from 'react'
import { ArrowUp, Square } from 'lucide-react'
import {
  filterSlashCommands,
  getSlashCommandPrompt,
  parseSlashCommand,
  type SlashCommandName,
} from '@/components/ama/slash-commands'
import type { AmaWakeUiState } from '@/lib/ama-wake-client'
import { cn } from '@/lib/utils'

const CHAR_COUNTER_THRESHOLD = 6_500
const MAX_TEXTAREA_HEIGHT_PX = 160

export interface AmaComposerProps {
  value: string
  onChange: (value: string) => void
  onSubmit: () => void
  onStop: () => void
  onWakeIntent: () => void
  onWakeHoverStart?: () => void
  onWakeHoverEnd?: () => void
  onSelectSlashCommand: (command: SlashCommandName) => void
  isLoading: boolean
  wakeState: AmaWakeUiState
  canRetry: boolean
  canClear: boolean
  maxChars: number
  isAtTurnLimit: boolean
  inputRef: React.RefObject<HTMLTextAreaElement | null>
}

function getWakeIndicator(wakeState: AmaWakeUiState): {
  label: string
  dotClassName: string
} {
  if (wakeState === 'warmed' || wakeState === 'skipped') {
    return {
      label: 'ready',
      dotClassName: 'bg-status-ready',
    }
  }

  if (wakeState === 'warming') {
    return {
      label: 'warming…',
      dotClassName: 'bg-status-warming animate-pulse motion-reduce:animate-none',
    }
  }

  return {
    label: 'standby',
    dotClassName: 'border border-muted-foreground/70 bg-transparent',
  }
}

export function AmaComposer({
  value,
  onChange,
  onSubmit,
  onStop,
  onWakeIntent,
  onWakeHoverStart,
  onWakeHoverEnd,
  onSelectSlashCommand,
  isLoading,
  wakeState,
  canRetry,
  canClear,
  maxChars,
  isAtTurnLimit,
  inputRef,
}: AmaComposerProps) {
  const [dismissedPalette, setDismissedPalette] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)
  const paletteId = useId()

  const matchingCommands = useMemo(() => filterSlashCommands(value), [value])
  const isPaletteOpen = !dismissedPalette && matchingCommands.length > 0
  const safeActiveIndex =
    matchingCommands.length > 0 ? Math.min(activeIndex, matchingCommands.length - 1) : 0

  useEffect(() => {
    setDismissedPalette(false)
    setActiveIndex(0)
  }, [value])

  useEffect(() => {
    const textarea = inputRef.current
    if (!textarea) {
      return
    }
    textarea.style.height = 'auto'
    const nextHeight = Math.min(textarea.scrollHeight, MAX_TEXTAREA_HEIGHT_PX)
    if (nextHeight > 0) {
      textarea.style.height = `${nextHeight}px`
    }
  }, [value, inputRef])

  const trimmedLength = value.trim().length
  const parsedSlashCommand = parseSlashCommand(value)
  const isPromptSlashCommand =
    parsedSlashCommand !== null && getSlashCommandPrompt(parsedSlashCommand) !== null
  const isOverCharLimit = value.length > maxChars
  const showCharCounter = value.length >= CHAR_COUNTER_THRESHOLD
  const isSendDisabled =
    trimmedLength === 0 ||
    ((parsedSlashCommand === null || isPromptSlashCommand) && (isOverCharLimit || isAtTurnLimit))

  const wakeIndicator = getWakeIndicator(wakeState)

  function handleFormSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (isLoading && parsedSlashCommand !== 'stop') {
      return
    }
    onSubmit()
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (isPaletteOpen) {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        setActiveIndex((prev) => (prev + 1) % matchingCommands.length)
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        setActiveIndex((prev) => (prev - 1 + matchingCommands.length) % matchingCommands.length)
        return
      }
      if (event.key === 'Tab') {
        event.preventDefault()
        const selected = matchingCommands[safeActiveIndex]
        if (selected) {
          onChange(selected.command)
        }
        return
      }
      if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
        event.preventDefault()
        const selected = matchingCommands[safeActiveIndex]
        if (selected) {
          onSelectSlashCommand(selected.name)
        }
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setDismissedPalette(true)
        return
      }
    }

    if (event.key === 'Escape' && isLoading) {
      event.preventDefault()
      onStop()
      return
    }

    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      if (isLoading) {
        if (parsedSlashCommand === 'stop') {
          onSubmit()
        }
        return
      }
      if (!isSendDisabled) {
        onSubmit()
      }
    }
  }

  function getCommandAvailabilityHint(command: SlashCommandName): string | null {
    if (getSlashCommandPrompt(command) !== null && isAtTurnLimit) {
      return 'turn limit'
    }
    if (command === 'retry' && !canRetry) {
      return 'no prior turn'
    }
    if (command === 'clear' && !canClear) {
      return 'empty'
    }
    if (command === 'stop' && !isLoading) {
      return 'idle'
    }
    return null
  }

  return (
    <div className="relative">
      {isPaletteOpen && (
        <div
          id={paletteId}
          role="listbox"
          aria-label="Slash commands"
          className="absolute bottom-full left-0 right-0 z-20 mb-2 rounded-xl border border-border bg-popover p-1.5 text-popover-foreground shadow-lg"
        >
          <div className="px-2.5 py-1 font-mono text-[11px] text-muted-foreground">
            Slash commands
          </div>
          {matchingCommands.map((definition, index) => {
            const isSelected = index === safeActiveIndex
            const hint = getCommandAvailabilityHint(definition.name)
            return (
              <button
                key={definition.name}
                type="button"
                role="option"
                aria-selected={isSelected}
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => onSelectSlashCommand(definition.name)}
                className={cn(
                  'flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-left transition-colors',
                  isSelected ? 'bg-accent text-accent-foreground' : 'hover:bg-accent/60',
                )}
              >
                <span className="flex min-w-0 items-center gap-2.5">
                  <span className="font-mono text-xs font-medium text-foreground">
                    {definition.command}
                  </span>
                  <span className="truncate text-xs text-muted-foreground">
                    {definition.description}
                  </span>
                </span>
                {hint && (
                  <span className="shrink-0 font-mono text-[11px] text-muted-foreground/70">
                    {hint}
                  </span>
                )}
              </button>
            )
          })}
        </div>
      )}

      <form
        onSubmit={handleFormSubmit}
        onPointerEnter={(event) => {
          if (event.pointerType !== 'touch') {
            onWakeHoverStart?.()
          }
        }}
        onPointerLeave={() => {
          onWakeHoverEnd?.()
        }}
        className="rounded-2xl border border-border bg-card shadow-sm transition-colors focus-within:border-foreground/35 focus-within:ring-1 focus-within:ring-ring/20"
      >
        <textarea
          ref={inputRef}
          rows={1}
          aria-label="Ask a question"
          placeholder={
            isAtTurnLimit
              ? 'Conversation limit reached — type /clear to reset'
              : 'Ask anything, or run /career, /projects, /help…'
          }
          value={value}
          onPointerDown={onWakeIntent}
          onFocus={onWakeIntent}
          onChange={(event) => {
            onWakeIntent()
            onChange(event.target.value)
          }}
          onKeyDown={handleKeyDown}
          className="block max-h-40 min-h-[44px] w-full resize-none bg-transparent px-4 pt-3 pb-1.5 text-sm leading-relaxed text-foreground placeholder:text-muted-foreground focus:outline-none sm:text-[15px]"
        />

        <div className="flex items-center justify-between gap-3 px-3 pb-2.5 pt-1">
          <div className="flex min-w-0 items-center gap-3 font-mono text-xs text-muted-foreground">
            <span
              data-testid="wake-readiness"
              data-wake-state={wakeState}
              className="inline-flex shrink-0 items-center gap-1.5"
            >
              <span
                aria-hidden="true"
                className={cn('h-2 w-2 rounded-full transition-colors', wakeIndicator.dotClassName)}
              />
              <span>{wakeIndicator.label}</span>
            </span>

            <span className="hidden truncate text-[11px] text-muted-foreground/75 sm:inline">
              ↵ send · ⇧↵ newline · / for commands
            </span>

            {showCharCounter && (
              <span
                data-char-count="true"
                className={cn(
                  'shrink-0 tabular-nums text-[11px]',
                  isOverCharLimit ? 'font-medium text-destructive' : 'text-muted-foreground',
                )}
              >
                {value.length.toLocaleString()}/{maxChars.toLocaleString()}
              </span>
            )}
          </div>

          {isLoading ? (
            <button
              type="button"
              onClick={onStop}
              aria-label="Stop"
              className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-xl border border-border bg-secondary px-3 text-xs font-medium text-secondary-foreground transition-colors hover:border-foreground/30 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Square className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
              <span>Stop</span>
            </button>
          ) : (
            <button
              type="submit"
              disabled={isSendDisabled}
              aria-label="Send"
              className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-xl bg-primary px-3 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-35"
            >
              <ArrowUp className="h-4 w-4" aria-hidden="true" />
              <span>Send</span>
            </button>
          )}
        </div>
      </form>

      <p className="mt-2 text-center text-[11px] leading-snug text-muted-foreground">
        Conversations are stored server-side and may be reviewed or used to improve this chatbot. Do
        not submit sensitive personal information.
      </p>
    </div>
  )
}
