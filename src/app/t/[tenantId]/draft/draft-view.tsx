/**
 * Presentational pieces of the annual-draft pages (M5b-2 Phase 2), SAME
 * contract as `src/components/inbox.tsx` / `dlq.tsx`: plain Server
 * Components with fully-resolved props, no client state and no next/*
 * runtime APIs — they render on the server AND are unit-testable by static-
 * markup rendering on the Vitest node lane (see draft-view.test.tsx).
 *
 * They live under the route folder on purpose: the milestone owns NEW files
 * under `src/app/t/[tenantId]/`, and these are the draft routes' view layer.
 *
 * Rule-B hygiene (the shipped static scan): this tree must never carry the
 * Temporal SDK token nor the booking commit name — all wire knowledge sits
 * in `src/lib/draft.ts`, outside the web surface.
 *
 * Import style: RELATIVE specifiers (not the `@/` alias the route files use)
 * because this file is imported by the Vitest node lane, which resolves only
 * real paths — same reason the shared components live outside `src/app`.
 */

import { isoWeekOfWeekStart } from "../../../../domain/weeks";
import type { DraftBoard, DraftBoardSession } from "../../../../lib/draft";

/** Render an ISO instant as a stable UTC display string (no locale drift). */
export function formatInstant(iso: string): string {
  return `${new Date(iso).toISOString().replace("T", " ").slice(0, 16)} UTC`;
}

/** A week checkbox label: its ISO week number plus the canonical Tuesday. */
export function weekLabel(weekStart: string): string {
  return `Week ${isoWeekOfWeekStart(weekStart)} - ${weekStart}`;
}

/** The action-result / refusal banner (redirect-carried notices). */
export function DraftNotice({ message }: { message: string }) {
  return (
    <p
      data-testid="draft-notice"
      className="mb-4 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200"
    >
      {message}
    </p>
  );
}

const STATUS_LABEL: Record<DraftBoardSession["status"], string> = {
  pending: "waiting its turn",
  submitted: "picked",
  expired: "window lapsed (fallback)",
};

/** One session row of the board, in the machine rotation order. */
function SessionRow({ session }: { session: DraftBoardSession }) {
  const weeks =
    session.weekStarts.length === 0
      ? "-"
      : session.weekStarts.map((w) => isoWeekOfWeekStart(w)).join(", ");
  return (
    <tr data-testid="draft-session-row" data-household={session.householdId}>
      <td className="px-3 py-2 text-sm">{session.householdName}</td>
      <td className="px-3 py-2 text-sm">
        <span data-status={session.status}>{STATUS_LABEL[session.status]}</span>
      </td>
      <td className="px-3 py-2 text-sm" data-week-count={session.weekStarts.length}>
        {session.weekStarts.length === 0 ? "-" : `${session.weekStarts.length} weeks`}
        {session.weekStarts.length > 0 && (
          <span className="text-zinc-500 dark:text-zinc-400"> (W{weeks})</span>
        )}
      </td>
      <td className="px-3 py-2 text-sm text-zinc-500 dark:text-zinc-400">
        {session.at === null ? "-" : formatInstant(session.at)}
      </td>
    </tr>
  );
}

/**
 * The draft board: season, source honesty (live workflow vs durable receipts),
 * the current turn deadline, every session in rotation order and the recent
 * rejections. The `live` flag drives the honest note — members always see
 * WHICH truth they are looking at.
 */
export function DraftBoardSection({ board }: { board: DraftBoard }) {
  return (
    <section data-testid="draft-board" className="mb-6">
      <h2 className="mb-2 text-lg font-semibold tracking-tight">
        Season {board.seasonYear}
        {board.published && (
          <span className="ml-2 rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-medium text-emerald-800 dark:bg-emerald-900 dark:text-emerald-200">
            published
          </span>
        )}
      </h2>

      {!board.live && (
        <p
          data-testid="draft-live-unavailable"
          className="mb-3 rounded-md border border-zinc-300 bg-zinc-50 px-3 py-2 text-sm text-zinc-600 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300"
        >
          Live draft state unavailable
          {board.unavailableReason !== null && <> ({board.unavailableReason})</>}{" "}
          - showing the durable receipts only; pick windows and signaling resume
          when the draft service is reachable.
        </p>
      )}

      {board.live && board.draftId === null && (
        <p data-testid="draft-opening" className="mb-3 text-sm text-zinc-600 dark:text-zinc-300">
          Draft run is opening - loading the roster and seeding this season rotation.
        </p>
      )}

      {board.live && board.draftId !== null && board.machineStatus === "collecting" && (
        <p data-testid="draft-deadline" className="mb-3 text-sm text-zinc-600 dark:text-zinc-300">
          {board.currentTurn === null
            ? "All sessions resolved - the plan is being published."
            : board.sessionDeadline === null
              ? `Current turn: ${board.currentTurn} (deadline unknown pre-boot).`
              : `Current turn: ${board.currentTurn} - window closes ${formatInstant(board.sessionDeadline)}.`}
        </p>
      )}

      {board.sessions.length === 0 ? (
        <p data-testid="draft-no-sessions" className="text-sm text-zinc-500 dark:text-zinc-400">
          No sessions recorded for this season yet.
        </p>
      ) : (
        <table className="mb-4 w-full border-collapse rounded-md border border-zinc-200 dark:border-zinc-800">
          <thead>
            <tr className="border-b border-zinc-200 text-left text-xs uppercase tracking-wide text-zinc-500 dark:border-zinc-800 dark:text-zinc-400">
              <th className="px-3 py-2">Household</th>
              <th className="px-3 py-2">Session</th>
              <th className="px-3 py-2">Held weeks</th>
              <th className="px-3 py-2">Resolved at</th>
            </tr>
          </thead>
          <tbody>
            {board.sessions.map((session) => (
              <SessionRow key={session.householdId} session={session} />
            ))}
          </tbody>
        </table>
      )}

      {board.rejections.length > 0 && (
        <div data-testid="draft-rejections">
          <h3 className="mb-1 text-sm font-semibold">Recent rejections</h3>
          <ul className="list-disc space-y-1 pl-5 text-sm text-zinc-600 dark:text-zinc-300">
            {board.rejections.map((rejection, index) => (
              <li key={`${rejection.householdId}-${rejection.at}-${index}`}>
                {rejection.householdName}: {rejection.rejection} at{" "}
                {formatInstant(rejection.at)}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

/**
 * The pick form: one checkbox per canonical Tuesday of the season, posted to
 * the member action. Rendered ONLY when the machine says the viewer household
 * holds the turn (the page gates it — this component just renders what it is
 * given); the action re-validates every week server-side, because a form is
 * never a trust boundary.
 */
export function DraftPickForm({
  tenantId,
  seasonYear,
  weeks,
  submitAction,
}: {
  tenantId: string;
  seasonYear: number;
  weeks: readonly string[];
  submitAction: (formData: FormData) => Promise<void> | void;
}) {
  return (
    <form
      action={submitAction}
      data-testid="draft-pick-form"
      className="rounded-md border border-zinc-200 p-4 dark:border-zinc-800"
    >
      <input type="hidden" name="tenantId" value={tenantId} />
      <input type="hidden" name="seasonYear" value={String(seasonYear)} />
      <h3 className="mb-2 text-base font-semibold">Your pick window is open</h3>
      <p className="mb-3 text-sm text-zinc-600 dark:text-zinc-300">
        Choose the weeks your household claims this season. Every submission is
        judged by the draft machine against its own clock - out-of-turn or
        already-claimed weeks come back as recorded rejections, never silent
        drops.
      </p>
      <ul className="mb-4 grid gap-1 sm:grid-cols-2">
        {weeks.map((week) => (
          <li key={week}>
            <label className="flex items-center gap-2 text-sm" htmlFor={`week-${week}`}>
              <input
                id={`week-${week}`}
                type="checkbox"
                name="weekStarts"
                value={week}
              />
              {weekLabel(week)}
            </label>
          </li>
        ))}
      </ul>
      <button
        type="submit"
        className="rounded-md bg-zinc-900 px-4 py-2 text-sm font-medium text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300"
      >
        Submit picks
      </button>
    </form>
  );
}