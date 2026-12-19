import { randomUUID } from "node:crypto";
import net from "node:net";

import { hashPassword } from "better-auth/crypto";
import { expect, test, type Browser } from "@playwright/test";
import postgres from "postgres";

import { OWNER_URL } from "../src/db/testenv";
import { SEED } from "./seed";

/**
 * The annual-draft browser lane (M5b-2 Phase 3 — PLAN §14: every UI milestone
 * ships a committed browser spec). Runs against the real `next start` server
 * and the dev database: sessions, the authorize chokepoints, RLS-scoped reads
 * and the actual RSC render together — the surface the Vitest node lane cannot
 * reach.
 *
 * PROOF SPLIT (same discipline as M4/M5a):
 *  - Timing, replay, persistence and publish semantics are proven in
 *    src/workflows/annualDraft.test.ts (time-skipping server + real-pipeline
 *    pair) and src/activities/annualDraft.test.ts; the pick FORM rendering is
 *    pinned node-lane in draft-view.test.tsx. A live Temporal run CANNOT be
 *    awaited inside this lane (the docker daemon is unreachable here; port
 *    7233 is probed, never assumed), so the fixtures seed exactly what the
 *    data plane leaves behind MID-DRAFT: an open draft row + its durable pick
 *    receipts — which is what the board's fallback projection derives.
 *  - This spec proves the browser-only halves: the HTTP/session/RLS render of
 *    /t/[tenantId]/draft and /t/[tenantId]/draft/admin for each actor class,
 *    the fail-closed anonymous pages, the member 403 on the trigger surface,
 *    the honest "live state unavailable" fallback (with NO timing claim), the
 *    pick-form gating (no live source ⇒ no form), the nav gating, and the
 *    admin trigger's honest outcome notice over a real form POST.
 *
 * The Temporal port is PROBE'd in beforeAll: every assertion holds whether or
 * not a server listens (no run exists for the fixture season either way, so
 * the board stays on its durable projection); only the start-attempt notice
 * branches on the probe result — both branches are honest outcomes.
 *
 * Idempotent: own id block (9100-series), delete-before-insert.
 */

const FIX = {
  tenantDraft: "e2e0e2e0-9100-4000-8000-00000000000a", // Ashwood Family
  adminUser: "e2e0e2e0-9100-a000-4000-00000000000a", // admin, anchors lineA
  memberUser: "e2e0e2e0-9100-a000-4000-00000000000c", // member, NO line
  adminEmail: "erin@e2e.example.com",
  memberEmail: "elio@e2e.example.com",
  password: SEED.password, // the fixed disposable lane password
  lineA: "Ashwood — Erin line",
  lineB: "Basin — Blank line",
  lineC: "Cedar — Cold line",
  householdA: "e2e0e2e0-9100-c000-4000-00000000000a", // anchored (admin)
  householdB: "e2e0e2e0-9100-c000-4000-00000000000b", // anchor-less
  householdC: "e2e0e2e0-9100-c000-4000-00000000000c", // anchor-less
  draft: "e2e0e2e0-9100-d000-4000-00000000000a",
} as const;

/** Season 2027 (a 52-week ISO season; the same canonical Tuesdays the seed
 *  universe uses). Three households → the machine rotation for 2027 orders
 *  them [B, C, A] (canonical sort + the (i + seasonYear) % count slot rule) —
 *  assertions key off data-household attributes, never positional luck. */
const SEASON = 2027;
const WEEK_A1 = "2027-01-05"; // picked by lineA
const WEEK_A2 = "2027-01-12"; // picked by lineA
const WEEK_C1 = "2027-01-19"; // fallback-held by lineC (expired session)

type OwnerSql = ReturnType<typeof postgres>;

async function withOwnerSql<T>(fn: (sql: OwnerSql) => Promise<T>): Promise<T> {
  const sql = postgres(OWNER_URL, { max: 1 });
  try {
    return await fn(sql);
  } finally {
    await sql.end();
  }
}

/** Drop ONLY this spec's fixture rows (children first; scoped to the FIX id
 *  block so reruns are deterministic no matter how a previous run ended). */
async function cleanM5bFixtures(): Promise<void> {
  await withOwnerSql(async (sql) => {
    const tenants = [FIX.tenantDraft];
    await sql`delete from annual_draft_picks where tenant_id in ${sql(tenants)}`;
    await sql`delete from annual_drafts where tenant_id in ${sql(tenants)}`;
    await sql`delete from households where tenant_id in ${sql(tenants)}`;
    await sql`delete from memberships where tenant_id in ${sql(tenants)}`;
    await sql`delete from tenants where id in ${sql(tenants)}`;
    const users = [FIX.adminUser, FIX.memberUser];
    await sql`delete from session where user_id in ${sql(users)}`;
    await sql`delete from account where user_id in ${sql(users)}`;
    await sql`delete from "user" where id in ${sql(users)}`;
  });
}

/** Seed the tenant, the two identities and the MID-DRAFT durable state: one
 *  open draft row, lineA's picked receipts (two weeks) and lineC's expired
 *  fallback receipt. lineB stays pending — the rotation's first pending turn.
 *  This is EXACTLY what the board's fallback projection renders when the
 *  workflow side is unreachable (the lane's standing condition). */
async function seedM5bFixtures(): Promise<void> {
  await cleanM5bFixtures();
  await withOwnerSql(async (sql) => {
    const hash = await hashPassword(FIX.password);
    for (const [id, email] of [
      [FIX.adminUser, FIX.adminEmail],
      [FIX.memberUser, FIX.memberEmail],
    ] as const) {
      await sql`
        insert into "user" (id, name, email, email_verified)
        values (${id}, ${email}, ${email}, true)`;
      await sql`
        insert into account (id, account_id, provider_id, user_id, password)
        values (${randomUUID()}, ${id}, 'credential', ${id}, ${hash})`;
    }

    await sql`
      insert into tenants (id, name, timezone) values
        (${FIX.tenantDraft}, 'Ashwood Family', 'America/Mazatlan')`;
    await sql`
      insert into households (id, tenant_id, name, anchor_user_id) values
        (${FIX.householdA}, ${FIX.tenantDraft}, ${FIX.lineA}, ${FIX.adminUser}),
        (${FIX.householdB}, ${FIX.tenantDraft}, ${FIX.lineB}, null),
        (${FIX.householdC}, ${FIX.tenantDraft}, ${FIX.lineC}, null)`;
    await sql`
      insert into memberships (tenant_id, user_id, role) values
        (${FIX.tenantDraft}, ${FIX.adminUser}, 'admin'),
        (${FIX.tenantDraft}, ${FIX.memberUser}, 'member')`;

    // The open draft row + its durable receipts (what publishDraft would
    // replay; the board projects them while the workflow side is away).
    const deadline = new Date(Date.now() + 3 * 86_400_000);
    await sql`
      insert into annual_drafts
        (id, tenant_id, season_year, status, session_deadline, started_by)
      values
        (${FIX.draft}, ${FIX.tenantDraft}, ${SEASON}, 'collecting', ${deadline}, ${FIX.adminUser})`;
    const pickedAt = new Date(Date.now() - 2 * 86_400_000);
    const fallbackAt = new Date(Date.now() - 1 * 86_400_000);
    await sql`
      insert into annual_draft_picks
        (tenant_id, draft_id, household_id, week_start, source, submitted_at) values
        (${FIX.tenantDraft}, ${FIX.draft}, ${FIX.householdA}, ${WEEK_A1}, 'picked', ${pickedAt}),
        (${FIX.tenantDraft}, ${FIX.draft}, ${FIX.householdA}, ${WEEK_A2}, 'picked', ${pickedAt}),
        (${FIX.tenantDraft}, ${FIX.draft}, ${FIX.householdC}, ${WEEK_C1}, 'fallback', ${fallbackAt})`;
  });
}

/** Probe the Temporal frontend port (NEVER assume: env-notes standing rule).
 *  True only when something actually accepts connections right now. */
function probeTemporal(): Promise<boolean> {
  const address = process.env.TEMPORAL_ADDRESS ?? "localhost:7233";
  const [host, portPart] = address.split(":");
  const port = Number(portPart ?? "7233");
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: host || "localhost", port });
    const done = (up: boolean): void => {
      socket.destroy();
      resolve(up);
    };
    socket.setTimeout(1_500);
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.once("timeout", () => done(false));
  });
}

/** Sign a real better-auth session through the running app (retry loop absorbs
 *  the built-in sign-in rate limit — same pattern as the sibling specs). */
async function signedInContext(browser: Browser, email: string) {
  const context = await browser.newContext();
  let ok = false;
  let lastStatus = 0;
  for (let attempt = 0; attempt < 4 && !ok; attempt += 1) {
    if (attempt > 0) {
      await new Promise((r) => setTimeout(r, 5_000));
    }
    const res = await context.request.post("/api/auth/sign-in/email", {
      data: { email, password: FIX.password },
    });
    ok = res.ok();
    lastStatus = res.status();
  }
  expect(ok, `sign-in as ${email} (last status ${lastStatus})`).toBe(true);
  return context;
}

let temporalUp = false;

test.beforeAll(async () => {
  await seedM5bFixtures();
  temporalUp = await probeTemporal();
});

test.afterAll(async () => {
  await cleanM5bFixtures();
});

const draftPath = `/t/${FIX.tenantDraft}/draft?season=${SEASON}`;
const adminPath = `/t/${FIX.tenantDraft}/draft/admin`;

test.describe("draft routes — fail-closed companions", () => {
  test("anonymous visitors get the fail-closed page, not data", async ({ page }) => {
    const res = await page.goto(draftPath);
    expect(res?.status()).toBe(200); // fail-closed message, not a server error
    await expect(page.getByText("Not signed in.")).toBeVisible();

    // Nothing mounts behind the message — no board, no form, no nav.
    await expect(page.getByTestId("draft-board")).toHaveCount(0);
    await expect(page.getByTestId("draft-pick-form")).toHaveCount(0);
    await expect(page.getByTestId("tenant-nav")).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText(FIX.lineA);
    await expect(page.locator("body")).not.toContainText(WEEK_A1);
  });

  test("anonymous visitors cannot see the trigger surface either", async ({ page }) => {
    const res = await page.goto(adminPath);
    expect(res?.status()).toBe(200);
    await expect(page.getByText("Not signed in.")).toBeVisible();
    await expect(page.getByTestId("draft-admin-form")).toHaveCount(0);
    await expect(page.getByTestId("draft-season-list")).toHaveCount(0);
  });

  test("a member reaching the trigger surface gets the fail-closed 403", async ({
    browser,
  }) => {
    const context = await signedInContext(browser, FIX.memberEmail);
    const page = await context.newPage();

    const res = await page.goto(adminPath);
    expect(res?.status()).toBe(200); // the message, not a crash
    await expect(page.getByText("Tenant admin role required.")).toBeVisible();
    await expect(page.getByTestId("draft-admin-form")).toHaveCount(0);
    await expect(page.getByTestId("draft-season-list")).toHaveCount(0);

    // …while the MEMBER board itself renders normally (same session).
    await page.goto(draftPath);
    await expect(page.getByTestId("draft-board")).toBeVisible();

    await context.close();
  });
});

test.describe("draft board — the durable fallback render", () => {
  test("a member sees the receipts projection WITH the honest unavailability note", async ({
    browser,
  }) => {
    const context = await signedInContext(browser, FIX.memberEmail);
    const page = await context.newPage();
    await page.goto(draftPath);

    const board = page.getByTestId("draft-board");
    await expect(board).toBeVisible();
    await expect(board).toContainText(`Season ${SEASON}`);

    // Source honesty: no live workflow query in this lane ⇒ the note renders
    // and NO timing is claimed (the workflow owns deadlines; nothing is guessed).
    const unavailable = page.getByTestId("draft-live-unavailable");
    await expect(unavailable).toBeVisible();
    await expect(unavailable).toContainText("Live draft state unavailable");
    await expect(page.getByTestId("draft-deadline")).toHaveCount(0);
    await expect(page.getByTestId("draft-opening")).toHaveCount(0);

    // Every household renders with its projected session state — keyed off
    // data-household, never positional luck (the rotation is the machine's).
    const rows = page.getByTestId("draft-session-row");
    await expect(rows).toHaveCount(3);
    const rowA = page.locator(
      `[data-testid="draft-session-row"][data-household="${FIX.householdA}"]`,
    );
    await expect(rowA).toContainText(FIX.lineA);
    await expect(rowA).toContainText("picked");
    await expect(rowA).toContainText("2 weeks");
    const rowB = page.locator(
      `[data-testid="draft-session-row"][data-household="${FIX.householdB}"]`,
    );
    await expect(rowB).toContainText("waiting its turn");
    const rowC = page.locator(
      `[data-testid="draft-session-row"][data-household="${FIX.householdC}"]`,
    );
    await expect(rowC).toContainText("window lapsed (fallback)");
    await expect(rowC).toContainText("1 week");

    // Gating: with no live source there is NO pick form to submit through —
    // the honest half of the machine-verdict gate (the form's own rendering is
    // pinned node-lane in draft-view.test.tsx).
    await expect(page.getByTestId("draft-pick-form")).toHaveCount(0);
    // Rejections live in workflow history, not the DB: none render here.
    await expect(page.getByTestId("draft-rejections")).toHaveCount(0);

    await context.close();
  });
});

test.describe("draft admin — navigation, listing and the honest trigger", () => {
  test("the nav split: everyone sees the Draft board entry; only admins the Annual draft trigger", async ({
    browser,
  }) => {
    // Two sign-ins in this test — give the rate-limiter retry loop headroom.
    test.slow();
    const dashboardPath = `/t/${FIX.tenantDraft}`;

    const adminContext = await signedInContext(browser, FIX.adminEmail);
    const adminPage = await adminContext.newPage();
    await adminPage.goto(dashboardPath);
    // The member-visible BOARD entry renders for the admin too …
    const adminBoardLink = adminPage
      .getByTestId("tenant-nav-link")
      .filter({ hasText: "Draft board" });
    await expect(adminBoardLink).toHaveCount(1);
    await expect(adminBoardLink).toHaveAttribute(
      "href",
      `/t/${FIX.tenantDraft}/draft`,
    );
    // … and the admin-only TRIGGER entry points at its own gated route.
    const adminTriggerLink = adminPage
      .getByTestId("tenant-nav-link")
      .filter({ hasText: "Annual draft" });
    await expect(adminTriggerLink).toHaveCount(1);
    await expect(adminTriggerLink).toHaveAttribute(
      "href",
      `/t/${FIX.tenantDraft}/draft/admin`,
    );
    await adminContext.close();

    const memberContext = await signedInContext(browser, FIX.memberEmail);
    const memberPage = await memberContext.newPage();
    await memberPage.goto(dashboardPath);
    await expect(memberPage.getByTestId("tenant-nav")).toBeVisible();
    // The member HAS a nav path to the board they legitimately use …
    const memberBoardLink = memberPage
      .getByTestId("tenant-nav-link")
      .filter({ hasText: "Draft board" });
    await expect(memberBoardLink).toHaveCount(1);
    await expect(memberBoardLink).toHaveAttribute(
      "href",
      `/t/${FIX.tenantDraft}/draft`,
    );
    // … but NOT the admin-only trigger entry.
    await expect(
      memberPage.getByTestId("tenant-nav-link").filter({ hasText: "Annual draft" }),
    ).toHaveCount(0);
    // The member-visible set still renders.
    await expect(
      memberPage.getByTestId("tenant-nav-link").filter({ hasText: "Inbox" }),
    ).toHaveCount(1);
    await memberContext.close();
  });

  test("the trigger surface lists seasons, empties honestly elsewhere and reports the start outcome", async ({
    browser,
  }) => {
    const context = await signedInContext(browser, FIX.adminEmail);
    const page = await context.newPage();
    await page.goto(adminPath);

    // The form + the season listing over HTTP.
    await expect(page.getByTestId("draft-admin-form")).toBeVisible();
    const seasonRow = page
      .getByTestId("draft-season-row")
      .filter({ hasText: String(SEASON) });
    await expect(seasonRow).toHaveCount(1);
    await expect(seasonRow).toContainText("collecting");
    await expect(seasonRow.locator("a")).toHaveAttribute(
      "href",
      `/t/${FIX.tenantDraft}/draft?season=${SEASON}`,
    );

    // An unknown season empties honestly (and offers the admin the open link).
    await page.goto(`/t/${FIX.tenantDraft}/draft?season=2099`);
    const empty = page.getByTestId("draft-empty");
    await expect(empty).toBeVisible();
    await expect(empty).toContainText("No draft has been opened for season 2099 yet");
    await expect(empty.locator("a")).toHaveAttribute("href", adminPath);

    // The real form POST: the trigger runs server-side and comes back with an
    // honest notice EITHER WAY — started/already-running when a server answers,
    // the bounded-unreachable notice when it does not (this lane's condition).
    await page.goto(adminPath);
    await page.fill("#draft-season-year", "2031");
    await page.getByRole("button", { name: "Open draft run" }).click();
    await expect(page).toHaveURL(/\/draft\/admin\?notice=/);
    const notice = page.getByTestId("draft-notice");
    await expect(notice).toBeVisible();
    await expect(notice).toContainText("season 2031");
    if (!temporalUp) {
      await expect(notice).toContainText("Could not reach the draft service");
      await expect(notice).toContainText("Nothing was started");
    }

    await context.close();
  });
});