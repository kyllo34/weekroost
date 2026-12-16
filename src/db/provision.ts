import { randomUUID } from "node:crypto";

import { loadEnv } from "../lib/env";
import { createTenantScope, drizzleScoped } from "./client";
import { cabins, memberships, tenants } from "./schema";

/**
 * Tenant provisioning — the canonical "tenant-root insert" shape
 * (ARCHITECTURE "Provisioning role shape", M1d must-do B).
 *
 * Tenant-root rows (the `tenants` row itself, its first cabin, the founder
 * memberships) all key on the tenant's own id, and every one of them is
 * subject to the same RLS policies as everything else. So provisioning does
 * NOT bypass RLS and does NOT need a superuser: it generates the tenant id
 * in the application, then performs the whole root insert inside
 * `set_config('app.tenant_id', …)` — literally createTenantScope(), pointed
 * at the OWNER-role URL instead of the request-role one.
 *
 * That is the production contract: the owner role is non-superuser, FORCE'd
 * RLS binds it, and this module still works — because it never relied on
 * bypass, only on the GUC. (identity.test.ts proves it with an explicitly
 * NOSUPERUSER role; the dev superuser convenience is never load-bearing.)
 *
 * Identity comes first: user ids must already exist (better-auth), the FKs
 * prove it. Invite-only (PLAN §4) is preserved by construction — there is no
 * public sign-up, and this is the path the email-invite flow (M6) will call.
 */

/** A drizzle-backed tenant scope; URL-parameterized like createTenantScope. */
export interface Provisioner {
  provisionTenant(input: TenantRootInput): Promise<TenantRoot>;
  end(): Promise<void>;
}

export interface TenantRootInput {
  name: string;
  timezone?: string;
  cabinName: string;
  /** Existing user ids (better-auth) that become tenant admins. */
  adminUserIds: readonly string[];
}

export interface TenantRoot {
  tenantId: string;
  cabinId: string;
}

export function createProvisioner(
  url: string = loadEnv().DATABASE_URL,
): Provisioner {
  // The same GUC machinery as tenant traffic, over the owner-role pool.
  const scope = createTenantScope(url);

  return {
    async provisionTenant(input: TenantRootInput): Promise<TenantRoot> {
      const tenantId = randomUUID();
      const { cabinId } = await scope.withTenant(tenantId, async (tx) => {
        const db = drizzleScoped(tx);

        // Omit the timezone KEY when unset so the column DEFAULT (UTC)
        // applies — an explicit `timezone: undefined` reaches the driver as
        // the literal string "undefined" (review finding, M1d).
        await db.insert(tenants).values({
          id: tenantId,
          name: input.name,
          ...(input.timezone === undefined ? {} : { timezone: input.timezone }),
        });
        const cabinRows = await db
          .insert(cabins)
          .values({ tenantId, name: input.cabinName })
          .returning({ id: cabins.id });
        if (input.adminUserIds.length > 0) {
          await db.insert(memberships).values(
            input.adminUserIds.map((userId) => ({
              tenantId,
              userId,
              role: "admin" as const,
            })),
          );
        }
        return { cabinId: cabinRows[0].id };
      });
      return { tenantId, cabinId };
    },
    end: () => scope.end(),
  };
}

let defaultProvisioner: Provisioner | null = null;

/** The app-wide provisioner (owner role, lazy). */
export function provisionTenant(
  input: TenantRootInput,
): Promise<TenantRoot> {
  if (!defaultProvisioner) defaultProvisioner = createProvisioner();
  return defaultProvisioner.provisionTenant(input);
}
