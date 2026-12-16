import { drizzle } from "drizzle-orm/postgres-js";
import postgres, { type Sql, type TransactionSql } from "postgres";

import { loadEnv } from "../lib/env";
import * as schema from "./schema";

/**
 * Database access for Weekroost (PLAN §4, ARCHITECTURE "Tenancy &
 * authorization").
 *
 * Two roles, two URLs (see .env.example):
 *  - `DATABASE_URL`      — owner role (weekroost): migrations, identity
 *    tables, provisioning. Never used for tenant-scoped queries.
 *  - `DATABASE_APP_URL`  — request role (weekroost_app): every tenant-scoped
 *    query, enforced by row-level security policies keyed on the
 *    `app.tenant_id` GUC that withTenant() sets per transaction.
 *
 * Fail-closed: with no `app.tenant_id` set, the RLS policies match zero rows
 * (`current_setting(..., true)` is NULL), so the app role simply cannot see
 * or touch anything outside an explicit tenant scope.
 */

/** Transaction handle passed to withTenant callbacks; usable with Drizzle. */
export type TenantClient = TransactionSql;

/**
 * drizzle over a withTenant transaction (the tx IS the scoped connection).
 *
 * The postgres-js driver reads `client.options.parsers/serializers`, which a
 * postgres@4 transaction handle does not expose (only pools do) — so wrap the
 * tx in an object that adds them and otherwise delegates via the prototype
 * chain (all driver calls are closures; they stay bound to the transaction).
 */
export function drizzleScoped(tx: TenantClient) {
  const client = Object.assign(Object.create(tx as object), {
    options: { parsers: {}, serializers: {} },
  });
  return drizzle(client as unknown as Sql, { schema });
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface TenantScope {
  /**
   * Runs `fn` inside a transaction on the RLS-bound request role with
   * `app.tenant_id` set for the duration of the transaction
   * (`set_config(..., true)` — the SET LOCAL equivalent). Concurrent
   * transactions on the pool cannot observe each other's setting.
   */
  withTenant<T>(tenantId: string, fn: (tx: TenantClient) => Promise<T>): Promise<T>;
  end(): Promise<void>;
}

/**
 * Builds a tenant scope over a DATABASE_APP_URL. Production code uses the
 * module-level withTenant() below; the factory exists so integration tests
 * can point the same machinery at a scratch database.
 */
export function createTenantScope(
  url: string = loadEnv().DATABASE_APP_URL,
): TenantScope {
  const sql = postgres(url, { max: 5 });

  return {
    async withTenant<T>(
      tenantId: string,
      fn: (tx: TenantClient) => Promise<T>,
    ): Promise<T> {
      if (!UUID_RE.test(tenantId)) {
        throw new Error(
          `withTenant: tenantId must be a UUID, got ${JSON.stringify(tenantId)}`,
        );
      }
      return sql.begin(async (tx) => {
        // is_local = true: scoped to this transaction, immune to pooling.
        await tx`select set_config('app.tenant_id', ${tenantId}, true)`;
        return fn(tx);
      });
    },
    end: () => sql.end(),
  };
}

let defaultScope: TenantScope | null = null;

function getScope(): TenantScope {
  if (!defaultScope) defaultScope = createTenantScope();
  return defaultScope;
}

/**
 * The app-wide entry point for tenant-scoped queries (the name referenced by
 * .env.example and the plan):
 *
 *   const rows = await withTenant(tenantId, (tx) =>
 *     tx.select().from(weekReservations));
 *
 * Uses the request role (DATABASE_APP_URL); row-level security filters every
 * statement by `app.tenant_id`.
 */
export function withTenant<T>(
  tenantId: string,
  fn: (tx: TenantClient) => Promise<T>,
): Promise<T> {
  return getScope().withTenant(tenantId, fn);
}
