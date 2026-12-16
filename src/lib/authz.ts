import { and, eq } from "drizzle-orm";

import { drizzleScoped, withTenant, type TenantScope } from "../db/client";
import { memberships } from "../db/schema";
import { auth, type AuthHandle } from "./auth";

/**
 * The authorization chokepoint (PLAN §4, ARCHITECTURE "Tenancy &
 * authorization", M1d). Every server action / RSC query resolves its actor
 * here — nothing else reads session or membership state ad hoc.
 *
 * Layering (deliberate redundancy, each layer fails closed alone):
 *  1. better-auth session (owner-role connection; identity is global).
 *  2. `memberships` row lookup INSIDE withTenant() — so RBAC itself is
 *     RLS-filtered: a wrong tenantId can never surface another tenant's
 *     membership row, and no membership row, no access.
 *
 * The pure `Headers` parameter keeps this testable without a web framework;
 * callers in App Router code pass `await headers()` (next/headers is async).
 * `opts` overrides the default handles — the same test-seam pattern as
 * createTenantScope(), used by the integration suite against a scratch
 * database; application code never passes it.
 */

export type TenantRole = "admin" | "member";

export class AuthzError extends Error {
  constructor(
    readonly status: 401 | 403,
    message: string,
  ) {
    super(message);
    this.name = "AuthzError";
  }
}

export interface AuthorizeOptions {
  sessionAuth?: AuthHandle["auth"];
  scope?: Pick<TenantScope, "withTenant">;
}

/** Authenticated actor, no tenant context. */
export interface Principal {
  userId: string;
  email: string;
  name: string;
}

/** Authenticated actor resolved against one tenant. */
export interface TenantContext extends Principal {
  tenantId: string;
  role: TenantRole;
}

/** Requires a signed-in user. Throws AuthzError(401) otherwise. */
export async function authorize(
  headers: Headers,
  opts: AuthorizeOptions = {},
): Promise<Principal> {
  const instance = opts.sessionAuth ?? auth();
  const session = await instance.api.getSession({ headers });
  if (!session) {
    throw new AuthzError(401, "Not signed in.");
  }
  return {
    userId: session.user.id,
    email: session.user.email,
    name: session.user.name,
  };
}

/**
 * Requires an active membership in `tenantId`. Throws 401 without a session,
 * 403 without a membership (the membership lookup runs under the tenant's
 * RLS scope, so cross-tenant membership rows are invisible, not just denied).
 */
export async function authorizeTenant(
  headers: Headers,
  tenantId: string,
  opts: AuthorizeOptions = {},
): Promise<TenantContext> {
  const principal = await authorize(headers, opts);
  const scoped = opts.scope ?? { withTenant };

  const rows = await scoped.withTenant(tenantId, (tx) => {
    const db = drizzleScoped(tx);
    return db
      .select({ role: memberships.role })
      .from(memberships)
      .where(
        and(eq(memberships.tenantId, tenantId), eq(memberships.userId, principal.userId)),
      )
      .limit(1);
  });

  const row = rows[0];
  if (!row || (row.role !== "admin" && row.role !== "member")) {
    throw new AuthzError(403, "Not a member of this tenant.");
  }
  return { ...principal, tenantId, role: row.role };
}

/** Requires the `admin` (founder-tier) role in `tenantId`. 403 otherwise. */
export async function authorizeAdmin(
  headers: Headers,
  tenantId: string,
  opts: AuthorizeOptions = {},
): Promise<TenantContext> {
  const ctx = await authorizeTenant(headers, tenantId, opts);
  if (ctx.role !== "admin") {
    throw new AuthzError(403, "Tenant admin role required.");
  }
  return ctx;
}
