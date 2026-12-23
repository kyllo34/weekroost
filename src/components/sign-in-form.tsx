"use client";

import { useState, type FormEvent } from "react";

import { DEMO_TENANT_URL } from "@/lib/demo";

/**
 * The landing sign-in form (M6a-2) — a plain `fetch` POST to better-auth's
 * own `/api/auth/sign-in/email` endpoint with `{"email","password"}` JSON;
 * better-auth sets its session cookie itself, so no client library and no
 * new dependency. On success the browser navigates to the tenant page:
 *  - `?next=<path>` when present — accepted ONLY when it starts with `/t/`
 *    (everything else is ignored: no open redirect through the query), and
 *  - otherwise the demo tenant (`src/lib/demo.ts`). Other deployments never
 *    seed that tenant, so their visitors land on the fail-closed authz
 *    page, which links back here.
 *
 * On 401 the form shows "Invalid credentials". Signup stays closed
 * (invite-only) — this form signs in only.
 */

/** Only same-site tenant paths survive as a post-sign-in target. */
function safeNext(value: string | null): string | null {
  return value !== null && value.startsWith("/t/") ? value : null;
}

export function SignInForm() {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const data = new FormData(event.currentTarget);
      const response = await fetch("/api/auth/sign-in/email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: String(data.get("email") ?? ""),
          password: String(data.get("password") ?? ""),
        }),
      });
      if (!response.ok) {
        setError(
          response.status === 401
            ? "Invalid credentials"
            : `Sign-in failed (HTTP ${response.status})`,
        );
        return;
      }
      const next = safeNext(new URLSearchParams(window.location.search).get("next"));
      window.location.assign(next ?? DEMO_TENANT_URL);
    } catch {
      setError("Sign-in failed — check the connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      onSubmit={onSubmit}
      data-testid="sign-in-form"
      className="flex flex-col gap-3 rounded-md border border-zinc-200 p-4 dark:border-zinc-800"
    >
      <label className="text-sm text-zinc-700 dark:text-zinc-300" htmlFor="sign-in-email">
        Email
        <input
          id="sign-in-email"
          name="email"
          type="email"
          autoComplete="email"
          required
          data-testid="sign-in-email"
          className="mt-1 w-full rounded-md border border-zinc-300 px-2 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-900"
        />
      </label>
      <label className="text-sm text-zinc-700 dark:text-zinc-300" htmlFor="sign-in-password">
        Password
        <input
          id="sign-in-password"
          name="password"
          type="password"
          autoComplete="current-password"
          required
          data-testid="sign-in-password"
          className="mt-1 w-full rounded-md border border-zinc-300 px-2 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-900"
        />
      </label>
      <button
        type="submit"
        disabled={busy}
        data-testid="sign-in-submit"
        className="rounded-md bg-zinc-900 px-4 py-2 text-sm font-medium text-white hover:bg-zinc-700 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300"
      >
        Sign in
      </button>
      {error !== "" && (
        <p data-testid="sign-in-error" className="text-sm text-red-600 dark:text-red-400">
          {error}
        </p>
      )}
      {/* Published on purpose: a disposable public demo with a fixed shared
          login (src/db/seedDemo.ts) — visitors are meant to write freely. */}
      <p className="text-sm text-zinc-500 dark:text-zinc-400">
        Demo login: <code>demo@weekroost.local</code> /{" "}
        <code>weekroost-demo</code>
      </p>
    </form>
  );
}
