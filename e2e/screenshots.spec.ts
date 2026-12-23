import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";

import { hashPassword } from "better-auth/crypto";
import { expect, test, type Browser, type Page } from "@playwright/test";
import postgres from "postgres";

import { OWNER_URL } from "../src/db/testenv";
import { SEED } from "./seed";

/**
 * The README showcase captures (M7 — the three screenshots docs/screenshots/
 * ships with the README's "See it" tour). This spec is an ARTIFACT CAPTURE
 * lane, not a correctness gate: every test first asserts the exact UI state
 * its sibling spec proves (m5-dashboard.spec.ts, m5b2-draft.spec.ts), THEN
 * writes the viewport-sized PNG. A capture that silently drifts from the
 * asserted state fails here instead of shipping a misleading image.
 *
 * WHY THIS SPEC IS EXCLUDED FROM THE DEFAULT LANE: `npm run test:e2e` must
 * stay exactly the 25-test correctness suite and must never write files —
 * playwright.config.ts ignores this file unless CAPTURE_SCREENSHOTS=1. Run
 * the captures with:
 *
 *   CAPTURE_SCREENSHOTS=1 npx playwright test e2e/screenshots.spec.ts
 *
 * FIXTURE DISCIPLINE (same as every sibling spec): hermetic id block
 * (9500-series), delete-before-insert, seeded into the DEV database through
 * the owner role (the server the browser talks to reads the same URLs this
 * module derives — see playwright.config.ts / src/db/testenv.ts). All data
 * is fictional (PLAN §11 universe); nothing here names a real person or
 * place, and no host paths appear in this file.
 *
 * STATE MIRRORS:
 *  - dashboard.png ← m5-dashboard.spec.ts's approver state: one open booking
 *    request (approval_requested + its reminder, producer-stamped deadline)
 *    on the Sage line's week, seen by the line's anchor-approver. Pending
 *    state lives in BookingWorkflow (standing rule), so — exactly like the
 *    sibling spec — the seed writes what the notification pipeline leaves
 *    behind for an open request, which is what listApprovalQueue derives
 *    from. Fixture weeks straddle the RUN DAY (panels compare against the
 *    server's real clock).
 *  - draftboard.png ← m5b2-draft.spec.ts's mid-turn board state: one open
 *    draft row + durable pick receipts (one line picked two weeks, one line
 *    waiting its turn, one lapsed to fallback). No live run exists for this
 *    fixture tenant+season — this spec NEVER starts one — so the honest
 *    "Live draft state unavailable" note renders deterministically in every
 *    environment (the board falls back to the durable projection by design).
 *  - inbox.png ← the M5c-2 dedicated draft kinds ("Draft turn open" /
 *    "Pick recorded") addressed to the picking line's anchor — the exact
 *    recipient shape the draft workflow's fan-out produces (notifyHousehold
 *    addresses the household's anchor) — plus one read booking_confirmed row
 *    for vocabulary context. Payloads are composed EXACTLY as the producers
 *    would (composeNotification / composeDraftCopy shapes); the inbox RENDERS
 *    stored payloads, so production-identical copy matters.
 */

const FIX = {
  tenantId: "e2e0e2e0-9500-4000-8000-00000000000a", // Rowan Family
  adminUser: "e2e0e2e0-9500-a000-4000-00000000000a", // Ivy — admin, anchors the Rowan line
  approverUser: "e2e0e2e0-9500-a000-4000-00000000000b", // Bo — member, anchors the Sage line
  plainUser: "e2e0e2e0-9500-a000-4000-00000000000c", // Cal — member, NO line
  cabinId: "e2e0e2e0-9500-b000-4000-00000000000a", // Rowan Cabin
  householdRowan: "e2e0e2e0-9500-c000-4000-00000000000a", // anchored (Ivy)
  householdSage: "e2e0e2e0-9500-c000-4000-00000000000b", // anchored (Bo)
  householdCedar: "e2e0e2e0-9500-c000-4000-00000000000c", // anchor-less
  draftId: "e2e0e2e0-9500-d000-4000-00000000000a",
  deliveries: {
    approvalRequest: "e2e0e2e0-9500-e000-4000-00000000000a",
    approvalReminder: "e2e0e2e0-9500-e000-4000-00000000000b",
    fanOutAnchor: "e2e0e2e0-9500-e000-4000-00000000000c",
    fanOutPlain: "e2e0e2e0-9500-e000-4000-00000000000d",
    turnOpen: "e2e0e2e0-9500-e000-4000-00000000000e",
    picked: "e2e0e2e0-9500-e000-4000-00000000000f",
    confirmedRead: "e2e0e2e0-9500-e000-4000-000000000010",
  },
  adminEmail: "ivy@e2e.example.com",
  approverEmail: "bo@e2e.example.com",
  plainEmail: "cal@e2e.example.com",
  password: SEED.password, // the fixed disposable lane password
  tenantName: "Rowan Family",
  cabinName: "Rowan Cabin",
  lineRowan: "Rowan — Ivy line",
  lineSage: "Sage — Bo line",
  lineCedar: "Cedar — Cass line",
} as const;

/* ── UTC week arithmetic mirroring src/domain/weeks.ts (same self-contained
 * pattern as m5-dashboard.spec.ts — that module is owned elsewhere). ── */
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
  };
})();

/** The draft season and its receipt weeks (the canonical 2027 Tuesdays the
 *  m5b2 fixtures use). */
const SEASON = 2027;
const DRAFT_WEEK_1 = "2027-01-05";
const DRAFT_WEEK_2 = "2027-01-12";
const DRAFT_WEEK_3 = "2027-01-19";

/** Hour-aligned instant for the draft session deadline (composeDraftCopy's
 *  label shape renders ":00.000Z" instants as "HH:MM UTC"). */
const DRAFT_DEADLINE = new Date(
  Math.floor((Date.now() + 3 * 86_400_000) / 3_600_000) * 3_600_000,
).toISOString();
const DEADLINE_LABEL = DRAFT_DEADLINE.replace("T", " ").replace(":00.000Z", " UTC");

/** Composed EXACTLY as composeNotification would, so rendered copy is
 *  production-identical (the UI renders stored payloads, never recomposes). */
const APPROVAL_PAYLOAD = {
  title: `Approval needed — week of ${WEEKS.approval}`,
  body: "A booking request needs an answer within the 7-day window.",
};
const REMINDER_PAYLOAD = {
  title: `Reminder — week of ${WEEKS.approval}`,
  body: "The booking request is still awaiting an answer; it expires when the 7-day window lapses.",
  dueAt: new Date(Date.now() + 5 * 86_400_000).toISOString(),
};
const CONFIRMED_PAYLOAD = {
  title: `Booking confirmed — week of ${WEEKS.this}`,
  body: "The consent window lapsed or was approved; the week is booked.",
};

/* ── The seed timeline: DISTINCT instants so the inbox render order is fully
 * deterministic (listInbox orders by created_at — equal stamps would tie-break
 * unpredictably and drift the committed PNG between runs). The story: a booking
 * request opened 3 d ago (its reminder 1 d ago); the draft turn opened 2 d ago
 * and the picks were recorded 12 h ago (both still unread); the confirmed-week
 * notification is 4 d old and read. */
const HOUR = 3_600_000;
const NOW_MS = Date.now();
const T_APPROVAL_ASKED = new Date(NOW_MS - 72 * HOUR);
const T_BOOKING_REMINDER = new Date(NOW_MS - 24 * HOUR);
const T_FANOUT_READ = new Date(NOW_MS - 20 * HOUR);
const T_DRAFT_TURN_OPEN = new Date(NOW_MS - 48 * HOUR);
const T_DRAFT_PICKED = new Date(NOW_MS - 12 * HOUR);
const T_CONFIRMED_CREATED = new Date(NOW_MS - 96 * HOUR);
const T_CONFIRMED_READ = new Date(NOW_MS - 90 * HOUR);

/** The M5c-2 draft copy, composed exactly as composeDraftCopy produces it
 *  (the draft path's explicit overrides — the fallback arms never surface). */
const TURN_OPEN_PAYLOAD = {
  title: `Annual draft — your pick window is open (season ${SEASON})`,
  body: `${FIX.lineRowan}: choose this season's weeks before ${DEADLINE_LABEL}. Unclaimed picks fall back to last season's unclaimed weeks when the window lapses.`,
  draftId: FIX.draftId,
  seasonYear: SEASON,
  householdId: FIX.householdRowan,
  phase: "turn_open",
  weekStarts: [],
  deadline: DRAFT_DEADLINE,
};
const PICKED_PAYLOAD = {
  title: `Pick recorded — ${FIX.lineRowan} (season ${SEASON})`,
  body: `Your family line holds: ${DRAFT_WEEK_1}, ${DRAFT_WEEK_2}. The next family line's window is opening now.`,
  draftId: FIX.draftId,
  seasonYear: SEASON,
  householdId: FIX.householdRowan,
  phase: "picked",
  weekStarts: [DRAFT_WEEK_1, DRAFT_WEEK_2],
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
async function cleanShowcaseFixtures(): Promise<void> {
  await withOwnerSql(async (sql) => {
    const tenants = [FIX.tenantId];
    await sql`delete from notification_deliveries where tenant_id in ${sql(tenants)}`;
    await sql`delete from annual_draft_picks where tenant_id in ${sql(tenants)}`;
    await sql`delete from annual_drafts where tenant_id in ${sql(tenants)}`;
    await sql`delete from week_reservations where tenant_id in ${sql(tenants)}`;
    await sql`delete from households where tenant_id in ${sql(tenants)}`;
    await sql`delete from cabins where tenant_id in ${sql(tenants)}`;
    await sql`delete from memberships where tenant_id in ${sql(tenants)}`;
    await sql`delete from tenants where id in ${sql(tenants)}`;
    const users = [FIX.adminUser, FIX.approverUser, FIX.plainUser];
    await sql`delete from session where user_id in ${sql(users)}`;
    await sql`delete from account where user_id in ${sql(users)}`;
    await sql`delete from "user" where id in ${sql(users)}`;
  });
}

/** Seed ONE tenant that hosts all three captured states: the durable weeks +
 *  the approval-request trail (dashboard), the mid-draft receipts (board),
 *  and the dedicated draft-kind deliveries addressed to the picking line's
 *  anchor (inbox). Same production shapes the sibling specs seed. */
async function seedShowcaseFixtures(): Promise<void> {
  await cleanShowcaseFixtures();
  await withOwnerSql(async (sql) => {
    const hash = await hashPassword(FIX.password);
    for (const [id, email] of [
      [FIX.adminUser, FIX.adminEmail],
      [FIX.approverUser, FIX.approverEmail],
      [FIX.plainUser, FIX.plainEmail],
    ] as const) {
      await sql`
        insert into "user" (id, name, email, email_verified)
        values (${id}, ${email}, ${email}, true)`;
      await sql`
        insert into account (id, account_id, provider_id, user_id, password)
        values (${randomUUID()}, ${id}, 'credential', ${id}, ${hash})`;
    }

    await sql`
      insert into tenants (id, name, timezone)
      values (${FIX.tenantId}, ${FIX.tenantName}, 'America/Mazatlan')`;
    await sql`
      insert into cabins (id, tenant_id, name)
      values (${FIX.cabinId}, ${FIX.tenantId}, ${FIX.cabinName})`;
    await sql`
      insert into households (id, tenant_id, name, anchor_user_id) values
        (${FIX.householdRowan}, ${FIX.tenantId}, ${FIX.lineRowan}, ${FIX.adminUser}),
        (${FIX.householdSage}, ${FIX.tenantId}, ${FIX.lineSage}, ${FIX.approverUser}),
        (${FIX.householdCedar}, ${FIX.tenantId}, ${FIX.lineCedar}, null)`;
    await sql`
      insert into memberships (tenant_id, user_id, role) values
        (${FIX.tenantId}, ${FIX.adminUser}, 'admin'),
        (${FIX.tenantId}, ${FIX.approverUser}, 'member'),
        (${FIX.tenantId}, ${FIX.plainUser}, 'member')`;

    // Durable weeks (m5-dashboard shape): the Rowan line holds a past week and
    // an open next week; the SAGE line holds the OPEN approval-target week
    // (unheld — the request is pending in the workflow, nothing written) AND
    // Bo personally holds the current week, so the captured dashboard renders
    // the "Yours" holder chip — the shipped truncated-id convention would
    // otherwise print a raw fixture UUID in the public capture.
    await sql`
      insert into week_reservations
        (tenant_id, cabin_id, household_id, owner_user_id, consent_mode, week_start) values
        (${FIX.tenantId}, ${FIX.cabinId}, ${FIX.householdRowan}, ${FIX.adminUser}, 'auto', ${WEEKS.past}),
        (${FIX.tenantId}, ${FIX.cabinId}, ${FIX.householdSage}, ${FIX.approverUser}, 'auto', ${WEEKS.this}),
        (${FIX.tenantId}, ${FIX.cabinId}, ${FIX.householdRowan}, null, 'auto', ${WEEKS.next}),
        (${FIX.tenantId}, ${FIX.cabinId}, ${FIX.householdSage}, null, 'approval', ${WEEKS.approval})`;

    // The approval-request trail (what the M4 pipeline leaves behind): the
    // request + reminder for the APPROVER, and the fan-out reminder every
    // member receives (the approver gate hides those from non-approvers).
    const ref = `booking:${FIX.cabinId}:${WEEKS.approval}`;
    // Dedupe keys are composed as WHOLE strings (production shape:
    // week:event:channel:recipient) — never concatenated from bind params.
    await sql`
      insert into notification_deliveries
        (id, tenant_id, user_id, kind, channel, state, payload, payload_ref,
         attempts, last_error, next_attempt_at, dedupe_key, actor_user_id,
         read_at, created_at)
      values
        (${FIX.deliveries.approvalRequest}, ${FIX.tenantId}, ${FIX.approverUser},
         'approval_requested', 'in_app', 'delivered',
         ${JSON.stringify(APPROVAL_PAYLOAD)}::jsonb, ${ref},
         0, null, null, ${`${WEEKS.approval}:approval_requested:in_app:${FIX.approverUser}`}, null, null, ${T_APPROVAL_ASKED})`;
    await sql`
      insert into notification_deliveries
        (id, tenant_id, user_id, kind, channel, state, payload, payload_ref,
         attempts, last_error, next_attempt_at, dedupe_key, actor_user_id,
         read_at, created_at)
      values
        (${FIX.deliveries.approvalReminder}, ${FIX.tenantId}, ${FIX.approverUser},
         'reminder', 'in_app', 'delivered',
         ${JSON.stringify(REMINDER_PAYLOAD)}::jsonb, ${ref},
         0, null, null, ${`${WEEKS.approval}:reminder:in_app:${FIX.approverUser}`}, null, null, ${T_BOOKING_REMINDER})`;
    // Fan-out copies: the ANCHOR's is already READ (her story: the older
    // booking facts are caught up; only the fresh draft facts are unread —
    // that is what pins the inbox badge at "2 unread" deterministically).
    for (const [fanOutId, fanOutUser, fanOutReadAt] of [
      [FIX.deliveries.fanOutAnchor, FIX.adminUser, T_FANOUT_READ],
      [FIX.deliveries.fanOutPlain, FIX.plainUser, null],
    ] as const) {
      await sql`
        insert into notification_deliveries
          (id, tenant_id, user_id, kind, channel, state, payload, payload_ref,
           attempts, last_error, next_attempt_at, dedupe_key, actor_user_id,
           read_at, created_at)
        values
          (${fanOutId}, ${FIX.tenantId}, ${fanOutUser},
           'reminder', 'in_app', 'delivered',
           ${JSON.stringify(REMINDER_PAYLOAD)}::jsonb, ${ref},
           0, null, null, ${`${WEEKS.approval}:reminder:in_app:${fanOutUser}`}, null, ${fanOutReadAt}, ${T_BOOKING_REMINDER})`;
    }

    // The MID-DRAFT durable state (m5b2 shape): one open draft row, the
    // Rowan line's two picked receipts and the Cedar line's expired fallback
    // receipt; the Sage line stays pending — the rotation's open turn.
    await sql`
      insert into annual_drafts
        (id, tenant_id, season_year, status, session_deadline, started_by)
      values
        (${FIX.draftId}, ${FIX.tenantId}, ${SEASON}, 'collecting', ${DRAFT_DEADLINE}, ${FIX.adminUser})`;
    const pickedAt = new Date(Date.now() - 2 * 86_400_000);
    const fallbackAt = new Date(Date.now() - 1 * 86_400_000);
    await sql`
      insert into annual_draft_picks
        (tenant_id, draft_id, household_id, week_start, source, submitted_at) values
        (${FIX.tenantId}, ${FIX.draftId}, ${FIX.householdRowan}, ${DRAFT_WEEK_1}, 'picked', ${pickedAt}),
        (${FIX.tenantId}, ${FIX.draftId}, ${FIX.householdRowan}, ${DRAFT_WEEK_2}, 'picked', ${pickedAt}),
        (${FIX.tenantId}, ${FIX.draftId}, ${FIX.householdCedar}, ${DRAFT_WEEK_3}, 'fallback', ${fallbackAt})`;

    // The M5c-2 dedicated draft kinds, addressed to the picking line's ANCHOR
    // (the workflow's fan-out shape — notifyHousehold addresses the household
    // anchor), plus one READ booking_confirmed row for vocabulary context.
    // Draft rows carry the production addressing: payloadRef's week slot rides
    // the deterministic draft token (never a week_start), so no week-resolving
    // consumer can mistake them for booking facts.
    const turnOpenToken = `draft:${FIX.draftId}:${FIX.householdRowan}:turn_open`;
    const pickedToken = `draft:${FIX.draftId}:${FIX.householdRowan}:picked`;
    await sql`
      insert into notification_deliveries
        (id, tenant_id, user_id, kind, channel, state, payload, payload_ref,
         attempts, last_error, next_attempt_at, dedupe_key, actor_user_id,
         read_at, created_at)
      values
        (${FIX.deliveries.turnOpen}, ${FIX.tenantId}, ${FIX.adminUser},
         'draft_turn_open', 'in_app', 'delivered',
         ${JSON.stringify(TURN_OPEN_PAYLOAD)}::jsonb,
         ${`booking:${FIX.cabinId}:${turnOpenToken}`},
         0, null, null, ${`${turnOpenToken}:draft_turn_open:in_app:${FIX.adminUser}`}, null, null, ${T_DRAFT_TURN_OPEN})`;
    await sql`
      insert into notification_deliveries
        (id, tenant_id, user_id, kind, channel, state, payload, payload_ref,
         attempts, last_error, next_attempt_at, dedupe_key, actor_user_id,
         read_at, created_at)
      values
        (${FIX.deliveries.picked}, ${FIX.tenantId}, ${FIX.adminUser},
         'draft_picked', 'in_app', 'delivered',
         ${JSON.stringify(PICKED_PAYLOAD)}::jsonb,
         ${`booking:${FIX.cabinId}:${pickedToken}`},
         0, null, null, ${`${pickedToken}:draft_picked:in_app:${FIX.adminUser}`}, null, null, ${T_DRAFT_PICKED})`;
    await sql`
      insert into notification_deliveries
        (id, tenant_id, user_id, kind, channel, state, payload, payload_ref,
         attempts, last_error, next_attempt_at, dedupe_key, actor_user_id,
         read_at, created_at)
      values
        (${FIX.deliveries.confirmedRead}, ${FIX.tenantId}, ${FIX.adminUser},
         'booking_confirmed', 'in_app', 'delivered',
         ${JSON.stringify(CONFIRMED_PAYLOAD)}::jsonb,
         ${`booking:${FIX.cabinId}:${WEEKS.this}`},
         0, null, null, ${`${WEEKS.this}:booking_confirmed:in_app:${FIX.adminUser}`}, null, ${T_CONFIRMED_READ}, ${T_CONFIRMED_CREATED})`;
  });
}

/** Sign a real better-auth session through the running app and hand back a
 *  1440×900 context (the README's capture viewport). The retry loop absorbs
 *  better-auth's built-in sign-in rate limit — the same pattern every sibling
 *  spec uses (handoff: keep that retry standing). */
async function signedInContext(browser: Browser, email: string) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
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

/** Write the viewport-sized capture AFTER the page has fully settled: PPR
 *  paints the static shell first and streams the dynamic subtree in, and
 *  hydration can flash the Suspense fallback back for a beat (observed in
 *  this lane: a capture taken mid-flash ships a "Loading…" PNG). networkidle
 *  waits out the stream, a short stabilization beat covers stragglers, and
 *  the caller's key locator is re-pinned immediately before the shot so a
 *  capture can never drift from the state the test asserted. Animations are
 *  disabled for a settled frame (no lossy third-party step anywhere). */
async function capture(
  page: Page,
  name: string,
  settledOn: ReturnType<Page["getByTestId"]>,
): Promise<void> {
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(300);
  await expect(settledOn.first()).toBeVisible();
  const path = `docs/screenshots/${name}.png`;
  await page.screenshot({ path, animations: "disabled" });
  const bytes = statSync(path).size;
  expect(bytes, `${path} must stay ≤ 250 KB`).toBeLessThanOrEqual(250 * 1024);
}

test.beforeAll(async () => {
  await seedShowcaseFixtures();
});

test.afterAll(async () => {
  await cleanShowcaseFixtures();
});

test.describe("README showcase captures (M7)", () => {
  test("dashboard.png — the owner dashboard carrying a pending approval", async ({
    browser,
  }) => {
    test.slow(); // headroom for the sign-in rate-limiter retry loop
    // The approver view m5-dashboard.spec.ts proves: the open request renders
    // in the approval panel with its stamped deadline and merged event count.
    const context = await signedInContext(browser, FIX.approverEmail);
    const page = await context.newPage();
    await page.goto(`/t/${FIX.tenantId}`);

    const queue = page.getByTestId("approval-queue");
    await expect(queue).toBeVisible();
    const item = page.locator(
      `[data-testid="approval-item"][data-week-start="${WEEKS.approval}"]`,
    );
    await expect(item).toHaveCount(1);
    await expect(item).toContainText("Needs your answer");
    await expect(item).toContainText("answer by");
    await expect(item).toContainText("2 events");
    // The other panels render around it (household weeks + upcoming).
    await expect(page.getByTestId("my-weeks")).toBeVisible();
    await expect(page.getByTestId("upcoming-item")).toHaveCount(1);

    await capture(page, "dashboard", item);
    await context.close();
  });

  test("draftboard.png — the draft board mid-turn", async ({ browser }) => {
    test.slow();
    // The member-view board state m5b2-draft.spec.ts proves: the rotation
    // projected from the durable receipts, keyed off data-household attributes
    // (never positional luck — the order is the machine's).
    const context = await signedInContext(browser, FIX.plainEmail);
    const page = await context.newPage();
    await page.goto(`/t/${FIX.tenantId}/draft?season=${SEASON}`);

    const board = page.getByTestId("draft-board");
    await expect(board).toBeVisible();
    await expect(board).toContainText(`Season ${SEASON}`);
    // No live run exists for this fixture tenant+season (this spec never
    // starts one), so the honest-unavailability note renders in EVERY
    // environment — deterministic across CI and dev alike.
    await expect(page.getByTestId("draft-live-unavailable")).toBeVisible();
    await expect(page.getByTestId("draft-deadline")).toHaveCount(0);

    const rows = page.getByTestId("draft-session-row");
    await expect(rows).toHaveCount(3);
    const rowan = page.locator(
      `[data-testid="draft-session-row"][data-household="${FIX.householdRowan}"]`,
    );
    await expect(rowan).toContainText(FIX.lineRowan);
    await expect(rowan).toContainText("picked");
    await expect(rowan).toContainText("2 weeks");
    const sage = page.locator(
      `[data-testid="draft-session-row"][data-household="${FIX.householdSage}"]`,
    );
    await expect(sage).toContainText("waiting its turn");
    const cedar = page.locator(
      `[data-testid="draft-session-row"][data-household="${FIX.householdCedar}"]`,
    );
    await expect(cedar).toContainText("window lapsed (fallback)");
    await expect(cedar).toContainText("1 week");

    await capture(page, "draftboard", board);
    await context.close();
  });

  test("inbox.png — the M5c-2 draft-kind labels", async ({ browser }) => {
    test.slow();
    // The anchor of the picking line sees her own draft notifications: the
    // two dedicated M5c-2 kinds with their chips, unread, beside one read
    // booking-kind row.
    const context = await signedInContext(browser, FIX.adminEmail);
    const page = await context.newPage();
    await page.goto(`/t/${FIX.tenantId}/inbox`);

    const turnOpen = page.locator(
      '[data-testid="inbox-item"][data-kind="draft_turn_open"]',
    );
    await expect(turnOpen).toHaveCount(1);
    await expect(turnOpen).toContainText("Draft turn open");
    await expect(turnOpen).toContainText(TURN_OPEN_PAYLOAD.title);
    const picked = page.locator(
      '[data-testid="inbox-item"][data-kind="draft_picked"]',
    );
    await expect(picked).toHaveCount(1);
    await expect(picked).toContainText("Pick recorded");
    await expect(picked).toContainText(PICKED_PAYLOAD.title);
    // The read booking row rounds out the shot without touching the badge.
    await expect(
      page.locator('[data-testid="inbox-item"][data-kind="booking_confirmed"]'),
    ).toHaveCount(1);
    await expect(page.getByTestId("unread-badge")).toContainText("2 unread");

    await capture(page, "inbox", turnOpen);
    await context.close();
  });
});