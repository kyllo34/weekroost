-- Weekroost development bootstrap (runs on first cluster init via the
-- weekroost-appdb image, and is re-appliable to scratch databases by tests).
--
-- Two roles share one database on purpose:
--   * weekroost     — owner of every table; used for migrations and by the
--                     identity layer (better-auth), which runs before any
--                     tenant context exists and must not be RLS-bound.
--   * weekroost_app — the application's request role. It owns nothing, is
--                     never a superuser, and never gets BYPASSRLS, so the
--                     row-level security policies on tenant-owned tables
--                     are always enforced for it.
--
-- This file is idempotent: CREATE ROLE is guarded and privileges are
-- re-grantable, so it can run again on an existing cluster (e.g. against a
-- fresh scratch database that needs the per-database grants).

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'weekroost_app') THEN
    CREATE ROLE weekroost_app LOGIN PASSWORD 'weekroost_app'
      NOSUPERUSER NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION;
  ELSE
    -- Keep the disposable dev password deterministic on re-runs.
    ALTER ROLE weekroost_app WITH LOGIN PASSWORD 'weekroost_app';
  END IF;
END
$$;

-- Make sure the bootstrap itself can create objects in the target database.
GRANT CREATE ON SCHEMA public TO weekroost;

GRANT CONNECT ON DATABASE weekroost TO weekroost_app;
GRANT USAGE ON SCHEMA public TO weekroost_app;

-- Grant on tables the owner creates later (drizzle migrations run as weekroost).
ALTER DEFAULT PRIVILEGES FOR ROLE weekroost IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO weekroost_app;
