export type SlashCommandName = 'help' | 'clear' | 'retry' | 'stop'

export interface SlashCommandDefinition {
  name: SlashCommandName
  command: `/${SlashCommandName}`
  aliases: readonly string[]
  description: string
}

export const SLASH_COMMANDS: readonly SlashCommandDefinition[] = [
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
  '/help - show this help',
  '/clear or /reset - clear this local session',
  '/retry or /again - regenerate the last response',
  '/stop - stop an active response (or press Esc)',
].join('\n')

const COMMAND_LOOKUP: Readonly<Record<string, SlashCommandName>> = {
  '/help': 'help',
  '/clear': 'clear',
  '/reset': 'clear',
  '/retry': 'retry',
  '/again': 'retry',
  '/stop': 'stop',
}

/**
 * Parses strictly slash-prefixed local commands. Bare English words (e.g.
 * "help", "clear", "retry", "stop") return `null` so they submit normally.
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
