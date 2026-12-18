import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, normalize } from "node:path";

import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { TestWorkflowEnvironment } from "@temporalio/testing";
import type { SignalDefinition, WorkflowHandle } from "@temporalio/client";
import type { WorkerOptions } from "@temporalio/worker";
import { Worker, bundleWorkflowCode } from "@temporalio/worker";

import { startBooking, type BookingState } from "../domain/booking";
import { allocateWeeks } from "../db/allocations";
import { bookWeek, BookingConflictError } from "../db/bookings";
import { createTenantScope, type TenantScope } from "../db/client";
import {
  dropScratch,
  recreateScratch,
  type Scratch,
} from "../db/testenv";

import { activities as realActivities } from "../activities/booking";
import {
  activities as realNotifyActivities,
  type NotifyActivities,
  type NotifyActivityInput,
} from "../activities/notify";
import {
  approveSignal,
  BookingWorkflow,
  bookingStatusQuery,
  declineSignal,
  finalizeSignal,
  vetoSignal,
  type BookingSignal,
} from "./booking";
import type { BookingActivities, BookingActivityInput } from "../activities/booking";

/** M4 swap: the real-pipeline worker registers the REAL notify activity too.
 *  These flows never cross a reminder timer, so it stays dormant — but a
 *  timing shift would then exercise the real inbox writes against the scratch
 *  DB (the suite redirects the default scope env there) instead of failing on
 *  an unregistered activity. */
const realPipelineActivities = { ...realActivities, ...realNotifyActivities };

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
  /** M4 swap: reminder-kind `notify` calls (the old reminderMarker seam). */
  reminders: NotifyActivityInput[];
}

const spySummary = () => ({
  created: 1,
  skipped: 0,
  delivered: 1,
  failed: 0,
  unavailable: 0,
  retired: 0,
  errors: [] as string[],
});

function makeSpies(): {
  activities: BookingActivities & NotifyActivities;
  log: SpyLog;
} {
  const log: SpyLog = { finalize: [], reminders: [] };
  return {
    log,
    activities: {
      finalizeBooking: async (input) => {
        log.finalize.push(input);
        return { status: "confirmed" };
      },
      // The workflow's reminder seam is now the `notify` activity; the spy
      // logs reminder-kind calls exactly where reminderMarker used to be
      // logged, so every existing count assertion keeps its meaning.
      notify: async (input) => {
        if (input.kind === "reminder") log.reminders.push(input);
        return { kind: input.kind, delivered: true, summary: spySummary() };
      },
      // Superseded by `notify` (M4 swap) but kept so the map still fully
      // implements BookingActivities; ANY call here means a regression to
      // the old seam — fail loudly rather than pass silently.
      reminderMarker: async () => {
        throw new Error("reminderMarker was superseded by notify (M4)");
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
  activities: BookingActivities & NotifyActivities,
  fn: (env: TestWorkflowEnvironment) => Promise<T>,
  workerOptions: Partial<WorkerOptions> = {},
): Promise<T> {
  const env = await TestWorkflowEnvironment.createTimeSkipping();
  const worker = await Worker.create({
    connection: env.nativeConnection,
    namespace: "default",
    taskQueue: TASK_QUEUE,
    workflowBundle: bundle,
    activities,
    ...workerOptions,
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
// (c0) M3c-review test-gap carry-forwards (M4 Phase 0): the deadline-edge
//      seeds, the non-retryable attempt bound, and the forced replay.
// ---------------------------------------------------------------------------

describe("deadline edges, retry policy and replay (M3c carry-forwards)", () => {
  it(
    "notice seed already PAST the deadline → expire→confirmed→finalize once, immediately",
    async () => {
      // The `nextTimer === null` branch of the loop with the auto-confirm
      // verdict: the machine's expire confirms, and the workflow commits —
      // the guard's contract is exercised HERE (a no-op or non-terminal
      // expire in this branch throws by the loop-guard, failing this test).
      const spies = makeSpies();
      await withEnv(spies.activities, async (env) => {
        const handle = await startBookingWorkflow(env, seed("notice", PAST_START));
        const result = await handle.result();

        expect(result.state).toMatchObject({ status: "confirmed" });
        expect(result.finalized).toBe(true);
        expect(spies.log.finalize).toHaveLength(1);
        expect(spies.log.reminders).toEqual([]); // notice has no reminder
      });
    },
    120_000,
  );

  it(
    "approval seed already INSIDE [reminder, deadline) → no spurious reminder, then expire",
    async () => {
      // Seeded so the +5 d reminder is already behind the machine and only
      // the 7 d deadline remains: `nextTimer` must point AT the deadline and
      // the reminder marker must NEVER run (a reminder after its own
      // deadline is worse than none — it re-pings a decision that is about
      // to expire).
      const spies = makeSpies();
      await withEnv(spies.activities, async (env) => {
        const now = await env.currentTimeMs();
        const start = new Date(now - 5.5 * DAY).toISOString(); // reminder at −0.5 d, deadline at +1.5 d
        const handle = await startBookingWorkflow(env, seed("approval", start));

        const result = await handle.result(); // auto-skip past the deadline

        expect(result).toEqual({
          state: expect.objectContaining({ status: "expired" }),
          finalized: false,
        });
        expect(spies.log.reminders).toEqual([]); // NO spurious reminder
        expect(spies.log.finalize).toEqual([]); // expired has no DB state
      });
    },
    120_000,
  );

  it(
    "a non-retryable verdict fails the workflow after exactly ONE attempt (no 5-attempt churn)",
    async () => {
      // The retry POLICY proof: the workflow marks the typed verdicts
      // non-retryable, so a refused commit surfaces as a workflow failure
      // after a single activity attempt — retrying a policy verdict five
      // times would be churn, and the 180 s budget below would expose that.
      const log: SpyLog = { finalize: [], reminders: [] };
      const spies = {
        log,
        activities: {
          ...makeSpies().activities,
          finalizeBooking: async (input: BookingActivityInput) => {
            log.finalize.push(input);
            throw new BookingConflictError(input.weekStart);
          },
        } satisfies BookingActivities,
      };
      await withEnv(spies.activities, async (env) => {
        const start = await anchoredStart(env);
        const handle = await startBookingWorkflow(env, seed("notice", start));

        const outcome = await handle
          .result()
          .then((r) => ({ failed: false, r }))
          .catch(() => ({ failed: true }));

        expect(outcome.failed).toBe(true); // visible failure, standing decision 2
        expect(spies.log.finalize).toHaveLength(1); // exactly ONE attempt
      });
    },
    180_000,
  );

  it(
    "FORCED replay: every task runs uncached from history — the run converges to ONE reminder and ONE commit",
    async () => {
      // Replay-forcing, not a worker kill: the ephemeral time-skipping test
      // server dispatches a run's tasks to the single worker that first
      // claimed it (a second worker — same or fresh connection — provably
      // never receives them, verified while writing this suite), so the
      // honest restart-mid-run equivalent is disabling the workflow cache:
      // every task — the reminder task, the approve task, the commit task —
      // re-executes the workflow function from full history, exactly what a
      // restarted worker does. A non-replay-safe workflow re-fires the
      // reminder or double-commits here; the machine's identity no-ops +
      // recorded-activity delivery make it invisible.
      const spies = makeSpies();
      await withEnv(
        spies.activities,
        async (env) => {
          const start = await anchoredStart(env);
          const handle = await startBookingWorkflow(env, seed("approval", start));

          await env.sleep("6 days"); // crosses the +5 d reminder
          expect(spies.log.reminders).toHaveLength(1);

          await handle.signal(approveSignal, at(6 * DAY + HOUR, start));
          const result = await handle.result();

          expect(result.state).toMatchObject({ status: "confirmed" });
          expect(result.finalized).toBe(true);
          expect(spies.log.finalize).toHaveLength(1); // one commit across replays
          expect(spies.log.reminders).toHaveLength(1); // replays do not re-fire
        },
        { maxCachedWorkflows: 0, nonStickyToStickyPollRatio: 100 },
      );
    },
    180_000,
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
        // ORDERED dispatch (M4 repair): the machine honors the FIRST ANSWER
        // IT RECEIVES (apply(): yes/no in awaiting_approval are unconditional;
        // payload instants never override an earlier-arriving answer — correct
        // consent semantics: server receipt order is authoritative, sender
        // timestamps are claims). A fully CONCURRENT burst therefore has no
        // defined outcome: the transport may reorder contradicting answers
        // (observed under load: decline leapfrogged approve → `declined`).
        // Awaiting each signal's delivery acknowledgement locks the history
        // order — Temporal appends signals in server-receive order — so the
        // winner is deterministic while every late/duplicate/contradicting
        // signal is still exercised: each lands after the confirm and must be
        // absorbed by the terminal state or rejected post-completion (both
        // are convergence; signalTolerant covers the latter).
        await signalTolerant(handle, approveSignal, at(2 * DAY, start)); // winner
        await signalTolerant(handle, approveSignal, at(2 * DAY + 1_000, start)); // duplicate
        await signalTolerant(handle, declineSignal, at(3 * DAY, start)); // contradicting, late
        await signalTolerant(handle, finalizeSignal, at(3 * DAY, start)); // too late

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
// (d) Static evidence for review condition (c) — M4-HARDENED (the M3c
//     review's BINDING carry-forward). The M3c guard was a token tripwire:
//     namespace bindings (`import * as svc from "../db/bookings"`),
//     `import(...)`, `require(...)`, re-export wrappers, `.js/.mjs` modules,
//     and `"use server"` files OUTSIDE `src/app` all slipped past it. The
//     hardened guard is SPECIFIER-based — three rules, ONE parameterized
//     scan, run identically over the repo tree and a bypass-fixture tree, so
//     the fixture test proves the SHIPPED guard rather than a parallel one:
//
//   A. Finalize-capable bindings. Every module under `src` with a
//      bundler-resolvable extension (ts/tsx/js/jsx/mjs/cjs — the old scan
//      saw only ts/tsx) is parsed for import / export-from / dynamic-import /
//      require specifiers that RESOLVE (relative or `@/`-aliased) to the
//      bookings module. Each reference is classified by the binding it
//      creates: namespace bindings, `export *`, whole-module
//      `import(...)`/`require(...)`, and any clause naming `finalizeBooking`
//      (also via an `as` alias) reach the commit and are allowed ONLY on the
//      worker side (`src/activities/booking.ts`) or in test files. A clause
//      that CANNOT reach the commit — `import { bookWeek }`, the sanctioned
//      user-facing entry per the M3c client contract — passes anywhere.
//   B. Web-surface tokens. Every module under `src/app/` AND every
//      `"use server"` module ANYWHERE in `src`, of ANY extension, must not
//      reference `finalizeBooking` or the Temporal SDK at all.
//   C. Reachability. The transitive import closure of those surfaces —
//      static, re-export, dynamic and require edges, FAIL-CLOSED on an
//      unresolvable relative/aliased specifier — must never include a
//      worker-side module (`activities/`, `workflows/`, `temporal/`) or any
//      test file. (The bookings module itself is a legal surface target:
//      the sanctioned `bookWeek` entry lives there; what must stay
//      unreachable is the worker graph and the commit-binding forms of A/B.)
//
// The fixture tree lives OUTSIDE the repo (the env-approved /tmp/opencode
// scratch) on purpose: a planted bypass file inside `src` would pollute every
// other lane's file walks and the typecheck; this tree exists only while the
// suite runs, and the scan reads it through the exact same code path as the
// repo tree.
// ---------------------------------------------------------------------------

describe("static import scan (review I-2c, M4-hardened)", () => {
  const MODULE_EXT = /\.(?:mjs|cjs|js|jsx|ts|tsx)$/;
  const FIXTURES_ROOT = "/tmp/opencode/weekroost-guard-fixtures";

  const listModuleFiles = (root: string): string[] =>
    readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
      const path = `${root}/${entry.name}`;
      if (entry.isDirectory()) return listModuleFiles(path);
      return MODULE_EXT.test(entry.name) ? [path] : [];
    });

  const isTestFile = (file: string): boolean => /\.test\.tsx?$/.test(file);

  /** Comments blanked; STRING LITERALS are kept (specifiers live in them).
   *  The old guard's doc-comment false-positive class is gone. */
  const stripComments = (text: string): string => {
    let out = "";
    let i = 0;
    while (i < text.length) {
      const two = text.slice(i, i + 2);
      if (two === "//") {
        const nl = text.indexOf("\n", i);
        i = nl === -1 ? text.length : nl;
      } else if (two === "/*") {
        const end = text.indexOf("*/", i + 2);
        i = end === -1 ? text.length : end + 2;
        out += "\n";
      } else {
        out += text[i];
        i += 1;
      }
    }
    return out;
  };

  /** Does a binding clause name the commit — directly or via `as` alias? */
  const namesFinalize = (clause: string): boolean =>
    /(?:^|[{,\s])finalizeBooking(?:\s+as\s+[\w$]+)?\s*(?:[,}]|$)/.test(
      clause,
    );

  /** One module reference: the specifier and whether its binding can reach
   *  `finalizeBooking` (rule A's classification). */
  interface ModuleRef {
    spec: string;
    finalize: boolean;
  }

  const moduleRefs = (code: string): ModuleRef[] => {
    const refs: ModuleRef[] = [];
    // `import … from "…"` — the clause decides the binding: `*` (namespace,
    // with or without a default) reaches everything; a `{ … }` clause reaches
    // the commit only if it names it; a bare default binds only the default.
    for (const m of code.matchAll(
      /\bimport\s+([^;]*?)\s+from\s*["']([^"']+)["']/g,
    )) {
      const clause = m[1];
      refs.push({
        spec: m[2],
        finalize: /\*/.test(clause) || namesFinalize(clause),
      });
    }
    // Whole-module acquisitions: dynamic import + require (namespace object).
    for (const m of code.matchAll(
      /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    )) {
      refs.push({ spec: m[1], finalize: true });
    }
    for (const m of code.matchAll(
      /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
    )) {
      refs.push({ spec: m[1], finalize: true });
    }
    // Re-exports: `export * [as x] from` re-exports the whole module;
    // `export { … } from` re-exports exactly the listed names.
    for (const m of code.matchAll(
      /\bexport\s+\*\s*(?:as\s+[\w$]+\s+)?from\s*["']([^"']+)["']/g,
    )) {
      refs.push({ spec: m[1], finalize: true });
    }
    for (const m of code.matchAll(
      /\bexport\s+\{([^}]*)\}\s*from\s*["']([^"']+)["']/g,
    )) {
      refs.push({ spec: m[2], finalize: namesFinalize(m[1]) });
    }
    // Side-effect import: an edge (its module code executes) but no binding.
    for (const m of code.matchAll(
      /(?:^|[;{}\n])\s*import\s*["']([^"']+)["']/g,
    )) {
      refs.push({ spec: m[1], finalize: false });
    }
    return refs;
  };

  type Resolved =
    | { kind: "file"; path: string }
    | { kind: "external" }
    | { kind: "unresolved" };

  /** Try the extensions a bundler resolves for one base path. */
  const probe = (base: string): Resolved => {
    for (const candidate of [
      base,
      `${base}.ts`,
      `${base}.tsx`,
      `${base}.js`,
      `${base}.jsx`,
      `${base}.mjs`,
      `${base}.cjs`,
      `${base}/index.ts`,
      `${base}/index.tsx`,
      `${base}/index.js`,
      `${base}/index.mjs`,
    ]) {
      if (existsSync(candidate)) return { kind: "file", path: candidate };
    }
    return { kind: "unresolved" };
  };

  /** `@/…` honours the tsconfig paths alias; `./`/`../` resolve against the
   *  importer; bare specifiers are packages (walk stops there). */
  const resolveSpecifier = (
    spec: string,
    importer: string,
    srcDir: string,
  ): Resolved => {
    if (spec.startsWith("@/")) return probe(join(srcDir, spec.slice(2)));
    if (spec.startsWith(".")) {
      return probe(normalize(join(dirname(importer), spec)));
    }
    return { kind: "external" };
  };

  /** Worker-side graph — must never appear in a web-surface closure. */
  const WORKER_FILE = /(^|\/)src\/(activities|workflows|temporal)\//;
  /** The ONLY production file allowed a finalize-capable bookings binding. */
  const WORKER_FINALIZE_HOME = /(^|\/)src\/activities\/booking\.ts$/;

  interface GuardFinding {
    file: string;
    rule: "A" | "B" | "C";
    detail: string;
  }

  /** The shipped guard. `srcDir` is the source root of the tree to scan —
   *  `"src"` for the repo, `"<fixtures>/src"` for the fixture tree; files
   *  are addressed repo-style under it in both cases. */
  const guardFindings = (srcDir: string): GuardFinding[] => {
    const bookings = probe(join(srcDir, "db", "bookings"));
    if (bookings.kind !== "file") {
      throw new Error(
        `guard scan: cannot locate the bookings module under ${srcDir}`,
      );
    }
    const files = listModuleFiles(srcDir);
    const parsed = files.map((file) => {
      const text = readFileSync(file, "utf8");
      return { file, text, refs: moduleRefs(stripComments(text)) };
    });
    const byFile = new Map(parsed.map((p) => [p.file, p]));
    const findings: GuardFinding[] = [];

    // (A) finalize-capable bindings to the bookings module, outside the
    //     worker home and the test files (the suites' own access is exactly
    //     what the DB/worker proofs exercise).
    for (const { file, refs } of parsed) {
      if (isTestFile(file) || WORKER_FINALIZE_HOME.test(file)) continue;
      for (const ref of refs) {
        const r = resolveSpecifier(ref.spec, file, srcDir);
        if (r.kind === "file" && r.path === bookings.path && ref.finalize) {
          findings.push({
            file,
            rule: "A",
            detail: `finalize-capable binding of the bookings module via ${JSON.stringify(ref.spec)}`,
          });
        }
      }
    }

    // (B) web surfaces: the app tree + `"use server"` anywhere, any ext.
    const surfaces = parsed.filter(
      ({ file, text }) =>
        !isTestFile(file) &&
        (/(^|\/)src\/app\//.test(file) ||
          /["']use server["']/.test(text)),
    );
    for (const { file, text } of surfaces) {
      if (/finalizeBooking/.test(text)) {
        findings.push({
          file,
          rule: "B",
          detail: "web surface references finalizeBooking",
        });
      }
      if (/@temporalio\//.test(text)) {
        findings.push({
          file,
          rule: "B",
          detail: "web surface references the Temporal SDK",
        });
      }

      // (C) transitive closure of each surface — seeded from the surface's
      //     own refs so the violation names the DIRECT importer (clearer
      //     than one file at the end of the chain).
      const seen = new Set<string>([file]);
      const queue = [file];
      while (queue.length > 0) {
        const node = byFile.get(queue.shift()!);
        if (!node) continue;
        for (const ref of node.refs) {
          const r = resolveSpecifier(ref.spec, node.file, srcDir);
          if (r.kind === "unresolved") {
            findings.push({
              file: node.file,
              rule: "C",
              detail: `unresolvable specifier ${JSON.stringify(ref.spec)} (fail closed)`,
            });
            continue;
          }
          if (r.kind !== "file") continue; // external package: stop the walk
          if (WORKER_FILE.test(r.path) || isTestFile(r.path)) {
            findings.push({
              file: node.file,
              rule: "C",
              detail: `web-surface closure reaches ${r.path}`,
            });
          }
          if (!seen.has(r.path)) {
            seen.add(r.path);
            queue.push(r.path);
          }
        }
      }
    }
    return findings;
  };

  it("the repo tree is clean under every guard rule", () => {
    expect(guardFindings("src")).toEqual([]);
  });

  it("the scan actually sees the app tree (non-vacuum)", () => {
    expect(listModuleFiles("src/app").length).toBeGreaterThan(0);
  });

  it("the shipped scan FAILS every bypass shape the M3c guard missed", () => {
    // A mini tree OUTSIDE the repo (env-approved scratch), addressed with
    // the same relative specifiers production files use — the scan runs on
    // it through the identical code path, so this proves the guard, not a
    // parallel re-implementation of it. Each file is `"use server"` (the
    // M4 server-action surface) and reproduces one bypass class the old
    // tripwire let through.
    const fixtureFiles: Record<string, string> = {
      "src/db/bookings.ts": `export async function bookWeek(_input: unknown): Promise<string> {
  return "confirmed";
}
export async function finalizeBooking(_input: unknown): Promise<string> {
  return "confirmed";
}
`,
      "src/app/reexport-route.ts": `"use server";
export { finalizeBooking } from "../db/bookings";
export async function POST(): Promise<string> {
  return finalizeBooking({});
}
`,
      "src/app/reexport-alias-route.ts": `"use server";
export { finalizeBooking as commitBooking } from "../db/bookings";
export async function POST(): Promise<string> {
  return commitBooking({});
}
`,
      "src/app/namespace-route.ts": `"use server";
import * as svc from "../db/bookings";
export async function POST(): Promise<string> {
  return svc.finalizeBooking({});
}
`,
      "src/app/dynamic-route.ts": `"use server";
export async function POST(): Promise<string> {
  const bookings = await import("../db/bookings");
  return bookings.finalizeBooking({});
}
`,
      // The two classes invisible to the old scan by LOCATION/extension
      // alone: a `"use server"` module outside src/app, and a .js module.
      "src/lib/action.js": `"use server";
export async function act() {
  const { finalizeBooking } = await import("../db/bookings");
  return finalizeBooking({});
}
`,
      // Compliant by the M3c client contract: a `"use server"` action may
      // import bookWeek (the sanctioned direct-commit entry) — the guard
      // must NOT flag it, or the guard proves nothing.
      "src/lib/compliant-action.ts": `"use server";
import { bookWeek } from "../db/bookings";
export async function act(input: unknown): Promise<string> {
  return bookWeek(input);
}
`,
      // Transitively worker-bound: a route that reaches the commit through
      // a helper that itself imports the worker graph (invisible to a
      // token-only scan of the route).
      "src/app/indirect-route.ts": `"use server";
import { finalizeViaWorker } from "../helper/facade";
export async function POST(): Promise<string> {
  return finalizeViaWorker({});
}
`,
      "src/helper/facade.ts": `import { finalizeBookingActivity } from "../activities/booking";
export async function finalizeViaWorker(input: unknown): Promise<unknown> {
  return finalizeBookingActivity(input as never);
}
`,
      "src/activities/booking.ts": `export async function finalizeBookingActivity(
  _input: unknown,
): Promise<unknown> {
  return { status: "confirmed" };
}
`,
    };

    rmSync(FIXTURES_ROOT, { recursive: true, force: true });
    try {
      for (const [rel, content] of Object.entries(fixtureFiles)) {
        const path = join(FIXTURES_ROOT, rel);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, content);
      }

      const findings = guardFindings(join(FIXTURES_ROOT, "src"));
      const flagged = new Set(findings.map((f) => f.file.replace(`${FIXTURES_ROOT}/`, "")));

      // Every bypass shape is caught (rule A/B fire; rule C on the
      // indirect one at the facade — the file that itself imports the
      // worker graph, which a token-only scan never even opened), under
      // the SHIPPED scan.
      for (const bypass of [
        "src/app/reexport-route.ts",
        "src/app/reexport-alias-route.ts",
        "src/app/namespace-route.ts",
        "src/app/dynamic-route.ts",
        "src/lib/action.js",
        "src/helper/facade.ts",
      ]) {
        expect([...flagged], `bypass shape not caught: ${bypass}`).toContain(
          bypass,
        );
      }

      // The compliant bookWeek action and the (mini) worker file itself
      // are NOT flagged — the guard discriminates, it does not blanket-ban.
      expect(flagged.has("src/lib/compliant-action.ts")).toBe(false);
      expect(flagged.has("src/activities/booking.ts")).toBe(false);
    } finally {
      rmSync(FIXTURES_ROOT, { recursive: true, force: true });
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

      const pending = await withEnv(realPipelineActivities, async (env) => {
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
      const confirmed = await withEnv(realPipelineActivities, async (env) => {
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

      await withEnv(realPipelineActivities, async (env) => {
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
