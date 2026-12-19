import { expect, test, type Browser } from "@playwright/test";
import postgres from "postgres";

import { OWNER_URL } from "../src/db/testenv";
import { SEED, cleanFixtures, seedFixtures } from "./seed";

/**
 * The week-grid browser lane (M3a — PLAN §12 "E2E … in CI", the adjudicated
 * M2c deviation). Runs against the real `next start` server and the dev
 * database seeded through the repo's test bootstrap path (e2e/seed.ts).
 *
 * Each assertion is written to FAIL under the failure mode it guards —
 * "green" here means the security chain genuinely rendered:
 *
 *  1. Tenant A's grid shows the season's weeks with POLICY-DERIVED labels:
 *     the same allocated week renders `auto` for the lineage anchor (rule 4a)
 *     but `approval` for a member without that line (rule 5). A broken grid
 *     mapping (src/domain/grid.ts) or a fixture-seed slip changes the badges
 *     or the week-start set — this spec fails. Since M5c phase 2 the GET is
 *     read-only: the season's rows are SEEDED (e2e/seed.ts), and the only
 *     write path to them is the admin-gated materialization action this spec
 *     also exercises below.
 *  2. Tenant B's session on tenant A's route gets the FAIL-CLOSED page
 *     (the authorizeTenant() 403 message) with zero of tenant A's marker
 *     strings in the DOM — not a partial render, not a leak. A chokepoint
 *     that fails open (authz.ts or the page's error handling) fails here.
 *  3. A dual member sees exactly the requested tenant's rows per URL — the
 *     per-request tenant scope (the app.tenant_id GUC + RLS) leaking across
 *     pooled connections would surface tenant A's markers on tenant B's
 *     page for this same user. RLS is proven exhaustively at the DB layer;
 *     this test is the HTTP-level companion.
 */

/** Sign a real better-auth session through the running app and return its
 *  browser context (the session cookie lives in the context's storage, so
 *  every page from it rides the same identity). The retry loop absorbs
 *  better-auth's built-in sign-in rate limit (a handful of windowed attempts
 *  per 10 s — the lane signs in once per fixture user, so a late window hit
 *  is normal traffic, not a failure). */
async function signedInContext(browser: Browser, email: string) {
  const context = await browser.newContext();
  let ok = false;
  let lastStatus = 0;
  for (let attempt = 0; attempt < 4 && !ok; attempt += 1) {
    if (attempt > 0) {
      await new Promise((r) => setTimeout(r, 5_000));
    }
    const res = await context.request.post("/api/auth/sign-in/email", {
      data: { email, password: SEED.password },
    });
    ok = res.ok();
    lastStatus = res.status();
  }
  expect(ok, `sign-in as ${email} (last status ${lastStatus})`).toBe(true);
  return context;
}

test.beforeAll(async () => {
  await seedFixtures();
});

test.afterAll(async () => {
  await cleanFixtures();
});

const seasonPath = (tenantId: string) =>
  `/t/${tenantId}/week-grid?season=${SEED.season}`;

test.describe("tenant A's grid — materialized weeks with policy-derived labels", () => {
  test("the lineage anchor sees the season fully materialized, own line auto", async ({
    browser,
  }) => {
    const context = await signedInContext(browser, SEED.emailA);
    const page = await context.newPage();
    await page.goto(seasonPath(SEED.tenantA));

    const grid = page.getByTestId("week-grid");
    await expect(grid).toBeVisible();
    await expect(grid).toHaveAttribute("data-season-year", String(SEED.season));
    // The whole ISO season present (seeded by the fixture — the grid GET is
    // read-only since M5c): every canonical Tuesday, nothing more (a broken
    // seasonWeekStarts map in the seed breaks this count or the dates below).
    await expect(grid.locator("li[data-week-start]")).toHaveCount(
      SEED.seasonWeekCount,
    );
    await expect(
      grid.locator(`li[data-week-start="${SEED.firstWeek}"]`),
    ).toHaveCount(1);
    await expect(
      grid.locator('li[data-week-start="2027-12-28"]'),
    ).toHaveCount(1);
    await expect(
      page.getByRole("heading", { name: `${SEED.cabinA} — ${SEED.season} season` }),
    ).toBeVisible();

    // The allocated week: lineage shown, stored consent mode displayed, and
    // for the ANCHOR the badge derives to `auto` (policy rule 4a).
    const allocated = grid.locator(`li[data-week-start="${SEED.firstWeek}"]`);
    await expect(allocated).toHaveAttribute("data-allocated", "true");
    await expect(allocated).toHaveAttribute("data-decision", "auto");
    await expect(allocated).toContainText(SEED.lineA);
    await expect(allocated).toContainText("notice");
    await expect(allocated).toContainText("Book now");

    // An untouched week renders as open + first-come `auto` (rule 2).
    const open = grid.locator(`li[data-week-start="${SEED.openWeek}"]`);
    await expect(open).toHaveAttribute("data-allocated", "false");
    await expect(open).toHaveAttribute("data-decision", "auto");
    await expect(open).toContainText("Open");
    await expect(open).toContainText("Book now");

    await context.close();
  });

  test("a member without that line sees the same week as needs-approval", async ({
    browser,
  }) => {
    const context = await signedInContext(browser, SEED.emailC);
    const page = await context.newPage();
    await page.goto(seasonPath(SEED.tenantA));

    // Same URL, same week, DIFFERENT actor: rule 5 (other lineage — a
    // non-anchor member resolves to a null household under the shipped
    // schema) derives `approval`. If the per-actor policy mapping were
    // constant/broken, this badge would match the anchor's and fail.
    const allocated = page
      .getByTestId("week-grid")
      .locator(`li[data-week-start="${SEED.firstWeek}"]`);
    await expect(allocated).toHaveAttribute("data-decision", "approval");
    await expect(allocated).toContainText("Needs approval");
    await expect(allocated).toContainText(SEED.lineA);

    await context.close();
  });
});

test.describe("cross-tenant fail-closed", () => {
  test("anonymous visitors get the 401 page, not data", async ({ page }) => {
    const res = await page.goto(seasonPath(SEED.tenantA));
    expect(res?.status()).toBe(200); // fail-closed message, not a server error
    await expect(page.getByText("Not signed in.")).toBeVisible();
    await expect(page.getByTestId("week-grid")).toHaveCount(0);
  });

  test("tenant B's session on tenant A's route shows no tenant A data", async ({
    browser,
  }) => {
    const context = await signedInContext(browser, SEED.emailB);
    const page = await context.newPage();
    const res = await page.goto(seasonPath(SEED.tenantA));
    expect(res?.status(), "served fail-closed, not crashed").toBe(200);

    await expect(page.getByText("Not a member of this tenant.")).toBeVisible();
    await expect(page.getByTestId("week-grid")).toHaveCount(0);
    // The leak check: none of tenant A's marker strings in the DOM.
    await expect(page.locator("body")).not.toContainText(SEED.cabinA);
    await expect(page.locator("body")).not.toContainText(SEED.lineA);

    await context.close();
  });

  test("a dual member sees exactly the requested tenant's rows per URL", async ({
    browser,
  }) => {
    const context = await signedInContext(browser, SEED.emailD);
    const page = await context.newPage();

    // Tenant A's page for the dual member: A's markers present, B's absent.
    await page.goto(seasonPath(SEED.tenantA));
    await expect(page.getByTestId("week-grid")).toBeVisible();
    await expect(
      page.getByRole("heading", { name: `${SEED.cabinA} — ${SEED.season} season` }),
    ).toBeVisible();
    await expect(page.getByText(SEED.lineA).first()).toBeVisible();
    await expect(page.locator("body")).not.toContainText(SEED.cabinB);
    await expect(page.locator("body")).not.toContainText(SEED.lineB);

    // Tenant B's page in the SAME context: only B's rows. B's season is
    // fully open (nothing allocated), so tenant A's allocated week must not
    // appear at the same week_start — a tenant-scope leak through the pooled
    // request role (GUC/RLS) would surface A's line name right here.
    await page.goto(seasonPath(SEED.tenantB));
    await expect(page.getByTestId("week-grid")).toBeVisible();
    await expect(
      page.getByRole("heading", { name: `${SEED.cabinB} — ${SEED.season} season` }),
    ).toBeVisible();
    await expect(page.locator("body")).not.toContainText(SEED.cabinA);
    await expect(page.locator("body")).not.toContainText(SEED.lineA);
    await expect(
      page.locator(
        `li[data-week-start="${SEED.firstWeek}"][data-allocated="true"]`,
      ),
    ).toHaveCount(0);
    await expect(
      page.locator(`li[data-week-start="${SEED.firstWeek}"]`),
    ).toHaveCount(1); // B's own season is seeded — just fully open

    await context.close();
  });
});

test.describe("week-grid materialization — admin action, member-blind", () => {
  test("the affordance renders for an admin only; members never see it", async ({
    browser,
  }) => {
    // Two sign-ins in this test — give the rate-limiter retry loop headroom.
    test.slow();
    const form = "grid-materialize-form";

    // Member: the grid renders, but NO materialization control does.
    const memberContext = await signedInContext(browser, SEED.emailC);
    const memberPage = await memberContext.newPage();
    await memberPage.goto(seasonPath(SEED.tenantA));
    await expect(memberPage.getByTestId("week-grid")).toBeVisible();
    await expect(memberPage.getByTestId(form)).toHaveCount(0);
    await expect(
      memberPage.getByRole("button", { name: "Materialize season" }),
    ).toHaveCount(0);
    await memberContext.close();

    // Admin: the SAME page now carries the control.
    const adminContext = await signedInContext(browser, SEED.emailA);
    const adminPage = await adminContext.newPage();
    await adminPage.goto(seasonPath(SEED.tenantA));
    await expect(adminPage.getByTestId(form)).toHaveCount(1);
    await expect(
      adminPage.getByRole("button", { name: "Materialize season" }),
    ).toHaveCount(1);
    await adminContext.close();
  });

  test("an admin's POST gap-fills a removed open week (mutation-proven)", async ({
    browser,
  }) => {
    // Delete ONE open week behind the server's back (owner SQL), confirm the
    // grid loses it, then restore it through the REAL action POST. If the
    // action did not genuinely write, the week would stay missing — the count
    // assertion below fails. (The allocated firstWeek is untouched.)
    const sql = postgres(OWNER_URL, { max: 1 });
    try {
      await sql`
        delete from week_reservations
        where tenant_id = ${SEED.tenantA}
          and cabin_id = (select id from cabins
            where name = ${SEED.cabinA} and tenant_id = ${SEED.tenantA})
          and week_start = ${SEED.openWeek}`;
    } finally {
      await sql.end();
    }

    const context = await signedInContext(browser, SEED.emailA);
    const page = await context.newPage();
    await page.goto(seasonPath(SEED.tenantA));

    const grid = page.getByTestId("week-grid");
    const removed = grid.locator(`li[data-week-start="${SEED.openWeek}"]`);
    await expect(removed).toHaveCount(0); // the GET no longer re-materializes

    // The real form POST → the action authorizes, gap-fills, redirects with a
    // notice. Mutation-proven: the deleted week returns ONLY if the action wrote.
    await page.getByRole("button", { name: "Materialize season" }).click();
    await expect(page).toHaveURL(/notice=/);
    await expect(page.getByTestId("grid-notice")).toContainText(
      `Materialized 1 new open week for season ${SEED.season}`,
    );
    await expect(removed).toHaveCount(1);
    await expect(grid.locator("li[data-week-start]")).toHaveCount(
      SEED.seasonWeekCount,
    );

    await context.close();
  });
});
