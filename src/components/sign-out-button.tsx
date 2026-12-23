"use client";

import { useState } from "react";

/**
 * The nav sign-out control (M6a-2) — a plain `fetch` POST to better-auth's
 * `/api/auth/sign-out` endpoint (which clears its own session cookie), then
 * a full-page navigation back to `/`. Client-side because the tenant pages
 * themselves stay presentation-only server components; this button matches
 * the pill styling of the nav links around it. (Full-page, not a router
 * push: the landing must render without next/navigation's client context so
 * it stays unit-testable by static-markup rendering on the Vitest node lane.)
 */
export function SignOutButton() {
  const [busy, setBusy] = useState(false);

  async function onClick() {
    setBusy(true);
    try {
      await fetch("/api/auth/sign-out", { method: "POST" });
    } finally {
      /* eslint-disable-next-line @next/next/no-location-assign-relative-destination
         -- full-page on purpose: a hard reload after sign-out (no stale
         client cache), and no next/navigation context so this control stays
         unit-testable by static-markup rendering on the Vitest node lane. */
      window.location.assign("/");
    }
  }

  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      data-testid="sign-out"
      className="rounded-full bg-black/5 px-3 py-1 text-sm text-zinc-600 hover:bg-black/10 disabled:opacity-50 dark:bg-white/10 dark:text-zinc-300 dark:hover:bg-white/15"
    >
      Sign out
    </button>
  );
}
