import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, it } from "vitest";

import { TenantNav } from "./tenant-nav";

/**
 * Component/contract tests for the tenant navigation (M5a Phase 0; M5c ruling
 * splits the draft entries), same lane as inbox.test.tsx: presentational Server
 * Components rendered to static markup on the Vitest node runner. The gating
 * contract under test: members see the member-visible set INCLUDING the draft
 * board (`/draft` — its route gate is authorizeTenant), while ONLY admins see
 * the annual-draft TRIGGER (`/draft/admin`) and the DLQ entry (the display-layer
 * mirror of authorizeAdmin — the route itself stays the real boundary).
 */

const TENANT = "e2e0e2e0-0000-4000-8000-00000000000a";

describe("TenantNav", () => {
  it("shows the member-visible set (draft board included) without the admin entries for a member", () => {
    const html = renderToStaticMarkup(
      <TenantNav tenantId={TENANT} role="member" />,
    );
    expect(html).toContain('data-testid="tenant-nav"');
    expect(html).toContain('data-role="member"');

    const hrefs = [...html.matchAll(/data-href="([^"]+)"/g)].map((m) => m[1]);
    expect(hrefs).toEqual([
      `/t/${TENANT}`,
      `/t/${TENANT}/week-grid`,
      `/t/${TENANT}/inbox`,
      `/t/${TENANT}/draft`,
    ]);
    // The member has a nav path to the board they legitimately use …
    expect(html).toContain("Draft board");
    // … but neither admin-only entry renders for them.
    expect(html).not.toContain(`/t/${TENANT}/draft/admin`);
    expect(html).not.toContain(`/t/${TENANT}/dlq`);
    expect(html).not.toContain("Annual draft");
    expect(html).not.toContain("Deliveries &amp; DLQ");
  });

  it("adds the admin-only trigger and DLQ entries for an admin", () => {
    const html = renderToStaticMarkup(
      <TenantNav tenantId={TENANT} role="admin" />,
    );
    expect(html).toContain('data-role="admin"');

    const hrefs = [...html.matchAll(/data-href="([^"]+)"/g)].map((m) => m[1]);
    expect(hrefs).toEqual([
      `/t/${TENANT}`,
      `/t/${TENANT}/week-grid`,
      `/t/${TENANT}/inbox`,
      `/t/${TENANT}/draft`,
      `/t/${TENANT}/draft/admin`,
      `/t/${TENANT}/dlq`,
    ]);
    // The labels survive HTML escaping in static markup; the board and the
    // trigger are SEPARATE entries pointing at their separate routes.
    expect(html).toContain("Draft board");
    expect(html).toContain("Annual draft");
    expect(html).toContain("Deliveries &amp; DLQ");
  });

  it("keeps every link tenant-scoped (no cross-tenant href)", () => {
    const other = "e2e0e2e0-0000-4000-8000-00000000000b";
    const html = renderToStaticMarkup(
      <TenantNav tenantId={TENANT} role="admin" />,
    );
    expect(html).not.toContain(other);
  });
});