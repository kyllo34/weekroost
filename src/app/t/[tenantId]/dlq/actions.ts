"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";

import { authorizeAdmin } from "@/lib/authz";
import { redeliverDelivery } from "@/notifications/dispatch";

/**
 * The DLQ manual-retry action (M4 Phase 3, PLAN §8): reopen ONE delivery row
 * through the pure machine's `manualRetry` and attempt one send if the channel
 * has live infrastructure. Idempotent by construction — the row keeps its
 * dedupe key, so even a double-tapped button collides on the same single row
 * instead of double-notifying (PLAN §9 extended to deliveries).
 *
 * Fail-closed design (same contract as the inbox actions):
 *  - identity comes from the SESSION; the form carries only references
 *    (tenantId + deliveryId);
 *  - authorization runs INSIDE the action via authorizeAdmin() — the owner-
 *    visible surface rejects members with 403 even though the page itself is
 *    also gated; a server action is a reachable POST endpoint and rendering-
 *    time gating is not a security boundary;
 *  - AuthzError (401/403) propagates; no session, no retry.
 *
 * The RedeliverResult the service returns drives nothing here beyond honesty:
 * every outcome ("not-found", "noop-pending", "noop-delivered",
 * "reopened-and-sent", "reopened-awaiting-infrastructure") leaves the table
 * consistent, and revalidation re-renders it with the row's fresh state — the
 * reopened row visibly moves back into the automatic retry loop (or reports
 * that push infra is absent) without the action needing client plumbing.
 */

async function dlqActor(tenantId: string) {
  // Real `Headers` for the chokepoint (better-auth reads the session cookie
  // from it) — same conversion the inbox actions do.
  const raw = await headers();
  const reqHeaders = new Headers();
  for (const [key, value] of raw.entries()) reqHeaders.append(key, value);
  return authorizeAdmin(reqHeaders, tenantId);
}

function formString(formData: FormData, field: string): string {
  const value = formData.get(field);
  return typeof value === "string" ? value : "";
}

/** Reopen one delivery for another attempt (the DLQ button). */
export async function redeliverNotification(
  formData: FormData,
): Promise<void> {
  const tenantId = formString(formData, "tenantId");
  const deliveryId = formString(formData, "deliveryId");
  if (!tenantId || !deliveryId) throw new Error("Missing tenant/delivery id.");

  await dlqActor(tenantId); // 401/403 fail closed — admin only
  await redeliverDelivery({ tenantId, deliveryId });
  revalidatePath(`/t/${tenantId}/dlq`);
}