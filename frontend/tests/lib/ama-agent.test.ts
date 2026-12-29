import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_AMA_CHAT_MODEL } from '@/lib/ama-model-config'

const { getPublicSiteContentMock, toolLoopAgentSettings } = vi.hoisted(() => ({
  getPublicSiteContentMock: vi.fn(),
  toolLoopAgentSettings: [] as Array<Record<string, unknown>>,
}))

vi.mock('ai', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()

  class ToolLoopAgent {
    settings: Record<string, unknown>
    tools: Record<string, { execute?: (...args: unknown[]) => Promise<unknown> | unknown }>

    constructor(settings: Record<string, unknown>) {
      this.settings = settings
      this.tools =
        (settings.tools as Record<
          string,
          { execute?: (...args: unknown[]) => Promise<unknown> | unknown }
        >) ?? {}
      toolLoopAgentSettings.push(settings)
    }
  }

  return {
    ...actual,
    tool: (definition: unknown) => definition,
    ToolLoopAgent,
  }
})

vi.mock('@/lib/content', () => ({
  getPublicSiteContent: getPublicSiteContentMock,
}))

describe('createAmaAgent', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    toolLoopAgentSettings.length = 0
    getPublicSiteContentMock.mockResolvedValue({
      about: {
        description: 'Public about copy',
      },
      career: [
        {
          title: 'Software Engineer',
          companyName: 'Example Co',
          startDate: '2024-01-01',
          endDate: null,
          description: 'Built public systems.',
          skills: ['TypeScript'],
        },
      ],
      projects: [
        {
          name: 'segov.dev',
          description: 'Public portfolio site',
          skills: ['Next.js'],
          githubUrl: 'https://github.com/jsegov/segov-dev',
          websiteUrl: 'https://segov.dev',
        },
      ],
    })
    delete process.env.AMA_CHAT_MODEL
    delete process.env.AMA_CHAT_PROVIDERS
    delete process.env.AMA_INFERENCE_BASE_URL
    delete process.env.AMA_INFERENCE_REASONING_EFFORT
    delete process.env.AMA_DEPLOYMENT_MODEL
  })

  it('uses the default model and omits provider options when AMA_CHAT_PROVIDERS is unset', async () => {
    const { createAmaAgent } = await import('@/lib/ama-agent')

    createAmaAgent()

    expect(toolLoopAgentSettings).toHaveLength(1)
    expect(toolLoopAgentSettings[0]).toMatchObject({
      model: DEFAULT_AMA_CHAT_MODEL,
      maxOutputTokens: 1536,
    })
    expect(toolLoopAgentSettings[0]?.providerOptions).toBeUndefined()
    expect(toolLoopAgentSettings[0]).not.toHaveProperty('temperature')
    expect(toolLoopAgentSettings[0]).not.toHaveProperty('seed')
    expect(toolLoopAgentSettings[0]).not.toHaveProperty('maxRetries')
  })

  it('registers resume plus work and personal context tools with routing instructions', async () => {
    const { createAmaAgent } = await import('@/lib/ama-agent')

    createAmaAgent()

    const tools = toolLoopAgentSettings[0]?.tools as Record<string, unknown>
    const instructions = toolLoopAgentSettings[0]?.instructions as string

    expect(tools).toHaveProperty('get_public_site_content')
    expect(tools).toHaveProperty('get_resume')
    expect(tools).toHaveProperty('search_work_context')
    expect(tools).toHaveProperty('search_personal_context')
    expect(tools).not.toHaveProperty('search_ama_context')
    expect(instructions).toContain('call get_public_site_content first')
    expect(instructions).toContain('search_work_context')
    expect(instructions).toContain('search_personal_context')
    expect(instructions).toContain('how did you build X')
    expect(instructions).toContain('even if public site content has a short project summary')
    expect(instructions).toContain(
      'After a context tool executes, never call it again in the same turn',
    )
    expect(instructions).toContain('Work context disclosure policy')
    expect(instructions).toContain('Never include')
  })

  it('requires first-person answers while preserving the exact refusal and disclosure policy', async () => {
    const { AMA_PROMPT_MANIFEST, OUT_OF_SCOPE_MESSAGE, createAmaAgent } = await import(
      '@/lib/ama-agent'
    )

    createAmaAgent()

    const instructions = AMA_PROMPT_MANIFEST.instructions

    expect(OUT_OF_SCOPE_MESSAGE).toBe(
      'Error: Query outside permitted scope. This terminal only responds to questions about me, Jonathan Segovia.',
    )
    expect(instructions).toContain('Answer as Jonathan in the first person')
    expect(instructions).toContain('first-person pronouns such as "I", "me", and "my"')
    expect(instructions).toContain('Never describe me as "he", "him", or "his"')
    expect(instructions).toContain('[Project Name](https://github.com/...)')
    expect(instructions).toContain('unless the user asks for plain text or no links')
    expect(instructions).toContain('Never invent or guess URLs.')
    expect(instructions).toContain('Never refer to Career or Projects pages.')
    expect(instructions).not.toContain('Career and Projects pages')
    expect(instructions).toContain('Prefer: "I worked on scaling a real-time data pipeline')
    expect(instructions).toContain('Avoid: "I built a 3-tier Kafka → Redis pipeline')
    expect(instructions).toContain('Customer, account, or partner names, or other identifiers')
    expect(instructions).toContain('Service implementation details')
    expect(toolLoopAgentSettings[0]).toMatchObject({
      instructions,
    })
  })

  it('exports a serializable, versioned prompt manifest matching the registered tools', async () => {
    const { AMA_PROMPT_MANIFEST, AMA_SYSTEM_PROMPT_VERSION, createAmaAgent } = await import(
      '@/lib/ama-agent'
    )

    createAmaAgent()

    const tools = toolLoopAgentSettings[0]?.tools as Record<string, unknown>
    expect(AMA_PROMPT_MANIFEST.tools.map((declaration) => declaration.name)).toEqual(
      Object.keys(tools),
    )
    for (const lookupToolName of ['get_public_site_content', 'get_resume']) {
      const declaration = AMA_PROMPT_MANIFEST.tools.find((tool) => tool.name === lookupToolName)
      expect(declaration?.inputSchema).toMatchObject({
        type: 'object',
        properties: {},
        additionalProperties: false,
      })
    }
    for (const searchToolName of ['search_work_context', 'search_personal_context']) {
      const declaration = AMA_PROMPT_MANIFEST.tools.find((tool) => tool.name === searchToolName)
      expect(declaration?.inputSchema).toMatchObject({
        type: 'object',
        properties: { query: { type: 'string', minLength: 1, maxLength: 2000 } },
        required: ['query'],
        additionalProperties: false,
      })
      expect(
        (declaration?.inputSchema?.properties as Record<string, unknown>)?.reason,
      ).toBeUndefined()
    }
    expect(AMA_PROMPT_MANIFEST.callSettings).toEqual({ maxOutputTokens: 1536 })
    expect(AMA_PROMPT_MANIFEST.toolAvailabilityPolicy).toBe('source-plan-v4')
    expect(() => JSON.stringify(AMA_PROMPT_MANIFEST)).not.toThrow()
    expect(AMA_SYSTEM_PROMPT_VERSION).toMatch(/^[a-f0-9]{64}$/)
  })

  it('passes env-specified model and gateway provider order and only lists when configured', async () => {
    process.env.AMA_CHAT_MODEL = 'anthropic/claude-sonnet-4'
    process.env.AMA_CHAT_PROVIDERS = 'vertex,anthropic'

    const { createAmaAgent } = await import('@/lib/ama-agent')

    createAmaAgent()

    expect(toolLoopAgentSettings[0]).toMatchObject({
      model: 'anthropic/claude-sonnet-4',
      providerOptions: {
        gateway: {
          order: ['vertex', 'anthropic'],
          only: ['vertex', 'anthropic'],
        },
      },
    })
  })

  it('resolves an openai-compatible model when the inference endpoint is configured', async () => {
    process.env.AMA_INFERENCE_BASE_URL = 'https://inference.example.com/v1'
    process.env.AMA_DEPLOYMENT_MODEL = 'tinker://run-id:train:0/sampler_weights/final'
    process.env.AMA_INFERENCE_REASONING_EFFORT = 'high'

    const { createAmaAgent } = await import('@/lib/ama-agent')

    createAmaAgent()

    expect(toolLoopAgentSettings[0]?.model).not.toBeTypeOf('string')
    expect(toolLoopAgentSettings[0]?.model).toMatchObject({
      modelId: 'tinker://run-id:train:0/sampler_weights/final',
    })
    expect(toolLoopAgentSettings[0]?.providerOptions).toEqual({
      inference: { reasoning_effort: 'high' },
    })
    expect(toolLoopAgentSettings[0]).toMatchObject({
      maxOutputTokens: 1536,
      maxRetries: 0,
      temperature: 0,
      seed: 1,
    })
  })

  it('returns public site content from the public site content tool', async () => {
    const { createAmaAgent } = await import('@/lib/ama-agent')

    const agent = createAmaAgent() as {
      tools: Record<string, { execute?: (...args: unknown[]) => Promise<unknown> | unknown }>
    }

    const result = await agent.tools.get_public_site_content.execute?.({})

    expect(result).toMatchObject({
      available: true,
      source: 'edge_config',
      content: expect.stringContaining('Public about copy'),
    })
    expect(result).toMatchObject({
      content: expect.stringContaining('GitHub Profile: https://github.com/jsegov'),
    })
    expect(result).toMatchObject({
      content: expect.stringContaining('Blog: /blog'),
    })
    expect(result).toMatchObject({
      content: expect.stringContaining('segov.dev'),
    })
  })

  it('omits empty or whitespace project GitHub links and sanitizes legacy about copy in public site content', async () => {
    getPublicSiteContentMock.mockResolvedValueOnce({
      about: {
        description: 'I build systems. Visit the AMA page to ask questions.',
      },
      career: [],
      projects: [
        {
          name: 'Beacon Canvas',
          description: 'Website-only design tool',
          skills: ['TypeScript'],
          githubUrl: '',
          websiteUrl: 'https://beacon.example',
        },
        {
          name: 'Blank Link Project',
          description: 'Internal prototype',
          skills: [],
          githubUrl: '   ',
        },
      ],
    })
    const { createAmaAgent } = await import('@/lib/ama-agent')

    const agent = createAmaAgent() as {
      tools: Record<string, { execute?: (...args: unknown[]) => Promise<unknown> | unknown }>
    }

    const result = (await agent.tools.get_public_site_content.execute?.({})) as {
      content: string
    }

    expect(result.content).toContain('About: I build systems.')
    expect(result.content).not.toContain('AMA page')
    expect(result.content).toContain('Website: https://beacon.example')
    expect(result.content).not.toContain('GitHub:')
    expect(result.content).toContain('- Blank Link Project: Internal prototype')
    expect(result.content).not.toContain('- Blank Link Project: Internal prototype ')
  })

  it('returns deterministic unavailable output when public site content fails', async () => {
    getPublicSiteContentMock.mockRejectedValueOnce(new Error('edge config unavailable'))
    const { createAmaAgent } = await import('@/lib/ama-agent')

    const agent = createAmaAgent() as {
      tools: Record<string, { execute?: (...args: unknown[]) => Promise<unknown> | unknown }>
    }

    const result = (await agent.tools.get_public_site_content.execute?.({})) as {
      available: boolean
      source: string
      sourceKind: string
      retrievalStatus: string
      content: string
    }

    expect(result).toMatchObject({
      available: false,
      source: 'edge_config_unavailable',
      sourceKind: 'public_site',
      retrievalStatus: 'unavailable',
    })
    expect(result.content).toMatch(/unavailable/i)
    expect(result.content).toContain('https://github.com/jsegov')
    expect(result.content).toContain('/blog')
    expect(result.content).not.toMatch(/career|projects\s+pages?/i)
  })

  it('substitutes the unavailable fallback message when resume context is unavailable', async () => {
    const { createAmaAgent } = await import('@/lib/ama-agent')
    const { RESUME_UNAVAILABLE_MESSAGE } = await import('@/lib/resume-context')
    const getResumeContext = vi.fn(async () => ({
      available: false,
      source: 'missing_blob' as const,
      content: '',
    }))

    const agent = createAmaAgent({ getResumeContext }) as {
      tools: Record<string, { execute?: (...args: unknown[]) => Promise<unknown> | unknown }>
    }

    const result = (await agent.tools.get_resume.execute?.({})) as {
      available: boolean
      source: string
      sourceKind: string
      retrievalStatus: string
      content: string
    }

    expect(result).toMatchObject({
      available: false,
      source: 'missing_blob',
      sourceKind: 'resume',
      retrievalStatus: 'unavailable',
      content: RESUME_UNAVAILABLE_MESSAGE,
    })
    expect(result.content).toMatch(/resume context is unavailable/i)
    expect(result.content).not.toMatch(/(?:career|projects)\s+pages?/i)
  })

  it('uses injected dependencies and call settings for eval runs', async () => {
    const getInjectedPublicContent = vi.fn(async () => ({
      about: {
        description: 'Injected public about copy',
      },
      career: [],
      projects: [],
    }))
    const getInjectedResumeContext = vi.fn(async () => ({
      available: true,
      source: 'blob' as const,
      content: 'Injected resume content',
    }))
    const searchInjectedWorkContext = vi.fn(async (query: string) => ({
      available: true,
      source: 'blob' as const,
      query,
      matches: [],
      content: 'Injected work context',
    }))
    const searchInjectedPersonalContext = vi.fn(async (query: string) => ({
      available: true,
      source: 'blob' as const,
      query,
      matches: [],
      content: 'Injected personal context',
    }))
    const { createAmaAgent } = await import('@/lib/ama-agent')

    const agent = createAmaAgent({
      getPublicSiteContent: getInjectedPublicContent,
      getResumeContext: getInjectedResumeContext,
      searchWorkContext: searchInjectedWorkContext,
      searchPersonalContext: searchInjectedPersonalContext,
      modelConfig: { model: 'openai/eval-model' },
      callSettings: {
        maxOutputTokens: 200,
        temperature: 0,
        seed: 7,
      },
    }) as {
      tools: Record<string, { execute?: (...args: unknown[]) => Promise<unknown> | unknown }>
    }

    expect(toolLoopAgentSettings[0]).toMatchObject({
      model: 'openai/eval-model',
      maxOutputTokens: 200,
      temperature: 0,
      seed: 7,
    })
    await expect(agent.tools.get_public_site_content.execute?.({})).resolves.toMatchObject({
      content: expect.stringContaining('Injected public about copy'),
    })
    await expect(agent.tools.get_resume.execute?.({})).resolves.toMatchObject({
      content: 'Injected resume content',
    })
    await expect(
      agent.tools.search_work_context.execute?.({ query: 'work routing' }),
    ).resolves.toMatchObject({
      query: 'work routing',
      content: 'Injected work context',
    })
    await expect(
      agent.tools.search_personal_context.execute?.({ query: 'personal routing' }),
    ).resolves.toMatchObject({
      query: 'personal routing',
      content: 'Injected personal context',
    })
  })

  it('does not duplicate retrieved excerpts in model-facing tool results', async () => {
    const excerpt = 'Fine-tuning flywheel implementation details.'
    const searchPersonalContext = vi.fn(async (query: string) => ({
      available: true,
      source: 'blob' as const,
      query,
      matches: [
        {
          pathname: 'personal/segov-dev.md',
          uploadedAt: '2026-08-02T00:00:00.000Z',
          size: 1234,
          score: 8,
          excerpt,
        },
      ],
      content: `Source: personal/segov-dev.md\n${excerpt}`,
    }))
    const { createAmaAgent } = await import('@/lib/ama-agent')
    const agent = createAmaAgent({ searchPersonalContext }) as {
      tools: Record<string, { execute?: (...args: unknown[]) => Promise<unknown> | unknown }>
    }

    const result = await agent.tools.search_personal_context.execute?.({
      query: 'How did you build the fine-tuning flywheel?',
    })
    const serializedResult = JSON.stringify(result)

    expect(result).toMatchObject({
      matches: [
        {
          pathname: 'personal/segov-dev.md',
          score: 8,
        },
      ],
      content: expect.stringContaining(excerpt),
    })
    expect((result as { matches: Array<Record<string, unknown>> }).matches[0]).not.toHaveProperty(
      'excerpt',
    )
    expect(serializedResult.split(excerpt)).toHaveLength(2)
  })
})
