/* eslint-disable @next/next/no-html-link-for-pages -- see the note in
   ../page.tsx: the fail-closed authz link stays a plain anchor. */
import { Suspense } from "react";
import { connection } from "next/server";
import { headers } from "next/headers";
import type { Metadata } from "next";

import { TenantNav } from "@/components/tenant-nav";
import { getActorFacts } from "@/db/grid";
import { AuthzError, authorizeTenant } from "@/lib/authz";
import { getDraftBoard, parseSeasonParam } from "@/lib/draft";
import { seasonWeekStarts } from "@/domain/weeks";
import { DraftBoardSection, DraftNotice, DraftPickForm, formatInstant } from "./draft-view";
import { submitDraftPick } from "./actions";

/**
 * The member-facing annual-draft board (M5b-2 Phase 2): the rotation, whose
 * turn it is and until when, what every household holds, and — ONLY while the
 * machine says the viewer household holds the current turn — the pick form.
 *
 * Source honesty (the M5b-2 web rule): the session state comes from the live
 * workflow query when the draft service is reachable; otherwise the page falls
 * back to the DURABLE receipts and says so (`live: false` note). Timing is
 * workflow-owned: with no live source there is no deadline to show, and none
 * is guessed.
 *
 * Authorization runs through authorizeTenant() here AND inside the action (a
 * server action is a reachable endpoint; rendering-time gating is not a
 * boundary). RLS has already confined rows to the tenant scope.
 */

export const metadata: Metadata = {
  title: "Annual draft — Weekroost",
  description: "The season rotation, turn windows and claimed weeks.",
};

type SearchParams = Promise<{ [key: string]: string | string[] | undefined }>;

async function DraftStream({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string }>;
  searchParams: SearchParams;
}) {
  // Request-time subtree: session cookies + DB reads never prerender.
  await connection();

  const { tenantId } = await params;
  const sp = await searchParams;

  const raw = await headers();
  const reqHeaders = new Headers();
  for (const [key, value] of raw.entries()) reqHeaders.append(key, value);

  let viewer;
  try {
    viewer = await authorizeTenant(reqHeaders, tenantId); // 401/403 fail closed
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

  const seasonParam = parseSeasonParam(sp.season);
  const board = await getDraftBoard({
    tenantId,
    seasonYear: seasonParam ?? undefined,
  });
  const facts = await getActorFacts({ tenantId, userId: viewer.userId });
  const notice = typeof sp.notice === "string" ? sp.notice : null;

  // Empty state: no draft row AND no live run for the resolved season.
  const nothingStarted =
    !board.live && board.draftId === null && board.rowStatus === null && board.sessions.length === 0;
  if (nothingStarted) {
    return (
      <>
        <TenantNav tenantId={tenantId} role={viewer.role} />
        {notice !== null && <DraftNotice message={notice} />}
        <p data-testid="draft-empty" className="text-sm text-zinc-600 dark:text-zinc-300">
          No draft has been opened for season {board.seasonYear} yet.{" "}
          {viewer.role === "admin" && (
            <a
              href={`/t/${tenantId}/draft/admin`}
              className="underline hover:no-underline"
            >
              Open the draft run as an admin
            </a>
          )}
          {viewer.role !== "admin" && "An admin can open one from the draft admin page."}
        </p>
      </>
    );
  }

  const myHouseholdId = facts?.householdId ?? null;
  const mySession =
    myHouseholdId === null
      ? null
      : board.sessions.find((s) => s.householdId === myHouseholdId) ?? null;
  // The form renders ONLY on the machine verdict: live source, collecting,
  // and the viewer household IS the current turn. (A stale or forged render
  // still cannot submit anything the action does not re-validate.)
  const mayPick =
    board.live &&
    board.machineStatus === "collecting" &&
    board.currentTurn !== null &&
    myHouseholdId !== null &&
    board.currentTurn === myHouseholdId;

  return (
    <>
      <TenantNav tenantId={tenantId} role={viewer.role} />
      {notice !== null && <DraftNotice message={notice} />}
      <DraftBoardSection board={board} />

      {mayPick && (
        <DraftPickForm
          tenantId={tenantId}
          seasonYear={board.seasonYear}
          weeks={seasonWeekStarts(board.seasonYear)}
          submitAction={submitDraftPick}
        />
      )}

      {!mayPick && mySession !== null && mySession.status !== "pending" && (
        <section data-testid="draft-my-session" className="rounded-md border border-zinc-200 p-4 dark:border-zinc-800">
          <h3 className="mb-1 text-base font-semibold">Your household this season</h3>
          <p className="text-sm text-zinc-600 dark:text-zinc-300">
            {mySession.weekStarts.length === 0
              ? `Session ${mySession.status === "expired" ? "lapsed without claims" : "resolved"}${mySession.at !== null ? ` at ${formatInstant(mySession.at)}` : ""}.`
              : `${mySession.weekStarts.length} week${mySession.weekStarts.length === 1 ? "" : "s"} held (${mySession.source === "fallback" ? "fallback" : "picked"})${mySession.at !== null ? ` at ${formatInstant(mySession.at)}` : ""}: ${mySession.weekStarts.join(", ")}.`}
          </p>
        </section>
      )}
    </>
  );
}

export default function DraftPage({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string }>;
  searchParams: SearchParams;
}) {
  return (
    <main className="mx-auto w-full max-w-4xl px-6 py-12">
      <h1 className="mb-1 text-2xl font-semibold tracking-tight">Annual draft</h1>
      <p className="mb-4 text-sm text-zinc-500 dark:text-zinc-400">
        One household picks per turn, in the season rotation. The draft machine
        decides every verdict; the board below shows which truth is live.
      </p>
      <Suspense fallback={<p>Loading draft…</p>}>
        <DraftStream params={params} searchParams={searchParams} />
      </Suspense>
    </main>
  );
}