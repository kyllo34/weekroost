"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";

import { markAllRead, markRead } from "@/db/notifications";
import { authorizeTenant } from "@/lib/authz";

/**
 * The inbox server actions (M4 Phase 1) — the ONLY mutations the inbox route
 * performs: read receipts. Both follow the repo's authorization chokepoint
 * (authorizeTenant, RLS-filtered membership) INSIDE the action, because a
 * server action is a reachable POST endpoint — rendering-time gating is not a
 * security boundary (Next docs: server-actions.md, "Security").
 *
 * Fail-closed design:
 *  - identity comes from the SESSION, never from the form; the form only
 *    carries references (tenantId + deliveryId);
 *  - `markRead`/`markAllRead` pin recipient + channel in their UPDATE WHERE,
 *    so even a forged deliveryId belonging to someone else flips ZERO rows —
 *    the action returns quietly instead of leaking existence;
 *  - AuthzError (401/403) propagates: no session, no receipt.
 */

async function inboxActor(tenantId: string) {
  // Real `Headers` for the chokepoint (better-auth reads the session cookie
  // from it) — same conversion the week-grid route does.
  const raw = await headers();
  const reqHeaders = new Headers();
  for (const [key, value] of raw.entries()) reqHeaders.append(key, value);
  return authorizeTenant(reqHeaders, tenantId);
}

function formString(formData: FormData, field: string): string {
  const value = formData.get(field);
  return typeof value === "string" ? value : "";
}

/** Mark ONE of the viewer's own in_app rows read (revalidate refreshes the
 *  badge in the same roundtrip). */
export async function markNotificationRead(
  formData: FormData,
): Promise<void> {
  const tenantId = formString(formData, "tenantId");
  const deliveryId = formString(formData, "deliveryId");
  if (!tenantId || !deliveryId) throw new Error("Missing tenant/delivery id.");

  const ctx = await inboxActor(tenantId); // 401/403 fail closed
  await markRead({ tenantId, userId: ctx.userId, deliveryId });
  revalidatePath(`/t/${tenantId}/inbox`);
}

/** Read-receipt sweep: flips every unread in_app row the viewer owns. */
export async function markAllNotificationsRead(
  formData: FormData,
): Promise<void> {
  const tenantId = formString(formData, "tenantId");
  if (!tenantId) throw new Error("Missing tenant id.");

  const ctx = await inboxActor(tenantId);
  await markAllRead({ tenantId, userId: ctx.userId });
  revalidatePath(`/t/${tenantId}/inbox`);
}