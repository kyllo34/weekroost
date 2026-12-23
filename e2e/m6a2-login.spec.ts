import { expect, test } from "@playwright/test";

import { SEED, cleanFixtures, seedFixtures } from "./seed";

/**
 * The human-demo browser lane (M6a-2): a real browser user signs in at `/`
 * through the form, lands on a tenant page via `?next=`, and signs out via
 * the nav control. Uses the SHARED e2e fixture (e2e/seed.ts — tenant A +
 * ana@e2e.example.com), NOT the nightly demo tenant, which only exists on
 * the demo database.
 *
 * The flow signs in THROUGH THE UI (no API-signed contexts here), so every
 * step gets generous timeouts; better-auth's sign-in rate limiter shares its
 * window with the sibling specs' API sign-ins, so a rejected attempt waits
 * out the window before typing again (the retry-loop spirit of
 * e2e/week-grid.spec.ts, adapted to a form flow).
 */

/** Sign in by submitting the landing FORM, retrying through the sign-in
 *  rate-limiter window until the client redirect lands on `targetPath`. */
async function signInViaForm(
  page: import("@playwright/test").Page,
  targetPath: string,
  email: string,
  password: string,
): Promise<void> {
  const target = new URL(targetPath, page.url()).href;
  let lastStatus = 0;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (attempt > 0) {
      await page.waitForTimeout(5_000);
    }
    // A stale session cookie makes the endpoint answer 200 without moving
    // us; clear it so every attempt exercises a real form sign-in.
    await page.context().request.post("/api/auth/sign-out");
    await page.goto(`/?next=${encodeURIComponent(targetPath)}`);
    await page.getByTestId("sign-in-email").fill(email);
    await page.getByTestId("sign-in-password").fill(password);
    const responsePromise = page
      .waitForResponse((res) => res.url().includes("/api/auth/sign-in/email"), {
        timeout: 15_000,
      })
      .catch(() => null);
    await page.getByTestId("sign-in-submit").click();
    const response = await responsePromise;
    lastStatus = response?.status() ?? 0;
    if (response?.ok()) {
      // Success: the form navigates via window.location.assign. Poll the
      // URL string directly — a hard navigation interrupts Playwright's
      // URL-matcher "navigation finish" bookkeeping in this headless shell.
      for (let tick = 0; tick < 60; tick += 1) {
        if (page.url() === target) return;
        await page.waitForTimeout(250);
      }
      throw new Error(`signed in (HTTP 200) but never landed on ${target}`);
    }
  }
  throw new Error(
    `form sign-in never succeeded (last status ${lastStatus}, last url ${page.url()})`,
  );
}

test.beforeAll(async () => {
  await seedFixtures();
});

test.afterAll(async () => {
  await cleanFixtures();
});

const dashboardPath = `/t/${SEED.tenantA}`;

test.describe("landing sign-in → tenant dashboard → sign-out", () => {
  test("a signed-out visitor signs in through the form and lands on the fixture tenant", async ({
    page,
  }) => {
    test.slow(); // UI-form sign-in with rate-limiter headroom

    // Land at `/` with an explicit next-target for the fixture tenant.
    await page.goto(`/?next=${encodeURIComponent(dashboardPath)}`);
    await expect(page.getByTestId("sign-in-form")).toBeVisible();
    // The published demo hint renders (disposable public demo).
    await expect(page.getByText("demo@weekroost.local")).toBeVisible();

    await signInViaForm(page, dashboardPath, SEED.emailA, SEED.password);

    // The fixture tenant's dashboard genuinely rendered (not just a URL).
    await expect(page.getByTestId("tenant-nav")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();

    // Sign out through the nav control → back at `/`.
    await page.getByTestId("sign-out").click();
    await expect(page).toHaveURL(/\/$/, { timeout: 20_000 });
    await expect(page.getByTestId("sign-in-form")).toBeVisible();

    // And the session really died: the fail-closed authz page now shows the
    // sign-in link instead of data.
    await page.goto(dashboardPath);
    await expect(page.getByText("Not signed in.")).toBeVisible();
    await expect(page.getByTestId("authz-signin-link")).toHaveCount(1);
    await expect(page.getByTestId("my-weeks")).toHaveCount(0);
  });

  test("bad credentials show the invalid-credentials error and stay put", async ({
    page,
  }) => {
    // One bad attempt per run — kept off the good login's rate-limit budget.
    await page.goto("/");
    await page.getByTestId("sign-in-email").fill(SEED.emailA);
    await page.getByTestId("sign-in-password").fill("wrong-password-value");
    await page.getByTestId("sign-in-submit").click();
    await expect(page.getByTestId("sign-in-error")).toContainText("Invalid credentials", {
      timeout: 20_000,
    });
    await expect(page).toHaveURL(/\/(\?|$)/);
  });
});
