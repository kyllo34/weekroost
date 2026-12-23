/* eslint-disable @next/next/no-html-link-for-pages -- the fail-closed authz
   branch renders a PLAIN anchor to `/`: these streams must stay renderable
   by static-markup unit tests (no next/link client context), and a real
   navigation away from a dead session is exactly what this link is for. */
import { Suspense } from "react";
import { connection } from "next/server";
import { headers } from "next/headers";
import type { Metadata } from "next";

import { AuthzError, authorizeTenant } from "@/lib/authz";
import {
  listApprovalQueue,
  listMyWeeks,
  listUpcomingBookings,
} from "@/db/dashboard";
import { TenantNav } from "@/components/tenant-nav";
import {
  ApprovalQueueList,
  MyWeeksList,
  UpcomingList,
  approvalViewFrom,
  myWeekViewFrom,
  upcomingViewFrom,
} from "@/components/dashboard";

/**
 * The member dashboard route (M5a Phase 2 — the natural tenant landing):
 * MY WEEKS (the household's booked weeks), AWAITING MY APPROVAL (requests
 * this viewer must answer) and UPCOMING (the tenant's confirmed bookings,
 * soonest-first). Composed with Cache Components exactly like the inbox and
 * week-grid routes: static shell + request-time stream behind <Suspense>
 * (session + DB reads never prerender).
 *
 * Authorization runs through the authorizeTenant() chokepoint (RLS
 * membership) and FAILS CLOSED: without a session or membership the stream
 * renders the authz message and NOTHING else — no panels, no nav, no data.
 * Every query underneath is RLS-scoped to the resolved tenant (see
 * src/db/dashboard.ts); nothing here ever widens past what member authz
 * already allows.
 *
 * Read-only contract: the page performs NO mutations on GET — every control
 * it renders is a LINK (grid/inbox), and the booking mutations stay on the
 * M3c client contract owned by other surfaces (the static scan in
 * src/workflows/booking.test.ts fails the suite if any web surface ever
 * reaches the commit path). The three reads run concurrently.
 */

export const metadata: Metadata = {
  title: "Dashboard — Weekroost",
  description: "Your family's weeks, approvals and upcoming stays.",
};

async function DashboardStream({
  params,
}: {
  params: Promise<{ tenantId: string }>;
}) {
  // This subtree needs the real request (session cookies, current state),
  // so it is excluded from prerendering and runs at request time.
  await connection();

  const { tenantId } = await params;

  // Real `Headers` for the authorizeTenant() chokepoint (better-auth reads
  // the session cookie from it) — same shape as the inbox/dlq routes.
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

  const [myWeeks, approvals, upcoming] = await Promise.all([
    listMyWeeks({ tenantId, userId: viewer.userId }),
    listApprovalQueue({ tenantId, userId: viewer.userId }),
    listUpcomingBookings({ tenantId, userId: viewer.userId }),
  ]);

  return (
    <>
      <TenantNav tenantId={tenantId} role={viewer.role} />
      <MyWeeksList rows={myWeeks.map(myWeekViewFrom)} tenantId={tenantId} />
      <ApprovalQueueList
        rows={approvals.map(approvalViewFrom)}
        tenantId={tenantId}
      />
      <UpcomingList rows={upcoming.map(upcomingViewFrom)} tenantId={tenantId} />
    </>
  );
}

export default function DashboardPage({
  params,
}: {
  params: Promise<{ tenantId: string }>;
}) {
  return (
    <main className="mx-auto w-full max-w-4xl px-6 py-12">
      <h1 className="mb-1 text-2xl font-semibold tracking-tight">Dashboard</h1>
      <p className="mb-6 text-sm text-zinc-500 dark:text-zinc-400">
        Your family&apos;s weeks, the approvals awaiting you, and the stays
        coming up.
      </p>
      <Suspense fallback={<p>Loading your dashboard…</p>}>
        <DashboardStream params={params} />
      </Suspense>
    </main>
  );
}