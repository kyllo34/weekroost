import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { TestWorkflowEnvironment } from "@temporalio/testing";
import type { WorkflowHandle } from "@temporalio/client";
import { WorkflowExecutionAlreadyStartedError } from "@temporalio/client";
import type { WorkerOptions } from "@temporalio/worker";
import { Worker, bundleWorkflowCode } from "@temporalio/worker";

import {
  priorityOrder,
  startDraft as buildDraftState,
  type DraftState,
} from "../domain/annualDraft";
import { isoWeekOfWeekStart, seasonWeekStarts } from "../domain/weeks";
import { AllocationConflictError, allocateWeeks } from "../db/allocations";
import { createTenantScope, drizzleScoped, type TenantScope } from "../db/client";
import {
  dropScratch,
  recreateScratch,
  type Scratch,
} from "../db/testenv";
import { annualDrafts, annualDraftPicks } from "../db/schema";

import {
  activities as realAnnualDraftActivities,
  draftKindFor,
  type AnnualDraftActivities,
  type DraftNotifyInput,
  type OpenDraftInput,
  type PublishDraftActivityInput,
  type RecordFallbacksInput,
  type RecordPickInput,
} from "../activities/annualDraft";
import {
  AnnualDraftWorkflow,
  SESSION_WINDOW_MS,
  draftPickSignal,
  draftStatusQuery,
  type AnnualDraftWorkflowResult,
  type DraftPickSignal,
  type DraftStatusView,
} from "./annualDraft";
import type {
  DraftPickSignalPayload,
  DraftRunResultLocal,
  DraftStatusViewLocal,
} from "../lib/draft";

/** M5b-2 acceptance: `AnnualDraftWorkflow` over the M5b-1 machine + data
 *  plane, on the Temporal TIME-SKIPPING TEST SERVER — booking.test.ts's
 *  substrate split, applied to the draft's contract:
 *
 *  - The behavioral matrix runs against IN-MEMORY ACTIVITY SPIES: what is
 *    under test is WHEN/HOW OFTEN the workflow persists, notifies and
 *    publishes — call counts and "publish NEVER re-ran" are directly
 *    assertable (a spy cannot lie about a missed call).
 *  - ONE real-pipeline pair closes the loop against REAL scratch Postgres
 *    with the REAL activity module: a full draft publishes through the real
 *    openDraft→record→publish seam (durable rows flip closed), and a
 *    third-party claim on a plan week fails the WHOLE run visibly while the
 *    receipts stand `collecting` — the brief's all-or-nothing acceptance,
 *    proven where the state actually lives.
 *
 * Environment notes (booking.test.ts, verbatim where they apply): time
 * skipping is driven MANUALLY (`env.sleep`) so signals land at exact virtual
 * instants; seeds anchor at the environment's virtual now; the durable
 * session windows ride `SESSION_WINDOW_MS` from the workflow itself (the sole
 * timer policy owner — the machine models state only). */

const WORKFLOWS_PATH = new URL("./annualDraft.ts", import.meta.url).pathname;
const TASK_QUEUE = "annual-draft-test";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const SEASON = 2028; // even → canonical order preserved by the rotation

// Canonical Tuesday weeks (PLAN §3) for the drafted season 2028.
const W1 = "2028-01-04";
const W2 = "2028-01-11";
const W3 = "2028-01-18";
const W4 = "2028-01-25";
const NOT_A_TUESDAY = "2028-01-05"; // Wednesday — the invalid_week probe

// Spy-world household ids (the machine takes any non-empty unique strings).
const HH_A = "household-a";
const HH_B = "household-b";

/** Build the machine state a spy `openDraft` would hand back. */
function spyState(fallbackWeeks?: Record<string, readonly string[]>): DraftState {
  return buildDraftState({
    seasonYear: SEASON,
    households: [HH_B, HH_A], // canonicalized internally (sorted)
    fallbackWeeks: fallbackWeeks ?? { [HH_A]: [], [HH_B]: [W3, W4] },
  });
}

interface SpyLog {
  open: OpenDraftInput[];
  picks: RecordPickInput[];
  fallbacks: RecordFallbacksInput[];
  publish: PublishDraftActivityInput[];
  notify: DraftNotifyInput[];
}

function makeSpies(options: {
  /** Publish refusal payload (the third-party-claim scenario). */
  publishError?: Error;
  state?: DraftState;
  /** Awaited BEFORE each fan-out is recorded — holds the run mid-flight so a
   *  probe can observe it genuinely RUNNING (the collision test's gate). */
  gate?: () => Promise<void>;
} = {}): { activities: AnnualDraftActivities; log: SpyLog } {
  const log: SpyLog = { open: [], picks: [], fallbacks: [], publish: [], notify: [] };
  const state = options.state ?? spyState();
  return {
    log,
    activities: {
      openDraft: async (input) => {
        log.open.push(input);
        return {
          draftId: "draft-spy-1",
          status: "collecting" as const,
          state,
          cabinId: "cabin-spy-1",
          householdNames: { [HH_A]: "Alpha line", [HH_B]: "Beta line" },
          anchors: { [HH_A]: "user-alpha", [HH_B]: "user-beta" },
        };
      },
      recordPick: async (input) => {
        log.picks.push(input);
        return { persisted: true as const };
      },
      recordFallbacks: async (input) => {
        log.fallbacks.push(input);
        return { persisted: true as const };
      },
      publishDraft: async (input) => {
        log.publish.push(input);
        if (options.publishError) throw options.publishError;
        return {
          draftId: "draft-spy-1",
          outcome: "published" as const,
          plan: [],
          allocatedWeekCount: 0,
        };
      },
      draftNotify: async (input) => {
        log.notify.push(input);
        if (options.gate) await options.gate(); // hold the run mid-flight
        return { kind: draftKindFor(input.phase), delivered: true, summary: {
          created: 1, skipped: 0, delivered: 1, failed: 0, unavailable: 0, retired: 0, errors: [],
        } };
      },
    },
  };
}

/** Collect every message in an error's CAUSE CHAIN. A failed-workflow result
 *  arrives as `WorkflowFailedError` with a generic top-level message; the
 *  typed activity verdict (AllocationConflictError & friends) rides the chain
 *  (the booking suite asserts failure + attempt counts; this pins the REASON
 *  too, since the raw-propagation contract is part of M5b-2's acceptance). */
function causeChainMessages(e: unknown): string[] {
  const out: string[] = [];
  let cur: unknown = e;
  for (let depth = 0; cur instanceof Error && depth < 10; depth += 1) {
    out.push(cur.message);
    cur = (cur as { cause?: unknown }).cause;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Test-environment scaffolding (booking.test.ts pattern)
// ---------------------------------------------------------------------------

let bundle: Awaited<ReturnType<typeof bundleWorkflowCode>>;

beforeAll(async () => {
  bundle = await bundleWorkflowCode({ workflowsPath: WORKFLOWS_PATH });
}, 120_000);

async function withEnv<T>(
  activities: AnnualDraftActivities,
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
    const running = worker.run();
    running.catch(() => undefined);
    try {
      const result = await fn(env);
      worker.shutdown();
      await running;
      return result;
    } catch (e) {
      worker.shutdown();
      await running.catch(() => undefined);
      throw e;
    }
  } finally {
    await env.teardown();
  }
}

type DraftWorkflowFn = typeof AnnualDraftWorkflow;

async function startDraftWorkflow(
  env: TestWorkflowEnvironment,
  workflowId: string,
  startedBy = "admin-user",
  seasonYear = SEASON,
) {
  const tenantId = `tenant-${randomUUID()}`;
  const handle = await env.client.workflow.start("AnnualDraftWorkflow", {
    workflowId,
    taskQueue: TASK_QUEUE,
    args: [{ tenantId, seasonYear, startedBy }],
  });
  return { handle, tenantId };
}

/** Signal payload stamped at the environment's CURRENT virtual instant — the
 *  routes stamp server-side the same way (whoever stamps controls verdicts). */
async function pickSignal(
  env: TestWorkflowEnvironment,
  householdId: string,
  weekStarts: readonly string[],
  actorUserId = "member-user",
  offsetMs = 0,
): Promise<DraftPickSignal> {
  const at = new Date((await env.currentTimeMs()) + offsetMs).toISOString();
  return { householdId, weekStarts: [...weekStarts], at, actorUserId };
}

/** Query the live status, tolerating the not-yet-live window (booking pattern). */
async function queryStatus(handle: WorkflowHandle<DraftWorkflowFn>): Promise<DraftStatusView> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await handle.query(draftStatusQuery);
    } catch (e) {
      if (attempt >= 60) throw e; // ~3 s ceiling
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

/** Poll until the query reports the predicate (rejections land via drain). */
async function waitForStatus(
  handle: WorkflowHandle<DraftWorkflowFn>,
  predicate: (view: DraftStatusView) => boolean,
): Promise<DraftStatusView> {
  for (let attempt = 0; ; attempt += 1) {
    const view = await queryStatus(handle);
    if (predicate(view)) return view;
    if (attempt >= 60) throw new Error("waitForStatus: predicate never met");
    await new Promise((r) => setTimeout(r, 50));
  }
}

// ---------------------------------------------------------------------------
// (1) happy draft end-to-end
// ---------------------------------------------------------------------------

describe("happy path — sequential picks, per-turn fan-out, closing publish", () => {
  it(
    "both households submit in rotation → every receipt lands, the fan-out fires per turn, publish closes",
    async () => {
      const spies = makeSpies();
      await withEnv(spies.activities, async (env) => {
        const workflowId = `annual-draft-${randomUUID()}`;
        const { handle } = await startDraftWorkflow(env, workflowId);

        // Live view right after boot: collecting, Alpha's turn, both pending.
        let view = await waitForStatus(handle, (v) => v.draftId === "draft-spy-1");
        expect(view.status).toBe("collecting");
        expect(view.currentTurn).toBe(HH_A);
        expect(view.priorityOrder).toEqual([HH_A, HH_B]);
        expect(view.sessions.map((s) => s.status)).toEqual(["pending", "pending"]);

        // Alpha submits inside its window.
        await handle.signal(draftPickSignal, await pickSignal(env, HH_A, [W1, W2]));
        view = await waitForStatus(handle, (v) => v.currentTurn === HH_B);
        expect(view.sessions[0]).toMatchObject({
          householdId: HH_A,
          status: "submitted",
          source: "picked",
          weekStarts: [W1, W2], // stored sorted ascending
        });
        expect(spies.log.picks).toHaveLength(1);
        expect(spies.log.picks[0]).toMatchObject({
          householdId: HH_A,
          draftId: "draft-spy-1",
          weekStarts: [W1, W2],
        });

        // Beta submits inside ITS window (re-anchored at Alpha's resolution).
        await handle.signal(draftPickSignal, await pickSignal(env, HH_B, [W3]));
        const result = await handle.result();

        expect(result.outcome).toBe("published");
        expect(spies.log.publish).toHaveLength(1); // exactly one publish call
        expect(spies.log.picks).toHaveLength(2);
        expect(spies.log.fallbacks).toEqual([]); // nobody slept

        // Fan-out: open + resolved per household, addressed to the ANCHORS.
        const phases = spies.log.notify.map((n) => n.phase);
        expect(phases).toEqual(["turn_open", "picked", "turn_open", "picked"]);
        expect(spies.log.notify[0].recipientUserIds).toEqual(["user-alpha"]);
        expect(spies.log.notify[2].recipientUserIds).toEqual(["user-beta"]);
      });
    },
    120_000,
  );

  it(
    "FORCED replay: every task re-executes from history — counts converge (no double persist/publish)",
    async () => {
      // booking.test.ts's restart-mid-run equivalent: disable the workflow
      // cache so every task replays the workflow function from full history.
      const spies = makeSpies();
      await withEnv(
        spies.activities,
        async (env) => {
          const { handle } = await startDraftWorkflow(env, `annual-draft-${randomUUID()}`);
          await handle.signal(draftPickSignal, await pickSignal(env, HH_A, [W1]));
          await handle.signal(draftPickSignal, await pickSignal(env, HH_B, [W3]));
          const result = await handle.result();

          expect(result.outcome).toBe("published");
          expect(spies.log.open).toHaveLength(1);
          expect(spies.log.picks).toHaveLength(2);
          expect(spies.log.publish).toHaveLength(1);
        },
        { maxCachedWorkflows: 0, nonStickyToStickyPollRatio: 100 },
      );
    },
    180_000,
  );
});

// ---------------------------------------------------------------------------
// (2) sleeping household — durable deadline + fallback sees earlier claims
// ---------------------------------------------------------------------------

describe("durable session deadlines — the sleeping household falls back", () => {
  it(
    "an unanswered session expires at its deadline; its fallback excludes the earlier claim (TIME-SKIPPING proof)",
    async () => {
      const spies = makeSpies();
      await withEnv(spies.activities, async (env) => {
        const { handle } = await startDraftWorkflow(env, `annual-draft-${randomUUID()}`);

        // Alpha claims W3 — which is ALSO one of Beta's fallback candidates.
        await handle.signal(draftPickSignal, await pickSignal(env, HH_A, [W3]));
        await waitForStatus(handle, (v) => v.currentTurn === HH_B);
        expect(spies.log.fallbacks).toEqual([]); // nothing expired yet

        // Beta sleeps past its durable window (anchored at Alpha's `at`).
        // Auto time-skip through handle.result() crosses the deadline timer.
        const result = await handle.result();

        expect(result.outcome).toBe("published");
        expect(spies.log.fallbacks).toHaveLength(1);
        expect(spies.log.fallbacks[0].fallbacks).toEqual([
          { householdId: HH_B, weekStarts: [W4] }, // W3 excluded: claimed above
        ]);
        expect(spies.log.publish).toHaveLength(1);

        // The expired session notified its anchor with the fallback copy.
        const expired = spies.log.notify.find((n) => n.phase === "expired");
        expect(expired?.recipientUserIds).toEqual(["user-beta"]);
        expect(expired?.weekStarts).toEqual([W4]);
      });
    },
    120_000,
  );

  it(
    "a late signal AFTER the expiry is an idempotent no-op (machine contract at the workflow level)",
    async () => {
      const spies = makeSpies();
      await withEnv(spies.activities, async (env) => {
        const { handle } = await startDraftWorkflow(env, `annual-draft-${randomUUID()}`);

        // Alpha expires first (sleep past the window BEFORE any signal).
        await env.sleep(`${Math.ceil((SESSION_WINDOW_MS + HOUR) / DAY)} days`);
        // Then Alpha submits late: already_resolved — recorded + answered,
        // the turn does NOT advance, no receipt is written.
        await handle.signal(
          draftPickSignal,
          await pickSignal(env, HH_A, [W1]),
        );
        const result = await handle.result(); // auto-skip finishes Beta too

        expect(result.outcome).toBe("published");
        // Beta fell back automatically; Alpha's late pick changed NOTHING.
        expect(spies.log.picks).toEqual([]);
        expect(spies.log.fallbacks).toHaveLength(2); // both sessions expired
        const alphaRejection = spies.log.notify.find(
          (n) => n.phase === "rejected" && n.householdId === HH_A,
        );
        expect(alphaRejection?.rejection).toBe("already_resolved");
      });
    },
    180_000,
  );
});

// ---------------------------------------------------------------------------
// (3) out-of-turn rejection — recorded + answered, turn does NOT advance
// ---------------------------------------------------------------------------

describe("machine rejections — recorded, answered, never advancing", () => {
  it(
    "an out-of-turn pick is rejected without advancing; the valid pick still works",
    async () => {
      const spies = makeSpies();
      await withEnv(spies.activities, async (env) => {
        const { handle } = await startDraftWorkflow(env, `annual-draft-${randomUUID()}`);
        await waitForStatus(handle, (v) => v.draftId === "draft-spy-1");

        // Beta submits while Alpha holds the turn.
        await handle.signal(
          draftPickSignal,
          await pickSignal(env, HH_B, [W1], "beta-member"),
        );
        const view = await waitForStatus(handle, (v) => v.rejections.length === 1);
        expect(view.rejections[0]).toMatchObject({
          householdId: HH_B,
          rejection: "not_your_turn",
          actorUserId: "beta-member",
        });
        expect(view.currentTurn).toBe(HH_A); // did NOT advance
        expect(view.sessions.find((s) => s.householdId === HH_B)?.status).toBe("pending");
        expect(spies.log.picks).toEqual([]); // nothing persisted
        // Answered: the submitter got the rejection notification.
        const answer = spies.log.notify.find((n) => n.phase === "rejected");
        expect(answer?.recipientUserIds).toEqual(["beta-member"]);

        // A content rejection behaves the same: Alpha submits a Wednesday.
        await handle.signal(
          draftPickSignal,
          await pickSignal(env, HH_A, [NOT_A_TUESDAY], "alpha-member"),
        );
        const view2 = await waitForStatus(handle, (v) => v.rejections.length === 2);
        expect(view2.rejections[1]).toMatchObject({
          householdId: HH_A,
          rejection: "invalid_week",
        });
        expect(view2.currentTurn).toBe(HH_A); // still Alpha's turn
        expect(spies.log.picks).toEqual([]);

        // The valid pick advances normally.
        await handle.signal(
          draftPickSignal,
          await pickSignal(env, HH_A, [W1, W2], "alpha-member"),
        );
        await waitForStatus(handle, (v) => v.currentTurn === HH_B);
        expect(spies.log.picks).toHaveLength(1);
      });
    },
    120_000,
  );
});

// ---------------------------------------------------------------------------
// (4) concurrent trigger — deterministic workflowId collision → one run
// ---------------------------------------------------------------------------

describe("idempotent trigger — the deterministic workflowId", () => {
  it(
    "a second trigger for the same tenant/season hits the EXISTING run, not a parallel one",
    async () => {
      // Hold the first run INSIDE its first fan-out so the probe observes it
      // genuinely RUNNING: a time-skipped env would otherwise sail an
      // unsignaled draft straight through two expiries to completion before
      // the duplicate start lands (which would test the wrong policy).
      let releaseGate!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      let held = false;
      const spies = makeSpies({
        gate: async () => {
          if (!held) {
            held = true;
            await gate;
          }
        },
      });
      await withEnv(spies.activities, async (env) => {
        // The production shape: annual-draft-<tenantId>-<seasonYear>.
        const tenantId = "tenant-collision-probe";
        const workflowId = `annual-draft-${tenantId}-${SEASON}`;

        const first = await env.client.workflow.start("AnnualDraftWorkflow", {
          workflowId,
          taskQueue: TASK_QUEUE,
          args: [{ tenantId, seasonYear: SEASON, startedBy: "admin-user" }],
        });
        // Wait until the run is held mid-flight (inside its first notify).
        for (let attempt = 0; !held && attempt < 120; attempt += 1) {
          await new Promise((r) => setTimeout(r, 50));
        }
        expect(held, "the first run must be alive when probed").toBe(true);
        expect(spies.log.open).toHaveLength(1);

        // The second trigger collides with the RUNNING run — the route answers
        // "already running" instead of minting a parallel draft.
        let secondError: unknown = null;
        try {
          await env.client.workflow.start("AnnualDraftWorkflow", {
            workflowId,
            taskQueue: TASK_QUEUE,
            args: [{ tenantId, seasonYear: SEASON, startedBy: "admin-user" }],
          });
        } catch (e) {
          secondError = e;
        }
        expect(secondError, "the duplicate start must be rejected").not.toBe(null);
        expect(
          secondError instanceof WorkflowExecutionAlreadyStartedError ||
            /already started/i.test(String((secondError as Error)?.message ?? "")),
        ).toBe(true);

        // Release + finish the FIRST run; the opening activity ran exactly
        // ONCE across both triggers.
        releaseGate();
        await first.signal(draftPickSignal, await pickSignal(env, HH_A, [W1]));
        await first.signal(draftPickSignal, await pickSignal(env, HH_B, [W3]));
        const result = await first.result();
        expect(result.outcome).toBe("published");
        expect(spies.log.open).toHaveLength(1);
        expect(spies.log.publish).toHaveLength(1);
      });
    },
    120_000,
  );
});

// ---------------------------------------------------------------------------
// (5) publish failure — whole-run failure, visible reason, NO retry loop
// ---------------------------------------------------------------------------

describe("publish refusal — fails the run once, receipts stand", () => {
  it(
    "a third-party claim on a plan week fails the workflow WITHOUT an auto-retry loop",
    async () => {
      const spies = makeSpies({
        publishError: new AllocationConflictError([W3]),
      });
      await withEnv(spies.activities, async (env) => {
        const { handle } = await startDraftWorkflow(env, `annual-draft-${randomUUID()}`);

        await handle.signal(draftPickSignal, await pickSignal(env, HH_A, [W1]));
        await handle.signal(draftPickSignal, await pickSignal(env, HH_B, [W3]));
        const outcome = await handle
          .result()
          .then((r) => ({ failed: false, r }))
          .catch((e: unknown) => ({ failed: true, e }));

        expect(outcome.failed).toBe(true); // visible failure (standing decision 2)
        // The TYPED verdict surfaces raw (no re-wrap — see the workflow's
        // publish note): its own message is the auditable reason, riding the
        // WorkflowFailedError cause chain.
        expect(
          causeChainMessages((outcome as { e: unknown }).e).join(" | "),
        ).toMatch(/already allocated/i);
        // Exactly ONE publish attempt: the typed conflict is non-retryable.
        expect(spies.log.publish).toHaveLength(1);
        // The receipts persisted BEFORE the refusal stand untouched.
        expect(spies.log.picks).toHaveLength(2);
      });
    },
    120_000,
  );
});

// ---------------------------------------------------------------------------
// Real pipeline: REAL activities → scratch Postgres (booking.test.ts pattern)
// ---------------------------------------------------------------------------

describe("real pipeline against scratch Postgres (M5b-1 service seam)", () => {
  const SCRATCH_DB = "weekroost_m5b2_test";

  // Fictional fixtures, fixed ids like the sibling suites (PLAN §11).
  const tenantA = "0a0a0a0a-0000-4000-8000-00000000000a";
  const userA = "1a1a1a1a-0000-4000-8000-00000000000a"; // admin, anchors lineA
  const userB = "1b1b1b1b-0000-4000-8000-00000000000b"; // member, anchors lineB
  const userC = "1c1c1c1c-0000-4000-8000-00000000000c"; // plain member, no line
  let cabinA = "";
  let lineA = "";
  let lineB = "";

  // Second tenant for the third-party-claim scenario: the FIRST scenario
  // PUBLISHES 2028 rows for tenantA, which would otherwise ride into a 2029
  // draft's roster load as extra fallback candidates and blur its candidate
  // math. Isolation keeps each scenario exact. The anchor-less households
  // double as the documented anchor-only lineage limitation's honest
  // no-fan-out path (their turns notify nobody — deliveries stay zero).
  const tenantB = "0b0b0b0b-0000-4000-8000-00000000000b";
  let cabinB = "";
  let hhC = "";
  let hhD = "";

  /** householdId -> its prior-season reservation weeks, keyed by season year
   *  (the roster-load's candidate source for the FOLLOWING season). */
  const PRIOR: Record<string, Record<number, string>> = {};

  let scratch: Scratch | undefined;
  let seedConn: Sql | undefined;
  let scope: TenantScope | undefined;

  /** Map a prior-season week onto the target season (the activity's rule,
   *  recomputed here with the same pure helpers for assertions). */
  function mapToSeason(week: string, seasonYear: number): string {
    const weeks = seasonWeekStarts(seasonYear);
    const isoWeek = isoWeekOfWeekStart(week);
    return weeks[isoWeek - 1];
  }

  async function draftRow(tenantId: string, seasonYear: number) {
    const rows = await scope!.withTenant(tenantId, (tx) =>
      drizzleScoped(tx)
        .select({ id: annualDrafts.id, status: annualDrafts.status })
        .from(annualDrafts)
        .where(eq(annualDrafts.seasonYear, seasonYear)),
    );
    return rows[0] ?? null;
  }

  async function pickReceipts(tenantId: string, draftId: string) {
    return scope!.withTenant(tenantId, (tx) =>
      drizzleScoped(tx)
        .select({
          householdId: annualDraftPicks.householdId,
          weekStart: annualDraftPicks.weekStart,
          source: annualDraftPicks.source,
        })
        .from(annualDraftPicks)
        .where(eq(annualDraftPicks.draftId, draftId)),
    );
  }

  async function reservationsOn(
    tenantId: string,
    cabinId: string,
    weekStart: string,
  ) {
    return scope!.withTenant(tenantId, (tx) =>
      tx`select household_id from week_reservations
          where cabin_id = ${cabinId} and week_start = ${weekStart}`,
    );
  }

  beforeAll(async () => {
    await new Promise((r) => setTimeout(r, 3_000)); // bootstrap settle (pattern)
    scratch = await recreateScratch(SCRATCH_DB);

    seedConn = postgres(scratch.ownerUrl, { max: 1 });
    await seedConn!`
      insert into "user" (id, name, email, email_verified) values
        (${userA}, 'ana@example.com', 'ana@example.com', true),
        (${userB}, 'beau@example.com', 'beau@example.com', true),
        (${userC}, 'cy@example.com', 'cy@example.com', true)`;
    await seedConn!`
      insert into tenants (id, name, timezone) values (${tenantA}, 'Rivera Family', 'America/Mazatlan')`;
    const cabins: { id: string }[] = await seedConn!`
      insert into cabins (tenant_id, name) values (${tenantA}, 'Pinecrest Cabin') returning id`;
    cabinA = cabins[0].id;
    const lines: { id: string }[] = await seedConn!`
      insert into households (tenant_id, name, anchor_user_id) values
        (${tenantA}, 'Rivera — Elena line', ${userA}),
        (${tenantA}, 'Okafor — Tunde line', ${userB})
      returning id`;
    lineA = lines[0].id;
    lineB = lines[1].id;
    await seedConn!`
      insert into memberships (tenant_id, user_id, role) values
        (${tenantA}, ${userA}, 'admin'),
        (${tenantA}, ${userB}, 'member'),
        (${tenantA}, ${userC}, 'member')`;

    // Prior-season allocation rows = the fallback candidate pool. Season 2028
    // drafts read 2027 rows; season 2029 drafts read 2028 rows. Within EACH
    // tenant the two pools are disjoint (distinct ISO weeks), so a scenario's
    // publish cannot perturb its own later roster load.
    await seedConn!`
      insert into week_reservations (tenant_id, cabin_id, household_id, consent_mode, week_start) values
        (${tenantA}, ${cabinA}, ${lineA}, 'auto', '2027-01-05'),
        (${tenantA}, ${cabinA}, ${lineB}, 'auto', '2027-01-12'),
        (${tenantA}, ${cabinA}, ${lineA}, 'auto', '2028-03-07'),
        (${tenantA}, ${cabinA}, ${lineB}, 'auto', '2028-03-14')`;
    PRIOR[lineA] = { 2027: "2027-01-05", 2028: "2028-03-07" };
    PRIOR[lineB] = { 2027: "2027-01-12", 2028: "2028-03-14" };

    // Tenant B: isolated fixtures for the third-party-claim scenario (see the
    // fixture note above). Anchor-less households on purpose — the fan-out
    // honestly skips them. Weeks are +14-day offsets of known-Tuesday rows.
    await seedConn!`
      insert into tenants (id, name, timezone) values (${tenantB}, 'Marsh Family', 'America/Mazatlan')`;
    const cabinsB: { id: string }[] = await seedConn!`
      insert into cabins (tenant_id, name) values (${tenantB}, 'Saltmarsh Cabin') returning id`;
    cabinB = cabinsB[0].id;
    const bLines: { id: string }[] = await seedConn!`
      insert into households (tenant_id, name) values
        (${tenantB}, 'Cassini line'),
        (${tenantB}, 'Lagrange line')
      returning id`;
    hhC = bLines[0].id;
    hhD = bLines[1].id;
    await seedConn!`
      insert into week_reservations (tenant_id, cabin_id, household_id, consent_mode, week_start) values
        (${tenantB}, ${cabinB}, ${hhC}, 'auto', '2027-01-19'),
        (${tenantB}, ${cabinB}, ${hhD}, 'auto', '2027-01-26'),
        (${tenantB}, ${cabinB}, ${hhC}, 'auto', '2028-03-21'),
        (${tenantB}, ${cabinB}, ${hhD}, 'auto', '2028-03-28')`;
    PRIOR[hhC] = { 2027: "2027-01-19", 2028: "2028-03-21" };
    PRIOR[hhD] = { 2027: "2027-01-26", 2028: "2028-03-28" };

    // Redirect the DEFAULT tenant scope the real activities use BEFORE any
    // loadEnv() caching happens in this worker (booking.test.ts pattern).
    process.env.DATABASE_URL = scratch.ownerUrl;
    process.env.DATABASE_APP_URL = scratch.appUrl;
    process.env.BETTER_AUTH_SECRET ??= "m5b2-test-only-secret-0123456789abcdef";
    scope = createTenantScope(scratch.appUrl);
  }, 120_000);

  afterAll(async () => {
    await scope?.end();
    await seedConn?.end();
    if (scratch) await dropScratch(scratch);
  }, 60_000);

  it(
    "a full draft publishes through the REAL seam: allocations land, the row flips closed, receipts close",
    async () => {
      const season = 2028;
      // Rotation-aware: WHO goes first comes from the machine's own rule over
      // the SEEDED ids — household uuids are generated at insert time, so
      // their sort order is not knowable up front. The oracle here is the
      // same pure function the workflow drives; assertions key off real ids.
      const order = priorityOrder([lineA, lineB], season);
      const picker = order[0];
      const sleeper = order[1];
      // Far from ANY mapped candidate (those live in early/mid ISO weeks).
      const alphaPick = seasonWeekStarts(season)[20];
      const expectedFallback = mapToSeason(PRIOR[sleeper][season - 1], season);

      const result = await withEnv(realAnnualDraftActivities, async (env) => {
        const handle = await env.client.workflow.start("AnnualDraftWorkflow", {
          workflowId: `annual-draft-${tenantA}-${season}`,
          taskQueue: TASK_QUEUE,
          args: [{ tenantId: tenantA, seasonYear: season, startedBy: userA }],
        });

        // The current turn picks; the other household sleeps past its durable
        // window and falls back to its mapped unclaimed week.
        await handle.signal(
          draftPickSignal,
          { householdId: picker, weekStarts: [alphaPick], at: new Date(await env.currentTimeMs()).toISOString(), actorUserId: userA },
        );
        return handle.result(); // auto time-skip lapses the sleeper's window
      });

      expect(result.outcome).toBe("published");
      expect(result.allocatedWeekCount).toBe(2);

      // Durable truth: the draft row flipped closed; receipts stand; the plan
      // landed as week_reservations rows on the drafted season.
      const row = await draftRow(tenantA, season);
      expect(row?.status).toBe("closed");
      const receipts = await pickReceipts(tenantA, row!.id);
      expect(receipts).toHaveLength(2);
      expect(receipts.every((r) => r.weekStart.startsWith("2028"))).toBe(true);
      const pickerRow = receipts.find((r) => r.householdId === picker);
      const sleeperRow = receipts.find((r) => r.householdId === sleeper);
      expect(pickerRow).toMatchObject({ weekStart: alphaPick, source: "picked" });
      expect(sleeperRow).toMatchObject({ weekStart: expectedFallback, source: "fallback" });
      expect((await reservationsOn(tenantA, cabinA, alphaPick)).length).toBe(1);
      expect((await reservationsOn(tenantA, cabinA, expectedFallback)).length).toBe(1);
    },
    180_000,
  );

  it(
    "a third party claiming a plan week fails the WHOLE run — receipts stay `collecting`, nothing partial lands",
    async () => {
      const season = 2029;
      // Isolated tenant B (fixture note above): scenario 1's published 2028
      // rows never ride into THIS draft's candidate pool, so the sleeper's
      // fallback set is exactly its own mapped week — and the pre-claim below
      // lands squarely on it. Rotation-aware via the machine's own rule.
      const order = priorityOrder([hhC, hhD], season);
      const picker = order[0];
      const sleeper = order[1];
      const expectedFallback = mapToSeason(PRIOR[sleeper][season - 1], season);
      const alphaPick = seasonWeekStarts(season)[20]; // far from any candidate

      // The third-party claim: a reservation row on the sleeper's eventual
      // fallback week, placed BEFORE the publish (the re-check's conflict set).
      // Its household attribution is irrelevant to the guard — during
      // `collecting` ANY standing row on a plan week is by definition not
      // this draft's.
      await allocateWeeks({
        tenantId: tenantB,
        cabinId: cabinB,
        householdId: hhC, // attribution irrelevant; same tenant either way
        weekStarts: [expectedFallback],
        scope,
      });

      const outcome = await withEnv(realAnnualDraftActivities, async (env) => {
        const handle = await env.client.workflow.start("AnnualDraftWorkflow", {
          workflowId: `annual-draft-${tenantB}-${season}`,
          taskQueue: TASK_QUEUE,
          args: [{ tenantId: tenantB, seasonYear: season, startedBy: userA }],
        });
        await handle.signal(
          draftPickSignal,
          { householdId: picker, weekStarts: [alphaPick], at: new Date(await env.currentTimeMs()).toISOString(), actorUserId: userA },
        );
        return handle
          .result()
          .then((r) => ({ failed: false, r }))
          .catch((e: unknown) => ({ failed: true, e }));
      });

      expect(outcome.failed).toBe(true); // visible failure, standing decision 2
      // The typed verdict surfaces raw (no re-wrap): its message rides the
      // WorkflowFailedError cause chain.
      expect(causeChainMessages((outcome as { e: unknown }).e).join(" | ")).toMatch(
        /already allocated/i,
      );

      // ALL-OR-NOTHING at the workflow level: the row STAYS collecting, the
      // receipts stand intact, and the failed publish left no partial rows.
      const row = await draftRow(tenantB, season);
      expect(row?.status).toBe("collecting");
      const receipts = await pickReceipts(tenantB, row!.id);
      expect(receipts).toHaveLength(2); // the pick + the fallback receipt
      expect((await reservationsOn(tenantB, cabinB, alphaPick)).length).toBe(0); // rolled back
      expect((await reservationsOn(tenantB, cabinB, expectedFallback)).length).toBe(1); // only the third party
    },
    180_000,
  );
});
/* ─── Web-glue contract mirrors ───────────────────────────────────────────── */

/** The web seam (src/lib/draft.ts) declares STRUCTURAL mirrors of the wire
 *  contract instead of importing this module (the shipped static scan counts an
 *  `import type` edge — rule C). This pin keeps the mirrors honest: the type-
 *  level gate below compiles ONLY while each mirror and its real counterpart
 *  are MUTUALLY assignable, so any drift on either side breaks typecheck here.
 *  The runtime assertion documents the gate for readers of the suite. */
describe("web glue mirrors (src/lib/draft.ts) stay faithful to the contract", () => {
  /** Compile-time gate: true only when A and B are mutually assignable. */
  type Mutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

  it("pin: signal payload, status view and result mirrors are mutually assignable", () => {
    const pins: {
      pick: Mutual<DraftPickSignalPayload, DraftPickSignal>;
      view: Mutual<DraftStatusViewLocal, DraftStatusView>;
      result: Mutual<DraftRunResultLocal, AnnualDraftWorkflowResult>;
    } = { pick: true, view: true, result: true };
    expect(pins).toEqual({ pick: true, view: true, result: true });
  });
});
