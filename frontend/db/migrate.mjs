#!/usr/bin/env node
/**
 * Idempotent SQL migration runner for Neon Postgres using @neondatabase/serverless.
 *
 * Usage:
 *   DATABASE_URL_UNPOOLED=... node frontend/db/migrate.mjs [--dry-run] [--dir PATH]
 */
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Client } from '@neondatabase/serverless'

export const DEFAULT_MIGRATIONS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'migrations',
)

const MIGRATION_FILE_PATTERN = /^\d+_.+\.sql$/

const CREATE_SCHEMA_MIGRATIONS_SQL = `
CREATE TABLE IF NOT EXISTS public.schema_migrations (
  filename text PRIMARY KEY,
  checksum text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON TABLE public.schema_migrations FROM PUBLIC;
`

/**
 * @typedef {Object} MigrationFile
 * @property {string} filename
 * @property {string} filePath
 * @property {string} sql
 * @property {string} checksum
 */

/**
 * @typedef {Object} QueryResultLike
 * @property {Array<Record<string, unknown>>} rows
 */

/**
 * @typedef {Object} SqlClientLike
 * @property {(sql: string, params?: unknown[]) => Promise<QueryResultLike>} query
 * @property {() => Promise<void>} [connect]
 * @property {() => Promise<void>} [end]
 */

/**
 * @typedef {Object} RunMigrationsOptions
 * @property {SqlClientLike} [client]
 * @property {string} [databaseUrl]
 * @property {string} [migrationsDir]
 * @property {boolean} [dryRun]
 * @property {Record<string, string | undefined>} [env]
 * @property {(message: string) => void} [log]
 * @property {(message: string) => void} [warn]
 */

/**
 * @typedef {Object} RunMigrationsResult
 * @property {string[]} applied
 * @property {string[]} skipped
 * @property {string[]} pending
 * @property {boolean} dryRun
 */

/**
 * @param {string} content
 * @returns {string}
 */
export function computeMigrationChecksum(content) {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

/**
 * @param {string} [migrationsDir]
 * @returns {MigrationFile[]}
 */
export function loadMigrations(migrationsDir = DEFAULT_MIGRATIONS_DIR) {
  const entries = readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && MIGRATION_FILE_PATTERN.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b))

  return entries.map((filename) => {
    const filePath = path.join(migrationsDir, filename)
    const sql = readFileSync(filePath, 'utf8')
    return {
      filename,
      filePath,
      sql,
      checksum: computeMigrationChecksum(sql),
    }
  })
}

/**
 * @param {string} databaseUrl
 * @returns {boolean}
 */
export function isPooledDatabaseUrl(databaseUrl) {
  try {
    return new URL(databaseUrl).hostname.includes('-pooler.')
  } catch {
    return false
  }
}

/**
 * @param {Record<string, string | undefined>} [env]
 * @param {string} [overrideUrl]
 * @returns {{ url: string, source: 'override' | 'DATABASE_URL_UNPOOLED' | 'DATABASE_URL', isPooled: boolean }}
 */
export function resolveDatabaseUrl(env = process.env, overrideUrl) {
  const explicit = overrideUrl?.trim()
  if (explicit) {
    return { url: explicit, source: 'override', isPooled: isPooledDatabaseUrl(explicit) }
  }

  const unpooled = env.DATABASE_URL_UNPOOLED?.trim()
  if (unpooled) {
    return {
      url: unpooled,
      source: 'DATABASE_URL_UNPOOLED',
      isPooled: isPooledDatabaseUrl(unpooled),
    }
  }

  const pooledOrDefault = env.DATABASE_URL?.trim()
  if (pooledOrDefault) {
    return {
      url: pooledOrDefault,
      source: 'DATABASE_URL',
      isPooled: isPooledDatabaseUrl(pooledOrDefault),
    }
  }

  throw new Error('DATABASE_URL_UNPOOLED or DATABASE_URL is required to run migrations.')
}

/**
 * @param {SqlClientLike} client
 * @returns {Promise<Map<string, string>>}
 */
async function readAppliedMigrations(client) {
  const tableCheck = await client.query(
    `SELECT to_regclass('public.schema_migrations') AS table_name`,
  )
  const tableName = tableCheck.rows[0]?.table_name
  if (!tableName) {
    return new Map()
  }

  const result = await client.query(
    'SELECT filename, checksum FROM public.schema_migrations ORDER BY filename ASC',
  )
  const applied = new Map()
  for (const row of result.rows) {
    if (typeof row.filename === 'string' && typeof row.checksum === 'string') {
      applied.set(row.filename, row.checksum)
    }
  }
  return applied
}

/**
 * @param {RunMigrationsOptions} [options]
 * @returns {Promise<RunMigrationsResult>}
 */
export async function runMigrations(options = {}) {
  const {
    client: providedClient,
    databaseUrl,
    migrationsDir = DEFAULT_MIGRATIONS_DIR,
    dryRun = false,
    env = process.env,
    log = console.log,
    warn = console.warn,
  } = options

  const migrations = loadMigrations(migrationsDir)
  let client = providedClient
  let ownsClient = false

  if (!client) {
    const resolved = resolveDatabaseUrl(env, databaseUrl)
    if (resolved.isPooled) {
      warn(
        'Using a pooled Neon connection string; prefer DATABASE_URL_UNPOOLED for schema migrations.',
      )
    }
    const neonClient = new Client({ connectionString: resolved.url })
    await neonClient.connect()
    client = neonClient
    ownsClient = true
  }

  try {
    if (!dryRun) {
      await client.query(CREATE_SCHEMA_MIGRATIONS_SQL)
    }

    const existing = await readAppliedMigrations(client)
    /** @type {string[]} */
    const applied = []
    /** @type {string[]} */
    const skipped = []
    /** @type {string[]} */
    const pending = []

    for (const migration of migrations) {
      const recordedChecksum = existing.get(migration.filename)
      if (recordedChecksum !== undefined) {
        if (recordedChecksum !== migration.checksum) {
          throw new Error(
            `Migration checksum mismatch for ${migration.filename}: recorded migration differs from file on disk.`,
          )
        }
        skipped.push(migration.filename)
        continue
      }

      if (dryRun) {
        pending.push(migration.filename)
        continue
      }

      await client.query('BEGIN')
      try {
        await client.query(migration.sql)
        await client.query(
          'INSERT INTO public.schema_migrations (filename, checksum) VALUES ($1, $2)',
          [migration.filename, migration.checksum],
        )
        await client.query('COMMIT')
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined)
        throw error
      }

      applied.push(migration.filename)
      log(`Applied migration: ${migration.filename}`)
    }

    return { applied, skipped, pending, dryRun }
  } finally {
    if (ownsClient && client.end) {
      await client.end()
    }
  }
}

/**
 * @param {string[]} argv
 * @returns {{ dryRun: boolean, migrationsDir: string, help: boolean }}
 */
export function parseCliArgs(argv) {
  let dryRun = false
  let migrationsDir = DEFAULT_MIGRATIONS_DIR
  let help = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--dry-run') {
      dryRun = true
    } else if (arg === '--help' || arg === '-h') {
      help = true
    } else if (arg === '--dir') {
      const value = argv[i + 1]
      if (!value || value.startsWith('-')) {
        throw new Error('--dir requires a directory path')
      }
      migrationsDir = path.resolve(value)
      i += 1
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }

  return { dryRun, migrationsDir, help }
}

async function main() {
  const { dryRun, migrationsDir, help } = parseCliArgs(process.argv.slice(2))
  if (help) {
    console.log(
      'Usage: node frontend/db/migrate.mjs [--dry-run] [--dir PATH]\n\n' +
        'Reads DATABASE_URL_UNPOOLED (preferred) or DATABASE_URL from the environment.',
    )
    return
  }

  const result = await runMigrations({ dryRun, migrationsDir })
  if (dryRun) {
    console.log(
      `Dry run complete: ${result.pending.length} pending, ${result.skipped.length} already applied.`,
    )
    for (const filename of result.pending) {
      console.log(`  pending: ${filename}`)
    }
    return
  }

  console.log(
    `Migrations complete: ${result.applied.length} applied, ${result.skipped.length} already applied.`,
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`Migration failed: ${message}`)
    process.exitCode = 1
  })
}
