import { drizzle } from "drizzle-orm/postgres-js";
import postgres, { type Sql } from "postgres";

import { loadEnv } from "../lib/env";
import * as schema from "./schema";

/**
 * The OWNER-role connection (DATABASE_URL): migrations, the better-auth
 * identity layer, and tenant provisioning only — never tenant-scoped
 * application traffic (that is withTenant() on the request role, see
 * client.ts).
 *
 * ARCHITECTURE "Provisioning role shape": the production owner role is a
 * NON-superuser, so FORCE'd RLS binds it too. The identity tables carry no
 * RLS, which is why identity needs no tenant context; tenant-root writes go
 * through provisionTenant() (provision.ts), which sets `app.tenant_id` around
 * them exactly like withTenant() does for the request role. Nothing in this
 * module may depend on superuser conveniences (search_path games, bypass).
 */

/** Drizzle-over-postgres-js handle bound to the owner role. */
export interface OwnerDb {
  sql: Sql;
  db: ReturnType<typeof drizzle<typeof schema>>;
  end(): Promise<void>;
}

/**
 * Factory form so integration tests can point the identity layer at a
 * scratch database (same pattern as createTenantScope()).
 */
export function createOwnerDb(url: string): OwnerDb {
  const sql = postgres(url, { max: 5 });
  return {
    sql,
    db: drizzle(sql, { schema }),
    end: () => sql.end(),
  };
}

let instance: OwnerDb | null = null;

/** Lazily-built process-wide owner handle from loadEnv().DATABASE_URL. */
export function ownerDb(): OwnerDb {
  if (!instance) instance = createOwnerDb(loadEnv().DATABASE_URL);
  return instance;
}
