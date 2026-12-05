import React from 'react'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Navbar } from '@/components/navbar'

const { usePathnameMock } = vi.hoisted(() => ({
  usePathnameMock: vi.fn(() => '/ama'),
}))

vi.mock('next/navigation', () => ({ usePathname: usePathnameMock }))
vi.mock('@/components/theme-toggle', () => ({ ThemeToggle: () => null }))

beforeEach(() => {
  usePathnameMock.mockReturnValue('/ama')
})

afterEach(cleanup)

describe('navigation', () => {
  it('exposes its expanded state and restores focus when Escape closes it', () => {
    render(<Navbar />)
    const toggle = screen.getByRole('button', { name: 'Toggle navigation' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    const menu = document.getElementById(toggle.getAttribute('aria-controls')!)!
    const currentPage = within(menu).getByRole('link', { name: 'AMA' })
    expect(currentPage).toHaveAttribute('aria-current', 'page')
    currentPage.focus()
    fireEvent.keyDown(currentPage, { key: 'Escape' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(toggle).toHaveFocus()
    expect(menu).not.toBeInTheDocument()
  })

  it('marks Blog active and sets aria-current on nested blog post routes', () => {
    usePathnameMock.mockReturnValue('/blog/my-first-post')
    render(<Navbar />)

    const desktopBlog = screen.getByRole('link', { name: 'Blog' })
    const desktopHome = screen.getByRole('link', { name: 'Home' })
    expect(desktopBlog).toHaveAttribute('aria-current', 'page')
    expect(desktopBlog).toHaveClass('font-bold', 'text-foreground')
    expect(desktopHome).not.toHaveAttribute('aria-current')

    const toggle = screen.getByRole('button', { name: 'Toggle navigation' })
    fireEvent.click(toggle)
    const menu = document.getElementById(toggle.getAttribute('aria-controls')!)!
    const mobileBlog = within(menu).getByRole('link', { name: 'Blog' })
    const mobileHome = within(menu).getByRole('link', { name: 'Home' })
    expect(mobileBlog).toHaveAttribute('aria-current', 'page')
    expect(mobileBlog).toHaveClass('font-bold', 'text-foreground')
    expect(mobileHome).not.toHaveAttribute('aria-current')
  })
})
