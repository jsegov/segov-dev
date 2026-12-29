import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import type { BlogPost } from '@/lib/blog-content'
;(globalThis as typeof globalThis & { React: typeof React }).React = React

const {
  getBlogPostsMock,
  getBlogPostBySlugMock,
  getAllBlogSlugsMock,
  notFoundMock,
  markdownRendererMock,
} = vi.hoisted(() => ({
  getBlogPostsMock: vi.fn(),
  getBlogPostBySlugMock: vi.fn(),
  getAllBlogSlugsMock: vi.fn(),
  notFoundMock: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND')
  }),
  markdownRendererMock: vi.fn(({ content }: { content: string }) => (
    <div data-testid="markdown-renderer">{content}</div>
  )),
}))

vi.mock('next/link', () => ({
  default: ({ children, href, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}))

vi.mock('next/image', () => ({
  default: ({
    alt,
    src,
    fill: _fill,
    ...props
  }: React.ImgHTMLAttributes<HTMLImageElement> & { fill?: boolean }) => (
    // eslint-disable-next-line @next/next/no-img-element
    <img alt={alt} src={src} {...props} />
  ),
}))

vi.mock('next/navigation', () => ({
  notFound: notFoundMock,
}))

vi.mock('@/components/navbar', () => ({
  Navbar: () => <div data-testid="navbar" />,
}))

vi.mock('@/components/markdown-renderer', () => ({
  MarkdownRenderer: markdownRendererMock,
}))

vi.mock('@/lib/blog-content', () => ({
  getBlogPosts: getBlogPostsMock,
  getBlogPostBySlug: getBlogPostBySlugMock,
  getAllBlogSlugs: getAllBlogSlugsMock,
}))

import BlogPage, { metadata as blogMetadata, revalidate as blogRevalidate } from '@/app/blog/page'
import BlogPostPage, {
  generateMetadata,
  generateStaticParams,
  revalidate as blogPostRevalidate,
} from '@/app/blog/[slug]/page'

const samplePost: BlogPost = {
  title: 'Building Streaming Agents',
  slug: 'building-streaming-agents',
  publishedDate: '2026-01-15',
  excerpt: 'Notes on shipping low-latency streaming UX.',
  coverImage: {
    url: '/images/streaming.png',
  },
  content: '# Heading\n\nStreaming markdown body.',
}

describe('blog pages regression smoke suite', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  describe('BlogPage (/blog)', () => {
    it('configures 24-hour ISR and blog index metadata', () => {
      expect(blogRevalidate).toBe(86400)
      expect(blogMetadata).toEqual({
        title: 'Blog | Jonathan Segovia',
        description: 'Thoughts, tutorials, and insights from Jonathan Segovia',
      })
    })

    it('renders published blog posts linking to /blog/[slug]', async () => {
      getBlogPostsMock.mockResolvedValueOnce([samplePost])

      render(await BlogPage())

      expect(screen.getByRole('heading', { level: 1, name: 'Blog' })).toBeInTheDocument()
      const postLink = screen.getByRole('link', { name: /Building Streaming Agents/i })
      expect(postLink).toHaveAttribute('href', '/blog/building-streaming-agents')
      expect(screen.getByText('January 15, 2026')).toBeInTheDocument()
      expect(screen.getByText('1 min read')).toBeInTheDocument()
      expect(screen.getByText('Notes on shipping low-latency streaming UX.')).toBeInTheDocument()
    })

    it('renders the empty state when no blog posts are returned', async () => {
      getBlogPostsMock.mockResolvedValueOnce([])

      render(await BlogPage())

      expect(screen.getByText('No blog posts found.')).toBeInTheDocument()
    })

    it('renders the error state when fetching blog posts fails', async () => {
      getBlogPostsMock.mockRejectedValueOnce(new Error('blob unavailable'))

      render(await BlogPage())

      expect(screen.getByText('Failed to load blog data.')).toBeInTheDocument()
    })
  })

  describe('BlogPostPage (/blog/[slug])', () => {
    it('configures 24-hour ISR and maps static params from blog slugs', async () => {
      expect(blogPostRevalidate).toBe(86400)
      getAllBlogSlugsMock.mockResolvedValueOnce(['hello-world', 'building-streaming-agents'])

      await expect(generateStaticParams()).resolves.toEqual([
        { slug: 'hello-world' },
        { slug: 'building-streaming-agents' },
      ])
    })

    it('generates post metadata when found and fallback metadata when missing', async () => {
      getBlogPostBySlugMock.mockResolvedValueOnce(samplePost)
      await expect(
        generateMetadata({ params: Promise.resolve({ slug: samplePost.slug }) }),
      ).resolves.toEqual({
        title: 'Building Streaming Agents | Blog | Jonathan Segovia',
        description: 'Notes on shipping low-latency streaming UX.',
      })

      getBlogPostBySlugMock.mockResolvedValueOnce(null)
      await expect(
        generateMetadata({ params: Promise.resolve({ slug: 'missing-post' }) }),
      ).resolves.toEqual({
        title: 'Post Not Found | Jonathan Segovia',
      })
    })

    it('invokes notFound() when the requested blog post is missing', async () => {
      getBlogPostBySlugMock.mockResolvedValueOnce(null)

      await expect(
        BlogPostPage({ params: Promise.resolve({ slug: 'missing-post' }) }),
      ).rejects.toThrow('NEXT_NOT_FOUND')
      expect(notFoundMock).toHaveBeenCalledTimes(1)
    })

    it('renders Back to Blog link, post details, and MarkdownRenderer', async () => {
      getBlogPostBySlugMock.mockResolvedValueOnce(samplePost)

      render(await BlogPostPage({ params: Promise.resolve({ slug: samplePost.slug }) }))

      const backLink = screen.getByRole('link', { name: '← Back to Blog' })
      expect(backLink).toHaveAttribute('href', '/blog')

      expect(
        screen.getByRole('heading', { level: 1, name: 'Building Streaming Agents' }),
      ).toBeInTheDocument()
      expect(screen.getByText('January 15, 2026')).toBeInTheDocument()
      expect(screen.getByText('1 min read')).toBeInTheDocument()

      expect(markdownRendererMock).toHaveBeenCalledTimes(1)
      expect(markdownRendererMock.mock.calls[0]?.[0]).toEqual({ content: samplePost.content })
      expect(screen.getByTestId('markdown-renderer')).toHaveTextContent('Streaming markdown body.')
    })
  })
})
