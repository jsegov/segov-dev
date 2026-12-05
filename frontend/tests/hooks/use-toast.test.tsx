import React, { useEffect } from 'react'
import { act, cleanup, render, renderHook, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TOAST_REMOVE_DELAY, toast, useToast } from '@/hooks/use-toast'

function EmitOnMount() {
  useEffect(() => {
    toast({ title: 'Local history unavailable' })
  }, [])
  return null
}

function Notices() {
  const { toasts } = useToast()
  return (
    <div>
      {toasts.map((notice) => (
        <p key={notice.id} data-open={String(notice.open)}>
          {notice.title}
        </p>
      ))}
    </div>
  )
}

function DismissHarness() {
  const { dismiss } = useToast()
  return (
    <button type="button" onClick={() => dismiss()}>
      Dismiss all
    </button>
  )
}

afterEach(() => {
  cleanup()
  vi.useFakeTimers()
  const { result, unmount } = renderHook(() => useToast())
  act(() => {
    result.current.dismiss()
    vi.advanceTimersByTime(TOAST_REMOVE_DELAY)
  })
  unmount()
  vi.useRealTimers()
})

describe('toast store subscription', () => {
  it('receives a sibling mount effect toast dispatched before the subscriber effect', () => {
    render(
      <>
        <EmitOnMount />
        <Notices />
      </>,
    )
    expect(screen.getByText('Local history unavailable')).toBeInTheDocument()
  })

  it('marks a dismissed toast closed and removes it after TOAST_REMOVE_DELAY', () => {
    vi.useFakeTimers()
    render(<Notices />)

    let handle!: ReturnType<typeof toast>
    act(() => {
      handle = toast({ title: 'Saved changes' })
    })

    const item = screen.getByText('Saved changes')
    expect(item).toHaveAttribute('data-open', 'true')

    act(() => {
      handle.dismiss()
    })

    expect(screen.getByText('Saved changes')).toHaveAttribute('data-open', 'false')

    act(() => {
      vi.advanceTimersByTime(TOAST_REMOVE_DELAY - 1)
    })
    expect(screen.getByText('Saved changes')).toBeInTheDocument()

    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(screen.queryByText('Saved changes')).not.toBeInTheDocument()
  })

  it('removes all dismissed toasts after the delay when dismiss is called without an id', () => {
    vi.useFakeTimers()
    render(
      <>
        <Notices />
        <DismissHarness />
      </>,
    )

    act(() => {
      toast({ title: 'First notice' })
      toast({ title: 'Second notice' })
    })

    expect(screen.getByText('First notice')).toBeInTheDocument()
    expect(screen.getByText('Second notice')).toBeInTheDocument()

    act(() => {
      screen.getByRole('button', { name: 'Dismiss all' }).click()
    })

    expect(screen.getByText('First notice')).toHaveAttribute('data-open', 'false')
    expect(screen.getByText('Second notice')).toHaveAttribute('data-open', 'false')

    act(() => {
      vi.advanceTimersByTime(TOAST_REMOVE_DELAY)
    })

    expect(screen.queryByText('First notice')).not.toBeInTheDocument()
    expect(screen.queryByText('Second notice')).not.toBeInTheDocument()
  })
})
