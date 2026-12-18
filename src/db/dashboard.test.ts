import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createTenantScope, type TenantScope } from "./client";
import {
  listApprovalQueue,
  listMyWeeks,
  listUpcomingBookings,
} from "./dashboard";
import { dropScratch, recreateScratch, type Scratch } from "./testenv";

/**
 * M5a acceptance: the three member-dashboard reads against a REAL Postgres on
 * the scratch-DB pattern of grid.test.ts / bookings.test.ts (same canonical
 * bootstrap, same disposable fictional fixtures universe, PLAN §11).
 *
 * Proves:
 *  1. listMyWeeks returns the viewer's HOUSEHOLD's weeks only — holder state,
 *     cabin, consent mode and the injected-clock upcoming/past flags — with
 *     the anchor-only limitation honest (a non-anchor member gets []), and
 *     every other lineage's weeks invisible;
 *  2. listApprovalQueue lists an unresolved approval request ONLY for the
 *     owning lineage's anchor (the approver gate), merges the pipeline's
 *     events per week (asked-at + producer-stamped deadline), drops malformed
 *     / RLS-invisible week refs fail-closed, survives read receipts, and
 *     resolves out once a durable holder lands;
 *  3. listUpcomingBookings is the tenant-wide CONFIRMED view (holder-set
 *     rows, soonest-first, current-week boundary inclusive), respects the
 *     limit, and never crosses tenants;
 *  4. isolation: predicate-free RLS scans show each tenant only its own rows.
 */

const SCRATCH_DB = "weekroost_m5_test";

// Fixed fictional fixtures (PLAN §11 — demo families only).
const tenantA = "0a0a0a0a-0000-4000-8000-00000000000a";
const tenantB = "0b0b0b0b-0000-4000-8000-00000000000b";
const userA = "1a1a1a1a-0000-4000-8000-00000000000a"; // anchors lineA, admin of A
const userE = "1e1e1e1e-0000-4000-8000-00000000000e"; // anchors lineE, member of A
const userC = "1c1c1c1c-0000-4000-8000-00000000000c"; // plain member of A, NO line
const userX = "1f1f1f1f-0000-4000-8000-00000000000f"; // admin + anchor of tenant B

let cabinA = "";
let cabinB = "";
let lineA = "";
let lineE = "";
let lineBX = "";

// Canonical Tuesday weeks (2027 season + the prior year's last Tuesday).
const PAST = "2026-12-29"; // lineA, held by userA — a past confirmed stay
const W1 = "2027-01-05"; // lineA, held by userA — confirmed, upcoming
const W2 = "2027-01-12"; // lineA, UNHELD — allocated but nobody holds it yet
const W3 = "2027-01-19"; // lineE, held by userE — confirmed, upcoming
const W4 = "2027-01-26"; // lineE, UNHELD — the pending APPROVAL REQUEST target
const W5 = "2027-02-09"; // lineE, UNHELD — second request (resolution proof)
const WB = "2027-02-02"; // tenant B's own confirmed week (leak-check marker)

/** One Wednesday instant inside W1's week — the injected clock for flags. */
const NOW_IN_W1_WEEK = "2027-01-06T12:00:00.000Z";

let scratch: Scratch | undefined;
let seed: Sql | undefined;
let scope: TenantScope | undefined;

/**
 * recreateScratch with the parallel-bootstrap guard the sibling DB suites need
 * (see allocations.test.ts / grid.test.ts): their bootstraps update shared
 * cluster catalog rows and can answer "tuple concurrently updated" when they
 * overlap. Start late + retry the idempotent recreate.
 */
const BOOTSTRAP_SETTLE_MS = 2_500;
const BOOTSTRAP_ATTEMPTS = 8;
async function recreateScratchSerialized(db: string): Promise<Scratch> {
  await new Promise((r) => setTimeout(r, BOOTSTRAP_SETTLE_MS));
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await recreateScratch(db);
    } catch (e) {
      const message = String((e as Error)?.message ?? e);
      if (attempt >= BOOTSTRAP_ATTEMPTS || !/concurrently updated/.test(message)) {
        throw e;
      }
      await new Promise((r) => setTimeout(r, 250 * attempt));
    }
  }
}

/** Insert one delivery row exactly the shape the dispatch layer writes. */
async function seedDelivery(opts: {
  id: string;
  userId: string;
  kind: "approval_requested" | "reminder";
  payloadRef: string;
  createdAt: string;
  dueAt?: string;
  readAt?: string;
}): Promise<void> {
  const payload = {
    title: `${opts.kind === "reminder" ? "Reminder" : "Approval needed"} — week of ${opts.payloadRef.split(":")[2]}`,
    body: "Seeded fixture text.",
    ...(opts.dueAt !== undefined ? { dueAt: opts.dueAt } : {}),
  };
  await seed!.unsafe(
    `insert into notification_deliveries
       (id, tenant_id, user_id, kind, channel, state, payload, payload_ref,
        attempts, last_error, next_attempt_at, dedupe_key, actor_user_id,
        read_at, created_at)
     values ($1, $2, $3, $4, 'in_app', 'delivered', $5::jsonb, $6,
             0, null, null, $7, null, $8, $9)`,
    [
      opts.id,
      tenantA,
      opts.userId,
      opts.kind,
      JSON.stringify(payload),
      opts.payloadRef,
      `${opts.payloadRef.split(":")[2]}:${opts.kind}:in_app:${opts.userId}:${opts.id.slice(-4)}`,
      opts.readAt ?? null,
      opts.createdAt,
    ],
  );
}

beforeAll(async () => {
  scratch = await recreateScratchSerialized(SCRATCH_DB);

  seed = postgres(scratch.ownerUrl, { max: 1 });
  await seed`
    insert into "user" (id, name, email, email_verified) values
      (${userA}, 'ana@example.com', 'ana@example.com', true),
      (${userE}, 'ellie@example.com', 'ellie@example.com', true),
      (${userC}, 'cy@example.com', 'cy@example.com', true),
      (${userX}, 'ximo@example.com', 'ximo@example.com', true)`;
  await seed`
    insert into tenants (id, name, timezone) values
      (${tenantA}, 'Rivera Family', 'America/Mazatlan'),
      (${tenantB}, 'Okafor Family', 'America/Mazatlan')`;
  const cabins: { id: string; tenant_id: string }[] = await seed`
    insert into cabins (tenant_id, name) values
      (${tenantA}, 'Pinecrest Cabin'),
      (${tenantB}, 'Birchwood Cabin')
    returning id, tenant_id`;
  cabinA = cabins.find((c) => c.tenant_id === tenantA)!.id;
  cabinB = cabins.find((c) => c.tenant_id === tenantB)!.id;
  const lines: { id: string; tenant_id: string; name: string }[] = await seed`
    insert into households (tenant_id, name, anchor_user_id) values
      (${tenantA}, 'Rivera — Elena line', ${userA}),
      (${tenantA}, 'Rivera — Mara line', ${userE}),
      (${tenantB}, 'Okafor — Tunde line', ${userX})
    returning id, tenant_id, name`;
  lineA = lines.find((l) => l.tenant_id === tenantA && l.name.includes("Elena"))!.id;
  lineE = lines.find((l) => l.tenant_id === tenantA && l.name.includes("Mara"))!.id;
  lineBX = lines.find((l) => l.tenant_id === tenantB)!.id;
  await seed`
    insert into memberships (tenant_id, user_id, role) values
      (${tenantA}, ${userA}, 'admin'),
      (${tenantA}, ${userE}, 'member'),
      (${tenantA}, ${userC}, 'member'),
      (${tenantB}, ${userX}, 'admin')`;

  // The durable week rows. Allocated lineages carry their stored modes;
  // open/unheld allocated weeks keep their lineage mode (never `denied`).
  await seed`
    insert into week_reservations
      (tenant_id, cabin_id, household_id, owner_user_id, consent_mode, week_start) values
      (${tenantA}, ${cabinA}, ${lineA}, ${userA}, 'notice', ${PAST}),
      (${tenantA}, ${cabinA}, ${lineA}, ${userA}, 'notice', ${W1}),
      (${tenantA}, ${cabinA}, ${lineA}, null,    'notice', ${W2}),
      (${tenantA}, ${cabinA}, ${lineE}, ${userE}, 'auto',   ${W3}),
      (${tenantA}, ${cabinA}, ${lineE}, null,    'auto',   ${W4}),
      (${tenantA}, ${cabinA}, ${lineE}, null,    'auto',   ${W5}),
      (${tenantB}, ${cabinB}, ${lineBX}, ${userX}, 'auto', ${WB})`;

  // The approval-request trail for W4/W5 (lineE's weeks) — what the pipeline
  // leaves behind: the request itself (asked Jan 20), the T−2 d reminder with
  // its producer-stamped deadline (Jan 25), the fan-out copy EVERY member
  // receives (userA's row — the approver gate must still hide it from them),
  // plus the fail-closed companions: a malformed ref and a ref pointing at
  // another tenant's cabin (RLS-invisible under tenant A).
  const ref4 = `booking:${cabinA}:${W4}`;
  const ref5 = `booking:${cabinA}:${W5}`;
  await seedDelivery({
    id: "d4a00000-0000-4000-8000-000000000001",
    userId: userE,
    kind: "approval_requested",
    payloadRef: ref4,
    createdAt: "2027-01-20T09:00:00.000Z",
  });
  await seedDelivery({
    id: "d4a00000-0000-4000-8000-000000000002",
    userId: userE,
    kind: "reminder",
    payloadRef: ref4,
    createdAt: "2027-01-25T09:00:00.000Z",
    dueAt: "2027-02-02T00:00:00.000Z",
  });
  await seedDelivery({
    id: "d4a00000-0000-4000-8000-000000000003",
    userId: userA,
    kind: "reminder",
    payloadRef: ref4,
    createdAt: "2027-01-25T09:00:00.000Z",
    dueAt: "2027-02-02T00:00:00.000Z",
  });
  await seedDelivery({
    id: "d5a00000-0000-4000-8000-000000000004",
    userId: userE,
    kind: "approval_requested",
    payloadRef: ref5,
    createdAt: "2027-02-01T09:00:00.000Z",
  });
  // Fail-closed companions for the approver (both must drop out silently).
  await seedDelivery({
    id: "d4a00000-0000-4000-8000-000000000005",
    userId: userE,
    kind: "reminder",
    payloadRef: "garbage-ref",
    createdAt: "2027-01-26T09:00:00.000Z",
  });
  await seedDelivery({
    id: "d4a00000-0000-4000-8000-000000000006",
    userId: userE,
    kind: "approval_requested",
    payloadRef: `booking:${cabinB}:${WB}`, // another tenant's cabin — invisible here
    createdAt: "2027-01-27T09:00:00.000Z",
  });

  scope = createTenantScope(scratch.appUrl);
}, 90_000);

afterAll(async () => {
  await scope?.end();
  await seed?.end();
  if (scratch) await dropScratch(scratch);
}, 30_000);

describe("listMyWeeks — the household's weeks, nothing wider", () => {
  it("an anchor sees their own line's weeks with holder + flag state", async () => {
    const rows = await listMyWeeks({
      tenantId: tenantA,
      userId: userA,
      now: NOW_IN_W1_WEEK,
      scope: scope!,
    });
    // Ascending: the past stay first, then the current + next weeks.
    expect(rows.map((r) => r.weekStart)).toEqual([PAST, W1, W2]);
    expect(rows[0]).toMatchObject({
      cabinName: "Pinecrest Cabin",
      holderUserId: userA,
      heldByViewer: true,
      consentMode: "notice",
      upcoming: false, // the week ended before the injected clock
    });
    expect(rows[1]).toMatchObject({
      holderUserId: userA,
      heldByViewer: true,
      upcoming: true,
    });
    expect(rows[2]).toMatchObject({
      holderUserId: null,
      heldByViewer: false,
      upcoming: true, // allocated but unheld — still the line's week
    });
  });

  it("a second anchor sees ONLY their own line's weeks", async () => {
    const rows = await listMyWeeks({
      tenantId: tenantA,
      userId: userE,
      now: NOW_IN_W1_WEEK,
      scope: scope!,
    });
    expect(rows.map((r) => r.weekStart)).toEqual([W3, W4, W5]);
    for (const row of rows) {
      expect(row.cabinName).toBe("Pinecrest Cabin");
      expect(row.consentMode).toBe("auto");
    }
    expect(rows[0].heldByViewer).toBe(true); // userE holds W3
    // No lineA week leaked into the second line's view.
    expect(rows.map((r) => r.weekStart)).not.toContain(W1);
  });

  it("a non-anchor member gets the honest empty list (schema limitation)", async () => {
    // getActorFacts resolves no household for a non-anchor member — the panel
    // must NOT widen to tenant-wide weeks to fill the gap.
    const rows = await listMyWeeks({
      tenantId: tenantA,
      userId: userC,
      now: NOW_IN_W1_WEEK,
      scope: scope!,
    });
    expect(rows).toEqual([]);
  });

  it("rejects a malformed injected clock instead of guessing", async () => {
    await expect(
      listMyWeeks({ tenantId: tenantA, userId: userA, now: "nope", scope: scope! }),
    ).rejects.toThrow(/parseable ISO 8601/);
  });
});

describe("listApprovalQueue — requests the viewer must answer", () => {
  it("lists the unresolved requests for the owning line's ANCHOR only", async () => {
    const rows = await listApprovalQueue({
      tenantId: tenantA,
      userId: userE,
      scope: scope!,
    });
    // Soonest-week-first; the two events on W4 merge into ONE entry.
    expect(rows.map((r) => r.weekStart)).toEqual([W4, W5]);
    expect(rows[0]).toMatchObject({
      cabinName: "Pinecrest Cabin",
      requestedAt: new Date("2027-01-20T09:00:00.000Z"), // the FIRST ask
      dueAt: "2027-02-02T00:00:00.000Z", // the reminder's stamped deadline
      eventCount: 2,
    });
    expect(rows[1]).toMatchObject({ eventCount: 1, dueAt: null });
  });

  it("hides the request from a member who is not its approver — even with a row", async () => {
    // userA RECEIVES the fan-out reminder for W4 (the real default audience),
    // but is not lineE's anchor: the approver gate must still hide it.
    const rows = await listApprovalQueue({
      tenantId: tenantA,
      userId: userA,
      scope: scope!,
    });
    expect(rows).toEqual([]);
  });

  it("shows nothing to a plain member with no lineage rows", async () => {
    const rows = await listApprovalQueue({
      tenantId: tenantA,
      userId: userC,
      scope: scope!,
    });
    expect(rows).toEqual([]);
  });

  it("drops malformed and cross-tenant week refs fail-closed", async () => {
    // The fixture seeds a garbage ref and a ref at another tenant's cabin FOR
    // userE; neither may surface (the exact-length assertion above proves it —
    // re-asserted here explicitly so a future refactor cannot pass vacuously).
    const rows = await listApprovalQueue({
      tenantId: tenantA,
      userId: userE,
      scope: scope!,
    });
    const refs = rows.flatMap((r) => [r.weekStart]);
    expect(refs).toHaveLength(2);
    expect(refs).not.toContain("garbage-ref");
    expect(refs.every((w) => w !== WB)).toBe(true); // tenant B's week never leaks
  });

  it("read receipts do not clear a request — only a resolved week does", async () => {
    // Mark both W4 rows read (the inbox receipt mechanism) …
    await seed!`
      update notification_deliveries set read_at = now()
      where id in ('d4a00000-0000-4000-8000-000000000001',
                   'd4a00000-0000-4000-8000-000000000002')`;
    const stillThere = await listApprovalQueue({
      tenantId: tenantA,
      userId: userE,
      scope: scope!,
    });
    expect(stillThere.map((r) => r.weekStart)).toContain(W4);

    // … then land the confirm commit (a durable holder) — THAT resolves it.
    await seed!`
      update week_reservations set owner_user_id = ${userE}
      where tenant_id = ${tenantA} and cabin_id = ${cabinA} and week_start = ${W5}`;
    const after = await listApprovalQueue({
      tenantId: tenantA,
      userId: userE,
      scope: scope!,
    });
    expect(after.map((r) => r.weekStart)).toEqual([W4]); // W5 resolved out

    // Restore the fixture so later suites see the pristine season.
    await seed!`
      update week_reservations set owner_user_id = null
      where tenant_id = ${tenantA} and cabin_id = ${cabinA} and week_start = ${W5}`;
  });
});

describe("listUpcomingBookings — the tenant's confirmed view", () => {
  it("returns confirmed bookings soonest-first, excluding unheld + past weeks", async () => {
    const rows = await listUpcomingBookings({
      tenantId: tenantA,
      userId: userA,
      now: NOW_IN_W1_WEEK,
      scope: scope!,
    });
    expect(rows.map((r) => r.weekStart)).toEqual([W1, W3]);
    expect(rows[0]).toMatchObject({
      cabinName: "Pinecrest Cabin",
      holderUserId: userA,
      heldByViewer: true,
    });
    expect(rows[1]).toMatchObject({
      holderUserId: userE,
      heldByViewer: false,
    });
    // PAST (ended) and W2/W4/W5 (no holder) are absent by construction.
  });

  it("respects the limit", async () => {
    const rows = await listUpcomingBookings({
      tenantId: tenantA,
      userId: userA,
      now: NOW_IN_W1_WEEK,
      limit: 1,
      scope: scope!,
    });
    expect(rows.map((r) => r.weekStart)).toEqual([W1]);
  });

  it("treats the current week's Tuesday as still upcoming, the next Tuesday as past", async () => {
    // Exactly ON the Tuesday of W1's week: W1 is still upcoming …
    const onTuesday = await listUpcomingBookings({
      tenantId: tenantA,
      userId: userA,
      now: "2027-01-05T00:00:00.000Z",
      scope: scope!,
    });
    expect(onTuesday.map((r) => r.weekStart)).toContain(W1);

    // … and once the clock reaches the NEXT Tuesday, W1 has ended.
    const nextTuesday = await listUpcomingBookings({
      tenantId: tenantA,
      userId: userA,
      now: "2027-01-12T00:00:00.000Z",
      scope: scope!,
    });
    expect(nextTuesday.map((r) => r.weekStart)).not.toContain(W1);
    expect(nextTuesday.map((r) => r.weekStart)).toEqual([W3]);
  });

  it("never crosses tenants — B sees only B's confirmed week", async () => {
    const rows = await listUpcomingBookings({
      tenantId: tenantB,
      userId: userX,
      now: NOW_IN_W1_WEEK,
      scope: scope!,
    });
    expect(rows.map((r) => r.weekStart)).toEqual([WB]);
    expect(rows[0].cabinName).toBe("Birchwood Cabin");
    expect(rows[0].heldByViewer).toBe(true);
  });
});

describe("isolation (RLS)", () => {
  it("predicate-free RLS scan: each tenant sees none of the other's rows", async () => {
    const aScan = await scope!.withTenant(tenantA, (tx) =>
      tx`select id from week_reservations`,
    );
    expect(aScan.length).toBeGreaterThan(0); // A's own rows are visible to A
    const bScan = await scope!.withTenant(tenantB, (tx) =>
      tx`select id from week_reservations`,
    );
    const aIds = new Set(aScan.map((r) => r.id));
    for (const row of bScan) {
      expect(aIds.has(row.id)).toBe(false); // B's rows never appear in A's scan
    }
    expect(bScan).toHaveLength(1); // exactly B's one week
  });

  it("a foreign tenant's dashboard reads return nothing of the host tenant", async () => {
    // tenant B's scope asking for tenant A's ids: membership-gated reads fail
    // closed (empty), and tenant-B-scoped reads surface ONLY B's own rows —
    // never one of A's weeks (RLS hides them even with the filter removed).
    const my = await listMyWeeks({
      tenantId: tenantB,
      userId: userA, // not a member of B
      now: NOW_IN_W1_WEEK,
      scope: scope!,
    });
    expect(my).toEqual([]);
    const approvals = await listApprovalQueue({
      tenantId: tenantB,
      userId: userA,
      scope: scope!,
    });
    expect(approvals).toEqual([]);
    const upcoming = await listUpcomingBookings({
      tenantId: tenantB,
      userId: userX,
      now: NOW_IN_W1_WEEK,
      scope: scope!,
    });
    expect(upcoming.map((r) => r.weekStart)).toEqual([WB]); // B's own only
    expect(upcoming.map((r) => r.weekStart)).not.toContain(W1); // none of A's
  });
});