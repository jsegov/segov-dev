import { beforeEach, describe, expect, it, vi } from 'vitest'
import { get } from '@vercel/edge-config'
import {
  getAboutMe,
  getCareerEntries,
  getProjects,
  getPublicSiteContent,
  SITE_CONTENT_CACHE_TAG,
  SITE_CONTENT_REVALIDATE_SECONDS,
  type SiteContent,
} from '@/lib/content'

vi.mock('@vercel/edge-config', () => ({
  get: vi.fn(),
}))

const getEdgeConfigMock = vi.mocked(get)

const siteContentFixture: SiteContent = {
  about: {
    description: 'About copy from Edge Config',
  },
  career: [
    {
      title: 'Software Engineer',
      companyName: 'Example Co',
      startDate: '2024-01-01',
      endDate: null,
      description: 'Built things.',
      skills: ['TypeScript', 'AWS'],
    },
  ],
  projects: [
    {
      name: 'segov.dev',
      description: 'Portfolio site',
      skills: ['Next.js', 'React'],
      githubUrl: 'https://github.com/jsegov/segov-dev',
      websiteUrl: 'https://segov.dev',
    },
  ],
}

describe('content loaders backed by Edge Config', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    process.env.EDGE_CONFIG = 'https://edge-config.example'
    getEdgeConfigMock.mockResolvedValue(siteContentFixture)
  })

  it('exports 5-minute ISR cache metadata for site content', () => {
    expect(SITE_CONTENT_REVALIDATE_SECONDS).toBe(300)
    expect(SITE_CONTENT_CACHE_TAG).toBe('site-content')
  })

  it('returns about content from the siteContent payload', async () => {
    await expect(getAboutMe()).resolves.toEqual(siteContentFixture.about)
    expect(getEdgeConfigMock).toHaveBeenCalledWith('siteContent')
  })

  it('returns career entries from the siteContent payload', async () => {
    await expect(getCareerEntries()).resolves.toEqual(siteContentFixture.career)
  })

  it('returns projects from the siteContent payload', async () => {
    await expect(getProjects()).resolves.toEqual(siteContentFixture.projects)
  })

  it('returns full public site content from the siteContent payload', async () => {
    await expect(getPublicSiteContent()).resolves.toEqual(siteContentFixture)
  })

  it('throws when EDGE_CONFIG is missing or blank', async () => {
    delete process.env.EDGE_CONFIG

    await expect(getAboutMe()).rejects.toThrow(
      'EDGE_CONFIG env var is required to load site content',
    )

    process.env.EDGE_CONFIG = '   '
    await expect(getAboutMe()).rejects.toThrow(
      'EDGE_CONFIG env var is required to load site content',
    )
    expect(getEdgeConfigMock).not.toHaveBeenCalled()
  })

  it('throws when the siteContent key is missing', async () => {
    getEdgeConfigMock.mockResolvedValueOnce(undefined)

    await expect(getAboutMe()).rejects.toThrow('Edge Config key "siteContent" is missing')
  })

  it('throws when the siteContent payload resolves to null', async () => {
    getEdgeConfigMock.mockResolvedValueOnce(null)

    await expect(getAboutMe()).rejects.toThrow('Edge Config key "siteContent" resolved to null')
  })

  it('throws when the siteContent payload is invalid', async () => {
    getEdgeConfigMock.mockResolvedValueOnce({
      about: {},
      career: [],
      projects: [],
    })

    await expect(getAboutMe()).rejects.toThrow('Edge Config key "siteContent" has invalid shape')
  })

  it('registers unstable_cache with 300s revalidate and site-content tag and propagates transient errors without caching them', async () => {
    vi.resetModules()

    const unstableCacheMock = vi.fn(
      <T extends (...args: unknown[]) => Promise<unknown>>(fn: T) => fn,
    )
    const isolatedEdgeConfigGetMock = vi.fn()

    vi.doMock('next/cache', () => ({
      unstable_cache: unstableCacheMock,
    }))
    vi.doMock('@vercel/edge-config', () => ({
      get: isolatedEdgeConfigGetMock,
    }))

    try {
      const contentModule = await import('@/lib/content')

      expect(unstableCacheMock).toHaveBeenCalledWith(expect.any(Function), ['site-content'], {
        revalidate: 300,
        tags: ['site-content'],
      })

      isolatedEdgeConfigGetMock.mockRejectedValueOnce(new Error('edge config 503'))
      await expect(contentModule.getPublicSiteContent()).rejects.toThrow('edge config 503')

      isolatedEdgeConfigGetMock.mockResolvedValueOnce(siteContentFixture)
      await expect(contentModule.getPublicSiteContent()).resolves.toEqual(siteContentFixture)
      expect(isolatedEdgeConfigGetMock).toHaveBeenCalledTimes(2)
    } finally {
      vi.doUnmock('next/cache')
      vi.doUnmock('@vercel/edge-config')
      vi.resetModules()
    }
  })
})
