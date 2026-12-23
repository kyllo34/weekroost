/**
 * The tenant-page navigation (M5a Phase 0 — the M4 handoff assigns inbox/DLQ
 * navigation to whichever milestone owns the tenant-page index; that is the
 * member-dashboard milestone). Presentation only, same contract as
 * `inbox.tsx` / `dlq.tsx` / `week-grid.tsx`: plain Server Components with
 * fully-resolved props, no client state and no next/* runtime APIs, so they
 * render on the server AND are unit-testable by static-markup rendering on
 * the Vitest node lane.
 *
 * Gating mirror: the Annual-draft TRIGGER and the DLQ links render ONLY for
 * the `admin` role — the same verdict `authorizeAdmin()` applies at their
 * routes (`src/app/t/[tenantId]/draft/admin`, `src/app/t/[tenantId]/dlq`) and
 * their actions. This is display-layer redundancy, NOT the boundary: a member
 * who types either gated URL still gets the fail-closed 403 message. The draft
 * BOARD entry (`/t/[tenantId]/draft`) is member-visible — every member has a
 * nav path to the receipts projection they legitimately use (M5c ruling, M5b-2
 * follow-up: the member board and the admin trigger are SEPARATE entries,
 * mirroring their separate route gates). Routes render this AFTER their
 * authorize step, so an unauthenticated or non-member visitor never sees a
 * nav at all.
 */

import type { TenantRole } from "../lib/authz";
import { SignOutButton } from "./sign-out-button";

export interface TenantNavProps {
  tenantId: string;
  /** The viewer's resolved role (TenantContext) — decides the admin-only
   *  entries (the annual-draft trigger and the DLQ). */
  role: TenantRole;
}

interface NavLink {
  href: string;
  label: string;
  /** Admin-only entries (mirror authorizeAdmin's gate at the route). */
  adminOnly?: boolean;
}

/** The full tenant surface set: the draft BOARD is member-visible (its route
 *  gate is authorizeTenant), while the annual-draft TRIGGER and the DLQ entries
 *  are owner/admin tooling (their route gates are authorizeAdmin — these entries
 *  mirror those gates at display layer only). */
function navLinks(tenantId: string): NavLink[] {
  return [
    { href: `/t/${tenantId}`, label: "Dashboard" },
    { href: `/t/${tenantId}/week-grid`, label: "Week grid" },
    { href: `/t/${tenantId}/inbox`, label: "Inbox" },
    { href: `/t/${tenantId}/draft`, label: "Draft board" },
    { href: `/t/${tenantId}/draft/admin`, label: "Annual draft", adminOnly: true },
    { href: `/t/${tenantId}/dlq`, label: "Deliveries & DLQ", adminOnly: true },
  ];
}

export function TenantNav({ tenantId, role }: TenantNavProps) {
  const links = navLinks(tenantId).filter(
    (link) => !link.adminOnly || role === "admin",
  );
  return (
    <nav aria-label="Tenant pages" data-testid="tenant-nav" data-role={role}>
      <ul className="mb-6 flex flex-wrap gap-2">
        {links.map((link) => (
          <li key={link.href}>
            <a
              href={link.href}
              data-testid="tenant-nav-link"
              data-href={link.href}
              className="rounded-full bg-black/5 px-3 py-1 text-sm text-zinc-600 hover:bg-black/10 dark:bg-white/10 dark:text-zinc-300 dark:hover:bg-white/15"
            >
              {link.label}
            </a>
          </li>
        ))}
        {/* Sign-out control (M6a-2): a client button, not a link — it POSTs
            to better-auth's sign-out endpoint and lands back at `/`. */}
        <li>
          <SignOutButton />
        </li>
      </ul>
    </nav>
  );
}