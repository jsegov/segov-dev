'use client'

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowUpRight, Github, Linkedin } from 'lucide-react'
import { XIcon } from '@/components/x-icon'
import {
  PUBLIC_LINKEDIN_PROFILE_URL,
  PUBLIC_X_PROFILE_URL,
  type AmaIntroData,
} from '@/lib/ama-intro'
import { cn } from '@/lib/utils'

export const INTRO_SEEN_STORAGE_KEY = 'segov-dev:intro-seen:v1'
const INTRO_REVEAL_DURATION_MS = 1400

export interface IntroBriefingProps {
  intro: AmaIntroData
  skipSignal: number
  hasConversation: boolean
  onSelectPrompt: (prompt: string) => void
  onSkip?: () => void
}

function hasSeenIntroInTab(): boolean {
  try {
    return window.sessionStorage.getItem(INTRO_SEEN_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

function markIntroSeenInTab() {
  try {
    window.sessionStorage.setItem(INTRO_SEEN_STORAGE_KEY, '1')
  } catch {
    // Ignore storage restrictions in private or sandboxed tabs.
  }
}

function prefersReducedMotion(): boolean {
  try {
    return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  } catch {
    return false
  }
}

function formatGitHubDisplay(url: string): string {
  return url.replace(/^https?:\/\/(?:www\.)?/i, '').replace(/\/+$/, '')
}

function tokenizeParagraph(paragraph: string): string[] {
  return paragraph.match(/\S+\s*/g) ?? [paragraph]
}

function sliceRevealedParagraphs(tokenizedParagraphs: string[][], count: number): string[] {
  let remaining = count
  const visible: string[] = []

  for (const tokens of tokenizedParagraphs) {
    if (remaining <= 0) {
      break
    }
    if (remaining >= tokens.length) {
      visible.push(tokens.join(''))
      remaining -= tokens.length
    } else {
      visible.push(tokens.slice(0, remaining).join(''))
      remaining = 0
    }
  }

  return visible
}

const INTRO_COMMAND_SPLIT_PATTERN = /(\/(?:career|projects)\b)/g

function renderParagraphWithCommandChips(paragraph: string): React.ReactNode {
  const parts = paragraph.split(INTRO_COMMAND_SPLIT_PATTERN)
  if (parts.length === 1) {
    return paragraph
  }

  return parts.map((part, partIndex) => {
    if (part === '/career' || part === '/projects') {
      return (
        <code
          key={partIndex}
          className="rounded bg-muted px-1.5 py-0.5 font-mono text-[0.88em] text-foreground"
        >
          {part}
        </code>
      )
    }
    return <React.Fragment key={partIndex}>{part}</React.Fragment>
  })
}

export function IntroBriefing({
  intro,
  skipSignal,
  hasConversation,
  onSelectPrompt,
  onSkip,
}: IntroBriefingProps) {
  const paragraphs = useMemo(
    () =>
      [intro.about, intro.careerSummary, intro.promptInvitation].filter(
        (paragraph): paragraph is string => Boolean(paragraph && paragraph.trim()),
      ),
    [intro.about, intro.careerSummary, intro.promptInvitation],
  )

  const tokenizedParagraphs = useMemo(
    () => paragraphs.map((paragraph) => tokenizeParagraph(paragraph)),
    [paragraphs],
  )

  const totalTokens = useMemo(
    () => tokenizedParagraphs.reduce((sum, tokens) => sum + tokens.length, 0),
    [tokenizedParagraphs],
  )

  // Always start in 'complete' so SSR HTML and initial client hydration match byte-for-byte.
  const [introState, setIntroState] = useState<'complete' | 'animating'>('complete')
  const [revealedTokens, setRevealedTokens] = useState<number>(totalTokens)

  const rafIdRef = useRef<number | null>(null)
  const prevSkipSignalRef = useRef(skipSignal)
  const hasConversationRef = useRef(hasConversation)
  const skipSignalRef = useRef(skipSignal)
  hasConversationRef.current = hasConversation
  skipSignalRef.current = skipSignal

  const stopAnimation = useCallback(() => {
    if (rafIdRef.current !== null) {
      window.cancelAnimationFrame(rafIdRef.current)
      rafIdRef.current = null
    }
  }, [])

  const finishImmediately = useCallback(
    (notifySkip = false) => {
      stopAnimation()
      setIntroState('complete')
      setRevealedTokens(totalTokens)
      markIntroSeenInTab()
      if (notifySkip) {
        onSkip?.()
      }
    },
    [onSkip, stopAnimation, totalTokens],
  )

  useEffect(() => {
    if (
      totalTokens === 0 ||
      hasConversationRef.current ||
      skipSignalRef.current > 0 ||
      prefersReducedMotion() ||
      hasSeenIntroInTab()
    ) {
      markIntroSeenInTab()
      return
    }

    setIntroState('animating')
    setRevealedTokens(1)

    let startTime: number | null = null
    const tick = (timestamp: number) => {
      const now = Number.isFinite(timestamp) ? timestamp : performance.now()
      if (startTime === null) {
        startTime = now
      }

      const elapsed = Math.max(0, now - startTime)
      const progress = Math.min(1, elapsed / INTRO_REVEAL_DURATION_MS)
      const nextCount = Math.max(1, Math.ceil(progress * totalTokens))
      setRevealedTokens((prev) => (prev === nextCount ? prev : nextCount))

      if (progress >= 1 || nextCount >= totalTokens) {
        rafIdRef.current = null
        setIntroState('complete')
        setRevealedTokens(totalTokens)
        markIntroSeenInTab()
        return
      }

      rafIdRef.current = window.requestAnimationFrame(tick)
    }

    rafIdRef.current = window.requestAnimationFrame(tick)

    return () => {
      stopAnimation()
    }
  }, [stopAnimation, totalTokens])

  useEffect(() => {
    const skipIncremented = skipSignal > prevSkipSignalRef.current
    prevSkipSignalRef.current = skipSignal

    if (introState === 'animating' && (hasConversation || skipIncremented)) {
      finishImmediately(false)
    }
  }, [finishImmediately, hasConversation, introState, skipSignal])

  const isAnimating = introState === 'animating'
  const revealedParagraphs = useMemo(
    () => (isAnimating ? sliceRevealedParagraphs(tokenizedParagraphs, revealedTokens) : []),
    [isAnimating, revealedTokens, tokenizedParagraphs],
  )

  const githubDisplay = formatGitHubDisplay(intro.githubProfileUrl)

  return (
    <section
      aria-label="Introduction"
      data-testid="intro-briefing"
      data-intro-state={introState}
      className={cn(
        'space-y-5 transition-colors',
        hasConversation ? 'border-b border-border pb-6' : 'pb-2',
      )}
    >
      <header className="space-y-1.5">
        <h1 className="text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">
          {intro.name}
        </h1>
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 font-mono text-xs text-muted-foreground sm:text-[13px]">
          <span>{intro.headline}</span>
          <span aria-hidden="true" className="text-muted-foreground/50">
            ·
          </span>
          <a
            href={intro.githubProfileUrl}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="GitHub"
            title="GitHub"
            className="inline-flex items-center gap-1.5 text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Github className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{githubDisplay}</span>
          </a>
          <span aria-hidden="true" className="text-muted-foreground/50">
            ·
          </span>
          <span className="inline-flex items-center gap-2.5">
            <a
              href={PUBLIC_LINKEDIN_PROFILE_URL}
              target="_blank"
              rel="noopener noreferrer"
              aria-label="LinkedIn"
              title="LinkedIn"
              className="inline-flex items-center text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Linkedin className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            </a>
            <a
              href={PUBLIC_X_PROFILE_URL}
              target="_blank"
              rel="noopener noreferrer"
              aria-label="X"
              title="X"
              className="inline-flex items-center text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <XIcon className="h-3.5 w-3.5 shrink-0" />
            </a>
          </span>
          {isAnimating && (
            <button
              type="button"
              onClick={() => finishImmediately(true)}
              aria-label="Skip intro animation"
              className="ml-auto font-mono text-xs text-muted-foreground underline decoration-border underline-offset-4 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              Skip
            </button>
          )}
        </div>
      </header>

      <div
        className={cn('grid grid-cols-1', isAnimating && 'cursor-pointer')}
        onClick={isAnimating ? () => finishImmediately(true) : undefined}
      >
        <div
          style={isAnimating ? { visibility: 'hidden' } : undefined}
          className={cn(
            'col-start-1 row-start-1 space-y-3 text-sm leading-relaxed text-foreground/90 sm:text-[15px]',
            isAnimating && 'invisible pointer-events-none select-none',
          )}
        >
          {paragraphs.map((paragraph, index) => (
            <p key={index}>{renderParagraphWithCommandChips(paragraph)}</p>
          ))}
        </div>

        {isAnimating && (
          <div
            aria-hidden="true"
            data-testid="intro-live-layer"
            className="col-start-1 row-start-1 space-y-3 text-sm leading-relaxed text-foreground/90 sm:text-[15px]"
          >
            {revealedParagraphs.map((paragraph, index) => {
              const isLast = index === revealedParagraphs.length - 1
              return (
                <p key={index}>
                  {renderParagraphWithCommandChips(paragraph)}
                  {isLast && (
                    <span className="ml-0.5 inline-block align-baseline font-mono text-foreground/80 animate-blink motion-reduce:animate-none">
                      ▍
                    </span>
                  )}
                </p>
              )
            })}
          </div>
        )}
      </div>

      {!hasConversation && intro.starters.length > 0 && (
        <div className="space-y-2.5 pt-1" data-testid="starter-prompts">
          <p className="font-mono text-xs text-muted-foreground">Quick commands</p>
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            {intro.starters.map((starter) => (
              <button
                key={starter.command}
                type="button"
                data-starter-command={starter.command}
                data-starter-prompt={starter.prompt}
                onClick={() => {
                  finishImmediately(true)
                  onSelectPrompt(starter.command)
                }}
                className="group flex w-full items-start justify-between gap-3 rounded-xl border border-border bg-card px-3.5 py-3 text-left transition-colors hover:border-foreground/35 hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="min-w-0 space-y-1">
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs font-medium text-foreground">
                      {starter.command}
                    </span>
                    <span className="text-sm font-medium text-foreground">{starter.label}</span>
                  </span>
                  {starter.description && (
                    <span className="block text-xs leading-snug text-muted-foreground">
                      {starter.description}
                    </span>
                  )}
                </span>
                <ArrowUpRight
                  className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground/70 transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-foreground"
                  aria-hidden="true"
                />
              </button>
            ))}
          </div>
        </div>
      )}
    </section>
  )
}
