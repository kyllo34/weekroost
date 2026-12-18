import { Suspense } from "react";
import { connection } from "next/server";
import { headers } from "next/headers";

import { AuthzError, authorizeTenant } from "@/lib/authz";
import {
  getCabin,
  getActorFacts,
  listSeasonWeeks,
  materializeSeason,
} from "@/db/grid";
import { buildGridCells } from "@/domain/grid";
import { seasonForDate } from "@/domain/weeks";
import { WeekGrid } from "@/components/week-grid";

/**
 * The cabin week grid route (M2c). Server-rendered Server Components, composed
 * for Cache Components (`cacheComponents: true`): the page renders a static
 * shell and streams the request-time part (session + DB reads) behind
 * `<Suspense>`, so the route still produces a static shell while the live grid
 * arrives at request time (see docs/app/getting-started/caching.md).
 *
 * Flow: resolve the actor via the authorizeTenant() chokepoint (RLS membership),
 * resolve the cabin, materialize the season's open weeks (idempotent upsert —
 * this is the "week rows the grid needs" surface from PLAN §5; running it on a
 * grid load is safe because it never disturbs an existing row), then read the
 * season and render each cell's state from `evaluate(actor, week)`.
 *
 * Note (deviation, see report): this repo has no Playwright/browser lane, so the
 * presentational components and the data/domain layers are covered by tests on
 * the Vitest node lane; this async RSC (session + DB + Next runtime) is the one
 * surface that lane cannot reach.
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
  searchParams: Promise<{ season?: string | string[] }>;
}) {
  // This subtree needs the real request (session cookies, the current season),
  // so it is excluded from prerendering and runs at request time.
  await connection();

  const { tenantId } = await params;
  const seasonParam = (await searchParams).season;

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
      return <p>{error.message}</p>;
    }
    throw error;
  }

  const cabin = await getCabin({ tenantId });
  if (!cabin) {
    return <p>This tenant has no cabin yet.</p>;
  }

  const seasonYear = parseSeasonYear(seasonParam) ?? seasonForDate(new Date());

  await materializeSeason({ tenantId, cabinId: cabin.id, seasonYear });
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
    <WeekGrid
      cells={buildGridCells(facts, weeks)}
      seasonYear={seasonYear}
      cabinName={cabin.name}
    />
  );
}

export default function WeekGridPage({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string }>;
  searchParams: Promise<{ season?: string | string[] }>;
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
