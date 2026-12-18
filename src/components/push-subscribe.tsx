"use client";

import { useCallback, useEffect, useState } from "react";

/**
 * The push subscription widget (M4 Phase 2) — the browser-side counterpart of
 * /api/push/subscribe. Registered ONLY under the push flag: with no
 * NEXT_PUBLIC_VAPID_PUBLIC_KEY baked into the build it renders a disabled note
 * and NEVER touches navigator.serviceWorker (repo rule: nothing push-shaped
 * happens without configuration; `next build` passes with zero push env).
 *
 * Flow (enable): register /sw.js → PushManager.subscribe(applicationServerKey)
 * → POST the endpoint + keys to the API route (the server re-validates and
 * stores them under the viewer's membership). Disable: unsubscribe locally +
 * DELETE the stored endpoint (retirement, never deletion — append-only table).
 */

const publicKey = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;

/** urlBase64 → Uint8Array for applicationServerKey (MDN-standard conversion).
 *  The parameterized return type pins the backing store to ArrayBuffer — the
 *  exact BufferSource shape PushManager.subscribe demands under TS 5.9. */
function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const output = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) output[i] = raw.charCodeAt(i);
  return output;
}

type WidgetStatus = "checking" | "idle" | "working" | "subscribed" | "unsupported" | "error";

export interface PushSubscribeProps {
  tenantId: string;
}

export function PushSubscribe({ tenantId }: PushSubscribeProps) {
  const [status, setStatus] = useState<WidgetStatus>(
    publicKey ? "checking" : "idle",
  );
  const [message, setMessage] = useState<string>("");

  // On mount: if a service worker registration already exists, adopt its
  // current subscription state instead of blindly offering "enable". Every
  // setState happens inside the async flow's callbacks (never synchronously
  // in the effect body), with a cancellation flag for unmount races.
  useEffect(() => {
    if (!publicKey) return;
    let cancelled = false;
    (async () => {
      try {
        if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
          if (!cancelled) setStatus("unsupported");
          return;
        }
        const registration = await navigator.serviceWorker.getRegistration("/sw.js");
        if (cancelled) return;
        const existing = registration
          ? await registration.pushManager.getSubscription()
          : null;
        if (cancelled) return;
        setStatus(existing ? "subscribed" : "idle");
      } catch {
        if (!cancelled) setStatus("idle");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const toggle = useCallback(async () => {
    if (!publicKey) return;
    setStatus("working");
    setMessage("");
    try {
      if (status === "subscribed") {
        const registration = await navigator.serviceWorker.getRegistration("/sw.js");
        const subscription = registration
          ? await registration.pushManager.getSubscription()
          : null;
        if (subscription) {
          await fetch("/api/push/subscribe", {
            method: "DELETE",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ tenantId, endpoint: subscription.endpoint }),
          });
          await subscription.unsubscribe();
        }
        setStatus("idle");
        setMessage("Push notifications turned off on this device.");
        return;
      }

      // Default scope ("/"): the worker serves every route under the site.
      const registration = await navigator.serviceWorker.register("/sw.js");
      await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey),
      });
      const response = await fetch("/api/push/subscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tenantId, subscription: subscription.toJSON() }),
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as
          | { error?: string; detail?: string }
          | null;
        throw new Error(body?.detail ?? body?.error ?? `HTTP ${response.status}`);
      }
      setStatus("subscribed");
      setMessage("This device will receive booking notifications.");
    } catch (error) {
      setStatus(status === "subscribed" ? "subscribed" : "idle");
      setMessage(String((error as Error)?.message ?? error));
    }
  }, [status, tenantId]);

  if (!publicKey) {
    return (
      <p
        className="mt-6 text-sm text-zinc-500 dark:text-zinc-400"
        data-testid="push-disabled"
      >
        Push notifications are not configured for this deployment.
      </p>
    );
  }

  const busy = status === "working" || status === "checking";
  return (
    <section className="mt-6" data-testid="push-widget">
      <h2 className="text-sm font-semibold">Device notifications</h2>
      <button
        type="button"
        onClick={toggle}
        disabled={busy || status === "unsupported"}
        data-testid="push-toggle"
        className="mt-2 rounded-full bg-black/5 px-3 py-1 text-sm hover:bg-black/10 disabled:opacity-50 dark:bg-white/10 dark:hover:bg-white/15"
      >
        {status === "subscribed" ? "Turn off" : "Turn on"}
      </button>
      {status === "unsupported" ? (
        <p className="mt-2 text-sm text-zinc-500 dark:text-zinc-400">
          This browser does not support web push.
        </p>
      ) : null}
      {message ? (
        <p className="mt-2 text-sm text-zinc-500 dark:text-zinc-400" data-testid="push-status">
          {message}
        </p>
      ) : null}
    </section>
  );
}