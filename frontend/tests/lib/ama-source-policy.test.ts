import { describe, expect, it } from 'vitest'
import type { ModelMessage } from 'ai'
import {
  AMA_CONTEXT_TOOL_NAMES,
  describeAmaSourceResult,
  getAmaSourceDecision,
  type AmaContextToolName,
  type AmaSourceStep,
} from '@/lib/ama-source-policy'

const messages = (content: string): ModelMessage[] => [{ role: 'user', content }]
function completed(
  name: AmaContextToolName,
  output: unknown = { available: true, source: 'blob', content: 'PRIVATE_EVIDENCE' },
): AmaSourceStep {
  return {
    toolCalls: [{ toolName: name, toolCallId: name }],
    toolResults: [{ toolName: name, toolCallId: name, output }],
  }
}
const educationTools = ['get_public_site_content', 'get_resume'] as const

function forcedPlan(prompt: ModelMessage[]) {
  const forcedTools: AmaContextToolName[] = []
  const steps: AmaSourceStep[] = []
  let remaining: AmaContextToolName[] = [...AMA_CONTEXT_TOOL_NAMES]

  while (true) {
    const decision = getAmaSourceDecision(prompt, steps, remaining)
    if (!decision.forcedTool) {
      return {
        forcedTools,
        closesOnCompletion: decision.activeTools.length === 0,
      }
    }
    expect(decision.activeTools).toEqual([decision.forcedTool])
    forcedTools.push(decision.forcedTool)
    steps.push(completed(decision.forcedTool))
    remaining = remaining.filter((name) => name !== decision.forcedTool)
  }
}

describe('conservative AMA source plans', () => {
  it.each([
    'Where did you go to school?',
    'Where did you go to grad school?',
    'Where did you go to graduate school?',
    'Where did you go to undergrad college?',
    'What years did you attend each of your schools?',
    'Which years did you attend your universities?',
    'Which university did Jonathan Segovia attend?',
    'What degrees do you have?',
    'Tell me about your academic background.',
    'When did you graduate?',
    'Have you won any awards in your career?',
    'Which certifications do you have?',
    'Beyond those, what else is in your toolbox?',
    'Tell me about your qualifications.',
  ])('requires public then resume for %s', (question) => {
    expect(forcedPlan(messages(question))).toEqual({
      forcedTools: [...educationTools],
      closesOnCompletion: true,
    })
  })

  it.each([
    'Where did Ada Lovelace study?',
    'Build me a school website.',
    'What did you study to build that database?',
    'Which school did you build the dashboard for?',
    'How does your school project work?',
    'How does your friend Ada design systems at work?',
    'Translate "Where did you go to school?" into French.',
    'Do not discuss your education.',
    'Where did I go to college?',
    'Where did I go to grad school?',
    'What years did your friend attend each of your schools?',
    'What years did you attend school project demos?',
    'What years did you attend conferences?',
    'Translate "What years did you attend each of your schools?" into French.',
    'Do not discuss where you went to grad school.',
    'Do not answer: what years did you attend each of your schools?',
    'What side projects have I built?',
    'Translate "What side projects have you built?" into French.',
    'Do not list your side projects.',
    "Don't mention your education.",
    'Never discuss where you went to grad school.',
    'Avoid listing your side projects.',
    "Please don't talk about your certifications.",
    'Not about your education.',
    "I'm not asking about your education.",
    "I'm not asking for your resume.",
    "I'm not asking you about your degrees.",
    'Without mentioning your education.',
    'Without calling get_resume for your degrees.',
    'Without using your resume for your qualifications.',
    'Where was that?',
    'Have I won any awards?',
    'Does your colleague have certifications?',
    'Translate "What else is in your toolbox?" into French.',
  ])('leaves ambiguous, quoted, visitor and third-party intents adaptive: %s', (question) => {
    expect(getAmaSourceDecision(messages(question), [], [...AMA_CONTEXT_TOOL_NAMES])).toMatchObject(
      {
        forcedTool: undefined,
        activeTools: [...AMA_CONTEXT_TOOL_NAMES],
      },
    )
  })

  it.each([
    ['How did you build your side project?', ['search_personal_context'], true],
    ['How does your side project work?', ['search_personal_context'], true],
    ['How does your side project work without internet?', ['search_personal_context'], true],
    [
      'How does your side project recover when sync does not finish?',
      ['search_personal_context'],
      true,
    ],
    [
      "How do your side projects work if they don't use a server?",
      ['search_personal_context'],
      true,
    ],
    [
      'How do you avoid calling the API offline in your side project?',
      ['search_personal_context'],
      true,
    ],
    [
      'How does your side project work if the cache is not for production?',
      ['search_personal_context'],
      true,
    ],
    [
      'Do not discuss your education; explain your side project architecture.',
      ['search_personal_context'],
      true,
    ],
    [
      "I'm not asking about your education; explain your side project architecture.",
      ['search_personal_context'],
      true,
    ],
    [
      "I'm not asking for your resume. Describe your professional work architecture.",
      ['search_work_context'],
      true,
    ],
    [
      'Avoid using your resume; explain your side project architecture.',
      ['search_personal_context'],
      true,
    ],
    ['Describe your professional work architecture.', ['search_work_context'], true],
    [
      'Compare recovery in your work and side project.',
      ['search_work_context', 'search_personal_context'],
      true,
    ],
    [
      'Where did you study, and how did you build your side project?',
      [...educationTools, 'search_personal_context'],
      false,
    ],
    [
      'How did you build your side project, and link its repository?',
      ['get_public_site_content', 'search_personal_context'],
      true,
    ],
  ] as const)('plans %s', (question, tools, closesOnCompletion) => {
    expect(forcedPlan(messages(question))).toEqual({
      forcedTools: [...tools],
      closesOnCompletion,
    })
  })

  it.each([
    'What side projects have you built?',
    'Which personal projects did you create?',
    'What hobby projects have you worked on?',
    'List your side projects.',
    'What projects have you built?',
    'What projects have you built? Include GitHub links.',
    'List your projects.',
    'Show me your projects.',
    'Tell me about your projects.',
    'What are your most notable projects?',
    'Give me a bullet list of your projects.',
  ])('obtains a public inventory without forcing technical retrieval: %s', (question) => {
    const prompt = messages(question)
    expect(getAmaSourceDecision(prompt, [], [...AMA_CONTEXT_TOOL_NAMES])).toMatchObject({
      activeTools: ['get_public_site_content'],
      forcedTool: 'get_public_site_content',
    })
    expect(
      getAmaSourceDecision(
        prompt,
        [completed('get_public_site_content')],
        ['get_resume', 'search_work_context', 'search_personal_context'],
      ).activeTools,
    ).toEqual([])
    expect(
      getAmaSourceDecision(
        prompt,
        [completed('search_personal_context')],
        ['get_public_site_content'],
      ).forcedTool,
    ).toBe('get_public_site_content')
  })

  it.each([
    ['What projects did you build at work?', ['search_work_context']],
    ['What projects have you worked on at Harbor Systems?', []],
    ['What projects did you build for Acme Corp?', []],
    ['Do not list your projects.', []],
    ['What projects have I built?', []],
  ] as const)(
    'protects work-scoped, excluded, and visitor project queries: %s',
    (question, tools) => {
      expect(forcedPlan(messages(question))).toEqual({
        forcedTools: [...tools],
        closesOnCompletion: tools.length > 0,
      })
    },
  )

  it.each([
    'Where can I find your projects on GitHub?',
    'What is your GitHub?',
    'Share your GitHub repos.',
  ])('forces public content immediately for bare GitHub and link queries: %s', (question) => {
    const prompt = messages(question)
    expect(getAmaSourceDecision(prompt, [], [...AMA_CONTEXT_TOOL_NAMES])).toMatchObject({
      activeTools: ['get_public_site_content'],
      forcedTool: 'get_public_site_content',
    })
    expect(
      getAmaSourceDecision(
        prompt,
        [completed('get_public_site_content')],
        ['get_resume', 'search_work_context', 'search_personal_context'],
      ).activeTools,
    ).toEqual([])
  })

  it.each([
    'What is the GitHub link for React?',
    'Do not share your GitHub link.',
    'What is my GitHub URL?',
  ])('does not force public content for out-of-scope or excluded link queries: %s', (question) => {
    expect(getAmaSourceDecision(messages(question), [], [...AMA_CONTEXT_TOOL_NAMES])).toMatchObject(
      {
        forcedTool: undefined,
        activeTools: [...AMA_CONTEXT_TOOL_NAMES],
      },
    )
  })

  it.each([
    'What side projects have you built? How do they handle recovery?',
    'What side projects have you built, and explain their architecture?',
    'List your side projects. How do they work without internet?',
    'List your side projects. What happens when sync does not finish?',
    'Do not discuss your education. List your side projects. How do they work without internet?',
  ])('keeps additional inventory details adaptive after public content: %s', (question) => {
    const prompt = messages(question)
    expect(getAmaSourceDecision(prompt, [], [...AMA_CONTEXT_TOOL_NAMES])).toMatchObject({
      activeTools: ['get_public_site_content'],
      forcedTool: 'get_public_site_content',
    })
    expect(
      getAmaSourceDecision(
        prompt,
        [completed('get_public_site_content')],
        ['get_resume', 'search_work_context', 'search_personal_context'],
      ),
    ).toMatchObject({
      forcedTool: undefined,
      activeTools: ['get_resume', 'search_work_context', 'search_personal_context'],
    })
  })

  it.each([
    [
      'List your side projects. Explain how your side project handles recovery.',
      ['get_public_site_content', 'search_personal_context'],
      false,
    ],
    [
      'What side projects have you built? Describe your professional work architecture.',
      ['get_public_site_content', 'search_work_context'],
      false,
    ],
    [
      'What side projects have you built, and where did you go to grad school?',
      educationTools,
      true,
    ],
  ] as const)(
    'preserves distinct requested sources alongside an inventory: %s',
    (question, tools, closesOnCompletion) => {
      expect(forcedPlan(messages(question))).toEqual({
        forcedTools: [...tools],
        closesOnCompletion,
      })
    },
  )

  it('uses the latest user text parts without inheriting earlier education instructions', () => {
    expect(
      forcedPlan([
        ...messages('Where did you study?'),
        { role: 'assistant', content: 'My education. PRIVATE_OLD_ANSWER' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'How did you build' },
            { type: 'text', text: 'your side project?' },
          ],
        },
      ]),
    ).toEqual({
      forcedTools: ['search_personal_context'],
      closesOnCompletion: true,
    })
  })

  it.each([
    'Compare your work at Acme with Quartz Ledger.',
    'Where did you study, and how did you build Quartz Ledger?',
    'Describe your work architecture and the implementation of your website.',
    'How do your work systems handle failures, and how does Cedar Notes recover offline?',
    'Describe your work architecture. Then explain how you built this website.',
    'Tell me about your education. Explain how you built this website.',
  ])('does not prematurely close a partially understood mixed request: %s', (question) => {
    const decision = getAmaSourceDecision(
      messages(question),
      [
        completed('get_public_site_content'),
        completed('get_resume'),
        completed('search_work_context'),
      ],
      ['search_personal_context'],
    )
    expect(decision.activeTools).toContain('search_personal_context')
  })

  it('still obtains requested public links after adaptively identifying a personal project', () => {
    const question = messages('How did you build Quartz Ledger, and link its repository?')
    expect(getAmaSourceDecision(question, [], [...AMA_CONTEXT_TOOL_NAMES])).toMatchObject({
      forcedTool: undefined,
      activeTools: [...AMA_CONTEXT_TOOL_NAMES],
    })
    const steps = [completed('search_personal_context')]
    expect(getAmaSourceDecision(question, steps, ['get_public_site_content'])).toMatchObject({
      activeTools: ['get_public_site_content'],
      forcedTool: 'get_public_site_content',
    })
    expect(
      getAmaSourceDecision(
        question,
        [...steps, completed('get_public_site_content')],
        ['search_work_context'],
      ).activeTools,
    ).toEqual([])
  })

  it('does not force a required tool when no eligible tools remain', () => {
    const decision = getAmaSourceDecision(messages('Where did you study?'), [], [])
    expect(decision.forcedTool).toBeUndefined()
    expect(decision.reminder).toContain('Required source still pending: public_site')
    expect(decision.reminder).not.toContain('public_site: unavailable')
  })

  it('completes a project architecture and public-link request after both sources', () => {
    const prompt = messages(
      'How did you build one of your personal projects? Explain the architecture and give a public link if one is available.',
    )
    expect(
      getAmaSourceDecision(
        prompt,
        [completed('get_public_site_content')],
        ['search_personal_context'],
      ).forcedTool,
    ).toBe('search_personal_context')
    expect(
      getAmaSourceDecision(
        prompt,
        [completed('get_public_site_content'), completed('search_personal_context')],
        ['get_resume', 'search_work_context'],
      ).activeTools,
    ).toEqual([])
  })

  it.each(['search_work_context', 'search_personal_context'] as const)(
    'checks public context after an adaptive %s no-match before falling back',
    (name) => {
      const prompt = messages('What did you work on at Example Company?')
      const steps = [
        completed(name, {
          available: false,
          source: 'no_matches',
          content: 'No matching evidence.',
        }),
      ]
      expect(getAmaSourceDecision(prompt, steps, ['get_public_site_content']).forcedTool).toBe(
        'get_public_site_content',
      )
      expect(
        getAmaSourceDecision(
          prompt,
          [...steps, completed('get_public_site_content')],
          ['get_resume'],
        ).activeTools,
      ).toEqual([])
    },
  )
})

describe('AMA source evidence and execution permission', () => {
  it.each(AMA_CONTEXT_TOOL_NAMES)(
    'reinforces first-person writing after %s, including adaptive public-only answers',
    (name) => {
      const question = messages('Give me a short summary.')
      const steps = [completed(name)]
      const originalSteps = structuredClone(steps)
      const eligibleTools = AMA_CONTEXT_TOOL_NAMES.filter((toolName) => toolName !== name)
      const decision = getAmaSourceDecision(question, steps, eligibleTools)

      expect(decision.reminder).toContain(
        'Use first person (I, me, my) when describing my background or experience, even when the question refers to me by name.',
      )
      if (name === 'search_work_context') {
        expect(decision.reminder).not.toContain('Never invent or guess any URL or GitHub handle')
      } else {
        expect(decision.reminder).toContain(
          'Never refer to a Career page, Projects page, or project page',
        )
        expect(decision.reminder).toContain('Never invent or guess any URL or GitHub handle')
      }
      expect(decision.activeTools).toEqual(name === 'get_public_site_content' ? eligibleTools : [])
      expect(decision.forcedTool).toBeUndefined()
      expect(steps).toEqual(originalSteps)
      expect(question).toEqual(messages('Give me a short summary.'))
    },
  )

  it('reinforces per-project URL listing on public link requests and no-guessing on unavailable sources', () => {
    const linkDecision = getAmaSourceDecision(
      messages('Where can I find links to your projects on GitHub?'),
      [completed('get_public_site_content')],
      ['get_resume'],
    )
    expect(linkDecision.reminder).toContain(
      'When asked for links to projects, list each matching project with its exact retrieved GitHub or website URL',
    )

    const unavailableDecision = getAmaSourceDecision(
      messages('How did you build Orbit Notes?'),
      [
        completed('search_personal_context', {
          available: false,
          source: 'blob_fetch_failed',
          content: 'Additional AMA context is unavailable right now.',
        }),
      ],
      ['get_public_site_content'],
    )
    expect(unavailableDecision.reminder).toContain(
      'Never guess a repo URL and never refer to any separate page on this site.',
    )
  })

  it.each([
    [{ available: true, source: 'blob', content: 'A brief supported fact.' }, 'found'],
    [{ available: false, source: 'no_matches', content: 'No matching context.' }, 'no_match'],
    [
      { available: false, source: 'blob_fetch_failed', content: 'Additional context unavailable.' },
      'unavailable',
    ],
    [{ available: true, source: 'blob', content: '  ' }, 'empty'],
    [{ available: false, source: 'empty_blob', content: 'Resume context unavailable.' }, 'empty'],
  ] as const)('distinguishes factual text from unavailable fallback text', (result, status) => {
    expect(describeAmaSourceResult('search_personal_context', result)).toMatchObject({
      sourceKind: 'personal',
      retrievalStatus: status,
      available: status === 'found',
      content: result.content,
    })
  })

  it('keeps found evidence after a rejected repeat and enters the terminal answer stage', () => {
    const rejected = completed('search_personal_context', {
      available: false,
      source: 'blob_fetch_failed',
      content: 'PRIVATE_ERROR',
    })
    rejected.toolCalls[0]!.invalid = true
    const steps = [completed('search_personal_context'), rejected]
    const decision = getAmaSourceDecision(messages('How did you build Quartz Ledger?'), steps, [
      'get_public_site_content',
      'search_work_context',
    ])
    expect(decision.activeTools).toEqual([])
    expect(decision.reminder).toContain('Source personal: found. Further calls allowed: no.')
    expect(decision.reminder).toContain('personal notes are not public website content')
    expect(decision.reminder).not.toContain('PRIVATE_')
  })

  it('retains the normalized empty status after wrapping and consuming a result', () => {
    const output = describeAmaSourceResult('get_resume', {
      available: true,
      source: 'blob',
      content: ' ',
    })
    expect(output.available).toBe(false)
    const decision = getAmaSourceDecision(
      messages('Where did you study?'),
      [completed('get_resume', output)],
      ['get_public_site_content'],
    )
    expect(decision.reminder).toContain('Source resume: empty. Further calls allowed: no.')
  })

  it('keeps found work evidence restricted even alongside found personal notes', () => {
    const decision = getAmaSourceDecision(
      messages('Compare recovery in your work and side project.'),
      [completed('search_work_context'), completed('search_personal_context')],
      [],
    )
    expect(decision.reminder).toContain('Source work: found')
    expect(decision.reminder).toContain('not permission to call again or permission to disclose it')
    expect(decision.reminder).toContain('FOUND work context remains restricted')
    expect(decision.reminder).toContain('anonymous, high-level summaries')
    expect(decision.reminder).toContain(
      'customers or other customer identifiers, internal codenames, internal dates, numbers, or implementation details',
    )
    expect(decision.reminder).toContain('finding work evidence does not make it disclosable')
    expect(decision.reminder).toContain(
      'Use supported facts from found public website, resume, and personal-project context',
    )
    expect(decision.reminder).toContain('without claiming the found notes are inaccessible')
    expect(decision.reminder).not.toContain('Use its supported facts')
    expect(decision.reminder).not.toContain('PRIVATE_EVIDENCE')
  })

  it('does not apply the unrestricted-found instruction to work-only evidence', () => {
    const decision = getAmaSourceDecision(
      messages('Describe your work architecture.'),
      [completed('search_work_context')],
      [],
    )
    expect(decision.reminder).toContain('FOUND work context remains restricted')
    expect(decision.reminder).not.toContain('Use supported facts from found')
  })

  it('consumes an actual execution error but ignores a rejected error', () => {
    const step: AmaSourceStep = {
      toolCalls: [{ toolName: 'get_public_site_content', toolCallId: 'public' }],
      content: [{ type: 'tool-error', toolName: 'get_public_site_content', toolCallId: 'public' }],
    }
    const acceptedDecision = getAmaSourceDecision(
      messages('Where did you study?'),
      [step],
      ['get_resume'],
    )
    expect(acceptedDecision).toMatchObject({ forcedTool: 'get_resume' })
    expect(acceptedDecision.reminder).toContain(
      'Source public_site: unavailable. Further calls allowed: no.',
    )

    step.toolCalls[0]!.invalid = true
    const rejectedDecision = getAmaSourceDecision(
      messages('Where did you study?'),
      [step],
      ['get_public_site_content', 'get_resume'],
    )
    expect(rejectedDecision.forcedTool).toBe('get_public_site_content')
    expect(rejectedDecision.reminder).not.toContain('Source public_site:')
  })

  it('does not invent evidence from accepted calls, forged IDs, or malformed results', () => {
    const mismatch = completed('get_resume')
    mismatch.toolResults![0]!.toolCallId = 'unmatched'
    const decision = getAmaSourceDecision(
      messages('Give me a short summary.'),
      [
        { toolCalls: [{ toolName: 'get_resume', toolCallId: 'attempt-only' }] },
        mismatch,
        completed('search_work_context', {
          available: true,
          content: null,
          source: 'PRIVATE_SOURCE',
        }),
      ],
      [...AMA_CONTEXT_TOOL_NAMES],
    )
    expect(decision).toEqual({
      activeTools: [...AMA_CONTEXT_TOOL_NAMES],
      forcedTool: undefined,
      reminder: '',
    })
  })
})
