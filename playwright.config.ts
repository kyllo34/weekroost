import { defineConfig, devices } from "@playwright/test";

import { APP_URL, OWNER_URL } from "./src/db/testenv";

/**
 * Browser test lane (M3a — the adjudicated M2c deviation: UI milestones get
 * committed Playwright specs, PLAN §14). Drives the production-shaped server
 * (`next start` after `npm run build`) against the dev database, so the lane
 * exercises the real HTTP path: better-auth sessions, the authorizeTenant()
 * chokepoint, RLS-scoped queries and the RSC page render together — the one
 * surface the Vitest node lane cannot reach (see the note in the week-grid
 * page's header comment).
 *
 * Prerequisites:
 *   npm run build                       (next start serves the production build)
 *   dev Postgres up (npm run services:up) with migrations applied
 *   npx playwright install chromium     (browsers; CI uses the official image)
 *
 * The server env mirrors src/db/testenv's contract (single source of truth):
 * the browser talks to the SAME database the spec seeds through the owner
 * role. BETTER_AUTH_SECRET is the fixed disposable lane value — the repo's
 * env contract only requires ≥32 chars (src/lib/env.ts); real deployments set
 * their own, and an exported BETTER_AUTH_SECRET overrides this fixture.
 */
const PORT = Number(process.env.E2E_PORT ?? 3100);
const BASE_URL = `http://localhost:${PORT}`;

export default defineConfig({
  testDir: "./e2e",
  // M7 screenshot-capture lane (e2e/screenshots.spec.ts): excluded from the
  // default `npm run test:e2e` — that lane stays the 25-test correctness suite
  // and must never write files. Captures run explicitly with:
  //   CAPTURE_SCREENSHOTS=1 npx playwright test e2e/screenshots.spec.ts
  testIgnore:
    process.env.CAPTURE_SCREENSHOTS === "1" ? [] : ["**/screenshots.spec.ts"],
  fullyParallel: false,
  // One worker: the lane seeds shared dev-DB fixtures, so specs run
  // serially against one server rather than racing each other's tenants.
  workers: 1,
  reporter: [["list"], ["html", { open: "never" }]],
  timeout: 30_000,
  expect: { timeout: 10_000 },
  use: {
    baseURL: BASE_URL,
    headless: true,
    // Materialization + grid rendering are server-side; local CI boxes are
    // fast, but a cold first request can take a beat.
    actionTimeout: 15_000,
  },
  projects: [
    {
      name: "chromium",
      ...devices["Desktop Chrome"],
    },
  ],
  webServer: {
    command: `npm run start -- -p ${PORT}`,
    url: BASE_URL,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    env: {
      ...process.env,
      BETTER_AUTH_SECRET:
        process.env.BETTER_AUTH_SECRET ??
        "e2e-lane-secret-0123456789abcdef0123456789abcdef",
      BETTER_AUTH_URL: BASE_URL,
      NEXT_PUBLIC_APP_URL: BASE_URL,
      DATABASE_URL: OWNER_URL,
      DATABASE_APP_URL: APP_URL,
    },
  },
});
