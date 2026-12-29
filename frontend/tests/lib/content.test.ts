import { beforeEach, describe, expect, it, vi } from 'vitest'
import { get } from '@vercel/edge-config'
import {
  buildAmaIntroData,
  DEFAULT_AMA_STARTERS,
  FALLBACK_AMA_INTRO,
  getAboutMe,
  getAmaIntroData,
  getCareerEntries,
  getProjects,
  getPublicSiteContent,
  PUBLIC_GITHUB_PROFILE_URL,
  sanitizeAboutDescription,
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

describe('AMA intro contract and loader', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    process.env.EDGE_CONFIG = 'https://edge-config.example'
    getEdgeConfigMock.mockResolvedValue(siteContentFixture)
  })

  it('aligns default starters with /career and /projects slash commands and card descriptions', () => {
    expect(DEFAULT_AMA_STARTERS).toHaveLength(2)
    expect(DEFAULT_AMA_STARTERS.map((starter) => starter.command)).toEqual(['/career', '/projects'])
    expect(DEFAULT_AMA_STARTERS[0]?.prompt).toBe(
      'Walk me through your career history, roles, and key skills.',
    )
    expect(DEFAULT_AMA_STARTERS[1]?.prompt).toBe(
      'What projects have you built? Include GitHub links.',
    )
    for (const starter of DEFAULT_AMA_STARTERS) {
      expect(starter.label.trim().length).toBeGreaterThan(0)
      expect(starter.description?.trim().length).toBeGreaterThan(0)
      expect(starter.prompt.trim().length).toBeGreaterThan(0)
    }
    expect(FALLBACK_AMA_INTRO.promptInvitation).toContain('/career')
    expect(FALLBACK_AMA_INTRO.promptInvitation).toContain('/projects')
    expect(PUBLIC_GITHUB_PROFILE_URL).toBe('https://github.com/jsegov')
  })

  it('sanitizes legacy standalone page pointers while preserving legitimate prose', () => {
    expect(
      sanitizeAboutDescription(
        'I build distributed systems at segov.dev with Next.js. Visit the AMA page to ask questions.',
      ),
    ).toBe('I build distributed systems at segov.dev with Next.js.')

    expect(
      sanitizeAboutDescription(
        'I build developer tools; check out the Career and Projects pages for more.',
      ),
    ).toBe('I build developer tools.')

    expect(sanitizeAboutDescription('I build developer tools — visit /ama to chat.')).toBe(
      'I build developer tools.',
    )

    expect(sanitizeAboutDescription('I build tools -- see the Projects page.')).toBe(
      'I build tools.',
    )

    expect(
      sanitizeAboutDescription(
        'I built an AMA chatbot to answer questions about my career and personal projects.',
      ),
    ).toBe('I built an AMA chatbot to answer questions about my career and personal projects.')

    expect(
      sanitizeAboutDescription(
        'Visit the AMA page to ask questions. Check /career and /projects for details.',
      ),
    ).toBe(FALLBACK_AMA_INTRO.about)

    expect(sanitizeAboutDescription('   ')).toBe(FALLBACK_AMA_INTRO.about)
  })

  it('builds deterministic UTC intro data for current, ended, empty, and malformed career entries', () => {
    const currentIntro = buildAmaIntroData({
      about: {
        description: 'I build full-stack products. Visit the AMA page to learn more.',
      },
      career: [
        {
          title: 'Senior Software Engineer',
          companyName: 'Acme Labs',
          startDate: '2023-02',
          endDate: null,
          description: 'Leading platform work.',
          skills: ['TypeScript'],
        },
        {
          title: 'Software Engineer',
          companyName: 'Acme Labs',
          startDate: '2021-06',
          endDate: '2023-01',
          description: 'Core engineering.',
          skills: ['Go'],
        },
        {
          title: 'Engineer',
          companyName: 'Beacon Cloud',
          startDate: '2019-03',
          endDate: '2021-05',
          description: 'Systems work.',
          skills: ['Python'],
        },
        {
          title: 'Intern',
          companyName: 'Cedar Systems',
          startDate: '2018-05',
          endDate: '2018-08',
          description: 'Internship.',
          skills: ['C++'],
        },
        {
          title: 'Assistant',
          companyName: 'Delta Labs',
          startDate: '2017-05',
          endDate: '2017-08',
          description: 'Early work.',
          skills: ['Java'],
        },
      ],
      projects: [],
    })

    expect(currentIntro).toMatchObject({
      source: 'edge_config',
      name: 'Jonathan Segovia',
      headline: 'Senior Software Engineer',
      about: 'I build full-stack products.',
      careerSummary:
        'Currently Senior Software Engineer at Acme Labs (since Feb 2023), previously at Beacon Cloud, Cedar Systems.',
      githubProfileUrl: 'https://github.com/jsegov',
      starters: DEFAULT_AMA_STARTERS,
    })

    const endedIntro = buildAmaIntroData({
      about: { description: 'Software engineer.' },
      career: [
        {
          title: 'Staff Engineer',
          companyName: 'Harbor Systems',
          startDate: '2022-01-01',
          endDate: '2025-11-15',
          description: 'Platform engineering.',
          skills: [],
        },
      ],
      projects: [],
    })

    expect(endedIntro.careerSummary).toBe(
      'Most recently Staff Engineer at Harbor Systems (Jan 2022 – Nov 2025).',
    )

    const emptyCareerIntro = buildAmaIntroData({
      about: { description: 'Software engineer.' },
      career: [],
      projects: [],
    })

    expect(emptyCareerIntro.headline).toBe('Software Engineer')
    expect(emptyCareerIntro.careerSummary).toBeNull()

    const malformedDateIntro = buildAmaIntroData({
      about: { description: 'Software engineer.' },
      career: [
        {
          title: 'Engineer',
          companyName: 'Northstar',
          startDate: 'not-a-date',
          endDate: null,
          description: 'Work.',
          skills: [],
        },
      ],
      projects: [],
    })

    expect(malformedDateIntro.careerSummary).toBe('Currently Engineer at Northstar.')
  })

  it('loads intro data from Edge Config and falls back cleanly when EDGE_CONFIG is missing or throws', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const liveIntro = await getAmaIntroData()
      expect(liveIntro).toMatchObject({
        source: 'edge_config',
        headline: 'Software Engineer',
        about: 'About copy from Edge Config',
        careerSummary: 'Currently Software Engineer at Example Co (since Jan 2024).',
      })

      delete process.env.EDGE_CONFIG
      const missingEnvIntro = await getAmaIntroData()
      expect(missingEnvIntro).toEqual(FALLBACK_AMA_INTRO)
      expect(warnSpy).toHaveBeenCalledWith(
        JSON.stringify({ event: 'ama_intro_site_content_fallback', errorName: 'Error' }),
      )

      warnSpy.mockClear()
      process.env.EDGE_CONFIG = 'https://edge-config.example'
      getEdgeConfigMock.mockRejectedValueOnce(new TypeError('edge config unreachable'))
      const errorIntro = await getAmaIntroData()
      expect(errorIntro).toEqual(FALLBACK_AMA_INTRO)
      expect(warnSpy).toHaveBeenCalledWith(
        JSON.stringify({ event: 'ama_intro_site_content_fallback', errorName: 'TypeError' }),
      )
    } finally {
      warnSpy.mockRestore()
    }
  })
})
