import { headers } from "next/headers";

import { AuthzError, authorizeTenant } from "@/lib/authz";
import {
  parsePushBody,
  pushSubscribeBodySchema,
  pushUnsubscribeBodySchema,
} from "@/lib/push-subscription";
import {
  DeliveryRecipientError,
  retirePushSubscriptionByEndpoint,
  upsertPushSubscription,
} from "@/db/notifications";
import { loadVapidKeys } from "@/notifications/push";

/**
 * The web-push subscription endpoints (M4 Phase 2, PLAN §8): the browser-side
 * PushManager talks HERE, never to the wire transport directly.
 *
 *   POST   /api/push/subscribe  — register/refresh one endpoint for the viewer
 *   DELETE /api/push/subscribe  — unsubscribe (retire, never delete: the table
 *                                 keeps its history; the migration revoked
 *                                 request-role DELETE)
 *
 * Authorization runs through the authorizeTenant() chokepoint INSIDE each
 * handler (a route handler is a reachable endpoint — render-time gating is not
 * a boundary); identity comes from the session, the body only carries the
 * tenant reference + endpoint material. Recipient membership is re-checked
 * inside the tenant scope by the service layer (fail closed).
 *
 * Flag behavior: with no VAPID keys configured the endpoints answer 503
 * `push-not-configured` — the client widget never registers a service worker
 * without the public key, so this is the server-side half of the same flag
 * (the repo rule: `next build` passes with zero push env; nothing here reads
 * env at module scope).
 */

async function subscriber(tenantId: string) {
  const raw = await headers();
  const reqHeaders = new Headers();
  for (const [key, value] of raw.entries()) reqHeaders.append(key, value);
  return authorizeTenant(reqHeaders, tenantId);
}

async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

function errorResponse(
  status: number,
  code: string,
  detail?: string,
): Response {
  return Response.json({ error: code, ...(detail ? { detail } : {}) }, { status });
}

export async function POST(request: Request): Promise<Response> {
  if (loadVapidKeys() === null) {
    return errorResponse(503, "push-not-configured");
  }

  const parsed = parsePushBody(pushSubscribeBodySchema, await readJson(request));
  if (!parsed.ok) return errorResponse(400, "invalid-body", parsed.issues.join("; "));
  const { tenantId, subscription } = parsed.data;

  let ctx;
  try {
    ctx = await subscriber(tenantId);
  } catch (error) {
    if (error instanceof AuthzError) return errorResponse(error.status, error.message);
    throw error;
  }

  try {
    const { id } = await upsertPushSubscription({
      tenantId,
      userId: ctx.userId,
      endpoint: subscription.endpoint,
      p256dh: subscription.keys.p256dh,
      auth: subscription.keys.auth,
    });
    return Response.json({ ok: true, subscriptionId: id });
  } catch (error) {
    if (error instanceof DeliveryRecipientError) {
      return errorResponse(403, "not-a-member");
    }
    throw error;
  }
}

export async function DELETE(request: Request): Promise<Response> {
  // Deliberately NOT flag-gated: retiring an endpoint is a pure DB write that
  // needs no VAPID material, and browsers keep subscriptions registered across
  // deploys — users must always be able to clean up their endpoints.
  const parsed = parsePushBody(pushUnsubscribeBodySchema, await readJson(request));
  if (!parsed.ok) return errorResponse(400, "invalid-body", parsed.issues.join("; "));
  const { tenantId, endpoint } = parsed.data;

  let ctx;
  try {
    ctx = await subscriber(tenantId);
  } catch (error) {
    if (error instanceof AuthzError) return errorResponse(error.status, error.message);
    throw error;
  }

  try {
    const retired = await retirePushSubscriptionByEndpoint({
      tenantId,
      userId: ctx.userId,
      endpoint,
    });
    // false is NOT an error here: the endpoint may already be retired or was
    // never ours — the desired end state (valid=false) holds either way.
    return Response.json({ ok: true, retired });
  } catch (error) {
    if (error instanceof DeliveryRecipientError) {
      return errorResponse(403, "not-a-member");
    }
    throw error;
  }
}