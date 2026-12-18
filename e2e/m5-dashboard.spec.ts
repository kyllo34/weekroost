import { randomUUID } from "node:crypto";

import { hashPassword } from "better-auth/crypto";
import { expect, test, type Browser } from "@playwright/test";
import postgres from "postgres";

import { OWNER_URL } from "../src/db/testenv";
import { SEED } from "./seed";

/**
 * The member-dashboard browser lane (M5a — PLAN §14 requires a committed
 * browser spec per UI milestone). Runs against the real `next start` server
 * and the dev database: the one surface the Vitest node lane cannot reach
 * (sessions, the authorizeTenant chokepoint, RLS-scoped reads and the actual
 * RSC render together).
 *
 * PROOF SPLIT (which half lives where):
 *  - The QUERY derivations (household scoping, the approver gate, resolve-on-
 *    holder, fail-closed refs) are proven table-driven in src/db/dashboard
 *    .test.ts against scratch Postgres; this spec proves the halves that ARE
 *    browser-only: the HTTP/session/RLS render of /t/[tenantId] for each actor
 *    class, the fail-closed anonymous page, the honest empty states over HTTP,
 *    cross-tenant leak checks and the admin-gated nav link.
 *  - FIXTURE REALISM: pending approval state lives in BookingWorkflow (the
 *    standing rule), so a live Temporal run cannot be awaited inside a browser
 *    lane — the spec seeds exactly what the M4 notification pipeline leaves
 *    behind for an open request (the approval_requested row + its T−2 d
 *    reminder with the producer-stamped deadline, plus the fan-out copies every
 *    member receives), which is what listApprovalQueue derives from.
 *
 * Weeks are computed relative to the RUN DAY (the upcoming/past flags compare
 * against the server's real clock), so the fixtures stay meaningful whenever
 * the lane runs. Idempotent: own id block, delete-before-insert.
 */

const FIX = {
  tenantMain: "e2e0e2e0-9000-4000-8000-00000000000a", // Maple Family
  tenantOther: "e2e0e2e0-9000-4000-8000-00000000000b", // Willow Family
  anchorUser: "e2e0e2e0-a000-4000-8000-00000000000a", // admin + anchors lineMaple
  approverUser: "e2e0e2e0-a000-4000-8000-00000000000b", // member, anchors lineApprove
  plainUser: "e2e0e2e0-a000-4000-8000-00000000000c", // member, NO line
  otherUser: "e2e0e2e0-a000-4000-8000-00000000000d", // admin of tenantOther
  cabinMain: "e2e0e2e0-b000-4000-8000-00000000000a", // referenced by payloadRef only
  cabinOther: "e2e0e2e0-b000-4000-8000-00000000000b",
  anchorEmail: "aria@e2e.example.com",
  approverEmail: "bram@e2e.example.com",
  plainEmail: "cleo@e2e.example.com",
  otherEmail: "dane@e2e.example.com",
  password: SEED.password, // the fixed disposable lane password
  cabinMainName: "Maple Cabin",
  cabinOtherName: "Willow Cabin",
} as const;

/* ── UTC week arithmetic mirroring src/domain/weeks.ts (that module is owned
 * elsewhere; the spec stays self-contained rather than importing private
 * helpers it does not export). */
function isoDay(date: Date): number {
  return ((date.getUTCDay() + 6) % 7) + 1;
}
function addDays(date: Date, days: number): Date {
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + days),
  );
}
function formatWeek(date: Date): string {
  return date.toISOString().slice(0, 10);
}
function parseWeek(weekStart: string): Date {
  return new Date(`${weekStart}T00:00:00Z`);
}

/** Fixture weeks straddling the run day: past / this / next / approval-target. */
const WEEKS = (() => {
  const now = new Date();
  const thisWeek = formatWeek(addDays(now, 2 - isoDay(now))); // current Tuesday
  return {
    past: formatWeek(addDays(parseWeek(thisWeek), -7)),
    this: thisWeek,
    next: formatWeek(addDays(parseWeek(thisWeek), 7)),
    approval: formatWeek(addDays(parseWeek(thisWeek), 14)),
    otherPast: formatWeek(addDays(parseWeek(thisWeek), -7)),
  };
})();

/** The reminder's producer-stamped answer deadline (a plausible instant). */
const ANSWER_DEADLINE = new Date(Date.now() + 5 * 86_400_000).toISOString();

/** Composed EXACTLY as composeNotification would, so rendered copy is
 *  production-identical (the UI renders stored payloads, never recomposes). */
const APPROVAL_PAYLOAD = {
  title: `Approval needed — week of ${WEEKS.approval}`,
  body: "A booking request needs an answer within the 7-day window.",
};
const REMINDER_PAYLOAD = {
  title: `Reminder — week of ${WEEKS.approval}`,
  body: "The booking request is still awaiting an answer; it expires when the 7-day window lapses.",
  dueAt: ANSWER_DEADLINE,
};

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
async function cleanM5Fixtures(): Promise<void> {
  await withOwnerSql(async (sql) => {
    const tenants = [FIX.tenantMain, FIX.tenantOther];
    await sql`delete from notification_deliveries where tenant_id in ${sql(tenants)}`;
    await sql`delete from week_reservations where tenant_id in ${sql(tenants)}`;
    await sql`delete from households where tenant_id in ${sql(tenants)}`;
    await sql`delete from cabins where tenant_id in ${sql(tenants)}`;
    await sql`delete from memberships where tenant_id in ${sql(tenants)}`;
    await sql`delete from tenants where id in ${sql(tenants)}`;
    const users = [FIX.anchorUser, FIX.approverUser, FIX.plainUser, FIX.otherUser];
    await sql`delete from session where user_id in ${sql(users)}`;
    await sql`delete from account where user_id in ${sql(users)}`;
    await sql`delete from "user" where id in ${sql(users)}`;
  });
}

/** Seed both tenants, the four fictional identities, the durable weeks and
 *  the notification trail of ONE open approval request on lineApprove's week:
 *  the request itself + its reminder (for the approver) AND the fan-out
 *  copies every member receives — the approver gate must hide those from
 *  everyone but the owning line's anchor. tenantOther owns only a PAST
 *  confirmed week, so its dashboard exercises all three empty states. */
async function seedM5Fixtures(): Promise<void> {
  await cleanM5Fixtures();
  await withOwnerSql(async (sql) => {
    const hash = await hashPassword(FIX.password);
    for (const [id, email] of [
      [FIX.anchorUser, FIX.anchorEmail],
      [FIX.approverUser, FIX.approverEmail],
      [FIX.plainUser, FIX.plainEmail],
      [FIX.otherUser, FIX.otherEmail],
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
        (${FIX.tenantMain}, 'Maple Family', 'America/Mazatlan'),
        (${FIX.tenantOther}, 'Willow Family', 'America/Mazatlan')`;
    await sql`
      insert into cabins (id, tenant_id, name) values
        (${FIX.cabinMain}, ${FIX.tenantMain}, ${FIX.cabinMainName}),
        (${FIX.cabinOther}, ${FIX.tenantOther}, ${FIX.cabinOtherName})`;
    await sql`
      insert into households (id, tenant_id, name, anchor_user_id) values
        ('e2e0e2e0-c000-4000-8000-00000000000a', ${FIX.tenantMain}, 'Maple — Aria line', ${FIX.anchorUser}),
        ('e2e0e2e0-c000-4000-8000-00000000000b', ${FIX.tenantMain}, 'Ash — Bram line', ${FIX.approverUser}),
        ('e2e0e2e0-c000-4000-8000-00000000000c', ${FIX.tenantOther}, 'Willow — Dane line', ${FIX.otherUser})`;
    await sql`
      insert into memberships (tenant_id, user_id, role) values
        (${FIX.tenantMain}, ${FIX.anchorUser}, 'admin'),
        (${FIX.tenantMain}, ${FIX.approverUser}, 'member'),
        (${FIX.tenantMain}, ${FIX.plainUser}, 'member'),
        (${FIX.tenantOther}, ${FIX.otherUser}, 'admin')`;

    const lineMaple = "e2e0e2e0-c000-4000-8000-00000000000a";
    const lineAsh = "e2e0e2e0-c000-4000-8000-00000000000b";
    const lineWillow = "e2e0e2e0-c000-4000-8000-00000000000c";

    // Durable weeks: the anchor holds a past + the current week on Maple's
    // cabin; Bram's line holds the OPEN approval-target week (unheld — the
    // request is pending in the workflow, nothing written); Cleo's line has
    // nothing; tenant Other owns one PAST confirmed week (empty-state proof).
    await sql`
      insert into week_reservations
        (tenant_id, cabin_id, household_id, owner_user_id, consent_mode, week_start) values
        (${FIX.tenantMain}, ${FIX.cabinMain}, ${lineMaple}, ${FIX.anchorUser}, 'auto', ${WEEKS.past}),
        (${FIX.tenantMain}, ${FIX.cabinMain}, ${lineMaple}, ${FIX.anchorUser}, 'auto', ${WEEKS.this}),
        (${FIX.tenantMain}, ${FIX.cabinMain}, ${lineMaple}, null, 'auto', ${WEEKS.next}),
        (${FIX.tenantMain}, ${FIX.cabinMain}, ${lineAsh}, null, 'approval', ${WEEKS.approval}),
        (${FIX.tenantOther}, ${FIX.cabinOther}, ${lineWillow}, ${FIX.otherUser}, 'auto', ${WEEKS.otherPast})`;

    // The approval-request trail (what the M4 pipeline leaves behind):
    // the request + reminder for the APPROVER, and the fan-out reminder every
    // member receives (the approver gate must hide those from non-approvers).
    const ref = `booking:${FIX.cabinMain}:${WEEKS.approval}`;
    const askedAt = new Date(Date.now() - 3 * 86_400_000);
    const remindedAt = new Date(Date.now() - 1 * 86_400_000);
    // Dedupe keys are composed as WHOLE strings (production shape:
    // week:event:channel:recipient) — never concatenated from bind params.
    const dedupeApproverRequest = `${WEEKS.approval}:approval_requested:in_app:${FIX.approverUser}`;
    const dedupeApproverReminder = `${WEEKS.approval}:reminder:in_app:${FIX.approverUser}`;
    await sql`
      insert into notification_deliveries
        (id, tenant_id, user_id, kind, channel, state, payload, payload_ref,
         attempts, last_error, next_attempt_at, dedupe_key, actor_user_id,
         read_at, created_at)
      values
        ('e2e0e2e0-d000-4000-8000-00000000000a', ${FIX.tenantMain}, ${FIX.approverUser},
         'approval_requested', 'in_app', 'delivered',
         ${JSON.stringify(APPROVAL_PAYLOAD)}::jsonb, ${ref},
         0, null, null, ${dedupeApproverRequest}, null, null, ${askedAt})`;
    await sql`
      insert into notification_deliveries
        (id, tenant_id, user_id, kind, channel, state, payload, payload_ref,
         attempts, last_error, next_attempt_at, dedupe_key, actor_user_id,
         read_at, created_at)
      values
        ('e2e0e2e0-d000-4000-8000-00000000000b', ${FIX.tenantMain}, ${FIX.approverUser},
         'reminder', 'in_app', 'delivered',
         ${JSON.stringify(REMINDER_PAYLOAD)}::jsonb, ${ref},
         0, null, null, ${dedupeApproverReminder}, null, null, ${remindedAt})`;
    for (const [fanOutId, fanOutUser] of [
      ["e2e0e2e0-d000-4000-8000-00000000000c", FIX.anchorUser],
      ["e2e0e2e0-d000-4000-8000-00000000000d", FIX.plainUser],
    ] as const) {
      const dedupeFanOut = `${WEEKS.approval}:reminder:in_app:${fanOutUser}`;
      await sql`
        insert into notification_deliveries
          (id, tenant_id, user_id, kind, channel, state, payload, payload_ref,
           attempts, last_error, next_attempt_at, dedupe_key, actor_user_id,
           read_at, created_at)
        values
          (${fanOutId}, ${FIX.tenantMain}, ${fanOutUser},
           'reminder', 'in_app', 'delivered',
           ${JSON.stringify(REMINDER_PAYLOAD)}::jsonb, ${ref},
           0, null, null, ${dedupeFanOut}, null, null, ${remindedAt})`;
    }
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

test.beforeAll(async () => {
  await seedM5Fixtures();
});

test.afterAll(async () => {
  await cleanM5Fixtures();
});

const dashboardPath = `/t/${FIX.tenantMain}`;
const otherDashboardPath = `/t/${FIX.tenantOther}`;

test.describe("dashboard — household scoping over HTTP", () => {
  test("an anchor sees ONLY their household's weeks, soonest-first panels", async ({
    browser,
  }) => {
    const context = await signedInContext(browser, FIX.anchorEmail);
    const page = await context.newPage();
    const res = await page.goto(dashboardPath);
    expect(res?.status()).toBe(200);

    // MY WEEKS: the anchor's own line — past (flagged), this week (held by
    // them), next week (unheld). The OTHER line's approval-target week must
    // NOT appear here even though it exists in the tenant.
    const myWeeks = page.getByTestId("my-weeks");
    await expect(myWeeks).toBeVisible();
    await expect(
      myWeeks.locator(`[data-week-start="${WEEKS.past}"]`),
    ).toHaveCount(1);
    await expect(
      myWeeks.locator(`[data-week-start="${WEEKS.this}"]`),
    ).toContainText("Yours");
    await expect(
      myWeeks.locator(`[data-week-start="${WEEKS.next}"]`),
    ).toContainText("Unheld");
    await expect(
      myWeeks.locator(`[data-week-start="${WEEKS.approval}"]`),
    ).toHaveCount(0);

    // UPCOMING: confirmed only — the past week and the unheld weeks drop out.
    await expect(page.getByTestId("upcoming-item")).toHaveCount(1);
    await expect(page.getByTestId("upcoming-item")).toHaveAttribute(
      "data-week-start",
      WEEKS.this,
    );

    // Tenant boundary: nothing of the other tenant renders here.
    await expect(page.locator("body")).not.toContainText(FIX.cabinOtherName);

    await context.close();
  });

  test("a member without a lineage link gets the honest empty states", async ({
    browser,
  }) => {
    const context = await signedInContext(browser, FIX.plainEmail);
    const page = await context.newPage();
    await page.goto(dashboardPath);

    // No household link → no personal weeks (never widened to tenant-wide).
    await expect(page.getByTestId("my-weeks")).toContainText(
      "No weeks are tied to your family line yet",
    );
    await expect(page.getByTestId("my-week-item")).toHaveCount(0);
    // And no approvals — they received the fan-out reminder but are NOT the
    // owning line's anchor, so the approver gate hides it over HTTP too.
    await expect(page.getByTestId("approval-queue")).toContainText(
      "Nothing needs your approval right now",
    );
    await expect(page.getByTestId("approval-item")).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText(APPROVAL_PAYLOAD.title);

    // UPCOMING is tenant-wide by design: they SEE the confirmed current week.
    await expect(page.getByTestId("upcoming-item")).toHaveCount(1);

    await context.close();
  });
});

test.describe("dashboard — the approval panel", () => {
  test("lists the seeded pending booking for the RIGHT approver only", async ({
    browser,
  }) => {
    // Two sign-ins in this test — give the rate-limiter retry loop headroom.
    test.slow();
    // Bram anchors the line whose week carries the open request: he sees it.
    const approverContext = await signedInContext(browser, FIX.approverEmail);
    const page = await approverContext.newPage();
    await page.goto(dashboardPath);

    const queue = page.getByTestId("approval-queue");
    await expect(queue).toBeVisible();
    const item = page.locator(
      `[data-testid="approval-item"][data-week-start="${WEEKS.approval}"]`,
    );
    await expect(item).toHaveCount(1);
    await expect(item).toContainText("Needs your answer");
    await expect(item).toContainText("answer by"); // the stamped deadline renders
    await expect(item).toContainText("2 events"); // request + reminder merged
    // Links to the answer seam (the inbox) — the href carries the path.
    await expect(item).toContainText("Open the request in your inbox");
    await expect(item.locator("a")).toHaveAttribute(
      "href",
      `/t/${FIX.tenantMain}/inbox`,
    );
    await approverContext.close();

    // The anchor RECEIVED the fan-out reminder for the same week but is not
    // its approver: the panel must stay empty for them.
    const anchorContext = await signedInContext(browser, FIX.anchorEmail);
    const anchorPage = await anchorContext.newPage();
    await anchorPage.goto(dashboardPath);
    await expect(anchorPage.getByTestId("approval-item")).toHaveCount(0);
    await expect(anchorPage.locator("body")).not.toContainText(
      APPROVAL_PAYLOAD.title,
    );
    await anchorContext.close();
  });
});

test.describe("dashboard — fail-closed companions", () => {
  test("anonymous visitors get the fail-closed page, not data", async ({ page }) => {
    const res = await page.goto(dashboardPath);
    expect(res?.status()).toBe(200); // fail-closed message, not a server error
    await expect(page.getByText("Not signed in.")).toBeVisible();

    // No panel mounts at all — no partial render behind the message.
    await expect(page.getByTestId("my-weeks")).toHaveCount(0);
    await expect(page.getByTestId("approval-queue")).toHaveCount(0);
    await expect(page.getByTestId("upcoming-bookings")).toHaveCount(0);
    await expect(page.getByTestId("tenant-nav")).toHaveCount(0);
    // Leak checks: neither tenant's cabin names nor any fixture week renders.
    await expect(page.locator("body")).not.toContainText(FIX.cabinMainName);
    await expect(page.locator("body")).not.toContainText(FIX.cabinOtherName);
    await expect(page.locator("body")).not.toContainText(WEEKS.this);
    await expect(page.locator("body")).not.toContainText(APPROVAL_PAYLOAD.title);
  });

  test("a foreign tenant's dashboard leaks nothing of the host tenant", async ({
    browser,
  }) => {
    const context = await signedInContext(browser, FIX.otherEmail);
    const page = await context.newPage();
    await page.goto(otherDashboardPath);

    // Their own past week renders (with the Past flag) …
    await expect(
      page.getByTestId("my-weeks").locator(`[data-week-start="${WEEKS.otherPast}"]`),
    ).toContainText("Past");
    // … their upcoming panel is EMPTY (their only booking ended) …
    await expect(page.getByTestId("upcoming-bookings")).toContainText(
      "No confirmed stays are coming up yet",
    );
    // … and NOTHING of the host tenant surfaces (different cabin, different
    // weeks, different approval copy).
    await expect(page.locator("body")).not.toContainText(FIX.cabinMainName);
    await expect(page.locator("body")).not.toContainText(WEEKS.approval);
    await expect(page.locator("body")).not.toContainText(APPROVAL_PAYLOAD.title);

    await context.close();
  });
});

test.describe("dashboard — navigation gating", () => {
  test("admins see the DLQ nav link; members do not", async ({ browser }) => {
    const adminContext = await signedInContext(browser, FIX.anchorEmail);
    const adminPage = await adminContext.newPage();
    await adminPage.goto(dashboardPath);
    await expect(
      adminPage.getByTestId("tenant-nav-link").filter({ hasText: "Deliveries & DLQ" }),
    ).toHaveCount(1);
    await adminContext.close();

    const memberContext = await signedInContext(browser, FIX.plainEmail);
    const memberPage = await memberContext.newPage();
    await memberPage.goto(dashboardPath);
    await expect(memberPage.getByTestId("tenant-nav")).toBeVisible();
    await expect(
      memberPage.getByTestId("tenant-nav-link").filter({ hasText: "Deliveries & DLQ" }),
    ).toHaveCount(0);
    // The member-visible set still renders.
    await expect(
      memberPage.getByTestId("tenant-nav-link").filter({ hasText: "Inbox" }),
    ).toHaveCount(1);
    await memberContext.close();
  });
});