import { randomUUID } from "node:crypto";

import { hashPassword } from "better-auth/crypto";
import { expect, test, type Browser } from "@playwright/test";
import postgres from "postgres";

import { OWNER_URL } from "../src/db/testenv";
import { SEED } from "./seed";

/**
 * The notifications browser lane (M4 — PLAN §14 requires a committed browser
 * spec: "inbox sees a reminder after a time-skipped timer, DLQ shows a forced
 * failure, double signal does not double-notify"). Runs against the real
 * `next start` server and the dev database — the one surface the Vitest node
 * lane cannot reach (sessions, the authorize chokepoints, RLS-scoped reads and
 * the actual RSC renders together).
 *
 * PROOF SPLIT (which half lives where, and why):
 *  - The TIMER chain itself (nextTimer fires at T−2 d → the workflow runs the
 *    notify activity → dispatch writes the delivery row) needs Temporal's
 *    time-skipping test server and is proven in `src/workflows/booking.test.ts`
 *    (spy matrix + the real-pipeline pair). A browser lane cannot time-skip a
 *    live server clock, so this spec seeds the OUTPUT the fired timer produces
 *    — a delivered in_app reminder row in exactly the shape dispatch writes —
 *    and proves the halves that ARE browser-only: the HTTP/session/RLS render
 *    of the inbox, the read receipt, the DLQ view, the admin gate and the
 *    manual-retry roundtrip through the real server action.
 *  - "Double signal does not double-notify" is proven here at BOTH levels the
 *    browser lane can see: structurally (the UNIQUE (tenant, dedupe_key)
 *    rejects a second insert for the same event — the collision the dedupe
 *    gate relies on) and behaviorally (retrying a row REOPENS it in place;
 *    the row count and the per-key uniqueness survive every retry attempt).
 *    The dispatch-level collision matrix lives in dispatch.test.ts.
 *
 * Fixtures: fictional identities in the suites' universe (PLAN §11), own id
 * block so this spec is hermetic — it seeds and cleans ONLY its own rows and
 * never depends on week-grid.spec's fixtures being present.
 */

const FIX = {
  tenantId: "e2e0e2e0-5000-4000-8000-00000000000a",
  adminId: "e2e0e2e0-6000-4000-8000-00000000000a", // Nora — tenant admin
  memberId: "e2e0e2e0-6000-4000-8000-00000000000b", // Milo — plain member
  cabinId: "e2e0e2e0-7000-4000-8000-00000000000c", // referenced by payloadRef only
  adminEmail: "nora@e2e.example.com",
  memberEmail: "milo@e2e.example.com",
  password: SEED.password, // the fixed disposable lane password
  weekStart: "2027-01-19",
} as const;

/** Fixed delivery-row ids (locators + DB-side assertions address them). */
const ROWS = {
  reminderInApp: "e2e0e2e0-8000-4000-8000-00000000000a",
  deadPush: "e2e0e2e0-8000-4000-8000-00000000000b",
  failedPush: "e2e0e2e0-8000-4000-8000-00000000000c",
} as const;

const PAYLOAD_REF = `booking:${FIX.cabinId}:${FIX.weekStart}`;

/** Composed EXACTLY as composeNotification would for these kinds, so the
 *  rendered copy is production-identical (the UI renders stored payloads). */
const REMINDER_PAYLOAD = {
  title: `Reminder — week of ${FIX.weekStart}`,
  body: "The booking request is still awaiting an answer; it expires when the 7-day window lapses.",
};
const APPROVAL_PAYLOAD = {
  title: `Approval needed — week of ${FIX.weekStart}`,
  body: "A booking request needs an answer within the 7-day window.",
};
const NOTICE_PAYLOAD = {
  title: `Notice period open — week of ${FIX.weekStart}`,
  body: "A new booking request is in its 48-hour veto window.",
};

/** The forced failures the DLQ must surface verbatim. */
const DEAD_ERROR = "push service returned 410 GONE (endpoint retired)";
const FAILED_ERROR = "connection reset by peer mid-upload";

const dedupeKey = (event: string, channel: string): string =>
  `${FIX.weekStart}:${event}:${channel}:${FIX.memberId}`;

type OwnerSql = ReturnType<typeof postgres>;

async function withOwnerSql<T>(fn: (sql: OwnerSql) => Promise<T>): Promise<T> {
  const sql = postgres(OWNER_URL, { max: 1 });
  try {
    return await fn(sql);
  } finally {
    await sql.end();
  }
}

/** Drop ONLY this spec's fixture rows (children first; idempotent, and scoped
 *  to the FIX id block so reruns are deterministic no matter how a previous
 *  run ended). */
async function cleanM4Fixtures(): Promise<void> {
  await withOwnerSql(async (sql) => {
    await sql`delete from notification_deliveries where tenant_id = ${FIX.tenantId}`;
    await sql`delete from push_subscriptions where tenant_id = ${FIX.tenantId}`;
    await sql`delete from memberships where tenant_id = ${FIX.tenantId}`;
    await sql`delete from tenants where id = ${FIX.tenantId}`;
    const users = [FIX.adminId, FIX.memberId];
    await sql`delete from session where user_id in ${sql(users)}`;
    await sql`delete from account where user_id in ${sql(users)}`;
    await sql`delete from "user" where id in ${sql(users)}`;
  });
}

/** Seed the tenant + two verified users and the three delivery rows the spec
 *  asserts on: the reminder the fired timer would have produced (delivered,
 *  unread, in_app — the recipient is Milo), one dead web_push row (the forced
 *  failure, exhausted budget) and one failed web_push row (mid-loop). */
async function seedM4Fixtures(): Promise<void> {
  await cleanM4Fixtures();
  await withOwnerSql(async (sql) => {
    const hash = await hashPassword(FIX.password);
    for (const [id, email] of [
      [FIX.adminId, FIX.adminEmail],
      [FIX.memberId, FIX.memberEmail],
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
      values (${FIX.tenantId}, 'Lane Family', 'America/Mazatlan')`;
    await sql`
      insert into memberships (tenant_id, user_id, role) values
        (${FIX.tenantId}, ${FIX.adminId}, 'admin'),
        (${FIX.tenantId}, ${FIX.memberId}, 'member')`;

    // The reminder: what the T−2 d timer's notify activity writes — delivered
    // in_app, unread, composed copy, production dedupe-key shape.
    await sql`
      insert into notification_deliveries
        (id, tenant_id, user_id, kind, channel, state, payload, payload_ref,
         attempts, last_error, next_attempt_at, dedupe_key, actor_user_id, read_at)
      values
        (${ROWS.reminderInApp}, ${FIX.tenantId}, ${FIX.memberId}, 'reminder', 'in_app', 'delivered',
         ${JSON.stringify(REMINDER_PAYLOAD)}::jsonb, ${PAYLOAD_REF},
         0, null, null, ${dedupeKey("reminder", "in_app")}, null, null)`;

    // The forced failure: budget exhausted at MAX_DELIVERY_ATTEMPTS, the push
    // service said GONE — the row sits dead in the DLQ.
    await sql`
      insert into notification_deliveries
        (id, tenant_id, user_id, kind, channel, state, payload, payload_ref,
         attempts, last_error, next_attempt_at, dedupe_key, actor_user_id, read_at)
      values
        (${ROWS.deadPush}, ${FIX.tenantId}, ${FIX.memberId}, 'approval_requested', 'web_push', 'dead',
         ${JSON.stringify(APPROVAL_PAYLOAD)}::jsonb, ${PAYLOAD_REF},
         5, ${DEAD_ERROR}, null, ${dedupeKey("approval_requested", "web_push")}, null, null)`;

    // A mid-loop failure: attempts below MAX, backoff scheduled — listed with
    // the dead row so the view proves it separates attention states.
    await sql`
      insert into notification_deliveries
        (id, tenant_id, user_id, kind, channel, state, payload, payload_ref,
         attempts, last_error, next_attempt_at, dedupe_key, actor_user_id, read_at)
      values
        (${ROWS.failedPush}, ${FIX.tenantId}, ${FIX.memberId}, 'notice_started', 'web_push', 'failed',
         ${JSON.stringify(NOTICE_PAYLOAD)}::jsonb, ${PAYLOAD_REF},
         3, ${FAILED_ERROR}, ${new Date(Date.now() + 60_000)}, ${dedupeKey("notice_started", "web_push")}, null, null)`;
  });
}

/** Sign a real better-auth session through the running app (retry loop absorbs
 *  the built-in sign-in rate limit — same pattern as week-grid.spec.ts). */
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
  await seedM4Fixtures();
});

test.afterAll(async () => {
  await cleanM4Fixtures();
});

const inboxPath = `/t/${FIX.tenantId}/inbox`;
const dlqPath = `/t/${FIX.tenantId}/dlq`;

test.describe("inbox — the reminder the timer produced reaches its recipient", () => {
  test("the member sees the unread reminder and its read receipt lands", async ({
    browser,
  }) => {
    const context = await signedInContext(browser, FIX.memberEmail);
    const page = await context.newPage();
    await page.goto(inboxPath);

    // Exactly the seeded reminder renders — composed title/body from the
    // STORED payload (the UI renders stored text; it never recomposes).
    const item = page.locator(`[data-delivery-id="${ROWS.reminderInApp}"]`);
    await expect(item).toHaveCount(1);
    await expect(item).toHaveAttribute("data-kind", "reminder");
    await expect(item).toContainText(REMINDER_PAYLOAD.title);
    await expect(item).toContainText("awaiting an answer");
    await expect(item).toHaveAttribute("data-unread", "true");

    // The bell badge counts exactly this one unread row.
    await expect(page.getByTestId("unread-badge")).toContainText("1 unread");

    // Flag-state-neutral widget check: the push control mounted in exactly
    // one of its two forms (enabled toggle OR disabled note) — which one
    // depends on the deployment's VAPID config, never on a crash.
    await expect(
      page.locator('[data-testid="push-widget"], [data-testid="push-disabled"]'),
    ).toHaveCount(1);

    // The read receipt: the form posts the references only; the action takes
    // identity from the session and flips THIS recipient's row.
    await page.getByRole("button", { name: "Mark read" }).click();
    await expect(item).toHaveAttribute("data-unread", "false");
    // The badge element persists by design; its COPY flips to the caught-up
    // state and the mark-all control disappears with the last unread row.
    await expect(page.getByTestId("unread-badge")).toContainText("all caught up");
    await expect(page.getByRole("button", { name: "Mark all read" })).toHaveCount(0);

    await context.close();
  });

  test("another member's inbox stays empty — the recipient filter holds over HTTP", async ({
    browser,
  }) => {
    const context = await signedInContext(browser, FIX.adminEmail);
    const page = await context.newPage();
    await page.goto(inboxPath);

    // The admin is a member too — but NOT the recipient: listInbox pins the
    // recipient, so the reminder must not surface here (no partial render).
    await expect(page.locator('[data-testid="inbox-item"]')).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText(REMINDER_PAYLOAD.title);
    await expect(page.getByTestId("unread-badge")).toContainText("all caught up");

    await context.close();
  });
});

test.describe("DLQ — forced failure visible, manual retry reopens in place", () => {
  test("the admin sees the dead row with its attempt history and error", async ({
    browser,
  }) => {
    const context = await signedInContext(browser, FIX.adminEmail);
    const page = await context.newPage();
    await page.goto(dlqPath);

    const list = page.getByTestId("dlq-list");
    await expect(list).toBeVisible();
    // Both attention rows render; the headline counts separate them.
    await expect(list).toHaveAttribute("data-dead-count", "1");
    await expect(list).toHaveAttribute("data-failed-count", "1");

    const dead = page.locator(`[data-delivery-id="${ROWS.deadPush}"]`);
    await expect(dead).toHaveAttribute("data-state", "dead");
    await expect(dead).toContainText("Dead (DLQ)");
    await expect(dead).toContainText("attempts 5/5");
    await expect(dead.getByTestId("dlq-last-error")).toContainText("410 GONE");

    const failed = page.locator(`[data-delivery-id="${ROWS.failedPush}"]`);
    await expect(failed).toHaveAttribute("data-state", "failed");

    // Retry the dead row through the REAL server action (admin session).
    await dead.getByTestId("dlq-retry").click();

    // The reopened row leaves the attention filter (it is pending again, owned
    // by the automatic driver) while the still-failing row stays listed.
    await expect(dead).toHaveCount(0);
    await expect(failed).toHaveCount(1);
    await expect(list).toHaveAttribute("data-dead-count", "0");

    // Persistence across a fresh render: the action wrote, revalidation did
    // not merely repaint a stale tree.
    await page.reload();
    await expect(page.locator(`[data-delivery-id="${ROWS.deadPush}"]`)).toHaveCount(0);

    // The server-side truth: the machine reopened the row with a FRESH attempt
    // budget (the recorded 5 stand as history) and cleared the error.
    const [row] = await withOwnerSql((sql) =>
      sql`select state, attempts, last_error from notification_deliveries
          where id = ${ROWS.deadPush}`,
    );
    expect(row.state).toBe("pending");
    expect(row.attempts).toBe(0);
    expect(row.last_error).toBeNull();

    await context.close();
  });

  test("double notification is structurally impossible — one row per dedupe key", async () => {
    // (a) The collision the dedupe gate relies on: a SECOND insert carrying an
    // already-used (tenant, dedupe_key) — i.e. a redelivered signal or a
    // replayed marker — is rejected by the database, not by application luck.
    await expect(
      withOwnerSql((sql) =>
        sql`insert into notification_deliveries
              (tenant_id, user_id, kind, channel, state, payload, payload_ref, dedupe_key)
            values
              (${FIX.tenantId}, ${FIX.memberId}, 'reminder', 'in_app', 'pending',
               '{}'::jsonb, ${PAYLOAD_REF}, ${dedupeKey("reminder", "in_app")})`,
      ),
    ).rejects.toThrow(/duplicate key|unique constraint/i);

    // (b) Retries REOPEN in place: after every retry the spec has performed,
    // the tenant still owns exactly its three seeded rows and no dedupe key
    // appears twice — a retry can never mint a second notification row.
    const [totals] = await withOwnerSql((sql) =>
      sql`select count(*)::int as n,
                count(distinct dedupe_key)::int as keys
          from notification_deliveries where tenant_id = ${FIX.tenantId}`,
    );
    expect(totals.n).toBe(3);
    expect(totals.keys).toBe(3);

    const dupes = await withOwnerSql((sql) =>
      sql`select dedupe_key from notification_deliveries
          where tenant_id = ${FIX.tenantId}
          group by dedupe_key having count(*) > 1`,
    );
    expect(dupes).toHaveLength(0);
  });
});

test.describe("fail-closed companions", () => {
  test("anonymous visitors get the 401 page, not delivery data", async ({ page }) => {
    const res = await page.goto(dlqPath);
    expect(res?.status()).toBe(200); // fail-closed message, not a server error
    await expect(page.getByText("Not signed in.")).toBeVisible();
    await expect(page.getByTestId("dlq-list")).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText(DEAD_ERROR);
  });

  test("a member hitting the admin-only DLQ route leaks nothing", async ({
    browser,
  }) => {
    const context = await signedInContext(browser, FIX.memberEmail);
    const page = await context.newPage();
    const res = await page.goto(dlqPath);
    expect(res?.status(), "served fail-closed, not crashed").toBe(200);

    await expect(page.getByText("Tenant admin role required.")).toBeVisible();
    await expect(page.getByTestId("dlq-list")).toHaveCount(0);
    // Leak checks: neither the forced-failure error nor the member's own
    // reminder text renders on the gated page (the list never mounts).
    await expect(page.locator("body")).not.toContainText(DEAD_ERROR);
    await expect(page.locator("body")).not.toContainText(REMINDER_PAYLOAD.title);

    await context.close();
  });
});