'use client'

import React, { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { ArrowUpRight, Check, Copy, Github } from 'lucide-react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { cn } from '@/lib/utils'

const SAFE_MARKDOWN_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'tel:'])

const GITHUB_SEGMENT_PATTERN = /^[A-Za-z0-9_.-]+$/

const RESERVED_GITHUB_PATHS = new Set([
  'about',
  'codespaces',
  'collections',
  'contact',
  'customer-stories',
  'enterprise',
  'events',
  'explore',
  'features',
  'issues',
  'login',
  'marketplace',
  'new',
  'notifications',
  'orgs',
  'pricing',
  'pulls',
  'readme',
  'search',
  'security',
  'settings',
  'signup',
  'site',
  'sponsors',
  'team',
  'topics',
  'trending',
])

const RAW_GITHUB_URL_PATTERN = /^https?:\/\/(?:www\.)?github\.com\//i

export interface ParsedGitHubLink {
  kind: 'profile' | 'repo'
  owner: string
  repo?: string
  condensedLabel: string
}

export function transformMarkdownUrl(url: string): string | null {
  const trimmedUrl = url.trim()
  if (!trimmedUrl) {
    return null
  }

  const hasProtocol = /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(trimmedUrl)
  if (!hasProtocol && !trimmedUrl.startsWith('//')) {
    return trimmedUrl
  }

  try {
    const parsedUrl = new URL(trimmedUrl)
    return SAFE_MARKDOWN_PROTOCOLS.has(parsedUrl.protocol.toLowerCase()) ? trimmedUrl : null
  } catch {
    return null
  }
}

export function parseGitHubLink(safeHref: string): ParsedGitHubLink | null {
  let parsed: URL
  try {
    parsed = new URL(safeHref)
  } catch {
    return null
  }

  if (parsed.protocol !== 'https:') {
    return null
  }

  const hostname = parsed.hostname.toLowerCase()
  if (hostname !== 'github.com' && hostname !== 'www.github.com') {
    return null
  }

  const segments = parsed.pathname.split('/').filter(Boolean)
  if (segments.length === 0) {
    return null
  }

  const owner = segments[0]
  if (
    !owner ||
    owner === '.' ||
    owner === '..' ||
    !GITHUB_SEGMENT_PATTERN.test(owner) ||
    RESERVED_GITHUB_PATHS.has(owner.toLowerCase())
  ) {
    return null
  }

  if (segments.length === 1) {
    return {
      kind: 'profile',
      owner,
      condensedLabel: `@${owner}`,
    }
  }

  const rawRepo = segments[1]
  if (!rawRepo || rawRepo === '.' || rawRepo === '..' || !GITHUB_SEGMENT_PATTERN.test(rawRepo)) {
    return null
  }

  const repo = rawRepo.replace(/\.git$/i, '')
  if (!repo) {
    return null
  }

  return {
    kind: 'repo',
    owner,
    repo,
    condensedLabel: `${owner}/${repo}`,
  }
}

function extractNodeText(node: React.ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') {
    return String(node)
  }

  if (Array.isArray(node)) {
    return node.map(extractNodeText).join('')
  }

  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return extractNodeText(node.props.children)
  }

  return ''
}

function AmaCodeBlock({ children }: { children?: React.ReactNode }) {
  const [copied, setCopied] = useState(false)
  const copyTimerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
      }
    }
  }, [])

  const childArray = React.Children.toArray(children)
  const codeElement = childArray.find((child) =>
    React.isValidElement<{ className?: string; children?: React.ReactNode }>(child),
  ) as React.ReactElement<{ className?: string; children?: React.ReactNode }> | undefined

  const languageMatch =
    typeof codeElement?.props.className === 'string'
      ? /language-([a-zA-Z0-9_+-]+)/.exec(codeElement.props.className)
      : null
  const language = languageMatch?.[1] ?? 'code'
  const rawCode = extractNodeText(codeElement?.props.children ?? children).replace(/\n$/, '')

  async function handleCopy() {
    if (!rawCode) {
      return
    }
    try {
      await navigator.clipboard?.writeText(rawCode)
      setCopied(true)
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopied(false)
      }, 1600)
    } catch {
      // Ignore clipboard failures in restricted browser environments.
    }
  }

  return (
    <div className="my-3 overflow-hidden rounded-lg border border-border bg-muted/60">
      <div className="flex items-center justify-between border-b border-border px-3 py-1.5 font-mono text-xs text-muted-foreground">
        <span>{language}</span>
        <button
          type="button"
          onClick={() => void handleCopy()}
          aria-label={copied ? 'Copied code' : 'Copy code'}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {copied ? (
            <>
              <Check className="h-3 w-3" aria-hidden="true" />
              <span>Copied</span>
            </>
          ) : (
            <>
              <Copy className="h-3 w-3" aria-hidden="true" />
              <span>Copy</span>
            </>
          )}
        </button>
      </div>
      <pre className="!my-0 !rounded-none !border-0 !bg-transparent overflow-x-auto p-3 font-mono text-xs leading-relaxed">
        {children}
      </pre>
    </div>
  )
}

export interface AmaMarkdownProps {
  content: string
  isStreaming?: boolean
  className?: string
}

export function AmaMarkdown({ content, isStreaming = false, className }: AmaMarkdownProps) {
  return (
    <div
      className={cn('ama-markdown text-sm leading-relaxed sm:text-[15px]', className)}
      data-streaming={isStreaming ? 'true' : 'false'}
    >
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        disallowedElements={['img']}
        skipHtml
        urlTransform={(url) => transformMarkdownUrl(url) ?? ''}
        components={{
          a: ({ href, children, node: _node, ref: _ref, ...props }) => {
            const safeHref = href ? transformMarkdownUrl(href) : null
            if (!safeHref) {
              return <span>{children}</span>
            }

            const githubLink = parseGitHubLink(safeHref)
            if (githubLink) {
              const rawChildText = extractNodeText(children).trim()
              const shouldCondense = !rawChildText || RAW_GITHUB_URL_PATTERN.test(rawChildText)
              return (
                <a
                  href={safeHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-github-pill="true"
                  className="inline-flex items-center gap-1.5 rounded-md border border-border bg-muted/70 px-1.5 py-0.5 align-baseline font-mono text-[0.82em] font-medium text-foreground no-underline transition-colors hover:border-foreground/35 hover:bg-accent"
                  {...props}
                >
                  <Github
                    className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                  <span>{shouldCondense ? githubLink.condensedLabel : children}</span>
                  <ArrowUpRight
                    className="h-3 w-3 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                </a>
              )
            }

            const isExternal = /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(safeHref)
            if (isExternal) {
              return (
                <a
                  href={safeHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-link underline decoration-link/40 underline-offset-4 transition-colors hover:decoration-link"
                  {...props}
                >
                  {children}
                  <ArrowUpRight className="ml-0.5 inline h-3 w-3 opacity-70" aria-hidden="true" />
                </a>
              )
            }

            return (
              <Link
                href={safeHref}
                className="text-link underline decoration-link/40 underline-offset-4 transition-colors hover:decoration-link"
                title={props.title}
                aria-label={props['aria-label']}
              >
                {children}
              </Link>
            )
          },
          pre: ({ children, node: _node }) => <AmaCodeBlock>{children}</AmaCodeBlock>,
          table: ({ children, node: _node, ...props }) => (
            <div className="my-3 overflow-x-auto">
              <table className="!my-0" {...props}>
                {children}
              </table>
            </div>
          ),
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  )
}
