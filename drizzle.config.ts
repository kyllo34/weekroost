import { readFileSync } from "node:fs";
import { join } from "node:path";

import { defineConfig } from "drizzle-kit";

/**
 * Drizzle Kit config (PLAN §7: typed queries + migrations, never hand-edited
 * DB). `generate` is offline; `migrate` connects as the OWNER role
 * (DATABASE_URL) — the app's request role never runs DDL.
 *
 * drizzle-kit does not load .env, so read the repo's env contract here
 * (same precedence as everywhere: real environment wins over .env).
 */
function ownerDatabaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  try {
    const text = readFileSync(join(process.cwd(), ".env"), "utf8");
    for (const line of text.split(/\r?\n/)) {
      const entry = /^\s*DATABASE_URL\s*=\s*(.*)$/.exec(line);
      if (entry) return entry[1].trim();
    }
  } catch {
    // fall through
  }
  // Dev fallback mirrors compose/dev.yml (disposable local credentials).
  return "postgresql://weekroost:weekroost@localhost:5432/weekroost";
}

export default defineConfig({
  schema: "./src/db/schema.ts",
  out: "./src/db/migrations",
  dialect: "postgresql",
  dbCredentials: {
    url: ownerDatabaseUrl(),
  },
});
