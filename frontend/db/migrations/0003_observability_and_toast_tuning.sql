CREATE EXTENSION IF NOT EXISTS pg_stat_statements;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_available_extensions
    WHERE name = 'neon'
  ) THEN
    CREATE EXTENSION IF NOT EXISTS neon;
  END IF;
END $$;

ALTER TABLE public.ama_traces
  ALTER COLUMN input_messages SET COMPRESSION lz4,
  ALTER COLUMN response_messages SET COMPRESSION lz4,
  ALTER COLUMN total_usage SET COMPRESSION lz4;

ALTER TABLE public.ama_prompt_versions
  ALTER COLUMN instructions SET COMPRESSION lz4,
  ALTER COLUMN tool_declarations SET COMPRESSION lz4,
  ALTER COLUMN call_settings SET COMPRESSION lz4;

DO $$
DECLARE
  db_name text := current_database();
  db_owner oid;
BEGIN
  SELECT datdba INTO db_owner
  FROM pg_database
  WHERE datname = db_name;

  IF pg_has_role(current_user, db_owner, 'USAGE') THEN
    EXECUTE format('ALTER DATABASE %I SET default_toast_compression = %L', db_name, 'lz4');
    EXECUTE format('ALTER DATABASE %I SET statement_timeout = %L', db_name, '30s');
    EXECUTE format('ALTER DATABASE %I SET lock_timeout = %L', db_name, '5s');
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'ama_traces_stop_has_response_messages'
      AND conrelid = 'public.ama_traces'::regclass
  ) THEN
    ALTER TABLE public.ama_traces
      ADD CONSTRAINT ama_traces_stop_has_response_messages
      CHECK (
        finish_reason <> 'stop'
        OR CASE
          WHEN jsonb_typeof(response_messages) = 'array'
            THEN jsonb_array_length(response_messages) > 0
          ELSE false
        END
      )
      NOT VALID;
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_roles
    WHERE rolname = current_user
      AND (rolsuper OR rolcreaterole)
  ) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ama_trace_writer') THEN
      CREATE ROLE ama_trace_writer NOLOGIN;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ama_trace_reader') THEN
      CREATE ROLE ama_trace_reader NOLOGIN;
    END IF;

    REVOKE ALL ON SCHEMA public FROM ama_trace_writer, ama_trace_reader;
    REVOKE ALL ON TABLE public.ama_prompt_versions, public.ama_traces
      FROM ama_trace_writer, ama_trace_reader;

    GRANT USAGE ON SCHEMA public TO ama_trace_writer, ama_trace_reader;
    -- Column-level SELECT on conflict-target keys allows INSERT ... ON CONFLICT (version|id) DO NOTHING
    -- without exposing prompt or conversation payloads to writer-only credentials.
    GRANT INSERT ON TABLE public.ama_prompt_versions, public.ama_traces TO ama_trace_writer;
    GRANT SELECT (version) ON TABLE public.ama_prompt_versions TO ama_trace_writer;
    GRANT SELECT (id) ON TABLE public.ama_traces TO ama_trace_writer;
    GRANT SELECT ON TABLE public.ama_prompt_versions, public.ama_traces TO ama_trace_reader;
  END IF;
END $$;
