import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MarkdownRenderer } from '@/components/markdown-renderer'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('blog Markdown rendering', () => {
  it('renders labeled and unlabeled fences in a single block wrapper and preserves inline code', () => {
    const { container } = render(
      <MarkdownRenderer
        content={'`inline`\n\n```ts\nconst typed = true\n```\n\n```\nplain block\n```'}
      />,
    )
    expect(container.querySelectorAll('pre')).toHaveLength(2)
    expect(container.querySelector('pre pre')).toBeNull()
    expect(container.querySelectorAll('pre > code')).toHaveLength(2)
    expect(container.querySelector('code.language-ts')).toHaveTextContent('const typed = true')
    expect(screen.getByText('inline').closest('pre')).toBeNull()
    expect(container.querySelector('[node]')).toBeNull()
  })

  it('keeps image markup valid inside Markdown paragraphs', () => {
    const html = renderToStaticMarkup(
      <MarkdownRenderer content={'Before ![Example](/placeholder.svg "Caption") after.'} />,
    )
    expect(html).not.toMatch(/<div|<p[^>]*>Caption/)
    const { container } = render(
      <MarkdownRenderer content={'Before ![Example](/placeholder.svg "Caption") after.'} />,
    )
    expect(screen.getByRole('img', { name: 'Example' })).toBeInTheDocument()
    expect(screen.getByText('Caption').tagName).toBe('SPAN')
    expect(container.querySelectorAll('p')).toHaveLength(1)
  })

  it('routes internal and external links safely while blocking unsafe link and image URLs', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    render(
      <MarkdownRenderer
        content={[
          '[Jump](#heading)',
          '[Relative](./post)',
          '[External](https://example.com)',
          '[Bad](javascript:alert)',
          '[ProtoRel](//evil.example.com)',
          '![ProtoImg](//evil.example.com/img.png)',
          '![BadImg](javascript:alert(1))',
        ].join(' ')}
      />,
    )

    const jumpLink = screen.getByRole('link', { name: 'Jump' })
    expect(jumpLink).toHaveAttribute('href', '#heading')
    expect(jumpLink).not.toHaveAttribute('target')

    const relativeLink = screen.getByRole('link', { name: 'Relative' })
    expect(relativeLink).toHaveAttribute('href', './post')
    expect(relativeLink).not.toHaveAttribute('target')

    const externalLink = screen.getByRole('link', { name: 'External' })
    expect(externalLink).toHaveAttribute('href', 'https://example.com')
    expect(externalLink).toHaveAttribute('target', '_blank')
    expect(externalLink).toHaveAttribute('rel', 'noopener noreferrer')

    expect(screen.queryByRole('link', { name: 'Bad' })).not.toBeInTheDocument()
    expect(screen.getByText('Bad').closest('a')).toBeNull()
    expect(screen.queryByRole('link', { name: 'ProtoRel' })).not.toBeInTheDocument()
    expect(screen.getByText('ProtoRel').closest('a')).toBeNull()

    expect(screen.queryByRole('img', { name: 'ProtoImg' })).not.toBeInTheDocument()
    expect(screen.queryByRole('img', { name: 'BadImg' })).not.toBeInTheDocument()
  })
})
