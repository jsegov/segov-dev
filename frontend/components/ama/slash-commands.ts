import { DEFAULT_AMA_STARTERS } from '@/lib/ama-intro'

export type SlashCommandName = 'career' | 'projects' | 'help' | 'clear' | 'retry' | 'stop'

export interface SlashCommandDefinition {
  name: SlashCommandName
  command: `/${SlashCommandName}`
  aliases: readonly string[]
  description: string
  prompt?: string
}

const CAREER_PROMPT =
  DEFAULT_AMA_STARTERS.find((starter) => starter.command === '/career')?.prompt ??
  'Walk me through your career history, roles, and key skills.'

const PROJECTS_PROMPT =
  DEFAULT_AMA_STARTERS.find((starter) => starter.command === '/projects')?.prompt ??
  'What projects have you built? Include GitHub links.'

export const SLASH_COMMANDS: readonly SlashCommandDefinition[] = [
  {
    name: 'career',
    command: '/career',
    aliases: [],
    description: 'Walk through my career history, roles, and key skills',
    prompt: CAREER_PROMPT,
  },
  {
    name: 'projects',
    command: '/projects',
    aliases: [],
    description: 'Browse my projects with GitHub links',
    prompt: PROJECTS_PROMPT,
  },
  {
    name: 'help',
    command: '/help',
    aliases: [],
    description: 'Show available slash commands',
  },
  {
    name: 'clear',
    command: '/clear',
    aliases: ['reset'],
    description: 'Start a fresh local session',
  },
  {
    name: 'retry',
    command: '/retry',
    aliases: ['again'],
    description: 'Regenerate the last response',
  },
  {
    name: 'stop',
    command: '/stop',
    aliases: [],
    description: 'Stop an active response',
  },
] as const

export const SLASH_HELP_MESSAGE = [
  'Commands:',
  '/career - walk through my career experience, roles, and key skills',
  '/projects - browse my projects with GitHub links',
  '/help - show this help',
  '/clear or /reset - clear this local session',
  '/retry or /again - regenerate the last response',
  '/stop - stop an active response (or press Esc)',
].join('\n')

const COMMAND_LOOKUP: Readonly<Record<string, SlashCommandName>> = {
  '/career': 'career',
  '/projects': 'projects',
  '/help': 'help',
  '/clear': 'clear',
  '/reset': 'clear',
  '/retry': 'retry',
  '/again': 'retry',
  '/stop': 'stop',
}

const PROMPT_COMMAND_LOOKUP: Readonly<Partial<Record<SlashCommandName, string>>> = {
  career: CAREER_PROMPT,
  projects: PROJECTS_PROMPT,
}

/**
 * Returns the expanded chat prompt for prompt-dispatching slash commands
 * (`/career`, `/projects`), or `null` for local session commands.
 */
export function getSlashCommandPrompt(command: SlashCommandName): string | null {
  return PROMPT_COMMAND_LOOKUP[command] ?? null
}

/**
 * Parses strictly slash-prefixed commands. Bare English words (e.g.
 * "career", "projects", "help", "clear", "retry", "stop") return `null`
 * so they submit normally.
 */
export function parseSlashCommand(raw: string): SlashCommandName | null {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('/')) {
    return null
  }

  return COMMAND_LOOKUP[trimmed.toLowerCase()] ?? null
}

/**
 * Filters slash command suggestions while the user is typing a single
 * slash-prefixed token in the composer.
 */
export function filterSlashCommands(input: string): readonly SlashCommandDefinition[] {
  if (!input.startsWith('/') || /\s/.test(input)) {
    return []
  }

  const query = input.slice(1).toLowerCase()
  if (!query) {
    return SLASH_COMMANDS
  }

  return SLASH_COMMANDS.filter(
    (definition) =>
      definition.name.startsWith(query) ||
      definition.aliases.some((alias) => alias.startsWith(query)),
  )
}
