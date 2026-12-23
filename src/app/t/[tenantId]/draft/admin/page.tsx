/* eslint-disable @next/next/no-html-link-for-pages -- see the note in
   ../../page.tsx: the fail-closed authz link stays a plain anchor. */
import { Suspense } from "react";
import { connection } from "next/server";
import { headers } from "next/headers";
import type { Metadata } from "next";

import { TenantNav } from "@/components/tenant-nav";
import { AuthzError, authorizeAdmin } from "@/lib/authz";
import { defaultDraftSeason, listDraftSeasonRows } from "@/lib/draft";
import { DraftNotice, formatInstant } from "../draft-view";
import { startDraftForSeason } from "./actions";

/**
 * The draft trigger surface (M5b-2 Phase 2): open ONE tenant+season draft run
 * and see every season row this tenant has ever opened. Gated with
 * authorizeAdmin() at BOTH seams — this render path AND the action itself (a
 * server action is a reachable endpoint; rendering-time gating is not a
 * boundary). Members who type this URL get the fail-closed 403 message, same
 * contract as the DLQ route.
 *
 * The trigger is idempotent by design: runs live under the deterministic id
 * `annual-draft-<tenantId>-<seasonYear>` (built inside the wire seam), so a
 * repeated trigger lands on the existing run instead of minting a parallel
 * draft — the action reports that honestly instead of failing obscurely.
 */

export const metadata: Metadata = {
  title: "Draft admin — Weekroost",
  description: "Open annual draft runs and review season history.",
};

type SearchParams = Promise<{ [key: string]: string | string[] | undefined }>;

async function AdminStream({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string }>;
  searchParams: SearchParams;
}) {
  await connection();

  const { tenantId } = await params;
  const sp = await searchParams;

  const raw = await headers();
  const reqHeaders = new Headers();
  for (const [key, value] of raw.entries()) reqHeaders.append(key, value);

  try {
    await authorizeAdmin(reqHeaders, tenantId); // 401/403 fail closed
  } catch (error) {
    // Fail-closed message + the way back to sign-in (M6a-2).
    if (error instanceof AuthzError)
      return (
        <p>
          {error.message}{" "}
          <a href="/" data-testid="authz-signin-link" className="underline hover:no-underline">
            Sign in
          </a>
        </p>
      );
    throw error;
  }

  const seasons = await listDraftSeasonRows({ tenantId });
  const notice = typeof sp.notice === "string" ? sp.notice : null;

  return (
    <>
      <TenantNav tenantId={tenantId} role="admin" />
      {notice !== null && <DraftNotice message={notice} />}

      <form
        action={startDraftForSeason}
        data-testid="draft-admin-form"
        className="mb-6 rounded-md border border-zinc-200 p-4 dark:border-zinc-800"
      >
        <input type="hidden" name="tenantId" value={tenantId} />
        <h2 className="mb-2 text-base font-semibold">Open a draft run</h2>
        <p className="mb-3 text-sm text-zinc-600 dark:text-zinc-300">
          One run per tenant and season: triggering an already-opened season
          reattaches to the existing run instead of duplicating it.
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <label className="text-sm" htmlFor="draft-season-year">
            Season year
            <input
              id="draft-season-year"
              type="number"
              name="seasonYear"
              min={1}
              max={9999}
              step={1}
              defaultValue={defaultDraftSeason(new Date())}
              className="ml-2 w-24 rounded-md border border-zinc-300 px-2 py-1 text-sm dark:border-zinc-700 dark:bg-zinc-900"
            />
          </label>
          <button
            type="submit"
            className="rounded-md bg-zinc-900 px-4 py-2 text-sm font-medium text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300"
          >
            Open draft run
          </button>
        </div>
      </form>

      <section data-testid="draft-season-list">
        <h2 className="mb-2 text-lg font-semibold tracking-tight">Seasons</h2>
        {seasons.length === 0 ? (
          <p className="text-sm text-zinc-500 dark:text-zinc-400">
            No drafts opened yet for this tenant.
          </p>
        ) : (
          <table className="w-full border-collapse rounded-md border border-zinc-200 dark:border-zinc-800">
            <thead>
              <tr className="border-b border-zinc-200 text-left text-xs uppercase tracking-wide text-zinc-500 dark:border-zinc-800 dark:text-zinc-400">
                <th className="px-3 py-2">Season</th>
                <th className="px-3 py-2">Status</th>
                <th className="px-3 py-2">Closed</th>
                <th className="px-3 py-2">Opened</th>
                <th className="px-3 py-2">Board</th>
              </tr>
            </thead>
            <tbody>
              {seasons.map((season) => (
                <tr key={season.draftId} data-testid="draft-season-row" data-season={season.seasonYear}>
                  <td className="px-3 py-2 text-sm">{season.seasonYear}</td>
                  <td className="px-3 py-2 text-sm">
                    <span data-status={season.status}>{season.status}</span>
                  </td>
                  <td className="px-3 py-2 text-sm text-zinc-500 dark:text-zinc-400">
                    {season.closedAt === null ? "-" : formatInstant(season.closedAt)}
                  </td>
                  <td className="px-3 py-2 text-sm text-zinc-500 dark:text-zinc-400">
                    {formatInstant(season.createdAt)}
                  </td>
                  <td className="px-3 py-2 text-sm">
                    <a
                      href={`/t/${tenantId}/draft?season=${season.seasonYear}`}
                      className="underline hover:no-underline"
                    >
                      view board
                    </a>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <p className="mt-6 text-sm">
        <a href={`/t/${tenantId}/draft`} className="underline hover:no-underline">
          Back to the member board
        </a>
      </p>
    </>
  );
}

export default function DraftAdminPage({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string }>;
  searchParams: SearchParams;
}) {
  return (
    <main className="mx-auto w-full max-w-4xl px-6 py-12">
      <h1 className="mb-1 text-2xl font-semibold tracking-tight">
        Annual draft - admin
      </h1>
      <p className="mb-4 text-sm text-zinc-500 dark:text-zinc-400">
        Opening a run seeds the roster, starts the first household window and
        notifies its anchor. Everything after that is the machine.
      </p>
      <Suspense fallback={<p>Loading draft admin…</p>}>
        <AdminStream params={params} searchParams={searchParams} />
      </Suspense>
    </main>
  );
}