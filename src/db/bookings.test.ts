import { randomUUID } from "node:crypto";

import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createTenantScope, type TenantScope } from "./client";
import {
  bookWeek,
  BookingConflictError,
  BookingDeniedError,
  finalizeBooking,
  releaseBooking,
} from "./bookings";
import { allocateWeeks, InvalidWeekError } from "./allocations";
import { dropScratch, recreateScratch, type Scratch } from "./testenv";

/**
 * M3b acceptance: the booking service over the EXISTING week_reservations
 * table, against a REAL Postgres on the scratch-DB pattern of
 * allocations.test.ts / grid.test.ts (same canonical bootstrap, same
 * disposable fictional fixtures, PLAN §11).
 *
 * Proves (PLAN §3/§9):
 *  1. bookWeek RE-EVALUATES policy server-side (badges are display-only —
 *     M2c follow-up #4): an open week is `auto` first-come for any member and
 *     sets the owner immediately; the lineage anchor on their own line's week
 *     is `auto`;
 *  2. a week already held by another member fails with the typed
 *     BookingConflictError (the (tenant, cabin, week_start) guard of §9);
 *  3. a pending decision (approval here) writes NOTHING — pinned by freezing the
 *     row's `updated_at` and asserting it is byte-for-byte unchanged after the
 *     call — and returns the started machine state; pending booking state is
 *     durable workflow state (M3c), never a DB column;
 *  4. finalizeBooking is idempotent against the same owner, conflicts against a
 *     competing owner, and re-evaluates policy at finalize time (a non-member's
 *     finalize is denied, nothing written);
 *  5. releaseBooking clears the owner only for the holder or the governing
 *     lineage anchor — TWO are reachable under the shipped schema (rule 3,
 *     holder self-held; rule 4a, the lineage anchor). Rule 4b (a same-line
 *     tenant admin who is not the anchor/held-by) is NOT reachable here for the
 *     same reason `notice` is not: `getActorFacts` never sets `householdId` for
 *     a non-anchor, so no non-holder admin resolves to the week's lineage. It is
 *     implemented and proven in the pure machine's rule set; the DB arm arrives
 *     with the user→household link. (An OPEN week — no lineage — is holder-only.)
 *  6. releaseBooking's optimistic-owner guard: a governance release that races a
 *     competing claim (a new holder committed after the permission read) returns
 *     `false` and leaves the NEW holder intact — never a lost update;
 *  7. isolation: a foreign-tenant finalize cannot move A's week (RLS), a
 *     foreign tenant books only its OWN weeks, and a predicate-free RLS scan
 *     over every booking write shows A none of B's rows.
 *
 * Schema limitation honored (src/db/grid.ts header): through `getActorFacts`
 * only a lineage ANCHOR resolves to a household, so the `notice` decision AND
 * the rule-4b release arm are not reachable through the service until a
 * user→household link exists — every own-line claim is `auto` (anchor) and
 * every other-line claim is `approval`. The `notice` lifecycle and rule 4b are
 * proven in the pure machine (src/domain/booking.ts).
 *
 * Requires `npm run services:up`; disposable dev credentials.
 */

const SCRATCH_DB = "weekroost_m3b_test";

// Canonical Tuesday weeks (PLAN §3). 2027-01-05 is the 2027 season start.
const W1 = "2027-01-05"; // open — auto claim / competing / RLS scan
const W2 = "2027-01-12"; // allocated (notice) — anchor auto + pending approval
const W3 = "2027-01-19"; // open — foreign finalize / denied finalize
const W4 = "2027-01-26"; // open — denied actor / release no-op
const W5 = "2027-02-02"; // open — finalize lifecycle
const W6 = "2027-02-09"; // allocated + owner (release: anchor)
const W7 = "2027-02-16"; // allocated + owner (release: holder / denied)
const W8 = "2027-02-23"; // allocated + owner (release: governance race guard)
const WEDNESDAY = "2027-01-06"; // a non-Tuesday

let scratch: Scratch | undefined;
let seed: Sql | undefined;
let scope: TenantScope | undefined;

// Fixed ids keep the assertions readable (same fixture ids as the sibling
// DB suites). Fictional identities only (PLAN §11).
const tenantA = "0a0a0a0a-0000-4000-8000-00000000000a";
const tenantB = "0b0b0b0b-0000-4000-8000-00000000000b";
const userA = "1a1a1a1a-0000-4000-8000-00000000000a"; // anchors line A, admin
const userB = "1b1b1b1b-0000-4000-8000-00000000000b"; // anchors line B, admin
const userC = "1c1c1c1c-0000-4000-8000-00000000000c"; // plain member of A, no line
const userD = "1d1d1d1d-0000-4000-8000-00000000000d"; // plain member of A (race fixture)
let cabinA = "";
let householdA = "";

// Isolation fixtures: a fully separate tenant whose booking writes must never
// appear in tenant A's predicate-free scan (a distinct tenant, not the shared
// tenantB, so A's own rows stay a clean superset for the disjointness check).
const isoTenantB = randomUUID();
const isoUserB = randomUUID();
let isoCabinB = "";

const book = (
  tenantId: string,
  cabinId: string,
  weekStart: string,
  actorUserId: string,
) => bookWeek({ tenantId, cabinId, weekStart, actorUserId, scope: scope! });

const finalize = (
  tenantId: string,
  cabinId: string,
  weekStart: string,
  actorUserId: string,
) =>
  finalizeBooking({ tenantId, cabinId, weekStart, actorUserId, scope: scope! });

const release = (
  tenantId: string,
  cabinId: string,
  weekStart: string,
  actorUserId: string,
) =>
  releaseBooking({ tenantId, cabinId, weekStart, actorUserId, scope: scope! });

/** Read a week row's holder straight from the DB (bypasses the service). */
async function ownerOf(cabinId: string, weekStart: string): Promise<string | null> {
  const rows = await scope!.withTenant(tenantA, (tx) =>
    tx`select owner_user_id from week_reservations
        where cabin_id = ${cabinId} and week_start = ${weekStart}`,
  );
  return rows[0]?.owner_user_id ?? null;
}

/** The `updated_at` of a week row as an ISO string — the M3b "zero writes"
 *  proof pin: every service write goes through drizzle, whose `$onUpdate` bumps
 *  this column, so a call that must not touch the row leaves it byte-for-byte
 *  unchanged. */
async function updatedAtOf(cabinId: string, weekStart: string): Promise<string> {
  const rows = await scope!.withTenant(tenantA, (tx) =>
    tx`select updated_at from week_reservations
        where cabin_id = ${cabinId} and week_start = ${weekStart}`,
  );
  return new Date(rows[0].updated_at).toISOString();
}

/** Pin a week row's `updated_at` to a fixed sentinel so a later service call
 *  that writes would observably change it (raw UPDATE: this is fixture setup,
 *  deliberately outside the drizzle path whose `$onUpdate` we are observing). */
async function freezeUpdatedAt(
  cabinId: string,
  weekStart: string,
  at: Date,
): Promise<void> {
  await scope!.withTenant(tenantA, (tx) =>
    tx`update week_reservations set updated_at = ${at}
        where cabin_id = ${cabinId} and week_start = ${weekStart}`,
  );
}

const SENTINEL_UPDATED_AT = new Date("2001-02-03T04:05:06.000Z");

/**
 * recreateScratch with the parallel-bootstrap guard the sibling DB suites need
 * (see allocations.test.ts): their bootstraps update shared cluster catalog
 * rows and can answer "tuple concurrently updated" when they overlap.
 */
const BOOTSTRAP_SETTLE_MS = 3_000;
const BOOTSTRAP_ATTEMPTS = 8;
async function recreateScratchSerialized(db: string): Promise<Scratch> {
  await new Promise((r) => setTimeout(r, BOOTSTRAP_SETTLE_MS));
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await recreateScratch(db);
    } catch (e) {
      const message = String((e as Error)?.message ?? e);
      if (
        attempt >= BOOTSTRAP_ATTEMPTS ||
        !/concurrently updated/.test(message)
      ) {
        throw e;
      }
      await new Promise((r) => setTimeout(r, 250 * attempt));
    }
  }
}

beforeAll(async () => {
  scratch = await recreateScratchSerialized(SCRATCH_DB);

  seed = postgres(scratch.ownerUrl, { max: 1 });
  await seed`
    insert into "user" (id, name, email, email_verified) values
      (${userA}, 'ana@example.com', 'ana@example.com', true),
      (${userB}, 'beau@example.com', 'beau@example.com', true),
      (${userC}, 'cy@example.com', 'cy@example.com', true),
      (${userD}, 'dee@example.com', 'dee@example.com', true)`;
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
  const lineages: { id: string; tenant_id: string }[] = await seed`
    insert into households (tenant_id, name, anchor_user_id) values
      (${tenantA}, 'Rivera — Elena line', ${userA}),
      (${tenantB}, 'Okafor — Tunde line', ${userB})
    returning id, tenant_id`;
  householdA = lineages.find((h) => h.tenant_id === tenantA)!.id;
  await seed`
    insert into memberships (tenant_id, user_id, role) values
      (${tenantA}, ${userA}, 'admin'),
      (${tenantA}, ${userC}, 'member'),
      (${tenantA}, ${userD}, 'member'),
      (${tenantB}, ${userB}, 'admin')`;

  // Open weeks (the M2c materialization shape: household NULL, auto) on A's
  // cabin for the weeks the tests claim, so a first-come booking has a row.
  // W2 / W6 / W7 are NOT open here — they are allocated/owned per test.
  await seed`
    insert into week_reservations (tenant_id, cabin_id, week_start, consent_mode)
    values
      (${tenantA}, ${cabinA}, ${W1}, 'auto'),
      (${tenantA}, ${cabinA}, ${W3}, 'auto'),
      (${tenantA}, ${cabinA}, ${W4}, 'auto'),
      (${tenantA}, ${cabinA}, ${W5}, 'auto')`;

  // Isolation fixtures: a fully separate tenant with its own cabin + one open
  // week, so B's booking writes never touch A's rows.
  await seed`
    insert into "user" (id, name, email, email_verified)
    values (${isoUserB}, 'isol@example.com', 'isol@example.com', true)`;
  await seed`
    insert into tenants (id, name, timezone)
    values (${isoTenantB}, 'Isolation Family', 'UTC')`;
  const isoCabins: { id: string }[] = await seed`
    insert into cabins (tenant_id, name) values (${isoTenantB}, 'Isolation Cabin')
    returning id`;
  isoCabinB = isoCabins[0].id;
  await seed`
    insert into memberships (tenant_id, user_id, role)
    values (${isoTenantB}, ${isoUserB}, 'admin')`;
  await seed`
    insert into week_reservations (tenant_id, cabin_id, week_start, consent_mode)
    values (${isoTenantB}, ${isoCabinB}, ${W1}, 'auto')`;

  scope = createTenantScope(scratch.appUrl);
}, 90_000);

afterAll(async () => {
  await scope?.end();
  await seed?.end();
  if (scratch) await dropScratch(scratch);
}, 30_000);

describe("bookWeek — auto claim (PLAN §3 rows 1 & 4)", () => {
  it("a member claims an open week: auto, confirmed, owner set", async () => {
    const state = await book(tenantA, cabinA, W1, userC);
    expect(state).toMatchObject({ status: "confirmed", decision: "auto" });
    expect(await ownerOf(cabinA, W1)).toBe(userC);
  });

  it("a re-book by the holder is an idempotent auto (no-op)", async () => {
    const state = await book(tenantA, cabinA, W1, userC);
    expect(state.status).toBe("confirmed");
    expect(await ownerOf(cabinA, W1)).toBe(userC);
  });

  it("a competing member on a now-held week hits BookingConflictError", async () => {
    // W1 is held by userC. The anchor userA also resolves to `auto` for an OPEN
    // week (rule 2, first-come) but the conditional UPDATE (owner IS NULL) finds
    // the row already owned → the §9 conflict. Exactly one holder survives.
    const err = await book(tenantA, cabinA, W1, userA).catch((e) => e);
    expect(err).toBeInstanceOf(BookingConflictError);
    expect((err as BookingConflictError).weekStart).toBe(W1);
    expect(await ownerOf(cabinA, W1)).toBe(userC);
  });
});

describe("bookWeek — server-side policy, badges are display-only (§3)", () => {
  beforeAll(async () => {
    // Allocate W2 to line A with the `notice` lineage mode.
    await allocateWeeks({
      tenantId: tenantA,
      cabinId: cabinA,
      householdId: householdA,
      weekStarts: [W2],
      consentMode: "notice",
      scope: scope!,
    });
  });

  it("the lineage anchor on their own line's week is auto → owner set", async () => {
    const state = await book(tenantA, cabinA, W2, userA); // rule 4a
    expect(state).toMatchObject({ status: "confirmed", decision: "auto" });
    expect(await ownerOf(cabinA, W2)).toBe(userA);
  });

  it("a pending decision writes nothing and returns the started state", async () => {
    // W2 is now held by userA. userC (a non-anchor member with a null household
    // — the documented schema limitation) is a different derived lineage → rule
    // 5 `approval`. A pending decision must NOT write.
    //
    // Pin the "zero writes" contract at the row, not just the holder: freeze
    // updated_at to a sentinel first. Any drizzle write (claimOwner's update)
    // would bump it via the schema's $onUpdate, so an unchanged updated_at after
    // the call proves NO write happened — not merely that the owner still reads
    // as userA.
    await freezeUpdatedAt(cabinA, W2, SENTINEL_UPDATED_AT);
    const before = await updatedAtOf(cabinA, W2);
    expect(before).toBe(SENTINEL_UPDATED_AT.toISOString());

    const state = await book(tenantA, cabinA, W2, userC);
    expect(state).toMatchObject({
      status: "awaiting_approval",
      decision: "approval",
    });

    expect(await ownerOf(cabinA, W2)).toBe(userA);
    expect(await updatedAtOf(cabinA, W2)).toBe(before); // byte-for-byte unchanged
  });

  it("a denied actor is refused with the policy reason", async () => {
    // userB is not a member of tenant A → not_a_member, nothing written.
    const err = await book(tenantA, cabinA, W4, userB).catch((e) => e);
    expect(err).toBeInstanceOf(BookingDeniedError);
    expect((err as BookingDeniedError).reason).toBe("not_a_member");
    expect(await ownerOf(cabinA, W4)).toBeNull();
  });
});

describe("finalizeBooking — idempotent owner-set, re-evaluated (§3)", () => {
  it("finalizing an open week for an eligible actor sets the owner", async () => {
    const state = await finalize(tenantA, cabinA, W5, userC);
    expect(state).toMatchObject({ status: "confirmed", decision: "auto" });
    expect(await ownerOf(cabinA, W5)).toBe(userC);
  });

  it("finalizing again by the same owner is a no-op (idempotent)", async () => {
    const state = await finalize(tenantA, cabinA, W5, userC);
    expect(state.status).toBe("confirmed");
    expect(await ownerOf(cabinA, W5)).toBe(userC);
  });

  it("a competing finalize is a conflict (the first holder keeps it)", async () => {
    const err = await finalize(tenantA, cabinA, W5, userA).catch((e) => e);
    expect(err).toBeInstanceOf(BookingConflictError);
    expect(await ownerOf(cabinA, W5)).toBe(userC);
  });

  it("re-evaluates policy at finalize time — a non-member is denied", async () => {
    // W3 is an open week with no holder; userB (not a member of A) cannot
    // finalize it, and nothing is written.
    const err = await finalize(tenantA, cabinA, W3, userB).catch((e) => e);
    expect(err).toBeInstanceOf(BookingDeniedError);
    expect(await ownerOf(cabinA, W3)).toBeNull();
  });
});

describe("releaseBooking — permission + optimistic-owner guard", () => {
  beforeAll(async () => {
    await seed!`
      insert into week_reservations (tenant_id, cabin_id, household_id, week_start, consent_mode, owner_user_id)
      values
        (${tenantA}, ${cabinA}, ${householdA}, ${W6}, 'notice', ${userA}),
        (${tenantA}, ${cabinA}, ${householdA}, ${W7}, 'notice', ${userC}),
        (${tenantA}, ${cabinA}, ${householdA}, ${W8}, 'notice', ${userC})`;
    // W8 keeps holder = userC so the ANCHOR userA GOVERNS it as a non-holder —
    // the governance path the optimistic-owner race guard protects (the same
    // lost-update class claimOwner avoids on claim).
  });

  it("the holder releases their own week (rule 3)", async () => {
    expect(await release(tenantA, cabinA, W7, userC)).toBe(true);
    expect(await ownerOf(cabinA, W7)).toBeNull();
  });

  it("the lineage anchor releases their line's week (rule 4a)", async () => {
    expect(await release(tenantA, cabinA, W6, userA)).toBe(true);
    expect(await ownerOf(cabinA, W6)).toBeNull();
  });

  it("an unrelated member is denied a release they don't govern", async () => {
    // userA (the anchor) takes W7, then userC (plain member — not the holder,
    // not the anchor) tries to release it → denied, the holder keeps it.
    await finalize(tenantA, cabinA, W7, userA);
    expect(await ownerOf(cabinA, W7)).toBe(userA);
    const err = await release(tenantA, cabinA, W7, userC).catch((e) => e);
    expect(err).toBeInstanceOf(BookingDeniedError);
    expect(await ownerOf(cabinA, W7)).toBe(userA);
  });

  it("releasing an unheld week is a no-op (false), never an error", async () => {
    expect(await release(tenantA, cabinA, W4, userA)).toBe(false);
  });

  it("a governance release that races a fresh claim returns false; the new holder survives (I-1)", async () => {
    // The optimistic-owner guard: the anchor userA GOVERNS W8 but is not its
    // holder (holder = userC). We interleave so a competing claim commits AFTER
    // the release's permission read but BEFORE its clear:
    //   (1) a competing transaction re-points W8's owner userC → userD and stays
    //       OPEN — holding the row lock uncommitted. The release's plain read
    //       (MVCC) still sees userC, so it decides "govern, clear userC";
    //   (2) the release's UPDATE then blocks on the held row lock;
    //   (3) the competitor commits (owner now userD);
    //   (4) the release's UPDATE re-checks its guarded WHERE (owner = the
    //       snapshotted userC) against the committed row → zero rows matched →
    //       release returns false and userD's fresh claim SURVIVES.
    // Without the owner match in the WHERE this would be a lost update: userA's
    // stale-snapshot release would clear the new holder userD.
    let releaseHold!: () => void;
    const holdGate = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    const holding = scope!.withTenant(tenantA, async (tx) => {
      await tx`
        update week_reservations set owner_user_id = ${userD}
        where cabin_id = ${cabinA} and week_start = ${W8}`;
      await holdGate; // keep the transaction — and its row lock — open
    });

    // (2) The governance release. Attach settle handlers immediately so the
    // eventual result is never "unhandled" while we drive the interleave.
    const releasing = release(tenantA, cabinA, W8, userA).then(
      (released) => ({ ok: true as const, released }),
      (err: unknown) => ({ ok: false as const, err }),
    );

    // (3) Wait until Postgres reports the release's UPDATE actively waiting on a
    //     lock — proof its permission read ran and its guarded UPDATE is the one
    //     blocked on the held row. Bounded so a wrong-branch slip fails loudly.
    const sentinel = postgres(scratch!.appUrl, { max: 1 });
    try {
      let blocked = false;
      for (let i = 0; i < 200 && !blocked; i += 1) {
        const waiting = await sentinel`
          select pid from pg_stat_activity
          where datname = current_database()
            and pid <> pg_backend_pid()
            and state = 'active'
            and wait_event_type = 'Lock'
            and query ~* 'update'
            and query ~* 'week_reservations'`;
        if (waiting.length > 0) blocked = true;
        else await new Promise((r) => setTimeout(r, 25));
      }
      expect(
        blocked,
        "the release's guarded UPDATE should have reached and blocked on the held row",
      ).toBe(true);

      // (4) Commit the competitor: the blocked UPDATE now observes owner=userD.
      releaseHold();
      await holding;
    } finally {
      await sentinel.end();
    }

    const result = await releasing;
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("release unexpectedly threw");
    expect(result.released).toBe(false); // released underneath us — no clobber
    expect(await ownerOf(cabinA, W8)).toBe(userD); // the fresh holder survives
  });
});

describe("Tuesday validation (PLAN §3)", () => {
  it("a non-Tuesday week_start is rejected before any read or write", async () => {
    const err = await book(tenantA, cabinA, WEDNESDAY, userC).catch((e) => e);
    expect(err).toBeInstanceOf(InvalidWeekError);
    expect((err as InvalidWeekError).weekStarts).toEqual([WEDNESDAY]);
  });
});

describe("isolation (RLS)", () => {
  it("a foreign tenant cannot finalize into another tenant's week", async () => {
    // tenantB's scope + tenant A's cabin: RLS hides A's row → the week is
    // "not found here" → conflict, and A's row is untouched.
    const err = await finalize(tenantB, cabinA, W3, userB).catch((e) => e);
    expect(err).toBeInstanceOf(BookingConflictError);
    expect(await ownerOf(cabinA, W3)).toBeNull();
  });

  it("a foreign tenant books only its OWN open week", async () => {
    const state = await book(isoTenantB, isoCabinB, W1, isoUserB);
    expect(state).toMatchObject({ status: "confirmed", decision: "auto" });
    const bRows = await scope!.withTenant(isoTenantB, (tx) =>
      tx`select owner_user_id from week_reservations where week_start = ${W1}`,
    );
    expect(bRows[0].owner_user_id).toBe(isoUserB);
  });

  it("predicate-free RLS scan: A sees none of the other tenant's booking writes", async () => {
    const aScan = await scope!.withTenant(tenantA, (tx) =>
      tx`select id from week_reservations`,
    );
    expect(aScan.length).toBeGreaterThan(0); // A's own rows are visible to A
    const bScan = await scope!.withTenant(isoTenantB, (tx) =>
      tx`select id from week_reservations`,
    );
    const aIds = new Set(aScan.map((r) => r.id));
    for (const row of bScan) {
      expect(aIds.has(row.id)).toBe(false); // B's rows never appear in A's scan
    }
  });

  it("a nonexistent cabin books nothing (RLS hides every row) → conflict", async () => {
    const err = await book(tenantA, randomUUID(), W1, userC).catch((e) => e);
    expect(err).toBeInstanceOf(BookingConflictError);
  });
});
