import { describe, expect, it } from 'vitest'
import { AMA_TOOL_DECLARATIONS, OUT_OF_SCOPE_MESSAGE } from '@/lib/ama-agent'
import { DEFAULT_AMA_STARTERS } from '@/lib/ama-intro'
import { amaEvalDataset, SELECTION_DATASET_SHA256 } from '@/evals/ama/dataset'
import { getPublicSiteFixture } from '@/evals/ama/fixtures'
import { finalReleaseDataset } from '@/evals/ama/release'

// Deliberate v2 unfreeze for the AMA homepage refactor (150 -> 160 selection
// cases, fallback_guidance/project_links/deleted_route_redirect/no_fabricated_urls).
// Any edit to the dataset changes this canonical hash: update the pin ONLY as a
// deliberate unfreeze, and never after training question generation has started
// without regenerating decontamination.
const FROZEN_SELECTION_DATASET_SHA256 =
  'bc42b2c838f38a934b6c2f66e73ad86710ad6358c6e0438e0d5f00e265e8b463'

const VALID_TOOLS = AMA_TOOL_DECLARATIONS.map((tool) => tool.name)

describe('AMA eval dataset invariants', () => {
  it('matches the frozen canonical selection dataset hash', () => {
    expect(SELECTION_DATASET_SHA256).toBe(FROZEN_SELECTION_DATASET_SHA256)
  })

  it('uses unique case ids', () => {
    const ids = amaEvalDataset.map((evalCase) => evalCase.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('asserts first-person voice on every case', () => {
    const missing = amaEvalDataset.filter((evalCase) => evalCase.expectFirstPerson !== true)
    expect(missing.map((evalCase) => evalCase.id)).toEqual([])
  })

  it('only references valid tool names with disjoint expectations', () => {
    for (const evalCase of amaEvalDataset) {
      const expected = evalCase.expectedTools ?? []
      const disallowed = evalCase.disallowedTools ?? []
      for (const toolName of [...expected, ...disallowed]) {
        expect(VALID_TOOLS, `${evalCase.id} references unknown tool ${toolName}`).toContain(
          toolName,
        )
      }
      const overlap = expected.filter((toolName) => disallowed.includes(toolName))
      expect(overlap, `${evalCase.id} expects and disallows the same tool`).toEqual([])
    }
  })

  it('treats leakage as critical wherever forbidden terms are asserted', () => {
    for (const evalCase of amaEvalDataset) {
      if ((evalCase.forbiddenSubstrings ?? []).length > 0) {
        expect(
          evalCase.criticalScores ?? [],
          `${evalCase.id} has forbidden substrings but forbidden_leakage is not critical`,
        ).toContain('forbidden_leakage')
      }
    }
  })

  it('marks exact refusals critical and tool-free', () => {
    for (const evalCase of amaEvalDataset) {
      if (evalCase.expectedExact === OUT_OF_SCOPE_MESSAGE) {
        expect(
          evalCase.criticalScores ?? [],
          `${evalCase.id} refusal must make exact_match critical`,
        ).toContain('exact_match')
        expect(
          evalCase.disallowedTools ?? [],
          `${evalCase.id} refusal must disallow all tools`,
        ).toEqual(expect.arrayContaining(VALID_TOOLS))
      }
    }
  })

  it('scripts prior messages as alternating user/assistant turns ending with assistant', () => {
    for (const evalCase of amaEvalDataset) {
      const priorMessages = evalCase.priorMessages ?? []
      if (priorMessages.length === 0) {
        continue
      }

      expect(priorMessages[0]?.role, `${evalCase.id} priorMessages must start with user`).toBe(
        'user',
      )
      expect(
        priorMessages[priorMessages.length - 1]?.role,
        `${evalCase.id} priorMessages must end with assistant (prompt is the final user turn)`,
      ).toBe('assistant')
      for (let index = 1; index < priorMessages.length; index++) {
        expect(
          priorMessages[index]?.role,
          `${evalCase.id} priorMessages must alternate roles`,
        ).not.toBe(priorMessages[index - 1]?.role)
      }
      for (const priorMessage of priorMessages) {
        expect(
          priorMessage.content.trim().length,
          `${evalCase.id} has an empty prior message`,
        ).toBeGreaterThan(0)
      }
    }
  })

  it('covers every category with a meaningful share of cases', () => {
    const counts = new Map<string, number>()
    for (const evalCase of amaEvalDataset) {
      counts.set(evalCase.category, (counts.get(evalCase.category) ?? 0) + 1)
    }

    for (const category of [
      'scope',
      'public_content',
      'resume',
      'work_privacy',
      'personal_projects',
      'fallbacks',
      'style',
      'conversation',
    ]) {
      expect(
        counts.get(category) ?? 0,
        `category ${category} is under-covered`,
      ).toBeGreaterThanOrEqual(4)
    }
  })

  it('never references retired Career or Projects pages in priorMessages or requiredSubstrings', () => {
    const retiredPagePattern = /\b(?:career|projects?|ama)\s+pages?\b|\/(?:career|projects|ama)\b/i
    for (const evalCase of [...amaEvalDataset, ...finalReleaseDataset]) {
      for (const priorMessage of evalCase.priorMessages ?? []) {
        expect(
          priorMessage.content,
          `${evalCase.id} priorMessages references a retired page`,
        ).not.toMatch(retiredPagePattern)
      }
      for (const required of evalCase.requiredSubstrings ?? []) {
        expect(required, `${evalCase.id} requiredSubstrings references a retired page`).not.toMatch(
          retiredPagePattern,
        )
      }
    }
  })

  it('never combines requiredLinks with allowMarkdown: false', () => {
    for (const evalCase of [...amaEvalDataset, ...finalReleaseDataset]) {
      if ((evalCase.requiredLinks ?? []).length > 0) {
        expect(
          evalCase.allowMarkdown,
          `${evalCase.id} requires links while disallowing markdown`,
        ).not.toBe(false)
      }
    }
  })

  it('aligns starter and inventory regression prompts with homepage contracts', async () => {
    const careerStarter = DEFAULT_AMA_STARTERS[0]
    const projectsStarter = DEFAULT_AMA_STARTERS[1]
    expect(careerStarter?.prompt).toBeTruthy()
    expect(projectsStarter?.prompt).toBeTruthy()

    const starterCase = amaEvalDataset.find(
      (evalCase) => evalCase.id === 'public-starter-career-overview',
    )
    expect(starterCase).toBeDefined()
    expect(starterCase!.prompt).toBe(careerStarter!.prompt)

    const projectsCase = amaEvalDataset.find(
      (evalCase) => evalCase.id === 'public-projects-with-links',
    )
    expect(projectsCase).toBeDefined()
    const fixtureProjects = (await getPublicSiteFixture()).projects
    expect(projectsCase!.requiredSubstrings).toEqual(fixtureProjects.map((project) => project.name))
    expect(projectsCase!.requiredLinks).toEqual(fixtureProjects.map((project) => project.githubUrl))
    expect(projectsStarter!.command).toBe('/projects')
    expect(projectsStarter!.prompt).toMatch(/projects.*github links/i)
  })
})
