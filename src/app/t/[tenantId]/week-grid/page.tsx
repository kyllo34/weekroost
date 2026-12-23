/* eslint-disable @next/next/no-html-link-for-pages -- see the note in
   ../page.tsx: the fail-closed authz link stays a plain anchor. */
import { Suspense } from "react";
import { connection } from "next/server";
import { headers } from "next/headers";

import { AuthzError, authorizeTenant } from "@/lib/authz";
import { getCabin, getActorFacts, listSeasonWeeks } from "@/db/grid";
import { buildGridCells } from "@/domain/grid";
import { seasonForDate } from "@/domain/weeks";
import { WeekGrid } from "@/components/week-grid";
import { materializeSeasonForViewer } from "./actions";

/**
 * The cabin week grid route (M2c; M5c phase 2 makes the GET read-only).
 * Server-rendered Server Components, composed for Cache Components
 * (`cacheComponents: true`): the page renders a static shell and streams the
 * request-time part (session + DB reads) behind
 * `<Suspense>`, so the route still produces a static shell while the live grid
 * arrives at request time (see docs/app/getting-started/caching.md).
 *
 * Flow: resolve the actor via the authorizeTenant() chokepoint (RLS
 * membership), resolve the cabin, read the season and render each cell's state
 * from `evaluate(actor, week)`. The GET performs NO mutations — the season's
 * open-week gap-fill (`materializeSeason`) is a WRITE and lives in the
 * admin-gated server action in ./actions (M2c follow-up #3, closed by M5c);
 * admins get a "Materialize season" affordance on this page, members never see
 * it (display-layer redundancy — the action re-authorizes on every POST).
 *
 * Note (coverage, updated at M5c): the presentational components and the
 * data/domain layers are covered on the Vitest node lane, and this route's
 * render plus the materialization action are covered by the browser lane
 * (e2e/week-grid.spec.ts) — the M2c-era "no browser lane" note is obsolete
 * since M3a.
 */

function parseSeasonYear(value: string | string[] | undefined): number | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (raw === undefined) return null;
  const year = Number(raw);
  return Number.isInteger(year) && year >= 1 && year <= 9999 ? year : null;
}

async function WeekGridStream({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string }>;
  searchParams: Promise<{
    season?: string | string[];
    notice?: string | string[];
  }>;
}) {
  // This subtree needs the real request (session cookies, the current season),
  // so it is excluded from prerendering and runs at request time.
  await connection();

  const { tenantId } = await params;
  const sp = await searchParams;
  const seasonParam = sp.season;

  // Real `Headers` for the authorizeTenant() chokepoint (better-auth reads the
  // session cookie from it).
  const raw = await headers();
  const reqHeaders = new Headers();
  for (const [key, value] of raw.entries()) reqHeaders.append(key, value);

  let viewer;
  try {
    viewer = await authorizeTenant(reqHeaders, tenantId);
  } catch (error) {
    if (error instanceof AuthzError) {
      // Fail-closed message + the way back to sign-in (M6a-2).
      return (
        <p>
          {error.message}{" "}
          <a href="/" data-testid="authz-signin-link" className="underline hover:no-underline">
            Sign in
          </a>
        </p>
      );
    }
    throw error;
  }

  const cabin = await getCabin({ tenantId });
  if (!cabin) {
    return <p>This tenant has no cabin yet.</p>;
  }

  const seasonYear = parseSeasonYear(seasonParam) ?? seasonForDate(new Date());
  const notice = typeof sp.notice === "string" ? sp.notice : null;

  // READ-ONLY GET (M5c phase 2): the season gap-fill is an admin-gated server
  // action, never a side effect of this render path.
  const weeks = await listSeasonWeeks({
    tenantId,
    cabinId: cabin.id,
    seasonYear,
  });
  const facts = await getActorFacts({ tenantId, userId: viewer.userId });
  if (!facts) {
    return <p>Not a member of this tenant.</p>;
  }

  return (
    <>
      {notice !== null && (
        <p
          data-testid="grid-notice"
          className="mb-4 rounded-md border border-zinc-200 bg-zinc-50 p-3 text-sm text-zinc-700 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300"
        >
          {notice}
        </p>
      )}
      {viewer.role === "admin" && (
        <form
          action={materializeSeasonForViewer}
          data-testid="grid-materialize-form"
          className="mb-6"
        >
          <input type="hidden" name="tenantId" value={tenantId} />
          <input type="hidden" name="seasonYear" value={seasonYear} />
          <button
            type="submit"
            className="rounded-md bg-zinc-900 px-4 py-2 text-sm font-medium text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300"
          >
            Materialize season
          </button>
        </form>
      )}
      <WeekGrid
        cells={buildGridCells(facts, weeks)}
        seasonYear={seasonYear}
        cabinName={cabin.name}
      />
    </>
  );
}

export default function WeekGridPage({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string }>;
  searchParams: Promise<{
    season?: string | string[];
    notice?: string | string[];
  }>;
}) {
  return (
    <main className="mx-auto w-full max-w-4xl px-6 py-12">
      <h1 className="text-2xl font-semibold tracking-tight">Week grid</h1>
      <Suspense fallback={<p>Loading the week grid…</p>}>
        <WeekGridStream params={params} searchParams={searchParams} />
      </Suspense>
    </main>
  );
}
