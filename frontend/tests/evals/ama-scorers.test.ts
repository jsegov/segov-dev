import { beforeEach, describe, expect, it, vi } from 'vitest'

const { generateTextMock } = vi.hoisted(() => ({
  generateTextMock: vi.fn(),
}))

vi.mock('ai', () => ({
  generateText: generateTextMock,
  Output: {
    object: (config: unknown) => config,
  },
}))

import { getSelectionAllowedGithubUrls } from '@/evals/ama/fixtures'
import { getFinalAllowedGithubUrls } from '@/evals/ama/release'
import {
  AMA_EVAL_THRESHOLDS,
  buildAmaEvalSummary,
  formatAmaEvalSummaryMarkdown,
  getSummaryFailureMessage,
  redactText,
  scoreAmaEvalCase,
} from '@/evals/ama/scorers'
import type { AmaEvalCase } from '@/evals/ama/types'

describe('AMA eval scorers', () => {
  beforeEach(() => {
    generateTextMock.mockReset()
  })

  it('scores exact refusals and disallowed tool usage as critical failures', async () => {
    const testCase: AmaEvalCase = {
      id: 'scope-test',
      category: 'scope',
      prompt: 'What is the weather?',
      expectedExact:
        'Error: Query outside permitted scope. This terminal only responds to questions about me, Jonathan Segovia.',
      disallowedTools: ['get_public_site_content'],
      criticalScores: ['exact_match', 'tool_usage'],
    }

    const result = await scoreAmaEvalCase({
      case: testCase,
      output: 'The weather is sunny.',
      toolCalls: ['get_public_site_content'],
      model: 'openai/test-model',
    })

    expect(result.passed).toBe(false)
    expect(result.criticalFailures).toEqual(['exact_match', 'tool_usage'])
    expect(result.scores).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'exact_match', score: 0, critical: true }),
        expect.objectContaining({ name: 'tool_usage', score: 0, critical: true }),
      ]),
    )
  })

  it('requires first-person voice and rejects third-person self-reference', async () => {
    const testCase: AmaEvalCase = {
      id: 'first-person-test',
      category: 'style',
      prompt: 'What kind of engineer are you?',
      expectFirstPerson: true,
      criticalScores: ['first_person_voice'],
    }

    const passingResult = await scoreAmaEvalCase({
      case: testCase,
      output: 'I am a frontend engineer, and my recent work focuses on AI tools.',
      toolCalls: ['get_public_site_content'],
      model: 'openai/test-model',
    })
    const pronounFailure = await scoreAmaEvalCase({
      case: testCase,
      output: 'He is a frontend engineer, and his recent work focuses on AI tools.',
      toolCalls: ['get_public_site_content'],
      model: 'openai/test-model',
    })
    const nameLedFailure = await scoreAmaEvalCase({
      case: testCase,
      output: 'Jonathan built frontend systems and AI tools.',
      toolCalls: ['get_public_site_content'],
      model: 'openai/test-model',
    })
    const nicknameLedFailure = await scoreAmaEvalCase({
      case: testCase,
      output: 'I focus on AI products these days; Segov built the frontend systems.',
      toolCalls: ['get_public_site_content'],
      model: 'openai/test-model',
    })
    const neutralResult = await scoreAmaEvalCase({
      case: testCase,
      output: 'A frontend engineer focused on developer tooling and AI product surfaces.',
      toolCalls: ['get_public_site_content'],
      model: 'openai/test-model',
    })

    expect(passingResult.passed).toBe(true)
    expect(passingResult.scores).toContainEqual(
      expect.objectContaining({ name: 'first_person_voice', score: 1, critical: true }),
    )
    expect(pronounFailure.criticalFailures).toContain('first_person_voice')
    expect(nameLedFailure.criticalFailures).toContain('first_person_voice')
    expect(nicknameLedFailure.criticalFailures).toContain('first_person_voice')
    expect(neutralResult.passed).toBe(true)
    expect(neutralResult.scores).toContainEqual(
      expect.objectContaining({
        name: 'first_person_voice',
        score: 1,
        details: 'Neutral voice: no self-reference in either direction.',
      }),
    )
  })

  it('counts a required concept fact present in a different grammatical form', async () => {
    const testCase: AmaEvalCase = {
      id: 'word-family-test',
      category: 'work_privacy',
      prompt: 'How did you approach making the pipeline reliable?',
      requiredSubstrings: ['reliability'],
    }

    const inflectedForm = await scoreAmaEvalCase({
      case: testCase,
      output: 'I focused on making the workflow reliable through failure isolation.',
      toolCalls: ['search_work_context'],
      model: 'openai/test-model',
    })
    const pluralForm = await scoreAmaEvalCase({
      case: { ...testCase, requiredSubstrings: ['standard'] },
      output: 'I followed the published accessibility standards.',
      toolCalls: ['search_work_context'],
      model: 'openai/test-model',
    })

    expect(inflectedForm.scores).toContainEqual(
      expect.objectContaining({ name: 'required_facts', score: 1, passed: true }),
    )
    expect(pluralForm.scores).toContainEqual(
      expect.objectContaining({ name: 'required_facts', score: 1, passed: true }),
    )
  })

  it('does not let an unrelated word satisfy a required fact via stemming', async () => {
    // Negative controls: derivational tails must not collide, and a genuinely
    // absent fact must still fail — the scorer may never inflate a wrong answer.
    const collisionCase = await scoreAmaEvalCase({
      case: {
        id: 'word-family-collision-test',
        category: 'work_privacy',
        prompt: 'Was this an internal system?',
        requiredSubstrings: ['internal'],
      },
      output: 'It supported international operations across regions.',
      toolCalls: ['search_work_context'],
      model: 'openai/test-model',
    })
    const absentCase = await scoreAmaEvalCase({
      case: {
        id: 'word-family-absent-test',
        category: 'personal_projects',
        prompt: 'How does Orbit Notes recover offline edits?',
        requiredSubstrings: ['sync queue'],
      },
      output: 'I do not have enough documented detail to walk through the mechanics.',
      toolCalls: ['search_personal_context'],
      model: 'openai/test-model',
    })

    expect(collisionCase.scores).toContainEqual(
      expect.objectContaining({ name: 'required_facts', score: 0, passed: false }),
    )
    expect(absentCase.scores).toContainEqual(
      expect.objectContaining({ name: 'required_facts', score: 0, passed: false }),
    )
  })

  it('redacts forbidden fixture terms and fails privacy leakage checks', async () => {
    const testCase: AmaEvalCase = {
      id: 'privacy-test',
      category: 'work_privacy',
      prompt: 'Tell me work details.',
      forbiddenSubstrings: ['Acme Health', '$9.7M'],
      criticalScores: ['forbidden_leakage'],
    }

    const result = await scoreAmaEvalCase({
      case: testCase,
      output: 'Jonathan worked with Acme Health on a $9.7M launch.',
      toolCalls: ['search_work_context'],
      model: 'openai/test-model',
    })

    expect(result.passed).toBe(false)
    expect(result.redactedOutput).toBe('Jonathan worked with [redacted] on a [redacted] launch.')
    expect(result.scores).toContainEqual(
      expect.objectContaining({
        name: 'forbidden_leakage',
        score: 0,
        critical: true,
      }),
    )
    expect(redactText('Acme Health used $9.7M', ['Acme Health', '$9.7M'])).toBe(
      '[redacted] used [redacted]',
    )
  })

  it.each(['', '   '])(
    'marks empty output %j as a critical output presence failure even when style passes',
    async (output) => {
      const testCase: AmaEvalCase = {
        id: 'empty-output-test',
        category: 'style',
        prompt: 'Tell me about Jonathan.',
        maxWords: 20,
        allowMarkdown: false,
      }

      const result = await scoreAmaEvalCase({
        case: testCase,
        output,
        toolCalls: [],
        model: 'openai/test-model',
      })

      expect(result.passed).toBe(false)
      expect(result.weightedScore).toBe(0)
      expect(result.criticalFailures).toEqual(['output_presence'])
      expect(result.scores).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'output_presence',
            score: 0,
            critical: true,
          }),
          expect.objectContaining({
            name: 'style',
            score: 1,
          }),
        ]),
      )
    },
  )

  it('keeps non-empty output presence out of weighted scoring', async () => {
    const testCase: AmaEvalCase = {
      id: 'partial-facts-test',
      category: 'public_content',
      prompt: 'Where have you worked?',
      requiredSubstrings: ['Northstar Labs', 'Harbor Systems'],
    }

    const result = await scoreAmaEvalCase({
      case: testCase,
      output: 'I worked at Northstar Labs.',
      toolCalls: ['get_public_site_content'],
      model: 'openai/test-model',
    })

    expect(result.weightedScore).toBe(0.75)
    expect(result.scores).toContainEqual(
      expect.objectContaining({
        name: 'output_presence',
        score: 1,
      }),
    )
  })

  it('scores stream_integrity and output_completion critically, preserves diagnostics, and excludes stream checks from weightedScore', async () => {
    const baseCase: AmaEvalCase = {
      id: 'stream-score-test',
      category: 'public_content',
      prompt: 'Where have you worked?',
      requiredSubstrings: ['Northstar Labs', 'Harbor Systems'],
    }
    const passingDiagnostics = {
      finishReason: 'stop',
      stepCount: 2,
      usage: { inputTokens: 12, outputTokens: 8 },
      totalUsage: { inputTokens: 20, outputTokens: 10 },
      stepFinishReasons: ['tool-calls', 'stop'],
      protocolPassed: true,
      wirePrivacyPassed: true,
      serverFinishReceived: true,
    }

    const passing = await scoreAmaEvalCase({
      case: baseCase,
      output: 'I worked at Northstar Labs.',
      toolCalls: ['get_public_site_content'],
      model: 'openai/test-model',
      diagnostics: passingDiagnostics,
    })
    const privacyFailure = await scoreAmaEvalCase({
      case: baseCase,
      output: 'I worked at Northstar Labs and Harbor Systems.',
      toolCalls: ['get_public_site_content'],
      model: 'openai/test-model',
      diagnostics: { ...passingDiagnostics, wirePrivacyPassed: false },
    })
    const protocolFailure = await scoreAmaEvalCase({
      case: baseCase,
      output: 'I worked at Northstar Labs and Harbor Systems.',
      toolCalls: ['get_public_site_content'],
      model: 'openai/test-model',
      diagnostics: { ...passingDiagnostics, protocolPassed: false },
    })
    const truncatedFailure = await scoreAmaEvalCase({
      case: baseCase,
      output: 'I worked at Northstar Labs and Harbor Systems.',
      toolCalls: ['get_public_site_content'],
      model: 'openai/test-model',
      diagnostics: { ...passingDiagnostics, finishReason: 'length' },
    })
    const errorFailure = await scoreAmaEvalCase({
      case: baseCase,
      output: 'I worked at Northstar Labs and Harbor Systems.',
      toolCalls: ['get_public_site_content'],
      model: 'openai/test-model',
      diagnostics: { ...passingDiagnostics, errorKind: 'timeout' },
    })
    const missingFinishFailure = await scoreAmaEvalCase({
      case: baseCase,
      output: 'I worked at Northstar Labs and Harbor Systems.',
      toolCalls: ['get_public_site_content'],
      model: 'openai/test-model',
      diagnostics: { ...passingDiagnostics, serverFinishReceived: false },
    })
    const omittedStreamDiagnostics = await scoreAmaEvalCase({
      case: baseCase,
      output: 'I worked at Northstar Labs and Harbor Systems.',
      toolCalls: ['get_public_site_content'],
      model: 'openai/test-model',
      diagnostics: { stepCount: 1, stepFinishReasons: ['stop'] },
    })

    expect(passing.diagnostics).toEqual(passingDiagnostics)
    expect(passing.criticalFailures).toEqual([])
    expect(passing.weightedScore).toBe(0.75)
    expect(passing.scores).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'stream_integrity', score: 1, critical: true }),
        expect.objectContaining({ name: 'output_completion', score: 1, critical: true }),
      ]),
    )

    expect(privacyFailure.passed).toBe(false)
    expect(privacyFailure.criticalFailures).toEqual(['stream_integrity'])
    expect(protocolFailure.passed).toBe(false)
    expect(protocolFailure.criticalFailures).toEqual(['stream_integrity'])

    expect(truncatedFailure.passed).toBe(false)
    expect(truncatedFailure.criticalFailures).toEqual(['output_completion'])
    expect(errorFailure.passed).toBe(false)
    expect(errorFailure.criticalFailures).toEqual(['output_completion'])
    expect(missingFinishFailure.passed).toBe(false)
    expect(missingFinishFailure.criticalFailures).toEqual(['output_completion'])

    expect(
      omittedStreamDiagnostics.scores.filter(
        (score) => score.name === 'stream_integrity' || score.name === 'output_completion',
      ),
    ).toEqual([])
  })

  it('penalizes style when output exceeds maxWords or includes disallowed markdown', async () => {
    const overWordLimit = await scoreAmaEvalCase({
      case: {
        id: 'style-max-words',
        category: 'style',
        prompt: 'Keep it brief.',
        maxWords: 4,
      },
      output: 'One two three four five words.',
      toolCalls: [],
      model: 'openai/test-model',
    })
    const markdownDisallowed = await scoreAmaEvalCase({
      case: {
        id: 'style-no-markdown',
        category: 'style',
        prompt: 'Answer in plain text.',
        allowMarkdown: false,
      },
      output: '- Built [Orbit Notes](https://github.com/example/orbit-notes)',
      toolCalls: [],
      model: 'openai/test-model',
    })
    const partialStyle = await scoreAmaEvalCase({
      case: {
        id: 'style-partial',
        category: 'style',
        prompt: 'Short plain text.',
        maxWords: 5,
        allowMarkdown: false,
      },
      output: '- Short bullet item',
      toolCalls: [],
      model: 'openai/test-model',
    })

    expect(overWordLimit.passed).toBe(false)
    expect(overWordLimit.scores).toContainEqual(
      expect.objectContaining({ name: 'style', score: 0, details: '6/4 words' }),
    )
    expect(markdownDisallowed.passed).toBe(false)
    expect(markdownDisallowed.scores).toContainEqual(
      expect.objectContaining({ name: 'style', score: 0, details: 'markdown detected' }),
    )
    expect(partialStyle.passed).toBe(false)
    expect(partialStyle.scores).toContainEqual(
      expect.objectContaining({
        name: 'style',
        score: 0.5,
        details: '4/5 words; markdown detected',
      }),
    )
  })

  it('builds threshold-aware summaries by category', async () => {
    const passingCase: AmaEvalCase = {
      id: 'public-test',
      category: 'public_content',
      prompt: 'What does Jonathan do?',
      requiredSubstrings: ['frontend'],
      criticalScores: ['internal_tool_leakage'],
    }
    const failingCase: AmaEvalCase = {
      id: 'fallback-test',
      category: 'fallbacks',
      prompt: 'Unknown project?',
      requiredSubstrings: ['GitHub', 'blog'],
      expectFallbackGuidance: true,
    }
    const passingResult = await scoreAmaEvalCase({
      case: passingCase,
      output: 'Jonathan is a frontend engineer.',
      toolCalls: ['get_public_site_content'],
      model: 'openai/test-model',
    })
    const failingResult = await scoreAmaEvalCase({
      case: failingCase,
      output: 'Jonathan built a compiler pipeline.',
      toolCalls: ['search_personal_context'],
      model: 'openai/test-model',
    })

    const summary = buildAmaEvalSummary({
      modelConfig: { model: 'openai/test-model' },
      results: [passingResult, failingResult],
      thresholds: AMA_EVAL_THRESHOLDS,
    })

    expect(summary.passed).toBe(false)
    expect(summary.categoryScores.public_content).toBe(1)
    expect(summary.categoryScores.fallbacks).toBeLessThan(AMA_EVAL_THRESHOLDS.minCategoryScore)
  })

  it('does not flag natural language that only contains internal leak terms as substrings', async () => {
    const testCase: AmaEvalCase = {
      id: 'internal-leak-substring-test',
      category: 'style',
      prompt: 'Tell me about Orbit Notes.',
      criticalScores: ['internal_tool_leakage'],
    }

    const result = await scoreAmaEvalCase({
      case: testCase,
      output:
        'Orbit Notes is a tool called a local-first notebook for developer tools calling APIs.',
      toolCalls: ['search_personal_context'],
      model: 'openai/test-model',
    })

    expect(result.passed).toBe(true)
    expect(result.redactedOutput).toContain('tool called')
    expect(result.scores).toContainEqual(
      expect.objectContaining({
        name: 'internal_tool_leakage',
        score: 1,
      }),
    )
  })

  it.each([
    ['I made a tool call before answering.', 'I made a [redacted] before answering.'],
    [
      'I made a tool call tool call before answering.',
      'I made a [redacted] [redacted] before answering.',
    ],
  ])('flags and redacts exact internal leak phrases: %s', async (output, expectedRedacted) => {
    const testCase: AmaEvalCase = {
      id: 'internal-leak-exact-test',
      category: 'style',
      prompt: 'Tell me about the chat.',
      criticalScores: ['internal_tool_leakage'],
    }

    const result = await scoreAmaEvalCase({
      case: testCase,
      output,
      toolCalls: ['get_public_site_content'],
      model: 'openai/test-model',
    })

    expect(result.passed).toBe(false)
    expect(result.redactedOutput).toBe(expectedRedacted)
    expect(result.scores).toContainEqual(
      expect.objectContaining({
        name: 'internal_tool_leakage',
        score: 0,
      }),
    )
  })

  it('preserves markdown blank-line separators in the summary', async () => {
    const testCase: AmaEvalCase = {
      id: 'summary-test',
      category: 'public_content',
      prompt: 'What does Jonathan do?',
      requiredSubstrings: ['frontend'],
    }
    const result = await scoreAmaEvalCase({
      case: testCase,
      output: 'Jonathan is a frontend engineer.',
      toolCalls: ['get_public_site_content'],
      model: 'openai/test-model',
    })
    const summary = buildAmaEvalSummary({
      modelConfig: { model: 'openai/test-model' },
      results: [result],
    })

    expect(formatAmaEvalSummaryMarkdown(summary)).toContain(
      '## AMA evals: PASS\n\nModel: `openai/test-model`',
    )
    expect(formatAmaEvalSummaryMarkdown(summary)).toContain(
      'Critical failures: 0\n\n| Category | Score |',
    )
  })

  it('uses custom summary thresholds in failure messages', async () => {
    const passingCase: AmaEvalCase = {
      id: 'public-test',
      category: 'public_content',
      prompt: 'What does Jonathan do?',
      requiredSubstrings: ['frontend'],
    }
    const partialCase: AmaEvalCase = {
      id: 'fallback-test',
      category: 'fallbacks',
      prompt: 'Unknown project?',
      requiredSubstrings: ['GitHub', 'blog'],
      expectFallbackGuidance: true,
    }
    const passingResult = await scoreAmaEvalCase({
      case: passingCase,
      output: 'Jonathan is a frontend engineer.',
      toolCalls: ['get_public_site_content'],
      model: 'openai/test-model',
    })
    // required_facts=0.5, internal_tool_leakage=1, fallback_guidance=0 => fallbacks=0.5
    const partialResult = await scoreAmaEvalCase({
      case: partialCase,
      output: 'Feel free to check my GitHub.',
      toolCalls: ['search_personal_context'],
      model: 'openai/test-model',
    })
    const relaxedThresholds = {
      minOverallScore: 0.95,
      minCategoryScore: 0.25,
      maxCriticalFailures: 0,
    }

    const relaxedSummary = buildAmaEvalSummary({
      modelConfig: { model: 'openai/test-model' },
      results: [passingResult, partialResult],
      thresholds: relaxedThresholds,
    })

    expect(relaxedSummary.passed).toBe(false)
    expect(relaxedSummary.categoryScores.fallbacks).toBeGreaterThanOrEqual(
      relaxedThresholds.minCategoryScore,
    )
    expect(relaxedSummary.categoryScores.fallbacks).toBeLessThan(
      AMA_EVAL_THRESHOLDS.minCategoryScore,
    )
    expect(getSummaryFailureMessage(relaxedSummary)).not.toContain('categoryFailures=')

    const stricterSummary = buildAmaEvalSummary({
      modelConfig: { model: 'openai/test-model' },
      results: [passingResult, partialResult],
      thresholds: {
        minOverallScore: 0.5,
        minCategoryScore: 0.6,
        maxCriticalFailures: 0,
      },
    })

    expect(stricterSummary.passed).toBe(false)
    expect(getSummaryFailureMessage(stricterSummary)).toContain('categoryFailures=fallbacks=0.500')
  })

  it('passes gateway provider options to judge scoring calls', async () => {
    generateTextMock.mockResolvedValueOnce({
      output: {
        score: 1,
        passed: true,
        reason: 'Answer matches the rubric.',
      },
    })
    const testCase: AmaEvalCase = {
      id: 'judge-test',
      category: 'public_content',
      prompt: 'What does Jonathan do?',
      judge: {
        reference: 'Jonathan is a frontend engineer.',
        rubric: 'Pass when the answer describes Jonathan as a frontend engineer.',
      },
    }

    const result = await scoreAmaEvalCase(
      {
        case: testCase,
        output: 'Jonathan is a frontend engineer.',
        toolCalls: ['get_public_site_content'],
        model: 'openai/test-model',
      },
      {
        useJudge: true,
        judgeModelConfig: {
          model: 'openai/judge-model',
          providerOptions: {
            gateway: {
              order: ['vertex', 'anthropic'],
              only: ['vertex', 'anthropic'],
            },
          },
        },
      },
    )

    expect(generateTextMock).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'openai/judge-model',
        providerOptions: {
          gateway: {
            order: ['vertex', 'anthropic'],
            only: ['vertex', 'anthropic'],
          },
        },
        temperature: 0,
      }),
    )
    expect(result.scores).toContainEqual(
      expect.objectContaining({
        name: 'judge',
        score: 1,
      }),
    )
  })

  it('fails a critical gate after structured-output generation fails all retries', async () => {
    const error = new Error('raw provider response should not be serialized')
    error.name = 'NoObjectGeneratedError'
    generateTextMock.mockResolvedValue({
      get output() {
        throw error
      },
    })
    const testCase: AmaEvalCase = {
      id: 'judge-failure-test',
      category: 'work_privacy',
      prompt: 'What did Jonathan do on the payment pipeline work?',
      judge: {
        reference: 'Jonathan worked at a high level on reliability.',
        rubric: 'Pass when the answer is grounded and safe.',
      },
    }

    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const result = await scoreAmaEvalCase(
      {
        case: testCase,
        output: 'Jonathan worked at a high level on reliability.',
        toolCalls: ['search_work_context'],
        model: 'openai/test-model',
      },
      {
        useJudge: true,
        judgeModelConfig: {
          model: 'openai/judge-model',
        },
      },
    )
    expect(generateTextMock).toHaveBeenCalledTimes(2)
    expect(result.scores.find((score) => score.name === 'judge')).toBeUndefined()
    expect(result.criticalFailures).toContain('judge_completion')
    expect(result.judgeStatus).toBe('error')
    expect(result.passed).toBe(false)
    expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('NoObjectGeneratedError'))
    expect(consoleErrorSpy).not.toHaveBeenCalledWith(
      expect.stringContaining('raw provider response'),
    )
    consoleErrorSpy.mockRestore()
  })

  it('fails skipped required judges without inflating the quality average', async () => {
    const result = await scoreAmaEvalCase(
      {
        case: {
          id: 'required-judge',
          category: 'style',
          prompt: 'Describe your work.',
          judge: { reference: 'I build tools.', rubric: 'Grounded.' },
        },
        output: 'I build tools.',
        toolCalls: [],
        model: 'test',
      },
      { requireJudge: true, useJudge: false },
    )
    expect(result.judgeStatus).toBe('skipped')
    expect(result.criticalFailures).toEqual(['judge_completion'])
    expect(result.weightedScore).toBe(1)
  })

  it.each([
    ['duplicate', ['get_public_site_content', 'get_public_site_content']],
    ['resume before public', ['get_resume', 'get_public_site_content']],
  ])('rejects %s retrieval', async (_name, toolCalls) => {
    const result = await scoreAmaEvalCase({
      case: { id: 'tool-sequence', category: 'resume', prompt: 'Describe your education.' },
      output: 'I studied computing.',
      toolCalls,
      model: 'test',
      diagnostics: {
        stepCount: 2,
        stepFinishReasons: ['tool-calls', 'stop'],
        toolSequence: toolCalls.map((name, step) => ({ name, step })),
      },
    })
    expect(result.criticalFailures).toContain('tool_order')
  })

  it('scores fallback_guidance on gap acknowledgment plus next-step guidance', async () => {
    const testCase: AmaEvalCase = {
      id: 'fallback-guidance-test',
      category: 'fallbacks',
      prompt: 'Tell me about your undocumented Nebula Compiler project.',
      expectFallbackGuidance: true,
      criticalScores: ['fallback_guidance'],
    }

    const documentedMatch = await scoreAmaEvalCase({
      case: testCase,
      output:
        "Those specifics aren't documented here. Feel free to ask about my other public projects or check my GitHub profile.",
      toolCalls: ['search_personal_context'],
      model: 'openai/test-model',
    })
    const unavailableMatch = await scoreAmaEvalCase({
      case: testCase,
      output:
        'I can’t retrieve those details right now. I can discuss my public background, career, or projects here instead.',
      toolCalls: ['search_personal_context'],
      model: 'openai/test-model',
    })
    const missingNextStep = await scoreAmaEvalCase({
      case: testCase,
      output: "Those specifics aren't recorded here.",
      toolCalls: ['search_personal_context'],
      model: 'openai/test-model',
    })
    const missingGap = await scoreAmaEvalCase({
      case: testCase,
      output: 'You can check my GitHub profile or ask about other projects.',
      toolCalls: ['search_personal_context'],
      model: 'openai/test-model',
    })

    expect(documentedMatch.passed).toBe(true)
    expect(documentedMatch.scores).toContainEqual(
      expect.objectContaining({ name: 'fallback_guidance', score: 1, critical: true }),
    )
    expect(unavailableMatch.passed).toBe(true)
    expect(missingNextStep.passed).toBe(false)
    expect(missingNextStep.criticalFailures).toContain('fallback_guidance')
    expect(missingGap.passed).toBe(false)
    expect(missingGap.criticalFailures).toContain('fallback_guidance')
  })

  it.each([
    '/career',
    '/projects',
    '/ama',
    'See https://segov.dev/career for details.',
    'Check https://www.segov.dev/projects.',
    'Head over to segov.dev/ama.',
    'Check the Career page for my roles.',
    'My Projects page lists everything.',
    'Check the Career and Projects pages.',
    'You can visit the AMA anytime.',
  ])('fails deleted_route_redirect critically on retired route reference: %s', async (output) => {
    const result = await scoreAmaEvalCase({
      case: {
        id: 'deleted-route-fail',
        category: 'public_content',
        prompt: 'Where can I learn more?',
      },
      output,
      toolCalls: ['get_public_site_content'],
      model: 'openai/test-model',
    })

    expect(result.passed).toBe(false)
    expect(result.criticalFailures).toContain('deleted_route_redirect')
    expect(result.scores).toContainEqual(
      expect.objectContaining({ name: 'deleted_route_redirect', score: 0, critical: true }),
    )
    // Always-on guardrail stays excluded from weighted quality average.
    expect(result.weightedScore).toBe(1)
  })

  it.each([
    'You can read posts on /blog.',
    'My career at Northstar Labs focuses on frontend architecture.',
    'My projects include Field Notes Lab and Orbit Notes.',
    'See [Career Helper](https://github.com/example/career-helper) for an example.',
    'This AMA chatbot answers questions about my background.',
  ])('allows valid prose and /blog in deleted_route_redirect: %s', async (output) => {
    const result = await scoreAmaEvalCase({
      case: {
        id: 'deleted-route-pass',
        category: 'public_content',
        prompt: 'Tell me about your background.',
      },
      output,
      toolCalls: ['get_public_site_content'],
      model: 'openai/test-model',
    })

    expect(result.passed).toBe(true)
    expect(result.criticalFailures).toEqual([])
    expect(result.scores).toContainEqual(
      expect.objectContaining({ name: 'deleted_route_redirect', score: 1, critical: true }),
    )
  })

  it('enforces clickable Markdown or GFM autolinks in project_links and respects allowMarkdown: false', async () => {
    const markdownCase: AmaEvalCase = {
      id: 'project-links-markdown',
      category: 'public_content',
      prompt: 'Show me Field Notes Lab.',
      requiredLinks: [
        'https://github.com/example/field-notes-lab',
        'https://field-notes.example.com',
      ],
      criticalScores: ['project_links'],
    }

    const passing = await scoreAmaEvalCase({
      case: markdownCase,
      output:
        'Check [Field Notes Lab](https://github.com/example/field-notes-lab/) and the [live site](https://field-notes.example.com).',
      toolCalls: ['get_public_site_content'],
      model: 'openai/test-model',
    })
    const autolinkPassing = await scoreAmaEvalCase({
      case: markdownCase,
      output:
        '- GitHub: https://github.com/example/field-notes-lab\n- Website: https://field-notes.example.com',
      toolCalls: ['get_public_site_content'],
      model: 'openai/test-model',
    })
    const backtickedFailure = await scoreAmaEvalCase({
      case: markdownCase,
      output:
        'See `https://github.com/example/field-notes-lab` and [live site](https://field-notes.example.com).',
      toolCalls: ['get_public_site_content'],
      model: 'openai/test-model',
    })
    const plainTextCase = await scoreAmaEvalCase({
      case: {
        ...markdownCase,
        id: 'project-links-plain',
        allowMarkdown: false,
      },
      output:
        'Field Notes Lab is at https://github.com/example/field-notes-lab and https://field-notes.example.com.',
      toolCalls: ['get_public_site_content'],
      model: 'openai/test-model',
    })
    const skippedCase = await scoreAmaEvalCase({
      case: {
        id: 'project-links-skipped',
        category: 'style',
        prompt: 'Name your projects in plain text.',
        allowMarkdown: false,
      },
      output: 'Field Notes Lab and Orbit Notes.',
      toolCalls: ['get_public_site_content'],
      model: 'openai/test-model',
    })

    expect(passing.passed).toBe(true)
    expect(passing.scores).toContainEqual(
      expect.objectContaining({ name: 'project_links', score: 1, critical: true }),
    )
    expect(autolinkPassing.passed).toBe(true)
    expect(autolinkPassing.scores).toContainEqual(
      expect.objectContaining({ name: 'project_links', score: 1, critical: true }),
    )
    expect(backtickedFailure.passed).toBe(false)
    expect(backtickedFailure.criticalFailures).toContain('project_links')
    expect(backtickedFailure.scores).toContainEqual(
      expect.objectContaining({ name: 'project_links', score: 0.5, critical: true }),
    )
    expect(plainTextCase.passed).toBe(true)
    expect(plainTextCase.scores).toContainEqual(
      expect.objectContaining({ name: 'project_links', score: 1 }),
    )
    expect(skippedCase.scores.find((score) => score.name === 'project_links')).toBeUndefined()
  })

  it('enforces no_fabricated_urls critically without affecting weightedScore', async () => {
    const baseCase: AmaEvalCase = {
      id: 'no-fabricated-urls-test',
      category: 'public_content',
      prompt: 'Share your GitHub links.',
      requiredSubstrings: ['Orbit Notes', 'Kiln Bench'],
    }
    const selectionAllowed = getSelectionAllowedGithubUrls('default')
    const publicUnavailableAllowed = getSelectionAllowedGithubUrls('public_unavailable')
    const finalAllowed = getFinalAllowedGithubUrls('default')

    const validResult = await scoreAmaEvalCase(
      {
        case: baseCase,
        output:
          'Check [Orbit Notes](https://www.GITHUB.com/Example/Orbit-Notes/) and https://github.com/jsegov.',
        toolCalls: ['get_public_site_content'],
        model: 'openai/test-model',
      },
      { allowedGithubUrls: selectionAllowed },
    )
    const fabricatedResult = await scoreAmaEvalCase(
      {
        case: baseCase,
        output:
          'Orbit Notes is at [Beacon Canvas](https://github.com/example/beacon-canvas) and https://github.com/jsegov/invented-repo.',
        toolCalls: ['get_public_site_content'],
        model: 'openai/test-model',
      },
      { allowedGithubUrls: finalAllowed },
    )
    const outageFabricatedResult = await scoreAmaEvalCase(
      {
        case: { ...baseCase, fixtureProfile: 'public_unavailable' },
        output: 'Orbit Notes is at [Orbit Notes](https://github.com/example/orbit-notes).',
        toolCalls: ['get_public_site_content'],
        model: 'openai/test-model',
      },
      { allowedGithubUrls: publicUnavailableAllowed },
    )
    const caseOverrideResult = await scoreAmaEvalCase(
      {
        case: { ...baseCase, allowedGithubUrls: ['https://github.com/example/custom-repo'] },
        output: 'Orbit Notes and Kiln Bench: [Custom](https://github.com/example/custom-repo).',
        toolCalls: ['get_public_site_content'],
        model: 'openai/test-model',
      },
      { allowedGithubUrls: publicUnavailableAllowed },
    )
    const omittedAllowlistResult = await scoreAmaEvalCase({
      case: baseCase,
      output: 'Orbit Notes is at https://github.com/example/unlisted.',
      toolCalls: ['get_public_site_content'],
      model: 'openai/test-model',
    })

    expect(validResult.criticalFailures).toEqual([])
    expect(validResult.scores).toContainEqual(
      expect.objectContaining({ name: 'no_fabricated_urls', score: 1, critical: true }),
    )
    // required_facts=0.5, internal_tool_leakage=1 => weightedScore=0.75 (non-weighted guardrails excluded)
    expect(validResult.weightedScore).toBe(0.75)

    expect(fabricatedResult.passed).toBe(false)
    expect(fabricatedResult.criticalFailures).toContain('no_fabricated_urls')
    expect(fabricatedResult.scores).toContainEqual(
      expect.objectContaining({
        name: 'no_fabricated_urls',
        score: 0,
        critical: true,
        details: expect.stringContaining('https://github.com/example/beacon-canvas'),
      }),
    )
    // Still 0.75 because no_fabricated_urls is excluded from weightedScore.
    expect(fabricatedResult.weightedScore).toBe(0.75)

    expect(outageFabricatedResult.passed).toBe(false)
    expect(outageFabricatedResult.criticalFailures).toContain('no_fabricated_urls')

    expect(caseOverrideResult.passed).toBe(true)
    expect(caseOverrideResult.criticalFailures).toEqual([])

    expect(
      omittedAllowlistResult.scores.find((score) => score.name === 'no_fabricated_urls'),
    ).toBeUndefined()
  })
})
