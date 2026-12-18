import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";

import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { TestWorkflowEnvironment } from "@temporalio/testing";
import type { SignalDefinition, WorkflowHandle } from "@temporalio/client";
import { Worker, bundleWorkflowCode } from "@temporalio/worker";

import { startBooking, type BookingState } from "../domain/booking";
import { allocateWeeks } from "../db/allocations";
import { bookWeek } from "../db/bookings";
import { createTenantScope, type TenantScope } from "../db/client";
import {
  dropScratch,
  recreateScratch,
  type Scratch,
} from "../db/testenv";

import { activities as realActivities } from "../activities/booking";
import {
  approveSignal,
  BookingWorkflow,
  bookingStatusQuery,
  declineSignal,
  finalizeSignal,
  vetoSignal,
  type BookingSignal,
} from "./booking";
import type {
  BookingActivities,
  BookingActivityInput,
  ReminderMarkerInput,
} from "../activities/booking";

/** Workflow function type for handle typing (the value import is sandbox-safe:
 *  the workflow module's top level only builds signal defs + the activity
 *  proxy, which resolves its activator at CALL time). */
type BookingWorkflowFn = typeof BookingWorkflow;

/**
 * M3c acceptance: `BookingWorkflow` over the M3b machine, on the Temporal
 * TIME-SKIPPING TEST SERVER (`@temporalio/testing` — a self-contained
 * bundled test server; no external Temporal, no Java, no Docker).
 *
 * Assertion substrate (brief: "say which and why") — BOTH, split by what the
 * proof needs:
 *
 *  - The behavioral matrix (a–c) runs the workflow against IN-MEMORY ACTIVITY
 *    SPIES. The contract under test is WHEN/HOW OFTEN the workflow invokes
 *    the commit — a workflow-timing property, and the spies make call counts
 *    and "finalize NEVER called" directly assertable (an in-memory spy cannot
 *    lie about a missed call). Re-running the DB commit through every timing
 *    case would only re-test `src/db/bookings.test.ts` — already proven —
 *    at 10x the cost and flakiness.
 *  - One REAL-PIPELINE test closes the loop end-to-end: the REAL activity
 *    module (authorize → `finalizeBooking`) against a REAL scratch Postgres
 *    on the exact bookings.test.ts scratch-DB pattern. It proves the commit
 *    seam for real: an approved workflow sets `owner_user_id` and nothing
 *    wrote before the confirm; and a denied commit surfaces as a failed
 *    workflow (durable, visible — standing decision 2), never a silent write.
 *
 * Condition (c) of review I-2 is attacked from both sides here: a workflow
 * that never reaches `confirmed` provably never invokes `finalizeBooking`
 * (the zero-DB cases below), AND a STATIC scan proves `finalizeBooking` is
 * imported only by worker-side modules — never by anything under `src/app/`.
 *
 * Environment notes: time skipping is driven MANUALLY (`env.sleep`) so
 * signals land at exact virtual instants; auto-skip (awaiting
 * `handle.result()`) covers the "let the window lapse" paths. Seeds are
 * anchored at the environment's current virtual time, so every window is
 * relative to the machine's own `start` — the workflow never hardcodes a
 * window length (the timer-source rule; see the workflow header).
 */

const WORKFLOWS_PATH = new URL("./booking.ts", import.meta.url).pathname;
const TASK_QUEUE = "booking-test";

// Canonical Tuesdays (PLAN §3), same fixture weeks as the sibling suites.
const START = "2027-01-05T09:00:00.000Z"; // the 2027 season start week
// A Tuesday comfortably in the PAST: seeds with this start are already past
// every consent deadline when the workflow starts (the "seeded past the
// deadline" branch of the timer loop).
const PAST_START = "2026-11-24T09:00:00.000Z";
const W_OPEN = "2027-01-05"; // open week — real-pipeline approval target
const W_ALLOCATED = "2027-01-12"; // allocated to line A — approval-seeded target

/** A machine state seeded at `start` for the given policy decision — exactly
 *  what `bookWeek` hands the workflow for a pending decision. */
const seed = (decision: "notice" | "approval", start = START): BookingState =>
  startBooking(decision, start);

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Signal payload with an instant offset from the booking start. */
const at = (offsetMs: number, start = START): { actorUserId: string; at: string } => ({
  actorUserId: "signal-actor",
  at: new Date(Date.parse(start) + offsetMs).toISOString(),
});

// ---------------------------------------------------------------------------
// Activity spies
// ---------------------------------------------------------------------------

interface SpyLog {
  finalize: BookingActivityInput[];
  reminders: ReminderMarkerInput[];
}

function makeSpies(): { activities: BookingActivities; log: SpyLog } {
  const log: SpyLog = { finalize: [], reminders: [] };
  return {
    log,
    activities: {
      finalizeBooking: async (input) => {
        log.finalize.push(input);
        return { status: "confirmed" };
      },
      reminderMarker: async (input) => {
        log.reminders.push(input);
        return { kind: "booking_reminder", delivered: false, ...input };
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Test-environment scaffolding
// ---------------------------------------------------------------------------

/** Bundle the workflow once; every test builds its own env + worker on it. */
let bundle: Awaited<ReturnType<typeof bundleWorkflowCode>>;

beforeAll(async () => {
  bundle = await bundleWorkflowCode({ workflowsPath: WORKFLOWS_PATH });
}, 120_000);

/**
 * Run `fn` on a fresh time-skipping environment with a spy worker. Fresh env
 * per test: time skipping is environment-global, and the SDK docs recommend
 * one env per workflow test (vitest runs this file serially).
 */
async function withEnv<T>(
  activities: BookingActivities,
  fn: (env: TestWorkflowEnvironment) => Promise<T>,
): Promise<T> {
  const env = await TestWorkflowEnvironment.createTimeSkipping();
  const worker = await Worker.create({
    connection: env.nativeConnection,
    namespace: "default",
    taskQueue: TASK_QUEUE,
    workflowBundle: bundle,
    activities,
  });
  try {
    return await runWorker(worker, () => fn(env));
  } finally {
    await env.teardown();
  }
}

/** Run the worker around `fn`, shutting it down afterwards (also on throw). */
async function runWorker<T>(worker: Worker, fn: () => Promise<T>): Promise<T> {
  const running = worker.run();
  running.catch(() => undefined); // settle early: the real error surfaces via fn / await below
  try {
    const result = await fn();
    worker.shutdown();
    await running;
    return result;
  } catch (e) {
    worker.shutdown();
    await running.catch(() => undefined);
    throw e;
  }
}

/** Start `BookingWorkflow` and hand back the handle (+ result via handle). */
function startBookingWorkflow(
  env: TestWorkflowEnvironment,
  booking: BookingState,
  actorUserId = "member-1",
  weekStart = "2027-01-05",
) {
  return env.client.workflow.start("BookingWorkflow", {
    workflowId: `booking-${randomUUID()}`,
    taskQueue: TASK_QUEUE,
    args: [
      {
        booking,
        week: {
          tenantId: "00000000-0000-4000-8000-000000000000",
          cabinId: "00000000-0000-4000-8000-000000000001",
          weekStart,
        },
        actorUserId,
      },
    ],
  });
}

// The virtual clock starts at real now; anchors keep every seeded window
// strictly ahead of it so timer math is exact. Anchored per test via
// `anchorStart` (env.currentTimeMs at start of test).
async function anchoredStart(env: TestWorkflowEnvironment): Promise<string> {
  // +1 h of headroom: the initial timer duration stays comfortably positive.
  return new Date((await env.currentTimeMs()) + HOUR).toISOString();
}

/**
 * Query the live status, tolerating the brief window where the workflow's
 * first task has not reached the worker yet (the test server answers queries
 * only once the run is live).
 */
async function queryStatus(
  handle: WorkflowHandle<BookingWorkflowFn>,
): Promise<BookingState> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await handle.query(bookingStatusQuery);
    } catch (e) {
      if (attempt >= 40) throw e; // ~2 s ceiling
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

/**
 * Signal, tolerating "workflow already completed": a signal racing the
 * confirm-and-complete path may legitimately arrive after completion — the
 * server rejects it, and that is itself convergence (the outcome is fixed).
 */
async function signalTolerant(
  handle: WorkflowHandle<BookingWorkflowFn>,
  signal: SignalDefinition<[BookingSignal]> | string,
  payload: BookingSignal,
): Promise<void> {
  try {
    await handle.signal(signal, payload);
  } catch (e) {
    const message = String((e as Error)?.message ?? e);
    if (!/completed|not found|closed/i.test(message)) throw e;
  }
}

// ---------------------------------------------------------------------------
// (a) notice path
// ---------------------------------------------------------------------------

describe("notice — veto window (timer source: machine nextTimer only)", () => {
  it(
    "veto inside the window → cancelled, NO DB activity at all",
    async () => {
      const spies = makeSpies();
      await withEnv(spies.activities, async (env) => {
        const start = await anchoredStart(env);
        const handle = await startBookingWorkflow(env, seed("notice", start));

        await env.sleep("2 hours"); // well inside the 48 h window
        const status = await queryStatus(handle);
        expect(status.status).toBe("pending_notice");

        await handle.signal(vetoSignal, at(2 * HOUR, start));
        const result = await handle.result();

        expect(result).toEqual({
          state: expect.objectContaining({ status: "cancelled" }),
          finalized: false,
        });
        expect(spies.log.finalize).toEqual([]); // never any DB commit
        expect(spies.log.reminders).toEqual([]); // notice flow has no reminder
      });
    },
    120_000,
  );

  it(
    "window lapse → auto-confirm → the finalize activity ran exactly once",
    async () => {
      const spies = makeSpies();
      await withEnv(spies.activities, async (env) => {
        const start = await anchoredStart(env);
        const handle = await startBookingWorkflow(
          env,
          seed("notice", start),
          "member-1",
          W_OPEN,
        );

        // A veto delivered while the window is still open but timestamped
        // AFTER the lapse is an idempotent machine no-op (window-gated events
        // are judged against the signal's own instant) — it must NOT cancel.
        // Then the VIRTUAL window lapses (auto time-skip) and the machine's
        // own `expire` transition confirms — the timer-driven path.
        await handle.signal(vetoSignal, at(49 * HOUR, start));
        const result = await handle.result(); // auto time-skip to the deadline

        expect(result.state).toMatchObject({ status: "confirmed" });
        expect(result.finalized).toBe(true);
        expect(spies.log.finalize).toHaveLength(1);
        expect(spies.log.finalize[0]).toMatchObject({
          weekStart: W_OPEN,
          actorUserId: "member-1",
          start,
        });
      });
    },
    120_000,
  );
});

// ---------------------------------------------------------------------------
// (b) approval path
// ---------------------------------------------------------------------------

describe("approval — 7-day durable window + reminder", () => {
  it(
    "approve at +6 d → confirmed via finalize; the +5 d reminder fired once",
    async () => {
      const spies = makeSpies();
      await withEnv(spies.activities, async (env) => {
        const start = await anchoredStart(env);
        const handle = await startBookingWorkflow(env, seed("approval", start));

        await env.sleep("6 days"); // crosses the +5 d reminder deadline
        expect(spies.log.reminders).toHaveLength(1);
        expect(spies.log.reminders[0].dueAt).toBe(
          new Date(Date.parse(start) + 5 * DAY).toISOString(),
        );
        expect(spies.log.finalize).toEqual([]); // reminder is never a commit
        expect((await queryStatus(handle)).status).toBe("awaiting_approval");

        await handle.signal(approveSignal, at(6 * DAY, start));
        const result = await handle.result();

        expect(result.state).toMatchObject({ status: "confirmed" });
        expect(result.finalized).toBe(true);
        expect(spies.log.finalize).toHaveLength(1);
      });
    },
    120_000,
  );

  it("decline → declined, finalize never called", async () => {
    const spies = makeSpies();
    await withEnv(spies.activities, async (env) => {
      const start = await anchoredStart(env);
      const handle = await startBookingWorkflow(env, seed("approval", start));

      await handle.signal(declineSignal, at(30 * HOUR, start));
      const result = await handle.result();

      expect(result).toEqual({
        state: expect.objectContaining({ status: "declined" }),
        finalized: false,
      });
      expect(spies.log.finalize).toEqual([]);
    });
  });

  it(
    "unanswered lapse → expired with finalize NEVER called (condition c)",
    async () => {
      const spies = makeSpies();
      await withEnv(spies.activities, async (env) => {
        const start = await anchoredStart(env);
        const handle = await startBookingWorkflow(env, seed("approval", start));

        // No signals at all: auto-skip runs the +5 d reminder, then the
        // +7 d deadline; `expire` lands on `expired` — a terminal state that
        // has no DB counterpart (the pending booking was never written).
        const result = await handle.result();

        expect(result).toEqual({
          state: expect.objectContaining({ status: "expired" }),
          finalized: false,
        });
        expect(spies.log.reminders).toHaveLength(1);
        expect(spies.log.finalize).toEqual([]); // NEVER
      });
    },
    120_000,
  );
});

// ---------------------------------------------------------------------------
// (c) duplicate + out-of-order signals converge
// ---------------------------------------------------------------------------

describe("signal idempotence (PLAN §9 — retries, duplicates, late arrivals)", () => {
  it(
    "duplicate + out-of-order signals converge to ONE terminal outcome, one commit",
    async () => {
      const spies = makeSpies();
      await withEnv(spies.activities, async (env) => {
        const start = await anchoredStart(env);
        const handle = await startBookingWorkflow(env, seed("approval", start));

        // Out of order: `finalize` before any answer (the machine must never
        // let it bypass the human gate), a duplicate, then the real answer
        // twice, then a contradicting decline AFTER the confirm — every one
        // of the late/duplicate events must be an idempotent no-op. The late
        // burst goes through `signalTolerant`: delivery may legitimately race
        // the completion, and a rejected post-completion signal is itself
        // convergence (the outcome can no longer change).
        await handle.signal(finalizeSignal, at(1 * HOUR, start));
        await handle.signal(finalizeSignal, at(1 * HOUR, start));
        expect((await queryStatus(handle)).status).toBe("awaiting_approval");

        await env.sleep("2 days");
        const burst = await Promise.allSettled([
          signalTolerant(handle, approveSignal, at(2 * DAY, start)),
          signalTolerant(handle, approveSignal, at(2 * DAY + 1_000, start)),
          signalTolerant(handle, declineSignal, at(3 * DAY, start)), // too late
          signalTolerant(handle, finalizeSignal, at(3 * DAY, start)), // too late
        ]);
        for (const settled of burst) {
          if (settled.status === "rejected") throw settled.reason;
        }

        const result = await handle.result();
        expect(result.state).toMatchObject({ status: "confirmed" });
        expect(result.finalized).toBe(true);
        expect(spies.log.finalize).toHaveLength(1); // ONE commit for six signals
      });
    },
    120_000,
  );

  it(
    "a confirmed SEED (auto path) completes without running any activity",
    async () => {
      // bookWeek's `auto` decision returns an ALREADY-confirmed state and has
      // already committed inline — the workflow seeded with it must not
      // finalize again (double-commit guard).
      const spies = makeSpies();
      await withEnv(spies.activities, async (env) => {
        const handle = await startBookingWorkflow(
          env,
          startBooking("auto", "2027-01-05T09:00:00.000Z"),
        );
        const result = await handle.result();

        expect(result).toEqual({
          state: expect.objectContaining({ status: "confirmed" }),
          finalized: false,
        });
        expect(spies.log.finalize).toEqual([]);
        expect(spies.log.reminders).toEqual([]);
      });
    },
    120_000,
  );
});

// ---------------------------------------------------------------------------
// (d) static evidence for review condition (c): finalizeBooking is imported
//     ONLY by worker-side modules, never by anything under src/app/.
// ---------------------------------------------------------------------------

describe("static import scan (review I-2c)", () => {
  const listTsFiles = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) return listTsFiles(path);
      return /\.(ts|tsx)$/.test(entry.name) ? [path] : [];
    });

  /** Files whose IMPORT SPECIFIERS (not comments) pull `finalizeBooking`. */
  const finalizeImporters = (): string[] => {
    const importRe =
      /import\s+[^;]*?\{[^}]*\bfinalizeBooking\b[^}]*\}\s*from\s*["'][^"']*\/?bookings["']/;
    return listTsFiles("src")
      .filter((file) => importRe.test(readFileSync(file, "utf8")))
      .sort();
  };

  it("finalizeBooking is imported only by worker-side modules (activities) and its own suite", () => {
    expect(finalizeImporters()).toEqual([
      "src/activities/booking.ts", // the workflow-side commit path
      "src/db/bookings.test.ts", // the M3b service's own suite
    ]);
  });

  it("nothing under src/app references finalizeBooking or the Temporal SDK at all", () => {
    const appFiles = listTsFiles("src/app");
    expect(appFiles.length).toBeGreaterThan(0); // the scan sees the app tree
    for (const file of appFiles) {
      const text = readFileSync(file, "utf8");
      expect(
        [file, /finalizeBooking/.test(text)],
        `${file} must not reference finalizeBooking`,
      ).toEqual([file, false]);
      expect(
        [file, /@temporalio\//.test(text)],
        `${file} must not import the Temporal SDK`,
      ).toEqual([file, false]);
    }
  });
});

// ---------------------------------------------------------------------------
// (e) REAL pipeline: real activity module → authorize → finalizeBooking →
//     scratch Postgres (bookings.test.ts pattern) — the commit seam proven
//     against the actual DB, plus the visible-failure path.
// ---------------------------------------------------------------------------

describe("real pipeline against scratch Postgres (bookings.test.ts pattern)", () => {
  const SCRATCH_DB = "weekroost_m3c_test";

  // Fictional fixtures, fixed ids like the sibling suites (PLAN §11).
  const tenantA = "0a0a0a0a-0000-4000-8000-00000000000a";
  const userA = "1a1a1a1a-0000-4000-8000-00000000000a"; // anchors line A, admin
  const userC = "1c1c1c1c-0000-4000-8000-00000000000c"; // plain member, no line
  const userD = "1d1d1d1d-0000-4000-8000-00000000000d"; // plain member, no line
  let cabinA = "";
  let householdA = "";

  let scratch: Scratch | undefined;
  let seedConn: Sql | undefined;
  let scope: TenantScope | undefined;

  /** Read the durable holder straight through the scoped RLS connection. */
  async function ownerOf(weekStart: string): Promise<string | null> {
    const rows = await scope!.withTenant(tenantA, (tx) =>
      tx`select owner_user_id from week_reservations
          where cabin_id = ${cabinA} and week_start = ${weekStart}`,
    );
    return rows[0]?.owner_user_id ?? null;
  }

  beforeAll(async () => {
    // Same parallel-bootstrap guard as bookings.test.ts (shared cluster
    // catalog rows across suites' scratch bootstraps).
    await new Promise((r) => setTimeout(r, 3_000));
    scratch = await recreateScratch(SCRATCH_DB);

    seedConn = postgres(scratch.ownerUrl, { max: 1 });
    await seedConn!`
      insert into "user" (id, name, email, email_verified) values
        (${userA}, 'ana@example.com', 'ana@example.com', true),
        (${userC}, 'cy@example.com', 'cy@example.com', true),
        (${userD}, 'dee@example.com', 'dee@example.com', true)`;
    await seedConn!`
      insert into tenants (id, name, timezone)
      values (${tenantA}, 'Rivera Family', 'America/Mazatlan')`;
    const cabins: { id: string }[] = await seedConn!`
      insert into cabins (tenant_id, name) values (${tenantA}, 'Pinecrest Cabin')
      returning id`;
    cabinA = cabins[0].id;
    const lines: { id: string }[] = await seedConn!`
      insert into households (tenant_id, name, anchor_user_id)
      values (${tenantA}, 'Rivera — Elena line', ${userA}) returning id`;
    householdA = lines[0].id;
    await seedConn!`
      insert into memberships (tenant_id, user_id, role) values
        (${tenantA}, ${userA}, 'admin'),
        (${tenantA}, ${userC}, 'member'),
        (${tenantA}, ${userD}, 'member')`;
    await seedConn!`
      insert into week_reservations (tenant_id, cabin_id, week_start, consent_mode)
      values (${tenantA}, ${cabinA}, ${W_OPEN}, 'auto')`;

    // Redirect the DEFAULT tenant scope the real activities use (they take no
    // `scope` seam — the service default IS the env) BEFORE anything calls
    // loadEnv(); env.ts caches lazily, so the scratch URLs are what the
    // activities resolve. (BETTER_AUTH_SECRET only needs to satisfy the env
    // CONTRACT — nothing here talks to the auth layer.)
    process.env.DATABASE_URL = scratch.ownerUrl;
    process.env.DATABASE_APP_URL = scratch.appUrl;
    process.env.BETTER_AUTH_SECRET ??= "m3c-test-only-secret-0123456789abcdef";

    scope = createTenantScope(scratch.appUrl);

    // Allocate W_ALLOCATED to line A with the `notice` lineage mode — a
    // non-anchor member's own claim derives to `approval` (the anchor-only
    // limitation), the shape bookWeek must NOT write while pending.
    await allocateWeeks({
      tenantId: tenantA,
      cabinId: cabinA,
      householdId: householdA,
      weekStarts: [W_ALLOCATED],
      consentMode: "notice",
      scope,
    });
  }, 120_000);

  afterAll(async () => {
    await scope?.end();
    await seedConn?.end();
    if (scratch) await dropScratch(scratch);
  }, 60_000);

  it(
    "approved workflow commits owner_user_id through the REAL activities — nothing written pre-confirm",
    async () => {
      // Seed a genuinely pending booking through the service: userC on a
      // notice-allocated line-A week is `approval` (the documented
      // anchor-only-household limitation) → NO DB write.
      const state = await bookWeek({
        tenantId: tenantA,
        cabinId: cabinA,
        weekStart: W_ALLOCATED,
        actorUserId: userC,
        start: PAST_START,
        scope,
      });
      expect(state).toMatchObject({ status: "awaiting_approval" });
      expect(await ownerOf(W_ALLOCATED)).toBeNull(); // pending: zero DB state

      const pending = await withEnv(realActivities, async (env) => {
        const handle = await env.client.workflow.start("BookingWorkflow", {
          workflowId: `booking-${randomUUID()}`,
          taskQueue: TASK_QUEUE,
          args: [
            {
              booking: state,
              week: { tenantId: tenantA, cabinId: cabinA, weekStart: W_ALLOCATED },
              actorUserId: userC,
            },
          ],
        });
        // The window fully lapsed BEFORE the workflow started (PAST_START):
        // the machine answers `expire` → `expired` with no DB commit —
        // condition (c)'s "no confirm, no write" on the real stack.
        return handle.result();
      });
      expect(pending.state).toMatchObject({ status: "expired" });
      expect(pending.finalized).toBe(false);
      expect(await ownerOf(W_ALLOCATED)).toBeNull(); // still zero DB state

      // Same pending booking, seeded at the env's virtual now, answered with
      // an approve → confirmed → the REAL authorize+finalizeBooking commit.
      const confirmed = await withEnv(realActivities, async (env) => {
        const start = await anchoredStart(env);
        const seeded = await bookWeek({
          tenantId: tenantA,
          cabinId: cabinA,
          weekStart: W_ALLOCATED,
          actorUserId: userC,
          start,
          scope,
        });
        expect(seeded).toMatchObject({ status: "awaiting_approval" });

        const handle = await env.client.workflow.start("BookingWorkflow", {
          workflowId: `booking-${randomUUID()}`,
          taskQueue: TASK_QUEUE,
          args: [
            {
              booking: seeded,
              week: { tenantId: tenantA, cabinId: cabinA, weekStart: W_ALLOCATED },
              actorUserId: userC,
            },
          ],
        });
        await env.sleep("1 hour");
        await handle.signal(approveSignal, {
          actorUserId: userA, // the anchor answers; commit still names userC
          at: new Date(Date.parse(start) + HOUR).toISOString(),
        });
        return handle.result();
      });

      expect(confirmed.state).toMatchObject({ status: "confirmed" });
      expect(confirmed.finalized).toBe(true);
      expect(await ownerOf(W_ALLOCATED)).toBe(userC); // the durable commit
    },
    180_000,
  );

  it(
    "a blocked commit fails the workflow visibly — never a silent write",
    async () => {
      // userD tries to conclude userC's week while a competing holder stands:
      // authorize passes (userD is a member, week is open → `auto`), but the
      // commit hits the first-come guard. Non-retryable → the workflow FAILS
      // (durable visible-failure state), and the existing holder survives.
      await scope!.withTenant(tenantA, (tx) =>
        tx`update week_reservations set owner_user_id = ${userC}
            where cabin_id = ${cabinA} and week_start = ${W_OPEN}`,
      );

      await withEnv(realActivities, async (env) => {
        const start = await anchoredStart(env);
        const handle = await env.client.workflow.start("BookingWorkflow", {
          workflowId: `booking-${randomUUID()}`,
          taskQueue: TASK_QUEUE,
          args: [
            {
              booking: startBooking("notice", start),
              week: { tenantId: tenantA, cabinId: cabinA, weekStart: W_OPEN },
              actorUserId: userD,
            },
          ],
        });
        const outcome = await handle
          .result()
          .then((r) => ({ failed: false, r }))
          .catch(() => ({ failed: true }));
        expect(outcome.failed).toBe(true); // workflow failure = visible state
        expect(await ownerOf(W_OPEN)).toBe(userC); // untouched by the failed run
      });
    },
    180_000,
  );
});
