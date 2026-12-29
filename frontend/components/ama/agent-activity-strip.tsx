'use client'

import React from 'react'
import { cn } from '@/lib/utils'

export type AgentActivityPhase = 'idle' | 'connecting' | 'waking' | 'step' | 'streaming' | 'done'

export interface AgentActivityState {
  phase: AgentActivityPhase
  stepIndex: number
  startedAt: number | null
  elapsedSec: number
}

export const INITIAL_AGENT_ACTIVITY_STATE: AgentActivityState = {
  phase: 'idle',
  stepIndex: 0,
  startedAt: null,
  elapsedSec: 0,
}

export function formatActivitySummary(stepIndex: number, durationMs?: number): string {
  const base = stepIndex > 1 ? `Checked context (${stepIndex} steps)` : 'Checked context'
  if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 100) {
    return `${base} · ${(durationMs / 1000).toFixed(1)}s`
  }

  return base
}

export interface AgentActivityStripProps {
  state: AgentActivityState
  className?: string
}

export function AgentActivityStrip({ state, className }: AgentActivityStripProps) {
  if (state.phase === 'idle' || state.phase === 'streaming' || state.phase === 'done') {
    return null
  }

  let label = 'Connecting…'
  let dotClassName = 'bg-muted-foreground/70'
  let showElapsed = false

  if (state.phase === 'waking') {
    label = 'Waking inference server…'
    dotClassName = 'bg-status-warming'
    showElapsed = state.elapsedSec >= 3
  } else if (state.phase === 'step') {
    label = state.stepIndex <= 1 ? 'Checking context…' : 'Gathering additional context…'
    dotClassName = 'bg-foreground/60'
    showElapsed = state.elapsedSec >= 2
  }

  return (
    <div
      data-testid="agent-activity-strip"
      data-activity-phase={state.phase}
      className={cn(
        'inline-flex items-center gap-2 py-1 font-mono text-xs text-muted-foreground',
        className,
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          'h-2 w-2 shrink-0 rounded-full animate-pulse motion-reduce:animate-none',
          dotClassName,
        )}
      />
      <span>{label}</span>
      {showElapsed && (
        <span className="tabular-nums text-muted-foreground/80">({state.elapsedSec}s)</span>
      )}
    </div>
  )
}
