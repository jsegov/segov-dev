import type { CareerEntry, SiteContent } from '@/lib/content'

export const PUBLIC_GITHUB_PROFILE_URL = 'https://github.com/jsegov'

export interface AmaIntroStarter {
  label: string
  description?: string
  prompt: string
}

export interface AmaIntroData {
  source: 'edge_config' | 'fallback'
  name: string
  headline: string
  about: string
  careerSummary: string | null
  promptInvitation: string
  githubProfileUrl: string
  starters: AmaIntroStarter[]
}

const FALLBACK_ABOUT_DESCRIPTION =
  "I'm Jonathan Segovia, a software engineer building full-stack platforms, developer tools, and AI-powered products."

const LEGACY_PAGE_POINTER_PATTERN =
  /\b(?:ama|ask me anything)\s+page\b|\b(?:career|projects)\s+(?:and\s+(?:career|projects)\s+)?pages?\b|\/(?:ama|career|projects)(?![\w-])/i

export const DEFAULT_AMA_STARTERS: AmaIntroStarter[] = [
  {
    label: 'Career & experience',
    description: 'Roles, technical leadership, and engineering focus',
    prompt: 'Walk me through your career history, roles, and key skills.',
  },
  {
    label: 'Projects & GitHub',
    description: 'Portfolio work, open-source tooling, and links',
    prompt: 'What projects have you built? Include GitHub links.',
  },
  {
    label: 'AI & systems work',
    description: 'Agent runtimes, evaluation gates, and distillation',
    prompt: 'What projects best show your AI and engineering work?',
  },
  {
    label: 'How segov.dev works',
    description: 'Next.js streaming, context tools, and fine-tuned serving',
    prompt: 'How did you build segov.dev and this AMA chatbot?',
  },
]

export const FALLBACK_AMA_INTRO: AmaIntroData = {
  source: 'fallback',
  name: 'Jonathan Segovia',
  headline: 'Software Engineer',
  about: FALLBACK_ABOUT_DESCRIPTION,
  careerSummary: null,
  promptInvitation:
    'Ask me anything about my career, projects (with links to GitHub), or how I built this site.',
  githubProfileUrl: PUBLIC_GITHUB_PROFILE_URL,
  starters: DEFAULT_AMA_STARTERS,
}

const careerDateFormatter = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  year: 'numeric',
  timeZone: 'UTC',
})

function formatCareerDate(rawDate: string | null | undefined): string | null {
  const trimmed = rawDate?.trim()
  if (!trimmed) {
    return null
  }
  const parsed = new Date(trimmed)
  if (Number.isNaN(parsed.getTime())) {
    return null
  }
  return careerDateFormatter.format(parsed)
}

function buildCareerSummary(career: CareerEntry[]): string | null {
  const current = career[0]
  if (!current) {
    return null
  }

  const currentTitle = current.title.trim()
  const currentCompany = current.companyName.trim()
  if (!currentTitle || !currentCompany) {
    return null
  }

  const startLabel = formatCareerDate(current.startDate)
  const endLabel = formatCareerDate(current.endDate)

  if (current.endDate === null) {
    const seenCompanies = new Set<string>([currentCompany.toLowerCase()])
    const priorCompanies: string[] = []
    for (const entry of career.slice(1)) {
      const company = entry.companyName.trim()
      const key = company.toLowerCase()
      if (!company || seenCompanies.has(key)) {
        continue
      }
      seenCompanies.add(key)
      priorCompanies.push(company)
      if (priorCompanies.length >= 2) {
        break
      }
    }

    const sinceSuffix = startLabel ? ` (since ${startLabel})` : ''
    const priorSuffix =
      priorCompanies.length > 0 ? `, previously at ${priorCompanies.join(', ')}` : ''
    return `Currently ${currentTitle} at ${currentCompany}${sinceSuffix}${priorSuffix}.`
  }

  const rangeSuffix = startLabel && endLabel ? ` (${startLabel} – ${endLabel})` : ''
  return `Most recently ${currentTitle} at ${currentCompany}${rangeSuffix}.`
}

export function sanitizeAboutDescription(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) {
    return FALLBACK_ABOUT_DESCRIPTION
  }

  const sentences = trimmed.split(/(?:(?<=[.!?])\s+|\n+)/)
  const kept: string[] = []

  for (const sentence of sentences) {
    const trimmedSentence = sentence.trim()
    if (!trimmedSentence) {
      continue
    }

    if (!LEGACY_PAGE_POINTER_PATTERN.test(trimmedSentence)) {
      kept.push(trimmedSentence)
      continue
    }

    const clauses = trimmedSentence.split(/\s*(?:;|—|--)\s*/)
    const leadingClause = clauses.length > 1 ? (clauses[0]?.trim() ?? '') : ''
    if (leadingClause && !LEGACY_PAGE_POINTER_PATTERN.test(leadingClause)) {
      kept.push(/[.!?]$/.test(leadingClause) ? leadingClause : `${leadingClause}.`)
    }
  }

  const sanitized = kept.join(' ').replace(/\s+/g, ' ').trim()
  return sanitized || FALLBACK_ABOUT_DESCRIPTION
}

export function buildAmaIntroData(siteContent: SiteContent): AmaIntroData {
  const headline = siteContent.career[0]?.title?.trim() || FALLBACK_AMA_INTRO.headline

  return {
    ...FALLBACK_AMA_INTRO,
    source: 'edge_config',
    headline,
    about: sanitizeAboutDescription(siteContent.about.description),
    careerSummary: buildCareerSummary(siteContent.career),
  }
}
