-- Weekroost development bootstrap (runs once, when the db volume is created).
--
-- Two roles share one database on purpose:
--   * weekroost     — owner of every table; used for migrations and by the
--                     identity layer (better-auth), which runs before any
--                     tenant context exists and must not be RLS-bound.
--   * weekroost_app — the application's request role. It owns nothing, is
--                     never a superuser, and never gets BYPASSRLS, so the
--                     row-level security policies on tenant-owned tables
--                     are always enforced for it.

CREATE ROLE weekroost_app LOGIN PASSWORD 'weekroost_app'
  NOSUPERUSER NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION;

GRANT CONNECT ON DATABASE weekroost TO weekroost_app;
GRANT USAGE ON SCHEMA public TO weekroost_app;

-- Grant on tables the owner creates later (drizzle migrations run as weekroost).
ALTER DEFAULT PRIVILEGES FOR ROLE weekroost IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO weekroost_app;
