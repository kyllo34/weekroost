import {
  decisionLabel,
  type GridCell,
} from "../domain/grid";

/**
 * The cabin week grid (M2c) — presentation only.
 *
 * These are plain Server Components: no client state, no data fetching, no
 * next/* runtime APIs. They take fully-resolved, pre-formatted props (the
 * decision + label are computed upstream via `evaluate` + `buildGridCells`) and
 * render them. Keeping them pure and synchronous means the grid renders on the
 * server (Server Components are the app-router default) AND is unit-testable by
 * rendering to static markup on the existing Vitest node lane — no browser
 * required.
 */

/** One week's cell: the lineage (or "Open") plus the actor's decision badge. */
export function WeekGridCell({ cell }: { cell: GridCell }) {
  return (
    <li
      className="rounded-lg border border-black/10 p-3 dark:border-white/15"
      data-week-start={cell.weekStart}
      data-decision={cell.decision}
      data-allocated={cell.allocated}
    >
      <p className="font-mono text-xs text-zinc-500 dark:text-zinc-400">
        {cell.weekStart}
      </p>
      <p className="text-sm font-medium">
        {cell.allocated ? (cell.householdName ?? "Unassigned line") : "Open"}
      </p>
      {cell.allocated ? (
        <p className="text-xs text-zinc-500 dark:text-zinc-400">
          {cell.consentMode}
        </p>
      ) : null}
      <p className="mt-2 inline-block rounded-full bg-black/5 px-2 py-0.5 text-xs dark:bg-white/10">
        {decisionLabel(cell.decision)}
      </p>
    </li>
  );
}

export interface WeekGridProps {
  cells: readonly GridCell[];
  seasonYear: number;
  cabinName: string;
}

/** The full season grid for one cabin. */
export function WeekGrid({ cells, seasonYear, cabinName }: WeekGridProps) {
  return (
    <section data-testid="week-grid" data-season-year={seasonYear}>
      <h2 className="text-lg font-semibold">
        {cabinName} — {seasonYear} season
      </h2>
      <p className="text-sm text-zinc-500 dark:text-zinc-400">
        {cells.length} weeks (Tue → Mon). Decisions are for you.
      </p>
      {cells.length === 0 ? (
        <p className="mt-4 text-sm">No weeks materialized for this season yet.</p>
      ) : (
        <ul className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-3 md:grid-cols-4">
          {cells.map((cell) => (
            <WeekGridCell key={cell.weekStart} cell={cell} />
          ))}
        </ul>
      )
      }
    </section>
  );
}
