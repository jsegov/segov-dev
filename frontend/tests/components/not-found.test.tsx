import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
;(globalThis as typeof globalThis & { React: typeof React }).React = React

vi.mock('next/link', () => ({
  default: ({ children, href, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}))

vi.mock('@/components/navbar', () => ({
  Navbar: () => <div data-testid="navbar" />,
}))

import NotFound from '@/app/not-found'

describe('NotFound page', () => {
  afterEach(cleanup)

  it('renders the 404 heading and links strictly to Home and Blog', () => {
    render(<NotFound />)

    expect(
      screen.getByRole('heading', { level: 1, name: 'Command Not Found (404)' }),
    ).toBeInTheDocument()

    const links = screen.getAllByRole('link')
    expect(links).toHaveLength(2)

    expect(screen.getByRole('link', { name: 'Home' })).toHaveAttribute('href', '/')
    expect(screen.getByRole('link', { name: 'Blog' })).toHaveAttribute('href', '/blog')

    const hrefs = links.map((link) => link.getAttribute('href'))
    expect(hrefs).not.toContain('/career')
    expect(hrefs).not.toContain('/projects')
    expect(hrefs).not.toContain('/ama')

    expect(screen.queryByRole('link', { name: 'Career' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Projects' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'AMA' })).not.toBeInTheDocument()
  })
})
