'use client'

import React, { useEffect, useRef, useState } from 'react'
import type { UIMessage } from '@ai-sdk/react'
import { AlertTriangle, Check, Copy, RotateCcw } from 'lucide-react'
import { AmaMarkdown } from '@/components/ama/ama-markdown'

export type AmaTruncationNotice = 'length' | 'content-filter'

export function getMessageText(parts: UIMessage['parts']): string {
  return parts
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('')
}

export interface AmaMessageProps {
  message: UIMessage
  isLatestAssistant: boolean
  isStreaming: boolean
  activitySummary?: string
  truncationNotice?: AmaTruncationNotice
  onRetry?: () => void
}

const TRUNCATION_MESSAGES: Readonly<Record<AmaTruncationNotice, string>> = {
  length: 'Response truncated — reached the length limit. Try a narrower question.',
  'content-filter': 'Response filtered — the provider stopped this response. Try rephrasing.',
}

export function AmaMessage({
  message,
  isLatestAssistant,
  isStreaming,
  activitySummary,
  truncationNotice,
  onRetry,
}: AmaMessageProps) {
  const [copied, setCopied] = useState(false)
  const copyTimerRef = useRef<number | null>(null)
  const text = getMessageText(message.parts)

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
      }
    }
  }, [])

  if (message.role === 'user') {
    return (
      <div className="flex justify-end" data-message-role="user">
        <div className="ml-auto max-w-[85%] rounded-2xl border border-border bg-card px-4 py-2.5 text-sm leading-relaxed text-foreground whitespace-pre-wrap break-words sm:text-[15px]">
          {text}
        </div>
      </div>
    )
  }

  async function handleCopy() {
    if (!text.trim()) {
      return
    }
    try {
      await navigator.clipboard?.writeText(text)
      setCopied(true)
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopied(false)
      }, 1600)
    } catch {
      // Ignore clipboard failures in restricted environments.
    }
  }

  return (
    <div className="w-full space-y-2" data-message-role="assistant">
      <div className="flex flex-wrap items-center gap-2 font-mono text-xs text-muted-foreground">
        <span className="font-medium text-foreground">segov</span>
        {activitySummary && (
          <>
            <span aria-hidden="true" className="text-muted-foreground/50">
              ·
            </span>
            <span data-activity-summary="true">{activitySummary}</span>
          </>
        )}
      </div>

      <AmaMarkdown content={text} isStreaming={isStreaming} />

      {truncationNotice && (
        <div
          data-truncation-notice={truncationNotice}
          className="inline-flex items-center gap-1.5 rounded-md border border-status-warming/40 bg-status-warming/10 px-2.5 py-1 text-xs text-foreground"
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-status-warming" aria-hidden="true" />
          <span>{TRUNCATION_MESSAGES[truncationNotice]}</span>
        </div>
      )}

      {!isStreaming && text.trim().length > 0 && (
        <div className="flex items-center gap-1 pt-0.5">
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {copied ? (
              <>
                <Check className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Copied</span>
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Copy</span>
              </>
            )}
          </button>

          {isLatestAssistant && onRetry && (
            <button
              type="button"
              onClick={onRetry}
              className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Retry</span>
            </button>
          )}
        </div>
      )}
    </div>
  )
}
