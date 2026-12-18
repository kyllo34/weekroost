import type {
  ApprovalRequestRow,
  MyWeekRow,
  UpcomingBookingRow,
} from "../db/dashboard";
import { isoWeekOfWeekStart, isoYearOfWeekStart } from "../domain/weeks";
import { formatInstant } from "./inbox";

/**
 * The member dashboard panels (M5a Phase 2, PLAN §6/§8) — presentation only,
 * same contract as `inbox.tsx` / `dlq.tsx`: plain Server Components with
 * fully-resolved props, no client state and no next/* runtime APIs, so they
 * render on the server AND are unit-testable by static-markup rendering on
 * the Vitest node lane.
 *
 * The route (`src/app/t/[tenantId]`) authorizes via authorizeTenant(), reads
 * the three dashboard queries (src/db/dashboard.ts) and maps each row through
 * the `*ViewFrom` mappers below — the single narrowing point between the DB
 * service and the markup (same convention as dlq.tsx's dlqRowViewFrom).
 *
 * Contract notes:
 *  - READ-ONLY surfaces: every control here is a LINK (to the grid/inbox);
 *    nothing on the dashboard mutates, and the booking mutations stay on the
 *    M3c client contract elsewhere (the static scan in
 *    workflows/booking.test.ts fails the suite if a web surface ever reaches
 *    the commit path).
 *  - Every panel carries an honest EMPTY STATE: a member with no household
 *    link, no approvals or no upcoming stays sees sensible copy instead of a
 *    blank region (the browser spec proves it renders).
 */

/** Compact human label for a canonical week start ("Week 3 · season 2027"). */
export function weekLabel(weekStart: string): string {
  return `Week ${isoWeekOfWeekStart(weekStart)} · season ${isoYearOfWeekStart(weekStart)}`;
}

/** Holder text following the repo's truncated-id convention (dlq.tsx). */
function holderText(row: {
  holderUserId: string | null;
  heldByViewer: boolean;
}): string {
  if (row.heldByViewer) return "Yours";
  if (row.holderUserId === null) return "Unheld — first come";
  return `Held by ${row.holderUserId.slice(0, 8)}…`;
}

/* ─── Panel 1: MY WEEKS ────────────────────────────────────────────────────── */

export interface MyWeekView {
  weekStart: string;
  label: string;
  cabinName: string;
  holderText: string;
  heldByViewer: boolean;
  /** Stored lineage-level consent mode (policy vocabulary). */
  consentMode: string;
  upcoming: boolean;
}

export function myWeekViewFrom(row: MyWeekRow): MyWeekView {
  return {
    weekStart: row.weekStart,
    label: weekLabel(row.weekStart),
    cabinName: row.cabinName ?? "Cabin",
    holderText: holderText(row),
    heldByViewer: row.heldByViewer,
    consentMode: row.consentMode,
    upcoming: row.upcoming,
  };
}

export interface MyWeekItemProps {
  row: MyWeekView;
  tenantId: string;
}

/** One household week: label, cabin, holder chip and the past/upcoming flag. */
export function MyWeekItem({ row, tenantId }: MyWeekItemProps) {
  return (
    <li
      className="rounded-lg border border-black/10 p-3 dark:border-white/15"
      data-testid="my-week-item"
      data-week-start={row.weekStart}
      data-upcoming={row.upcoming ? "true" : "false"}
    >
      <div className="flex flex-wrap items-baseline gap-2">
        <p className="text-sm font-semibold">{row.label}</p>
        <p className="font-mono text-xs text-zinc-500 dark:text-zinc-400">
          {row.weekStart}
        </p>
        <p
          className={
            row.heldByViewer
              ? "rounded-full bg-blue-500/10 px-2 py-0.5 text-xs font-medium text-blue-700 dark:text-blue-300"
              : "rounded-full bg-black/5 px-2 py-0.5 text-xs dark:bg-white/10"
          }
        >
          {row.holderText}
        </p>
        {!row.upcoming ? (
          <p className="rounded-full bg-black/5 px-2 py-0.5 text-xs text-zinc-500 dark:bg-white/10 dark:text-zinc-400">
            Past
          </p>
        ) : null}
      </div>
      <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
        {row.cabinName} · {row.consentMode} consent
      </p>
      <a
        href={`/t/${tenantId}/week-grid`}
        className="mt-1 inline-block text-xs text-zinc-500 underline hover:text-zinc-700 dark:text-zinc-400 dark:hover:text-zinc-200"
      >
        View on the week grid
      </a>
    </li>
  );
}

export interface MyWeeksListProps {
  rows: readonly MyWeekView[];
  tenantId: string;
}

/** The household's weeks panel with its honest empty state. */
export function MyWeeksList({ rows, tenantId }: MyWeeksListProps) {
  return (
    <section className="mb-8" data-testid="my-weeks" data-count={rows.length}>
      <h2 className="mb-3 text-lg font-semibold tracking-tight">My weeks</h2>
      {rows.length === 0 ? (
        <p className="text-sm text-zinc-500 dark:text-zinc-400">
          No weeks are tied to your family line yet. Open weeks are
          first-come — see the{" "}
          <a
            href={`/t/${tenantId}/week-grid`}
            className="underline hover:text-zinc-700 dark:hover:text-zinc-200"
          >
            week grid
          </a>
          .
        </p>
      ) : (
        <ul className="grid gap-2">
          {rows.map((row) => (
            <MyWeekItem key={row.weekStart} row={row} tenantId={tenantId} />
          ))}
        </ul>
      )}
    </section>
  );
}

/* ─── Panel 2: AWAITING MY APPROVAL ────────────────────────────────────────── */

export interface ApprovalView {
  weekStart: string;
  label: string;
  cabinName: string;
  requestedAtLabel: string;
  /** Producer-stamped answer deadline when one exists; null otherwise. */
  dueAtLabel: string | null;
  eventCount: number;
}

export function approvalViewFrom(row: ApprovalRequestRow): ApprovalView {
  return {
    weekStart: row.weekStart,
    label: weekLabel(row.weekStart),
    cabinName: row.cabinName ?? "Cabin",
    requestedAtLabel: formatInstant(row.requestedAt),
    dueAtLabel: row.dueAt !== null ? formatInstant(row.dueAt) : null,
    eventCount: row.eventCount,
  };
}

export interface ApprovalItemProps {
  row: ApprovalView;
  tenantId: string;
}

/** One approval request. The answer flow lives behind the notification seam
 *  (the inbox); the panel links there rather than mutating anything itself. */
export function ApprovalItem({ row, tenantId }: ApprovalItemProps) {
  return (
    <li
      className="rounded-lg border border-black/10 p-3 dark:border-white/15"
      data-testid="approval-item"
      data-week-start={row.weekStart}
    >
      <div className="flex flex-wrap items-baseline gap-2">
        <p className="text-sm font-semibold">{row.label}</p>
        <p className="font-mono text-xs text-zinc-500 dark:text-zinc-400">
          {row.weekStart}
        </p>
        <p className="rounded-full bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-300">
          Needs your answer
        </p>
      </div>
      <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
        {row.cabinName} · asked {row.requestedAtLabel}
        {row.dueAtLabel !== null ? ` · answer by ${row.dueAtLabel}` : ""}
        {row.eventCount > 1 ? ` · ${row.eventCount} events` : ""}
      </p>
      <a
        href={`/t/${tenantId}/inbox`}
        className="mt-1 inline-block text-xs text-zinc-500 underline hover:text-zinc-700 dark:text-zinc-400 dark:hover:text-zinc-200"
      >
        Open the request in your inbox
      </a>
    </li>
  );
}

export interface ApprovalQueueListProps {
  rows: readonly ApprovalView[];
  tenantId: string;
}

/** The approval panel with its honest empty state. */
export function ApprovalQueueList({ rows, tenantId }: ApprovalQueueListProps) {
  return (
    <section className="mb-8" data-testid="approval-queue" data-count={rows.length}>
      <h2 className="mb-3 text-lg font-semibold tracking-tight">
        Awaiting my approval
      </h2>
      {rows.length === 0 ? (
        <p className="text-sm text-zinc-500 dark:text-zinc-400">
          Nothing needs your approval right now.
        </p>
      ) : (
        <ul className="grid gap-2">
          {rows.map((row) => (
            <ApprovalItem key={row.weekStart} row={row} tenantId={tenantId} />
          ))}
        </ul>
      )}
    </section>
  );
}

/* ─── Panel 3: UPCOMING ────────────────────────────────────────────────────── */

export interface UpcomingView {
  weekStart: string;
  label: string;
  cabinName: string;
  holderText: string;
  heldByViewer: boolean;
}

export function upcomingViewFrom(row: UpcomingBookingRow): UpcomingView {
  return {
    weekStart: row.weekStart,
    label: weekLabel(row.weekStart),
    cabinName: row.cabinName ?? "Cabin",
    holderText: holderText(row),
    heldByViewer: row.heldByViewer,
  };
}

export interface UpcomingItemProps {
  row: UpcomingView;
  tenantId: string;
}

/** One confirmed upcoming stay (tenant-wide visibility, holder shown). */
export function UpcomingItem({ row, tenantId }: UpcomingItemProps) {
  return (
    <li
      className="rounded-lg border border-black/10 p-3 dark:border-white/15"
      data-testid="upcoming-item"
      data-week-start={row.weekStart}
    >
      <div className="flex flex-wrap items-baseline gap-2">
        <p className="text-sm font-semibold">{row.label}</p>
        <p className="font-mono text-xs text-zinc-500 dark:text-zinc-400">
          {row.weekStart}
        </p>
        <p
          className={
            row.heldByViewer
              ? "rounded-full bg-blue-500/10 px-2 py-0.5 text-xs font-medium text-blue-700 dark:text-blue-300"
              : "rounded-full bg-black/5 px-2 py-0.5 text-xs dark:bg-white/10"
          }
        >
          {row.holderText}
        </p>
      </div>
      <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
        {row.cabinName}
      </p>
      <a
        href={`/t/${tenantId}/week-grid`}
        className="mt-1 inline-block text-xs text-zinc-500 underline hover:text-zinc-700 dark:text-zinc-400 dark:hover:text-zinc-200"
      >
        View on the week grid
      </a>
    </li>
  );
}

export interface UpcomingListProps {
  rows: readonly UpcomingView[];
  tenantId: string;
}

/** The upcoming panel with its honest empty state. */
export function UpcomingList({ rows, tenantId }: UpcomingListProps) {
  return (
    <section className="mb-8" data-testid="upcoming-bookings" data-count={rows.length}>
      <h2 className="mb-3 text-lg font-semibold tracking-tight">Upcoming</h2>
      {rows.length === 0 ? (
        <p className="text-sm text-zinc-500 dark:text-zinc-400">
          No confirmed stays are coming up yet.
        </p>
      ) : (
        <ul className="grid gap-2">
          {rows.map((row) => (
            <UpcomingItem key={row.weekStart} row={row} tenantId={tenantId} />
          ))}
        </ul>
      )}
    </section>
  );
}