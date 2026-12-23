import postgres from "postgres";

/**
 * GET /api/health — the deployment watchdog endpoint (M6a-1; PLAN §10.5,
 * deploy/README.md quarantine item 7): an external pinger restarts or alerts
 * when this stops answering 200. Contract (the M6a-1 brief, verbatim intent):
 *
 *   - 200 `{"ok": true}`  when the APP database answers `SELECT 1` within
 *     2 seconds (the request role — DATABASE_APP_URL — so the probe proves
 *     the same connection path every tenant query uses);
 *   - 503 `{"ok": false}` on ANY database failure (refused, malformed URL,
 *     timeout) — a dead demo must report itself dead, never lie;
 *   - NO auth (the probe is public by design — it leaks nothing but liveness)
 *     and NO cache headers set here: every ping must be evaluated live.
 *
 * Caching posture: with Cache Components enabled a pure GET handler can be
 * prerendered at build time — a frozen `{"ok":true}` baked into the image
 * would defeat the watchdog entirely. The `dynamic` segment-config export is
 * NOT available under Cache Components (build error), so the route uses the
 * documented alternative from route-handlers.md: touching a REQUEST OBJECT
 * PROPERTY terminates prerendering and defers the handler to request-time
 * rendering — verified in the build output (this route is marked ƒ dynamic).
 *
 * The env read happens PER REQUEST (no module-scope cache, unlike loadEnv()):
 * the probe must pick up configuration changes without a redeploy, and the
 * route stays unit-testable by pointing DATABASE_APP_URL at known-good and
 * known-bad targets (see route.test.ts). The fallback mirrors the disposable
 * compose default documented in src/db/testenv.ts.
 */

/** Hard ceiling per ping (the brief's 2 s) — a hung database must not hang
 *  the pinger. */
const HEALTH_TIMEOUT_MS = 2_000;

/** Fallback contract source: src/db/testenv.ts (compose dev defaults). */
const DEFAULT_APP_URL =
  "postgresql://weekroost_app:weekroost_app@localhost:5432/weekroost";

/** Run ONE `SELECT 1` against the app DB behind the 2 s ceiling. Never
 *  throws: every failure mode collapses to `false` (the 503 branch). */
async function probeDatabase(): Promise<boolean> {
  const url = process.env.DATABASE_APP_URL?.trim() || DEFAULT_APP_URL;

  let sql: ReturnType<typeof postgres>;
  try {
    sql = postgres(url, { max: 1 });
  } catch {
    return false; // malformed URL — unhealthy, but the ping itself survives
  }

  // Race the query against the hard ceiling (the lib/draft.ts withTimeout
  // shape: the losing promise stays subscribed, so a late settlement is
  // never unhandled).
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      sql`select 1`,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("health: db probe timed out")),
          HEALTH_TIMEOUT_MS,
        );
      }),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    // timeout: 0 destroys immediately (pool.js end semantics) — a connection
    // stuck in the black hole must never keep the ping loop's handles alive.
    void sql.end({ timeout: 0 }).catch(() => {});
  }
}

export async function GET(request: Request): Promise<Response> {
  // Documented Cache Components dynamic signal (see the header): accessing a
  // request object property stops build-time prerendering, so every watchdog
  // ping runs the probe live. The read is deliberate — removing it would
  // silently turn this route back into a build-time snapshot.
  void request.url;

  const ok = await probeDatabase();
  return Response.json({ ok }, { status: ok ? 200 : 503 });
}
