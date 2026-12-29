import React from 'react'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Navbar } from '@/components/navbar'

const { usePathnameMock } = vi.hoisted(() => ({
  usePathnameMock: vi.fn(() => '/'),
}))

vi.mock('next/navigation', () => ({ usePathname: usePathnameMock }))
vi.mock('@/components/theme-toggle', () => ({ ThemeToggle: () => null }))

beforeEach(() => {
  usePathnameMock.mockReturnValue('/')
})

afterEach(cleanup)

describe('navigation', () => {
  it('renders Blog, external GitHub/LinkedIn/X links, and active ~/segov/:$ home link without a redundant Home item on /', () => {
    render(<Navbar />)

    const brand = screen.getByRole('link', { name: '~/segov/:$' })
    expect(brand).toHaveAttribute('href', '/')
    expect(brand).toHaveAttribute('aria-current', 'page')

    const blog = screen.getByRole('link', { name: 'Blog' })
    expect(blog).toHaveAttribute('href', '/blog')
    expect(blog).not.toHaveAttribute('aria-current')

    const github = screen.getByRole('link', { name: 'GitHub' })
    expect(github).toHaveAttribute('href', 'https://github.com/jsegov')
    expect(github).toHaveAttribute('target', '_blank')
    expect(github).toHaveAttribute('rel', 'noopener noreferrer')

    const linkedin = screen.getByRole('link', { name: 'LinkedIn' })
    expect(linkedin).toHaveAttribute('href', 'https://www.linkedin.com/in/jonathansegovia/')
    expect(linkedin).toHaveAttribute('target', '_blank')
    expect(linkedin).toHaveAttribute('rel', 'noopener noreferrer')

    const xProfile = screen.getByRole('link', { name: 'X' })
    expect(xProfile).toHaveAttribute('href', 'https://x.com/jonsegov')
    expect(xProfile).toHaveAttribute('target', '_blank')
    expect(xProfile).toHaveAttribute('rel', 'noopener noreferrer')

    expect(screen.queryByRole('link', { name: 'Home' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Career' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Projects' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'AMA' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'New chat' })).not.toBeInTheDocument()
  })

  it('renders a New chat action only when onNewChat is provided and invokes it on click', () => {
    const onNewChat = vi.fn()
    render(<Navbar onNewChat={onNewChat} />)

    const newChatButton = screen.getByRole('button', { name: 'New chat' })
    fireEvent.click(newChatButton)
    expect(onNewChat).toHaveBeenCalledTimes(1)
  })

  it('exposes mobile drawer expanded state, lists Blog/GitHub/LinkedIn/X, and restores focus on Escape', () => {
    render(<Navbar />)
    const toggle = screen.getByRole('button', { name: 'Toggle navigation' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')

    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')

    const menu = document.getElementById(toggle.getAttribute('aria-controls')!)!
    expect(within(menu).queryByRole('link', { name: 'Home' })).not.toBeInTheDocument()
    const mobileBlog = within(menu).getByRole('link', { name: 'Blog' })
    expect(mobileBlog).toHaveAttribute('href', '/blog')

    const mobileGithub = within(menu).getByRole('link', { name: 'GitHub' })
    expect(mobileGithub).toHaveAttribute('href', 'https://github.com/jsegov')
    expect(mobileGithub).toHaveAttribute('target', '_blank')
    expect(mobileGithub).toHaveAttribute('rel', 'noopener noreferrer')

    const mobileLinkedin = within(menu).getByRole('link', { name: 'LinkedIn' })
    expect(mobileLinkedin).toHaveAttribute('href', 'https://www.linkedin.com/in/jonathansegovia/')
    expect(mobileLinkedin).toHaveAttribute('target', '_blank')
    expect(mobileLinkedin).toHaveAttribute('rel', 'noopener noreferrer')

    const mobileX = within(menu).getByRole('link', { name: 'X' })
    expect(mobileX).toHaveAttribute('href', 'https://x.com/jonsegov')
    expect(mobileX).toHaveAttribute('target', '_blank')
    expect(mobileX).toHaveAttribute('rel', 'noopener noreferrer')

    mobileBlog.focus()
    fireEvent.keyDown(mobileBlog, { key: 'Escape' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(toggle).toHaveFocus()
    expect(menu).not.toBeInTheDocument()
  })

  it('marks Blog active, sets aria-current, and updates the brand prompt on nested blog routes', () => {
    usePathnameMock.mockReturnValue('/blog/my-first-post')
    render(<Navbar />)

    const brand = screen.getByRole('link', { name: '~/segov/blog:$' })
    expect(brand).toHaveAttribute('href', '/')
    expect(brand).not.toHaveAttribute('aria-current')

    const desktopBlog = screen.getByRole('link', { name: 'Blog' })
    expect(desktopBlog).toHaveAttribute('aria-current', 'page')
    expect(desktopBlog).toHaveClass('font-bold', 'text-foreground')

    const toggle = screen.getByRole('button', { name: 'Toggle navigation' })
    fireEvent.click(toggle)
    const menu = document.getElementById(toggle.getAttribute('aria-controls')!)!
    const mobileBlog = within(menu).getByRole('link', { name: 'Blog' })
    expect(mobileBlog).toHaveAttribute('aria-current', 'page')
    expect(mobileBlog).toHaveClass('font-bold', 'text-foreground')
  })

  it.each(['/_not-found', '/does-not-exist'])(
    'renders the root terminal prompt ~/segov/:$ on %s so prerendered 404s hydrate cleanly',
    (unknownPath) => {
      usePathnameMock.mockReturnValue(unknownPath)
      render(<Navbar />)

      const brand = screen.getByRole('link', { name: '~/segov/:$' })
      expect(brand).toHaveAttribute('href', '/')
      expect(brand).not.toHaveAttribute('aria-current')
      expect(screen.getByRole('link', { name: 'Blog' })).not.toHaveAttribute('aria-current')
    },
  )
})
