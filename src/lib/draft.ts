/**
 * The web-side glue for the annual draft (M5b-2 Phase 2) — the ONLY module
 * in the Next.js app allowed to speak to the Temporal server.
 *
 * Placement is forced by the repo's shipped static-scan guard
 * (`src/workflows/booking.test.ts`): rule B bans SDK tokens anywhere under
 * `src/app/` AND in every module carrying the server-action directive (the
 * scan matches the directive in RAW text, so even this docblock never spells
 * it in quotes), and rule C bans any web-surface import closure from reaching
 * `src/(activities|workflows|temporal)/` — even through an `import type`
 * (the scan records it as an edge). So:
 *
 *  - the client seam lives OUTSIDE those surfaces (this module is neither);
 *  - the workflow/signal/query CONTRACT TYPES ARE DECLARED STRUCTURALLY
 *    HERE rather than imported from the workflow module. The mirrors share
 *    their leaf unions with the pure domain layer (imported type-only), so
 *    domain drift breaks `npm run typecheck` here immediately; the workflow
 *    suite pins the full mutual assignability of each mirror against the
 *    real exported contract.
 *
 * Honesty contract (the M5b-2 web rule): EVERY Temporal call here resolves
 * to `{ok: true, value}` or `{ok: false, reason}` — an unreachable server,
 * a timeout, or a missing run NEVER crashes a page render or leaks a raw
 * gRPC error to a member. Callers fall back to the durable DB projection
 * (`getDraftBoard`) and say so.
 *
 * Connection lifecycle: one lazily-created connection/client memoized for
 * the process lifetime; any failure drops the handle and pauses retries for
 * FAILURE_MEMO_MS (so a page render against an absent server costs one
 * bounded attempt, not a stall per request). Connections are expensive per
 * the SDK docs; requests are rare, so per-call reconnect churn is avoided.
 */

import { and, asc, desc, eq } from "drizzle-orm";

import {
  Client,
  Connection,
  WorkflowExecutionAlreadyStartedError,
} from "@temporalio/client";

import { drizzleScoped, withTenant, type TenantScope } from "../db/client";
import { annualDraftPicks, annualDrafts, households } from "../db/schema";
import type {
  DraftRejection,
  PickSource,
  SessionStatus,
} from "../domain/annualDraft";
import { priorityOrder } from "../domain/annualDraft";
import { seasonForDate } from "../domain/weeks";
import { loadEnv } from "./env";

/* ─── Structural mirrors of the workflow contract ─────────────────────────── */
/* Declared here (NOT imported from the workflow module — rule C). Leaf unions
   ride the domain layer; the workflow suite pins mutual assignability. */

/** Mirrors the workflow's pick signal payload (server-stamped upstream). */
export interface DraftPickSignalPayload {
  householdId: string;
  /** Canonical Tuesday starts claimed by this household. */
  weekStarts: readonly string[];
  /** ISO instant, stamped by the route that signals (whoever stamps the
   *  clock controls the verdicts — the booking signals' convention). */
  at: string;
  actorUserId: string;
}

/** One household's session as the status query projects it. */
export interface DraftSessionViewLocal {
  householdId: string;
  status: SessionStatus;
  weekStarts: readonly string[];
  source: PickSource | null;
  at: string | null;
}

/** A recorded machine rejection (answered to its submitter, never silent). */
export interface DraftRejectionFactLocal {
  householdId: string;
  rejection: DraftRejection;
  at: string;
  actorUserId: string;
}

/** Mirrors the workflow's `draftStatus` query view. Collection fields are
 *  MUTABLE arrays to stay mutually assignable with the workflow's own
 *  declarations (pinned by the workflow suite's mirror test). */
export interface DraftStatusViewLocal {
  seasonYear: number;
  draftId: string | null;
  status: "collecting" | "closed";
  priorityOrder: readonly string[];
  currentTurn: string | null;
  sessionDeadline: string | null;
  sessions: DraftSessionViewLocal[];
  rejections: DraftRejectionFactLocal[];
}

/** Mirrors the workflow RESULT shape (the published plan record). */
export interface DraftRunResultLocal {
  draftId: string;
  seasonYear: number;
  outcome: "published" | "already_published";
  plan: Array<{
    householdId: string;
    weekStarts: readonly string[];
    source: PickSource;
  }>;
  allocatedWeekCount: number;
}

/* ─── Wire names (the workflow module's exported definitions) ─────────────── */

const WORKFLOW_TYPE = "AnnualDraftWorkflow";
const DRAFT_PICK_SIGNAL_NAME = "draftPickSubmitted";
const DRAFT_STATUS_QUERY_NAME = "draftStatus";
/** Mirrors the worker-side default queue (src/temporal/config.ts — a worker
 *  module this web graph must never import; the env override stays honored). */
const TASK_QUEUE_DEFAULT = "booking";

/** Structural signature of the workflow ENTRY (a string-typed `start` loses
 *  argument typing otherwise — `Workflow`'s params degrade to `any[]`). */
type AnnualDraftWorkflowFn = (args: {
  tenantId: string;
  /** The season being drafted (positive integer; the schema CHECK agrees). */
  seasonYear: number;
  /** The admin user who triggered the draft (stored on the opening record). */
  startedBy: string;
}) => Promise<DraftRunResultLocal>;

/** Per-operation ceiling: a page render must never stall on a sick server. */
const CALL_TIMEOUT_MS = 2_500;
/** After a failure, pause fresh connect attempts this long (one bounded
 *  attempt per window keeps renders fast while the server is absent). */
const FAILURE_MEMO_MS = 10_000;

/** The deterministic workflow id (one run per tenant+season — the trigger's
 *  idempotence key; a second trigger collides on the existing id instead of
 *  minting a parallel draft). */
export function draftWorkflowId(tenantId: string, seasonYear: number): string {
  return `annual-draft-${tenantId}-${seasonYear}`;
}

/* ─── Connection plumbing ─────────────────────────────────────────────────── */

export type DraftCallResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: string };

let cached: { client: Client; connection: Connection } | null = null;
let failureMemoUntilMs = 0;

function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const firstLine = message.split("\n")[0]?.trim() || "unknown error";
  return firstLine.length > 160 ? `${firstLine.slice(0, 157)}...` : firstLine;
}

/** Race any promise against a hard ceiling (the loser's settlement is already
 *  subscribed by Promise.race, so a late rejection is never unhandled). */
async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`timed out after ${ms}ms`)),
          ms,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Run ONE Temporal operation behind the honesty contract: memoized client,
 *  bounded attempts, failures mapped to `{ok:false, reason}` and memoized
 *  briefly so renders against an absent server stay fast. */
async function callTemporal<T>(
  operate: (client: Client) => Promise<T>,
): Promise<DraftCallResult<T>> {
  if (Date.now() < failureMemoUntilMs) {
    return {
      ok: false,
      reason: "draft service recently unreachable — retry paused briefly",
    };
  }
  try {
    if (cached === null) {
      const env = loadEnv();
      const connection = await withTimeout(
        Connection.connect({ address: env.TEMPORAL_ADDRESS }),
        CALL_TIMEOUT_MS,
      );
      cached = {
        client: new Client({ connection, namespace: env.TEMPORAL_NAMESPACE }),
        connection,
      };
    }
    const value = await withTimeout(
      operate(cached.client),
      CALL_TIMEOUT_MS,
    );
    return { ok: true, value };
  } catch (error) {
    const stale = cached;
    cached = null;
    failureMemoUntilMs = Date.now() + FAILURE_MEMO_MS;
    if (stale !== null) void stale.connection.close().catch(() => {});
    return { ok: false, reason: describeError(error) };
  }
}

/* ─── The three wire operations ────────────────────────────────────────────── */

/** Start the draft run for one tenant+season. Idempotent BY DESIGN: the
 *  deterministic workflow id makes a second trigger land on the existing run
 *  (`alreadyRunning: true`) instead of minting a parallel draft. */
export async function startDraftRun(input: {
  tenantId: string;
  seasonYear: number;
  startedBy: string;
}): Promise<DraftCallResult<{ alreadyRunning: boolean }>> {
  return callTemporal(async (client) => {
    try {
      await client.workflow.start<AnnualDraftWorkflowFn>(WORKFLOW_TYPE, {
        taskQueue: process.env.TEMPORAL_TASK_QUEUE?.trim() || TASK_QUEUE_DEFAULT,
        workflowId: draftWorkflowId(input.tenantId, input.seasonYear),
        args: [
          {
            tenantId: input.tenantId,
            seasonYear: input.seasonYear,
            startedBy: input.startedBy,
          },
        ],
      });
      return { alreadyRunning: false };
    } catch (error) {
      if (error instanceof WorkflowExecutionAlreadyStartedError) {
        return { alreadyRunning: true };
      }
      throw error;
    }
  });
}

/** Query the live status view of the run (null-view pre-boot included — the
 *  view itself carries `draftId: null` until the opening activity lands). */
export async function queryDraftStatus(input: {
  tenantId: string;
  seasonYear: number;
}): Promise<DraftCallResult<DraftStatusViewLocal>> {
  return callTemporal(async (client) => {
    const handle = client.workflow.getHandle(
      draftWorkflowId(input.tenantId, input.seasonYear),
    );
    return (await handle.query(
      DRAFT_STATUS_QUERY_NAME,
    )) as DraftStatusViewLocal;
  });
}

/** Signal one household's pick submission (server-stamped upstream — routes
 *  own the `at`/actor facts; this module only ferries them). */
export async function signalDraftPick(input: {
  tenantId: string;
  seasonYear: number;
  signal: DraftPickSignalPayload;
}): Promise<DraftCallResult<void>> {
  return callTemporal(async (client) => {
    const handle = client.workflow.getHandle(
      draftWorkflowId(input.tenantId, input.seasonYear),
    );
    await handle.signal(DRAFT_PICK_SIGNAL_NAME, input.signal);
  });
}

/* ─── Season resolution ────────────────────────────────────────────────────── */

/** The season a freshly-opened draft should target: the one AFTER the season
 *  currently running (an annual draft plans the year ahead). Pages may
 *  override via `?season=`; this is only the default. */
export function defaultDraftSeason(now: Date): number {
  return seasonForDate(now) + 1;
}

/** Parse a `?season=` parameter: a positive integer year, else null (fail
 *  closed to the default rather than trusting arbitrary input). */
export function parseSeasonParam(raw: string | string[] | undefined): number | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined || !/^[1-9][0-9]{0,3}$/.test(value)) return null;
  return Number(value);
}

/* ─── The board: live view when reachable, durable receipts otherwise ─────── */

export interface DraftBoardHousehold {
  id: string;
  name: string;
  anchorUserId: string | null;
}

export interface DraftBoardSession {
  householdId: string;
  householdName: string;
  status: SessionStatus;
  weekStarts: readonly string[];
  source: PickSource | null;
  at: string | null;
}

export interface DraftBoardRejection {
  householdId: string;
  householdName: string;
  rejection: DraftRejection;
  at: string;
  actorUserId: string;
}

/** The page-facing board: household display data always comes from the DB;
 *  the SESSION state comes from the live workflow query when reachable and
 *  from the durable pick receipts otherwise (`live: false` says so honestly). */
export interface DraftBoard {
  seasonYear: number;
  draftId: string | null;
  /** The DB row's lifecycle fact (NULL when no draft row exists yet). */
  rowStatus: "collecting" | "closed" | null;
  /** True once published (the DB row's `closed` — post-publish fact). */
  published: boolean;
  /** The machine's closedness from the chosen source. */
  machineStatus: "collecting" | "closed";
  live: boolean;
  /** Why the live source was unavailable (null when live). */
  unavailableReason: string | null;
  currentTurn: string | null;
  sessionDeadline: string | null;
  households: readonly DraftBoardHousehold[];
  /** IN PRIORITY ORDER (the machine's rotation — never re-derived here). */
  sessions: readonly DraftBoardSession[];
  rejections: readonly DraftBoardRejection[];
}

interface ScopeInput {
  // Same seam shape as the DB services (they accept `Pick<TenantScope,
  // "withTenant">` overrides; the full scope also carries `end()`).
  scope?: Pick<TenantScope, "withTenant">;
}

/** Normalize a drizzle date/timestamp value to its canonical string form. */
function toDateStr(value: Date | string): string {
  return typeof value === "string" ? value.slice(0, 10) : value.toISOString().slice(0, 10);
}
function toInstant(value: Date | string): string {
  return typeof value === "string" ? value : value.toISOString();
}

/** Every draft row of the tenant, newest season first (the admin listing +
 *  the member page's default-season resolution read this). */
export async function listDraftSeasonRows(
  input: ScopeInput & { tenantId: string },
): Promise<
  Array<{
    draftId: string;
    seasonYear: number;
    status: "collecting" | "closed";
    closedAt: string | null;
    createdAt: string;
  }>
> {
  const scope = input.scope ?? { withTenant };
  return scope.withTenant(input.tenantId, async (tx) => {
    const db = drizzleScoped(tx);
    const rows = await db
      .select({
        draftId: annualDrafts.id,
        seasonYear: annualDrafts.seasonYear,
        status: annualDrafts.status,
        closedAt: annualDrafts.closedAt,
        createdAt: annualDrafts.createdAt,
      })
      .from(annualDrafts)
      .where(eq(annualDrafts.tenantId, input.tenantId))
      .orderBy(desc(annualDrafts.seasonYear));
    return rows.map((row) => ({
      draftId: row.draftId,
      seasonYear: row.seasonYear,
      // The column is text; the schema CHECK restricts it to two values.
      status: row.status === "closed" ? "closed" : "collecting",
      closedAt: row.closedAt === null ? null : toInstant(row.closedAt),
      createdAt: toInstant(row.createdAt),
    }));
  });
}

/** Build the page board for one tenant (+ optionally one explicit season).
 *  Never throws on Temporal absence — the fallback path IS the product rule:
 *  durable receipts always render, and `live: false` tells the member the
 *  timing/signaling side is unavailable right now. */
export async function getDraftBoard(
  input: ScopeInput & { tenantId: string; seasonYear?: number },
): Promise<DraftBoard> {
  const scope = input.scope ?? { withTenant };

  // 1. Resolve the target season (explicit param > newest row > default).
  const seasonRows = await listDraftSeasonRows({ scope, tenantId: input.tenantId });
  const seasonYear =
    input.seasonYear ?? seasonRows[0]?.seasonYear ?? defaultDraftSeason(new Date());
  const row = seasonRows.find((r) => r.seasonYear === seasonYear) ?? null;

  // 2. Try the LIVE view (outside any DB transaction — network calls never
  //    hold a scope open).
  const live = await queryDraftStatus({ tenantId: input.tenantId, seasonYear });

  // 3. Assemble with the durable data.
  return scope.withTenant(input.tenantId, async (tx) => {
    const db = drizzleScoped(tx);

    const householdRows = await db
      .select({
        id: households.id,
        name: households.name,
        anchorUserId: households.anchorUserId,
      })
      .from(households)
      .where(eq(households.tenantId, input.tenantId))
      .orderBy(asc(households.id));
    const nameOf = new Map(householdRows.map((h) => [h.id, h.name]));
    const displayName = (id: string): string => nameOf.get(id) ?? id;

    let pickRows: Array<{
      householdId: string;
      weekStart: string;
      source: PickSource;
      submittedAt: string;
    }> = [];
    if (row !== null) {
      const receipts = await db
        .select({
          householdId: annualDraftPicks.householdId,
          weekStart: annualDraftPicks.weekStart,
          source: annualDraftPicks.source,
          submittedAt: annualDraftPicks.submittedAt,
        })
        .from(annualDraftPicks)
        .where(
          and(
            eq(annualDraftPicks.tenantId, input.tenantId),
            // Pin the DRAFT, not just the tenant: a tenant with several
            // seasons' drafts must never see another draft's receipts here.
            eq(annualDraftPicks.draftId, row.draftId),
          ),
        )
        .orderBy(asc(annualDraftPicks.weekStart));
      pickRows = receipts.map((r) => ({
        householdId: r.householdId,
        weekStart: toDateStr(r.weekStart),
        // The column is text; the schema CHECK restricts it to two values.
        source: r.source === "fallback" ? "fallback" : "picked",
        submittedAt: toInstant(r.submittedAt),
      }));
    }

    // The machine's rotation — the PURE domain order, never re-derived.
    const order = priorityOrder(
      householdRows.map((h) => h.id),
      seasonYear,
    );

    const householdsView: DraftBoardHousehold[] = householdRows.map((h) => ({
      id: h.id,
      name: h.name,
      anchorUserId: h.anchorUserId,
    }));

    if (live.ok && live.value.draftId !== null) {
      // LIVE: the workflow's own view is the truth for session state.
      const view = live.value;
      const sessions: DraftBoardSession[] = view.sessions.map((s) => ({
        householdId: s.householdId,
        householdName: displayName(s.householdId),
        status: s.status,
        weekStarts: [...s.weekStarts],
        source: s.source,
        at: s.at,
      }));
      const rejections: DraftBoardRejection[] = view.rejections.map((r) => ({
        householdId: r.householdId,
        householdName: displayName(r.householdId),
        rejection: r.rejection,
        at: r.at,
        actorUserId: r.actorUserId,
      }));
      return {
        seasonYear,
        draftId: view.draftId,
        rowStatus: row?.status ?? null,
        published: row?.status === "closed",
        machineStatus: view.status,
        live: true,
        unavailableReason: null,
        currentTurn: view.currentTurn,
        sessionDeadline: view.sessionDeadline,
        households: householdsView,
        sessions,
        rejections,
      };
    }

    // FALLBACK: durable receipts, projected through the same rotation. A
    // receipt's source maps to the machine's session status (picked → the
    // household submitted in turn; fallback → its window expired).
    const receiptsByHousehold = new Map<string, typeof pickRows>();
    for (const receipt of pickRows) {
      const list = receiptsByHousehold.get(receipt.householdId) ?? [];
      list.push(receipt);
      receiptsByHousehold.set(receipt.householdId, list);
    }
    // No draft row ⇒ NO sessions to project: a season that was never opened
    // renders as an empty board, not a rotation of phantom pending turns (the
    // browser lane caught exactly that lie — honesty at the source).
    const sessions: DraftBoardSession[] =
      row === null
        ? []
        : order.map((householdId) => {
            const receipts = receiptsByHousehold.get(householdId) ?? [];
            if (receipts.length === 0) {
              return {
                householdId,
                householdName: displayName(householdId),
                status: "pending",
                weekStarts: [],
                source: null,
                at: null,
              };
            }
            const last = receipts[receipts.length - 1];
            return {
              householdId,
              householdName: displayName(householdId),
              status: last.source === "picked" ? "submitted" : "expired",
              weekStarts: receipts.map((r) => r.weekStart).sort(),
              source: last.source,
              at: last.submittedAt,
            };
          });
    const pending = sessions.find((s) => s.status === "pending");
    return {
      seasonYear,
      draftId: row?.draftId ?? null,
      rowStatus: row?.status ?? null,
      published: row?.status === "closed",
      machineStatus: pending === undefined ? "closed" : "collecting",
      live: false,
      unavailableReason: live.ok ? null : live.reason,
      currentTurn: pending?.householdId ?? null,
      // The workflow owns per-session timing; the DB row only records the
      // OPENING deadline — honest null here rather than a misleading guess.
      sessionDeadline: null,
      households: householdsView,
      sessions,
      rejections: [], // rejections live in workflow history, not the DB
    };
  });
}