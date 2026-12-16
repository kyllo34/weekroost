import { randomUUID } from "node:crypto";

import { hashPassword } from "better-auth/crypto";
import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createTenantScope, type TenantScope } from "./client";
import { createProvisioner, type Provisioner } from "./provision";
import { dropScratch, recreateScratch, type Scratch } from "./testenv";
import { authorize, authorizeAdmin, authorizeTenant, AuthzError } from "../lib/authz";
import { createAuthHandle, type AuthHandle } from "../lib/auth";

/**
 * M1d acceptance: the better-auth identity layer, the provisionTenant()
 * shape, and the authorize() chokepoint, against a REAL Postgres.
 *
 * Proves (ARCHITECTURE "Provisioning role shape", PLAN §4):
 *  1. invite-only: the public sign-up endpoint is closed at the API;
 *  2. provisioning works for a NON-superuser, NOBYPASSRLS owner role — the
 *     production shape — using nothing but `app.tenant_id` scoping (must-do
 *     B), and the same inserts fail without that scoping (so the dev
 *     superuser convenience is provably never load-bearing);
 *  3. a real better-auth session round-trips through authorize() /
 *     authorizeTenant() / authorizeAdmin() with correct 401/403 semantics.
 *
 * Requires `npm run services:up`; disposable dev credentials.
 */

const SCRATCH_DB = "weekroost_m1d_test";
// Cluster-global (dropped first on every run). Stands in for the production
// owner role: full DML on the migrated tables, but explicitly NOSUPERUSER
// and NOBYPASSRLS — exactly the properties FORCE'd RLS is supposed to bind.
const PROD_OWNER_ROLE = "weekroost_prov_test";

const SECRET = "m1d-test-secret-0123456789abcdef0123456789abcdef";
const PASSWORD = "correct-horse-battery";

let scratch: Scratch | undefined;
let handle: AuthHandle | undefined;
let provisioner: Provisioner | undefined;
let appScope: TenantScope | undefined;
let ownerSql: Sql | undefined;
let prodUrl: string | undefined;

/** Same host/database as the scratch owner URL, different credentials. */
function asRole(url: string, role: string): string {
  return url.replace(/^(postgres(?:ql)?:\/\/)[^@/]+@/, `$1${role}:${role}@`);
}

/**
 * Remove the stand-in role. DROP OWNED BY clears the role's grants/objects
 * in the CURRENT database only (and errors on an unknown role), so the
 * caller passes one connection per database the role may have touched.
 */
async function roleExists(db: Sql): Promise<boolean> {
  const rows = await db`select 1 from pg_roles where rolname = ${PROD_OWNER_ROLE}`;
  return rows.length > 0;
}

async function purgeRole(db: Sql, { dropRole = true } = {}): Promise<void> {
  if (!(await roleExists(db))) return;
  const id = db.identifier.bind(db);
  await db`drop owned by ${id(PROD_OWNER_ROLE)}`;
  if (dropRole) await db`drop role if exists ${id(PROD_OWNER_ROLE)}`;
}

beforeAll(async () => {
  scratch = await recreateScratch(SCRATCH_DB);
  handle = createAuthHandle({
    ownerUrl: scratch.ownerUrl,
    baseURL: "http://localhost:3000",
    secret: SECRET,
  });
  provisioner = createProvisioner(scratch.ownerUrl);
  appScope = createTenantScope(scratch.appUrl);
  ownerSql = postgres(scratch.ownerUrl, { max: 1 });

  // The stand-in production owner role (reset on every run). recreateScratch
  // has just recreated the scratch database, so its per-DB dependencies are
  // gone; purgeRole also clears stale grants in the dev database.
  await purgeRole(scratch.admin);
  await scratch.admin.unsafe(
    `create role ${PROD_OWNER_ROLE} login password '${PROD_OWNER_ROLE}' ` +
      `nosuperuser nocreatedb nocreaterole noinherit nobypassrls`,
  );
}, 90_000);

afterAll(async () => {
  await appScope?.end();
  await provisioner?.end();
  handle?.close();
  if (ownerSql) {
    // Clear the stand-in role's grants INSIDE the scratch db (per-database
    // objects) before attempting DROP ROLE, which refuses while any
    // dependency exists cluster-wide.
    await purgeRole(ownerSql, { dropRole: false });
    await ownerSql.end();
  }
  if (scratch) {
    // The CONNECT grant lives on the database object itself — revoke it
    // explicitly rather than trusting DROP OWNED BY's scope. Guarded: when
    // beforeAll failed before CREATE ROLE, an unguarded REVOKE would throw
    // and MASK the real failure (review finding).
    if (await roleExists(scratch.admin)) {
      const id = scratch.admin.identifier.bind(scratch.admin);
      await scratch.admin`revoke connect on database ${id(SCRATCH_DB)} from ${id(PROD_OWNER_ROLE)}`;
    }
    await purgeRole(scratch.admin);
    await dropScratch(scratch);
  }
}, 30_000);

/** Create a better-auth identity the way provisioning will: verified user +
 *  credential account, password hashed with better-auth's own hash. */
async function createIdentity(email: string): Promise<string> {
  const id = randomUUID();
  const hash = await hashPassword(PASSWORD);
  await ownerSql!`
    insert into "user" (id, name, email, email_verified)
    values (${id}, ${email}, ${email.toLowerCase()}, true)`;
  await ownerSql!`
    insert into account (id, account_id, provider_id, user_id, password)
    values (${randomUUID()}, ${id}, 'credential', ${id}, ${hash})`;
  return id;
}

/** Real sign-in through the better-auth API; returns request headers. */
async function signIn(email: string): Promise<Headers> {
  const res = await handle!.auth.api.signInEmail({
    body: { email, password: PASSWORD },
    asResponse: true,
  });
  expect(res.status, "sign-in succeeds").toBe(200);
  const cookie = res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  expect(cookie).toContain("session_token");
  return new Headers({ cookie });
}

const opts = () => ({ sessionAuth: handle!.auth, scope: appScope! });

describe("invite-only (PLAN §4)", () => {
  it("the public sign-up endpoint is closed", async () => {
    const res = await handle!.auth.api.signUpEmail({
      body: { email: "stranger@example.com", password: PASSWORD, name: "stranger" },
      asResponse: true,
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe("EMAIL_PASSWORD_SIGN_UP_DISABLED");
  });
});

describe("provisioning — the production role shape (M1d must-do B)", () => {
  it("a NON-superuser, NOBYPASSRLS owner can provision a tenant root", async () => {
    const userId = await createIdentity("admin-a@example.com");

    // Grant the stand-in production owner what a real one has: connect,
    // schema usage, full DML on the (already migrated) tables. NOTE: table
    // grants are per-database — these MUST run over a scratch-DB connection,
    // not the admin (dev-DB) connection (a dev-db GRANT silently misses the
    // scratch tables; found by the failure it causes).
    const id = scratch!.admin.identifier.bind(scratch!.admin);
    await scratch!.admin`grant connect on database ${id(SCRATCH_DB)} to ${id(PROD_OWNER_ROLE)}`;
    await ownerSql!`grant usage on schema public to ${id(PROD_OWNER_ROLE)}`;
    await ownerSql!`grant select, insert, update, delete on all tables in schema public to ${id(PROD_OWNER_ROLE)}`;

    prodUrl = asRole(scratch!.ownerUrl, PROD_OWNER_ROLE);
    const prodProvisioner = createProvisioner(prodUrl);
    try {
      const root = await prodProvisioner.provisionTenant({
        name: "Rivera Family",
        timezone: "America/Mazatlan",
        cabinName: "Pinecrest Cabin",
        adminUserIds: [userId],
      });

      // The root exists and is visible inside its own tenant scope.
      const counts = await appScope!.withTenant(root.tenantId, (tx) => tx`
        select
          (select count(*)::int from tenants) as tenants,
          (select count(*)::int from cabins) as cabins,
          (select count(*)::int from memberships) as memberships`);
      expect(counts[0]).toEqual({ tenants: 1, cabins: 1, memberships: 1 });

      const membership = await appScope!.withTenant(root.tenantId, (tx) =>
        tx`select role from memberships where user_id = ${userId}`,
      );
      expect(membership).toEqual([{ role: "admin" }]);

      // Another scope sees none of it (sanity: the GUC really scopes).
      const elsewhere = await appScope!.withTenant(randomUUID(), (tx) =>
        tx`select count(*)::int as tenants from tenants`,
      );
      expect(elsewhere[0].tenants).toBe(0);
    } finally {
      await prodProvisioner.end();
    }
  });

  it("the SAME inserts fail without the app.tenant_id scoping (no bypass)", async () => {
    // The point of the shape: success came from the GUC, never from a
    // superuser privilege. Without set_config, RLS binds this role and the
    // tenant-root insert is rejected by the policy.
    const raw = postgres(prodUrl!, { max: 1 });
    try {
      await expect(
        raw`insert into tenants (id, name) values (${randomUUID()}, 'Ungoverned')`,
      ).rejects.toThrow(/row-level security/);
    } finally {
      await raw.end();
    }
  });

  it("provisioning under the dev superuser works through the identical code path", async () => {
    const userId = await createIdentity("admin-b@example.com");
    const root = await provisioner!.provisionTenant({
      name: "Okafor Family",
      cabinName: "Birchwood Cabin",
      adminUserIds: [userId],
    });
    const cabins = await appScope!.withTenant(root.tenantId, (tx) =>
      tx`select name from cabins`,
    );
    expect(cabins).toEqual([{ name: "Birchwood Cabin" }]);
  });

  it("omitted timezone takes the column DEFAULT (UTC), never a literal", async () => {
    // The omit path: no timezone in the input → the tenants row must show
    // 'UTC' (review finding: an explicit `timezone: undefined` used to
    // reach the driver as the string "undefined").
    const userId = await createIdentity("admin-c@example.com");
    const root = await provisioner!.provisionTenant({
      name: "Lin Family",
      cabinName: "Juniper Cabin",
      adminUserIds: [userId],
    });
    const tenants = await appScope!.withTenant(root.tenantId, (tx) =>
      tx`select timezone from tenants`,
    );
    expect(tenants).toEqual([{ timezone: "UTC" }]);
  });

  it("provisioning requires existing identity (FK closes the hole)", async () => {
    const err = await provisioner!
      .provisionTenant({
        name: "Ghost Family",
        cabinName: "Ghost Cabin",
        adminUserIds: [randomUUID()],
      })
      .catch((e) => e);
    // drizzle wraps driver errors; the FK name lives on the cause.
    expect(String(err?.cause?.message ?? err)).toMatch(/memberships_user_id_user_id_fk/);
  });
});

describe("authorize() chokepoint", () => {
  let tenantId = "";
  const adminEmail = "admin-a2@example.com";
  const memberEmail = "member-a@example.com";

  beforeAll(async () => {
    const adminId = await createIdentity(adminEmail);
    const root = await provisioner!.provisionTenant({
      name: "Delgado Family",
      cabinName: "Alder Cabin",
      adminUserIds: [adminId],
    });
    tenantId = root.tenantId;

    // A plain member, added the way an invite-accept would: a membership
    // row written inside the tenant scope.
    const memberId = await createIdentity(memberEmail);
    await appScope!.withTenant(tenantId, (tx) =>
      tx`insert into memberships (tenant_id, user_id, role) values (${tenantId}, ${memberId}, 'member')`,
    );
  });

  it("no session → 401", async () => {
    const err = await authorize(new Headers(), opts()).catch((e) => e);
    expect(err).toBeInstanceOf(AuthzError);
    expect((err as AuthzError).status).toBe(401);
    expect((err as AuthzError).message).toMatch(/signed in/);
  });

  it("signed-in stranger with no membership → 403", async () => {
    await createIdentity("stranger-a@example.com");
    const stranger = await signIn("stranger-a@example.com");
    const err = await authorizeTenant(stranger, tenantId, opts()).catch((e) => e);
    expect(err).toBeInstanceOf(AuthzError);
    expect((err as AuthzError).status).toBe(403);
  });

  it("member resolves with their role; authorizeAdmin demands admin", async () => {
    const adminHeaders = await signIn(adminEmail);
    const admin = await authorizeTenant(adminHeaders, tenantId, opts());
    expect(admin).toMatchObject({ email: adminEmail, role: "admin" });

    const memberHeaders = await signIn(memberEmail);
    const member = await authorizeTenant(memberHeaders, tenantId, opts());
    expect(member.role).toBe("member");
    await expect(
      authorizeAdmin(memberHeaders, tenantId, opts()),
    ).rejects.toThrow(/admin role required/);
    await expect(authorizeAdmin(adminHeaders, tenantId, opts())).resolves.toMatchObject({
      role: "admin",
    });
  });

  it("a well-formed foreign tenant uuid resolves to no membership → 403", async () => {
    // RLS makes other tenants' membership rows invisible; the chokepoint
    // turns "invisible" into 403 — never a partial grant.
    const memberHeaders = await signIn(memberEmail);
    await expect(
      authorizeTenant(memberHeaders, randomUUID(), opts()),
    ).rejects.toThrow(/member/);
  });

  it("sign-out revokes the session (subsequent authorize → 401)", async () => {
    const headers = await signIn(adminEmail);
    await handle!.auth.api.signOut({ headers });
    await expect(authorize(headers, opts())).rejects.toThrow(/signed in/);
  });
});
