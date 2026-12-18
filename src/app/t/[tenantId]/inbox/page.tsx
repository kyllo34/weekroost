import { Suspense } from "react";
import { connection } from "next/server";
import { headers } from "next/headers";
import type { Metadata } from "next";

import { AuthzError, authorizeTenant } from "@/lib/authz";
import { countUnread, listInbox, type DeliveryRecord } from "@/db/notifications";
import { PushSubscribe } from "@/components/push-subscribe";
import {
  InboxList,
  formatInstant,
  type InboxRowView,
} from "@/components/inbox";
import {
  markAllNotificationsRead,
  markNotificationRead,
} from "./actions";

/**
 * The notification inbox route (M4 Phase 1, PLAN §8) — per-user list of the
 * tenant's in_app deliveries with an unread badge, composed with Cache
 * Components exactly like the week-grid route: static shell + request-time
 * stream behind <Suspense> (session + DB reads never prerender).
 *
 * Authorization runs through the authorizeTenant() chokepoint (RLS membership);
 * the per-user half is `listInbox`'s recipient filter, and the read-receipt
 * ACTIONS re-authorize independently (a POST endpoint is reachable without
 * ever rendering this page).
 */

export const metadata: Metadata = {
  title: "Inbox — Weekroost",
  description: "Booking notifications for your family.",
  // PWA manifest (M4 Phase 2): page-level wiring keeps the change inside this
  // milestone's owned routes; the root layout stays untouched.
  manifest: "/manifest.webmanifest",
};

function toRowView(record: DeliveryRecord): InboxRowView {
  return {
    id: record.id,
    kind: record.kind,
    title: String(record.payload.title ?? ""),
    body: String(record.payload.body ?? ""),
    createdAtLabel: formatInstant(record.createdAt),
    unread: record.readAt === null,
  };
}

async function InboxStream({ params }: { params: Promise<{ tenantId: string }> }) {
  // This subtree needs the real request (session cookies, current state),
  // so it is excluded from prerendering and runs at request time.
  await connection();

  const { tenantId } = await params;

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

  const [records, unreadCount] = await Promise.all([
    listInbox({ tenantId, userId: viewer.userId }),
    countUnread({ tenantId, userId: viewer.userId }),
  ]);

  return (
    <>
      <InboxList
        rows={records.map(toRowView)}
        unreadCount={unreadCount}
        tenantId={tenantId}
        markReadAction={markNotificationRead}
        markAllAction={markAllNotificationsRead}
      />
      {/* Device push control — renders its own disabled state when the flag
          is off; no service worker registration happens without config. */}
      <PushSubscribe tenantId={tenantId} />
    </>
  );
}

export default function InboxPage({
  params,
}: {
  params: Promise<{ tenantId: string }>;
}) {
  return (
    <main className="mx-auto w-full max-w-4xl px-6 py-12">
      {/* Static shell; navigation INTO this route belongs to the tenant pages
          owned by other milestones (see Report), so the shell stays link-free
          rather than pointing at a nonexistent index. */}
      <h1 className="mb-4 text-2xl font-semibold tracking-tight">Inbox</h1>
      <Suspense fallback={<p>Loading your notifications…</p>}>
        <InboxStream params={params} />
      </Suspense>
    </main>
  );
}