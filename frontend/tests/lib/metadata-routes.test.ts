// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { getAllBlogSlugsMock } = vi.hoisted(() => ({
  getAllBlogSlugsMock: vi.fn(),
}))

vi.mock('@/lib/blog-content', () => ({
  getAllBlogSlugs: getAllBlogSlugsMock,
}))

import robots from '@/app/robots'
import sitemap, { revalidate as sitemapRevalidate } from '@/app/sitemap'
import nextConfig from '@/next.config.mjs'

describe('web metadata routes and security headers', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns robots.txt rules disallowing /api/ and pointing to sitemap.xml', () => {
    expect(robots()).toEqual({
      rules: {
        userAgent: '*',
        allow: '/',
        disallow: '/api/',
      },
      sitemap: 'https://www.segov.dev/sitemap.xml',
    })
  })

  it('builds sitemap.xml with core routes and published blog slugs', async () => {
    expect(sitemapRevalidate).toBe(3600)
    getAllBlogSlugsMock.mockResolvedValueOnce(['hello-world', 'second_post'])

    const entries = await sitemap()
    const urls = entries.map((entry) => entry.url)

    expect(urls).toEqual([
      'https://www.segov.dev',
      'https://www.segov.dev/blog',
      'https://www.segov.dev/blog/hello-world',
      'https://www.segov.dev/blog/second_post',
    ])
    expect(urls).not.toContain('https://www.segov.dev/career')
    expect(urls).not.toContain('https://www.segov.dev/projects')
    expect(urls).not.toContain('https://www.segov.dev/ama')
  })

  it('falls back to core static routes in sitemap.xml when blog slugs fail to load', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    getAllBlogSlugsMock.mockRejectedValueOnce(new Error('blob unavailable'))

    try {
      const entries = await sitemap()
      expect(entries.map((entry) => entry.url)).toEqual([
        'https://www.segov.dev',
        'https://www.segov.dev/blog',
      ])
    } finally {
      consoleErrorSpy.mockRestore()
    }
  })

  it('configures permanent redirects from retired /ama, /career, and /projects routes to /', async () => {
    expect(typeof nextConfig.redirects).toBe('function')
    const rules = await nextConfig.redirects!()

    expect(rules).toEqual([
      { source: '/ama', destination: '/', permanent: true },
      { source: '/career', destination: '/', permanent: true },
      { source: '/projects', destination: '/', permanent: true },
    ])
  })

  it('configures baseline HTTP security headers across all routes', async () => {
    expect(typeof nextConfig.headers).toBe('function')
    const rules = await nextConfig.headers!()
    expect(rules).toHaveLength(1)
    expect(rules[0]?.source).toBe('/(.*)')

    const headersByName = Object.fromEntries(
      (rules[0]?.headers ?? []).map((header) => [header.key, header.value]),
    )

    expect(headersByName['X-Content-Type-Options']).toBe('nosniff')
    expect(headersByName['X-Frame-Options']).toBe('DENY')
    expect(headersByName['Referrer-Policy']).toBe('strict-origin-when-cross-origin')
    expect(headersByName['Permissions-Policy']).toBe('camera=(), microphone=(), geolocation=()')

    const csp = headersByName['Content-Security-Policy']
    expect(csp).toContain("default-src 'self'")
    expect(csp).toContain("script-src 'self' 'unsafe-inline' https://va.vercel-scripts.com")
    expect(csp).not.toContain("'unsafe-eval'")
    expect(csp).toContain("style-src 'self' 'unsafe-inline'")
    expect(csp).toContain("img-src 'self' data: https:")
    expect(csp).toContain("font-src 'self' data: https:")
    expect(csp).toContain("connect-src 'self' https://vitals.vercel-insights.com")
    expect(csp).toContain("frame-ancestors 'none'")
    expect(csp).toContain("base-uri 'self'")
    expect(csp).toContain("form-action 'self'")
  })
})
