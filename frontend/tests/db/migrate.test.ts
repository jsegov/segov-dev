import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  computeMigrationChecksum,
  DEFAULT_MIGRATIONS_DIR,
  isPooledDatabaseUrl,
  loadMigrations,
  parseCliArgs,
  resolveDatabaseUrl,
  runMigrations,
  type SqlClientLike,
} from '../../db/migrate.mjs'

const tempDirs: string[] = []

function createTempMigrationsDir(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ama-db-migrate-test-'))
  tempDirs.push(dir)
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(path.join(dir, name), content, 'utf8')
  }
  return dir
}

function createFakeClient(initialApplied: Array<{ filename: string; checksum: string }> = []) {
  let tableCreated = initialApplied.length > 0
  const applied = new Map(initialApplied.map((row) => [row.filename, row.checksum]))
  let inTx = false
  let pendingInsert: { filename: string; checksum: string } | null = null
  const executedSql: string[] = []
  let failOnSql: ((sql: string) => boolean) | null = null

  const client: SqlClientLike = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      const trimmed = sql.trim()
      executedSql.push(trimmed)

      if (trimmed.includes('CREATE TABLE IF NOT EXISTS public.schema_migrations')) {
        tableCreated = true
        return { rows: [] }
      }

      if (trimmed.includes("to_regclass('public.schema_migrations')")) {
        return { rows: [{ table_name: tableCreated ? 'public.schema_migrations' : null }] }
      }

      if (trimmed.startsWith('SELECT filename, checksum FROM public.schema_migrations')) {
        return {
          rows: [...applied.entries()]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([filename, checksum]) => ({ filename, checksum })),
        }
      }

      if (trimmed === 'BEGIN') {
        inTx = true
        pendingInsert = null
        return { rows: [] }
      }

      if (trimmed === 'COMMIT') {
        if (pendingInsert) {
          applied.set(pendingInsert.filename, pendingInsert.checksum)
        }
        inTx = false
        pendingInsert = null
        return { rows: [] }
      }

      if (trimmed === 'ROLLBACK') {
        inTx = false
        pendingInsert = null
        return { rows: [] }
      }

      if (trimmed.startsWith('INSERT INTO public.schema_migrations')) {
        const [filename, checksum] = (params ?? []) as [string, string]
        if (inTx) {
          pendingInsert = { filename, checksum }
        } else {
          applied.set(filename, checksum)
        }
        return { rows: [] }
      }

      if (failOnSql?.(trimmed)) {
        throw new Error('simulated SQL error')
      }

      return { rows: [] }
    }),
  }

  return {
    client,
    applied,
    executedSql,
    setFailOnSql(predicate: (sql: string) => boolean) {
      failOnSql = predicate
    },
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('frontend/db/migrate.mjs', () => {
  it('loads repository SQL migrations in deterministic numeric order', () => {
    const migrations = loadMigrations(DEFAULT_MIGRATIONS_DIR)
    expect(migrations.map((m) => m.filename)).toEqual([
      '0001_create_ama_trace_tables.sql',
      '0002_add_prompt_version_call_settings.sql',
      '0003_observability_and_toast_tuning.sql',
    ])
    for (const migration of migrations) {
      expect(migration.checksum).toMatch(/^[0-9a-f]{64}$/)
      expect(migration.sql.trim().length).toBeGreaterThan(0)
    }
  })

  it('ignores non-migration files when loading migrations', () => {
    const dir = createTempMigrationsDir({
      'README.md': '# ignore me',
      'notes.sql': 'SELECT 1;',
      '0002_second.sql': 'SELECT 2;',
      '0001_first.sql': 'SELECT 1;',
    })

    const migrations = loadMigrations(dir)
    expect(migrations.map((m) => m.filename)).toEqual(['0001_first.sql', '0002_second.sql'])
  })

  it('prefers DATABASE_URL_UNPOOLED over DATABASE_URL and detects pooled hosts', () => {
    expect(isPooledDatabaseUrl('postgresql://u:p@ep-abc-pooler.us-east-1.aws.neon.tech/db')).toBe(
      true,
    )
    expect(isPooledDatabaseUrl('postgresql://u:p@ep-abc.us-east-1.aws.neon.tech/db')).toBe(false)
    expect(isPooledDatabaseUrl('not-a-url')).toBe(false)

    expect(
      resolveDatabaseUrl({
        DATABASE_URL: 'postgresql://u:p@ep-abc-pooler.us-east-1.aws.neon.tech/db',
        DATABASE_URL_UNPOOLED: 'postgresql://u:p@ep-abc.us-east-1.aws.neon.tech/db',
      }),
    ).toEqual({
      url: 'postgresql://u:p@ep-abc.us-east-1.aws.neon.tech/db',
      source: 'DATABASE_URL_UNPOOLED',
      isPooled: false,
    })

    expect(
      resolveDatabaseUrl({
        DATABASE_URL: 'postgresql://u:p@ep-abc-pooler.us-east-1.aws.neon.tech/db',
      }),
    ).toEqual({
      url: 'postgresql://u:p@ep-abc-pooler.us-east-1.aws.neon.tech/db',
      source: 'DATABASE_URL',
      isPooled: true,
    })

    expect(() => resolveDatabaseUrl({})).toThrow(/DATABASE_URL_UNPOOLED or DATABASE_URL/)
  })

  it('applies pending migrations once and skips them on re-run', async () => {
    const dir = createTempMigrationsDir({
      '0001_init.sql': 'CREATE TABLE t1 (id int);',
      '0002_next.sql': 'ALTER TABLE t1 ADD COLUMN name text;',
    })
    const fake = createFakeClient()
    const log = vi.fn()

    const firstRun = await runMigrations({ client: fake.client, migrationsDir: dir, log })
    expect(firstRun).toEqual({
      applied: ['0001_init.sql', '0002_next.sql'],
      skipped: [],
      pending: [],
      dryRun: false,
    })
    expect(log).toHaveBeenCalledTimes(2)
    expect(fake.applied.size).toBe(2)

    const secondRun = await runMigrations({ client: fake.client, migrationsDir: dir, log })
    expect(secondRun).toEqual({
      applied: [],
      skipped: ['0001_init.sql', '0002_next.sql'],
      pending: [],
      dryRun: false,
    })
  })

  it('supports read-only dry-run without creating schema_migrations', async () => {
    const dir = createTempMigrationsDir({
      '0001_init.sql': 'CREATE TABLE t1 (id int);',
    })
    const fake = createFakeClient()

    const result = await runMigrations({
      client: fake.client,
      migrationsDir: dir,
      dryRun: true,
    })
    expect(result).toEqual({
      applied: [],
      skipped: [],
      pending: ['0001_init.sql'],
      dryRun: true,
    })
    expect(fake.executedSql).toEqual([
      "SELECT to_regclass('public.schema_migrations') AS table_name",
    ])
  })

  it('throws when an already-applied migration checksum does not match disk', async () => {
    const dir = createTempMigrationsDir({
      '0001_init.sql': 'CREATE TABLE t1 (id int);',
    })
    const fake = createFakeClient([
      { filename: '0001_init.sql', checksum: computeMigrationChecksum('DIFFERENT SQL') },
    ])

    await expect(
      runMigrations({ client: fake.client, migrationsDir: dir, dryRun: true }),
    ).rejects.toThrow(/checksum mismatch for 0001_init\.sql/i)
  })

  it('rolls back the transaction when a migration fails', async () => {
    const dir = createTempMigrationsDir({
      '0001_ok.sql': 'SELECT 1;',
      '0002_bad.sql': 'BROKEN SQL;',
    })
    const fake = createFakeClient()
    fake.setFailOnSql((sql) => sql.includes('BROKEN SQL'))

    await expect(
      runMigrations({ client: fake.client, migrationsDir: dir, log: vi.fn() }),
    ).rejects.toThrow('simulated SQL error')

    expect(fake.applied.has('0001_ok.sql')).toBe(true)
    expect(fake.applied.has('0002_bad.sql')).toBe(false)
    expect(fake.executedSql).toContain('ROLLBACK')
  })

  it('parses CLI arguments and rejects invalid flags', () => {
    expect(parseCliArgs([])).toEqual({
      dryRun: false,
      migrationsDir: DEFAULT_MIGRATIONS_DIR,
      help: false,
    })
    expect(parseCliArgs(['--dry-run', '--dir', '/tmp/sql'])).toEqual({
      dryRun: true,
      migrationsDir: '/tmp/sql',
      help: false,
    })
    expect(parseCliArgs(['-h']).help).toBe(true)
    expect(() => parseCliArgs(['--dir'])).toThrow(/--dir requires a directory path/)
    expect(() => parseCliArgs(['--bogus'])).toThrow(/Unknown argument/)
  })
})
