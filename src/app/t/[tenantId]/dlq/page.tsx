/* eslint-disable @next/next/no-html-link-for-pages -- see the note in
   ../page.tsx: the fail-closed authz link stays a plain anchor. */
import { Suspense } from "react";
import { connection } from "next/server";
import { headers } from "next/headers";
import type { Metadata } from "next";

import { AuthzError, authorizeAdmin } from "@/lib/authz";
import { listTenantDeliveries, type DeliveryRecord } from "@/db/notifications";
import type { DeliveryStatus } from "@/domain/notification";
import { DlqList, dlqRowViewFrom } from "@/components/dlq";
import { redeliverNotification } from "./actions";

/**
 * The deliveries/DLQ route (M4 Phase 3, PLAN §8: "renders attempt counts and
 * the DLQ") — the OWNER-VISIBLE operational view: every delivery row that is
 * not flowing normally (failed / retrying / dead), with attempt history, the
 * last error and a manual-retry button where the machine would honor one.
 *
 * Authorization runs through authorizeAdmin() at BOTH seams: this render path
 * (members get the 403 message) AND the retry action itself (a server action
 * is a reachable endpoint; rendering-time gating is not a boundary). RLS has
 * already confined rows to the tenant scope inside the chokepoint.
 *
 * State filter rationale: `pending` rows are queued for the automatic driver
 * and `delivered` rows succeeded — neither needs owner attention. `retrying`
 * IS listed because its `nextAttemptAt === null` window (mid-attempt, or a
 * crashed worker never settling the row) is exactly the stuck state an owner
 * must see; the retry button covers all three states the machine reopens.
 */

const DLQ_STATES: readonly DeliveryStatus[] = ["failed", "retrying", "dead"];

export const metadata: Metadata = {
  title: "Deliveries & DLQ — Weekroost",
  description: "Notification delivery health and manual redelivery.",
};

async function DlqStream({ params }: { params: Promise<{ tenantId: string }> }) {
  // Request-time subtree: session cookies + DB reads never prerender.
  await connection();

  const { tenantId } = await params;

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

  const records: DeliveryRecord[] = await listTenantDeliveries({
    tenantId,
    states: [...DLQ_STATES],
  });
  const rows = records.map(dlqRowViewFrom);

  return (
    <DlqList
      rows={rows}
      deadCount={records.filter((r) => r.state === "dead").length}
      failedCount={records.filter((r) => r.state === "failed").length}
      tenantId={tenantId}
      redeliverAction={redeliverNotification}
    />
  );
}

export default function DlqPage({
  params,
}: {
  params: Promise<{ tenantId: string }>;
}) {
  return (
    <main className="mx-auto w-full max-w-4xl px-6 py-12">
      {/* Static shell; navigation INTO this route belongs to the tenant pages
          owned by other milestones (see Report), so the shell stays link-free. */}
      <h1 className="mb-1 text-2xl font-semibold tracking-tight">
        Deliveries &amp; DLQ
      </h1>
      <p className="mb-4 text-sm text-zinc-500 dark:text-zinc-400">
        Failed, retrying and dead notification deliveries. Manual retry re-runs
        the delivery idempotently — a double tap cannot double-notify.
      </p>
      <Suspense fallback={<p>Loading deliveries…</p>}>
        <DlqStream params={params} />
      </Suspense>
    </main>
  );
}