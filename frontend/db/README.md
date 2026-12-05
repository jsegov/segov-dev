# AMA Trace Database Migrations

SQL migrations for the Neon Postgres AMA trace database live under `frontend/db/migrations/` and are designed to be idempotent on PostgreSQL 17 / Neon.

## Running Migrations

Use an unpooled connection string (`DATABASE_URL_UNPOOLED` preferred; falls back to `DATABASE_URL`):

```bash
# Preview pending migrations without modifying the database
DATABASE_URL_UNPOOLED=... node frontend/db/migrate.mjs --dry-run

# Apply pending migrations transactionally and record SHA-256 checksums in public.schema_migrations
DATABASE_URL_UNPOOLED=... node frontend/db/migrate.mjs
```

`migrate.mjs` uses `@neondatabase/serverless` (`Client`) already installed in `frontend/`, requires no extra packages, verifies checksums of previously applied files, and rolls back the active migration transaction on any error.

## Least-Privilege Roles

Migration `0003_observability_and_toast_tuning.sql` provisions two `NOLOGIN` template roles when run by a role with `CREATEROLE` (such as `neondb_owner`):

- `ama_trace_writer`: `USAGE` on `public`, `INSERT` on `public.ama_prompt_versions` and `public.ama_traces`, and column-level `SELECT (version)` / `SELECT (id)` required by PostgreSQL for `INSERT ... ON CONFLICT (version|id) DO NOTHING` without allowing reads of prompts or conversation payloads.
- `ama_trace_reader`: `USAGE` on `public` and read-only `SELECT` on `public.ama_prompt_versions` and `public.ama_traces` for offline training exports (`training/export/export-traces.mjs`).

To rotate Vercel's runtime `DATABASE_URL` away from `neondb_owner`:

1. Create dedicated login roles in Neon (via Neon Console/CLI) with managed passwords (e.g., `ama_app_writer` and `ama_export_reader`).
2. Grant the corresponding template role in `neondb`:
   ```sql
   GRANT ama_trace_writer TO ama_app_writer;
   GRANT ama_trace_reader TO ama_export_reader;
   ```
3. Update Vercel's pooled `DATABASE_URL` to use `ama_app_writer` and keep `neondb_owner` (via `DATABASE_URL_UNPOOLED`) exclusively for schema migrations.
