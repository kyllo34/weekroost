import postgres from "postgres";

import { priorityOrder } from "../domain/annualDraft";
import { deliveryDedupeKey } from "../domain/notification";
import {
  isTuesdayStart,
  seasonForDate,
  seasonWeekStarts,
} from "../domain/weeks";
import { composeNotification } from "../notifications/dispatch";
import { insertCredentialUser, materializeOpenWeeks } from "./fixture-seed";

/**
 * The nightly public-demo seeder (M6a-1; PLAN §10.3/§10.4, deploy/README.md
 * quarantine item 5) — seeds the canonical fictional tenant ("the Rivera
 * family, Pinecrest Cabin", PLAN §11) on a FRESH migrated database, anchored
 * to the CURRENT week so the demo always shows the product at its best:
 * allocated season weeks, confirmed past/upcoming bookings, both consent
 * windows visibly open, an in-flight annual draft, and a matching inbox.
 *
 * Run it with:
 *
 *   WEEKROOST_DEMO_OK=1 npm run db:seed:demo
 *
 * SAFETY CONTRACT (read before touching anything below):
 *  - Refuses to write unless `WEEKROOST_DEMO_OK=1` is set (the nightly job
 *    sets it deliberately; a stray manual run cannot touch a database).
 *  - Refuses (exit 1, ZERO writes) when the demo tenant or the shared demo
 *    login already exists — re-running is safe precisely because it never
 *    modifies or deletes anything that is there.
 *  - Touches ONLY the demo tenant's rows: the whole seed runs inside ONE
 *    transaction with `app.tenant_id` set to the demo tenant (the
 *    provisionTenant() shape — standing decision #4, ARCHITECTURE
 *    "Provisioning role shape"), so even a mid-seed failure rolls back
 *    completely and FORCE'd RLS scopes every statement.
 *  - Fictional data only (PLAN §11): fixed fake identities, fixed fake
 *    credentials, zero host paths, zero real names.
 *
 * The connection is the OWNER role (DATABASE_URL): identity tables carry no
 * RLS and better-auth accounts are seeded here exactly like the e2e fixture
 * lane does (`e2e/seed.ts` shares the insert shapes via `src/db/fixture-seed.ts`).
 * The URL contract mirrors `src/db/testenv.ts` (env wins over `.env`; the
 * compose defaults are the disposable dev values). Note the known lane quirk:
 * a container-exported DATABASE_URL SHADOWS `.env` (node's --env-file keeps
 * pre-set variables) — verification runs must record which DB they used.
 */

/** Owner-role URL, same contract as src/db/testenv.ts (see the header). */
const OWNER_URL =
  process.env.DATABASE_URL ??
  "postgresql://weekroost:weekroost@localhost:5432/weekroost";

/* ─── Fixed demo fixtures ────────────────────────────────────────────────────
 * The `d0d0d0d0` block mirrors the e2e lane's `e2e0e2e0` convention: fixed,
 * unmistakably synthetic ids that keep the demo tenant identifiable in any
 * database. Everything else (cabin/household/draft ids) is generated per run —
 * nothing outside the tenant references them. */
const DEMO = {
  tenantId: "d0d0d0d0-0000-4000-8000-000000000001",
  tenantName: "Rivera Family",
  cabinName: "Pinecrest Cabin", // PLAN §11 canon
  timezone: "America/Mazatlan",
  // FIXED LITERALS ON PURPOSE — this is a PUBLIC demo on a DISPOSABLE database
  // that resets nightly (PLAN §10.3/§10.4; deploy/README.md items 4-5): the
  // shared login is the documented way visitors exercise write flows, so the
  // credential is published, never secret. Do NOT "harden" it into a real
  // secret flow; do NOT reuse these literals on any non-demo database.
  loginEmail: "demo@weekroost.local",
  loginPassword: "weekroost-demo", // ≥ the minPasswordLength policy (10)
} as const;

/** The six-member roster (~6 per the M6a-1 brief). All fictional; all share
 *  the fixed demo password (same rationale as DEMO.loginPassword above).
 *  INVARIANT relied on below: within each line, the FIRST entry is that
 *  line's anchor (households.anchor_user_id + the dashboard's approver gate
 *  resolve through it). */
const MEMBERS = [
  { id: "d0d0d0d0-1000-4000-8000-000000000001", name: "Elena Rivera", email: DEMO.loginEmail, line: 0, admin: true },
  { id: "d0d0d0d0-1000-4000-8000-000000000002", name: "Tomás Rivera", email: "tomas@weekroost.local", line: 0, admin: false },
  { id: "d0d0d0d0-1000-4000-8000-000000000003", name: "Marco Rivera", email: "marco@weekroost.local", line: 1, admin: false },
  { id: "d0d0d0d0-1000-4000-8000-000000000004", name: "Sofía Rivera", email: "sofia@weekroost.local", line: 2, admin: false },
  { id: "d0d0d0d0-1000-4000-8000-000000000005", name: "Nico Rivera", email: "nico@weekroost.local", line: 1, admin: false },
  { id: "d0d0d0d0-1000-4000-8000-000000000006", name: "Isla Rivera", email: "isla@weekroost.local", line: 2, admin: false },
] as const;

/** Three lineage names — the e2e universe's Rivera naming style (fictional). */
const LINES = ["Rivera — Elena line", "Rivera — Marco line", "Rivera — Sofía line"] as const;

/** Refusal signal: the demo tenant (or its shared login) already exists. */
class DemoSeedRefusedError extends Error {}

/** The canonical Tuesday starting the UTC week containing `instant` — the same
 *  tiny helper `src/db/dashboard.ts` carries locally (its header records why:
 *  src/domain/weeks.ts keeps the arithmetic private). Mirrors that module's
 *  UTC date math exactly. */
function tuesdayOf(instant: Date): string {
  const isoDay = ((instant.getUTCDay() + 6) % 7) + 1; // Monday=1 … Sunday=7
  const tuesday = Date.UTC(
    instant.getUTCFullYear(),
    instant.getUTCMonth(),
    instant.getUTCDate() + (2 - isoDay),
  );
  return new Date(tuesday).toISOString().slice(0, 10);
}

/** Shift a canonical week start by whole weeks (still a Tuesday; pure UTC day
 *  arithmetic — DST-safe like everything in this repo's week model). */
function shiftWeeks(weekStart: string, offsetWeeks: number): string {
  const base = new Date(`${weekStart}T00:00:00Z`);
  const shifted = new Date(base.getTime() + offsetWeeks * 7 * 86_400_000);
  const result = shifted.toISOString().slice(0, 10);
  if (!isTuesdayStart(result)) {
    throw new Error(`seedDemo: week arithmetic broke (${weekStart} + ${offsetWeeks})`);
  }
  return result;
}

/** One inbox row to insert — the seeder's projection of what the dispatch
 *  layer would have written for this event (same columns, same dedupe key
 *  shape, same composed copy). */
interface DemoDelivery {
  recipientUserId: string;
  kind: Parameters<typeof deliveryDedupeKey>[0]["event"];
  /** The dedupe/payloadRef WEEK slot: a real week_start for booking kinds,
   *  the draft token for draft kinds (mirrors activities/annualDraft.ts). */
  weekSlot: string;
  payloadRefCabinSlot: string;
  title: string;
  body: string;
  extra?: Record<string, unknown>;
  actorUserId: string | null;
  at: Date;
}

async function main(): Promise<void> {
  /* ─── Guard: refuse to touch ANYTHING without the explicit flag ────────── */
  if (process.env.WEEKROOST_DEMO_OK !== "1") {
    console.error(
      "db:seed:demo refuses to run: set WEEKROOST_DEMO_OK=1 to seed the public demo tenant.\n" +
        "The flag exists so a stray invocation can never write to a database (deploy/README.md item 5).",
    );
    process.exit(1);
  }

  const sql = postgres(OWNER_URL, { max: 1 });
  try {
    await sql.begin(async (tx) => {
      /* Migration precondition: assume migrations applied, fail readably if not. */
      const reg = await tx`select to_regclass('public.tenants') as t`;
      if (reg[0]?.t === null) {
        throw new Error(
          "db:seed:demo: schema not found — apply migrations first (npm run db:migrate).",
        );
      }

      /* Scope EVERYTHING at the demo tenant (standing decision #4 shape). */
      await tx`select set_config('app.tenant_id', ${DEMO.tenantId}, true)`;

      /* ─── Refuse-if-exists (zero writes on refusal) ───────────────────── */
      const tenantRows = await tx`select id from tenants where id = ${DEMO.tenantId}`;
      if (tenantRows.length > 0) {
        throw new DemoSeedRefusedError(
          `demo tenant already exists (id ${DEMO.tenantId}) — refusing; this seeder never modifies or deletes existing rows`,
        );
      }
      // The identity tables carry no RLS, so the login check is global — an
      // orphaned demo login would make sign-in ambiguous; refuse rather than
      // compound it.
      const loginRows = await tx`select id from "user" where email = ${DEMO.loginEmail}`;
      if (loginRows.length > 0) {
        throw new DemoSeedRefusedError(
          `user ${DEMO.loginEmail} already exists — refusing (the shared demo login must stay unambiguous)`,
        );
      }

      /* ─── Clock anchors: everything hangs off the CURRENT week ────────── */
      const now = new Date();
      const currentTuesday = tuesdayOf(now);
      const season = seasonForDate(now); // ISO year of the running week
      const seasonWeeks = seasonWeekStarts(season);
      // Draft season = the year AFTER the running one (lib/draft.ts's
      // defaultDraftSeason rule, mirrored — an annual draft plans ahead).
      const draftSeason = season + 1;
      const draftWeeks = seasonWeekStarts(draftSeason);

      const pastWeek = shiftWeeks(currentTuesday, -2); // confirmed PAST stay
      const upcomingWeek = shiftWeeks(currentTuesday, 1); // confirmed UPCOMING stay
      const noticeWeek = shiftWeeks(currentTuesday, 2); // notice window OPEN
      const approvalWeek = shiftWeeks(currentTuesday, 3); // approval window OPEN

      /* ─── Identity: six verified users + credential accounts ──────────── */
      for (const member of MEMBERS) {
        await insertCredentialUser(tx, {
          id: member.id,
          name: member.name,
          email: member.email,
          password: DEMO.loginPassword,
        });
      }
      const elena = MEMBERS[0].id; // demo login persona + line-1 anchor
      const tomas = MEMBERS[1].id; // spouse on line 1 (notice-tier requester)
      const marco = MEMBERS[2].id; // line-2 anchor (approval requester)

      /* ─── Tenant root: tenant, cabin, three lineages, memberships ─────── */
      await tx`
        insert into tenants (id, name, timezone)
        values (${DEMO.tenantId}, ${DEMO.tenantName}, ${DEMO.timezone})`;
      const cabinRows = await tx`
        insert into cabins (tenant_id, name)
        values (${DEMO.tenantId}, ${DEMO.cabinName})
        returning id`;
      const cabinId = cabinRows[0].id as string;

      // Households keyed by their ANCHOR member (the anchor-only lineage link
      // is the shipped schema contract — getActorFacts resolves through it).
      const householdIds: string[] = [];
      for (let i = 0; i < LINES.length; i += 1) {
        const anchor = MEMBERS.find((m) => m.line === i)!.id;
        const rows = await tx`
          insert into households (tenant_id, name, anchor_user_id)
          values (${DEMO.tenantId}, ${LINES[i]}, ${anchor})
          returning id`;
        householdIds.push(rows[0].id as string);
      }

      await tx`
        insert into memberships (tenant_id, user_id, role)
        values
          (${DEMO.tenantId}, ${elena}, 'admin'),
          (${DEMO.tenantId}, ${tomas}, 'member'),
          (${DEMO.tenantId}, ${marco}, 'member'),
          (${DEMO.tenantId}, ${MEMBERS[3].id}, 'member'),
          (${DEMO.tenantId}, ${MEMBERS[4].id}, 'member'),
          (${DEMO.tenantId}, ${MEMBERS[5].id}, 'member')`;

      /* ─── Bookings: the four story weeks (holder state = week rows) ───── */
      // A CONFIRMED booking is a durable holder on week_reservations (the M3b
      // contract). The two OPEN windows are pending WORKFLOW state (standing
      // M3c rule: never a DB column) — their only DB trace is the marker
      // delivery below plus the UNHELD week row they address, which is exactly
      // how the dashboard derives them (listApprovalQueue's gates).
      const storyWeeks: Array<{
        week: string;
        householdIndex: number;
        owner: string | null;
      }> = [
        { week: pastWeek, householdIndex: 0, owner: tomas },
        { week: upcomingWeek, householdIndex: 1, owner: marco },
        { week: noticeWeek, householdIndex: 0, owner: null },
        { week: approvalWeek, householdIndex: 0, owner: null },
      ];
      for (const s of storyWeeks) {
        await tx`
          insert into week_reservations
            (tenant_id, cabin_id, household_id, owner_user_id, consent_mode, week_start)
          values
            (${DEMO.tenantId}, ${cabinId}, ${householdIds[s.householdIndex]}, ${s.owner}, 'notice', ${s.week})`;
      }

      /* ─── Season allocations: spread the season across the three lines ── */
      // Deterministic stride over the season's weeks (story weeks excluded so
      // their exact state is never overwritten), round-robin over lineages;
      // allocated weeks carry the lineage consent tier ('notice' — the PLAN §3
      // signature tier, same choice the e2e fixture makes for allocated rows).
      const storyDates = new Set(storyWeeks.map((s) => s.week));
      const candidates = seasonWeeks.filter((w) => !storyDates.has(w));
      const targetAllocations = 12; // 4 per line beyond the story weeks
      const stride = Math.max(1, Math.floor(candidates.length / targetAllocations));
      const spread = candidates.filter((_, i) => i % stride === 0).slice(0, targetAllocations);
      for (let i = 0; i < spread.length; i += 1) {
        await tx`
          insert into week_reservations
            (tenant_id, cabin_id, household_id, owner_user_id, consent_mode, week_start)
          values
            (${DEMO.tenantId}, ${cabinId}, ${householdIds[i % 3]}, null, 'notice', ${spread[i]})`;
      }

      // Gap-fill the rest of the season as OPEN weeks (additive; conflicts are
      // no-ops — the shared helper mirrors materializeSeason's semantics).
      await materializeOpenWeeks(tx, {
        tenantId: DEMO.tenantId,
        cabinId,
        weeks: seasonWeeks,
      });

      /* ─── Annual draft: collecting, two picks recorded, one turn open ─── */
      // Mirror of what startDraft/openDraft + the workflow leave behind
      // BEFORE publishing: the header row (collecting, future deadline, admin
      // starter) + per-household receipts. The rotation comes from the PURE
      // machine (priorityOrder) — never re-derived here — so the seeded story
      // agrees with the board's own ordering on any run date.
      const draftRotation = priorityOrder(householdIds, draftSeason);
      const deadline = new Date(now.getTime() + 5 * 86_400_000); // turn deadline: +5 d
      const draftRows = await tx`
        insert into annual_drafts
          (tenant_id, season_year, status, session_deadline, started_by)
        values
          (${DEMO.tenantId}, ${draftSeason}, 'collecting', ${deadline}, ${elena})
        returning id`;
      const draftId = draftRows[0].id as string;

      // First two rotations submitted; the third's turn is the open one.
      // Pick weeks sit MID-season on purpose: the year-boundary story weeks
      // (noticeWeek/approvalWeek can fall into the draft season around Jan 1)
      // must never coincide with a pick, so a later real publish can never
      // clash with a seeded row.
      const pickWeeks = [draftWeeks[20], draftWeeks[30]];
      const submittedAt = [
        new Date(now.getTime() - 2 * 3_600_000),
        new Date(now.getTime() - 1 * 3_600_000),
      ];
      for (let i = 0; i < 2; i += 1) {
        await tx`
          insert into annual_draft_picks
            (tenant_id, draft_id, household_id, week_start, source, submitted_at)
          values
            (${DEMO.tenantId}, ${draftId}, ${draftRotation[i]}, ${pickWeeks[i]}, 'picked', ${submittedAt[i]})`;
      }

      /* ─── Inbox: the matching deliveries (M5c-2 draft kinds included) ─── */
      // Copy parity: booking kinds use composeNotification's OWN templates
      // (the exact strings the production notify activity writes); draft kinds
      // mirror composeDraftCopy in src/activities/annualDraft.ts (the worker
      // module composes richer draft copy upstream — replicated here verbatim
      // so the seeded inbox reads like a live one). Audience curation: the
      // brief's demo story needs specific recipients (the approver sees the
      // open request; holders see their confirmations); production fan-out
      // addresses every member by default — noted, deliberate.
      const deliveries: DemoDelivery[] = [
        {
          recipientUserId: tomas,
          kind: "booking_confirmed",
          weekSlot: pastWeek,
          payloadRefCabinSlot: cabinId,
          ...composeNotification("booking_confirmed", { weekStart: pastWeek }),
          actorUserId: tomas,
          at: new Date(now.getTime() - 21 * 86_400_000),
        },
        {
          recipientUserId: marco,
          kind: "booking_confirmed",
          weekSlot: upcomingWeek,
          payloadRefCabinSlot: cabinId,
          ...composeNotification("booking_confirmed", { weekStart: upcomingWeek }),
          actorUserId: marco,
          at: new Date(now.getTime() - 5 * 86_400_000),
        },
        {
          recipientUserId: elena,
          kind: "notice_started",
          weekSlot: noticeWeek,
          payloadRefCabinSlot: cabinId,
          ...composeNotification("notice_started", { weekStart: noticeWeek }),
          actorUserId: tomas, // the spouse whose own-line request opened the window
          at: new Date(now.getTime() - 6 * 3_600_000),
        },
        {
          recipientUserId: elena,
          kind: "approval_requested",
          weekSlot: approvalWeek,
          payloadRefCabinSlot: cabinId,
          ...composeNotification("approval_requested", { weekStart: approvalWeek }),
          actorUserId: marco, // another line asking for the owning line's week
          at: new Date(now.getTime() - 3 * 3_600_000),
        },
      ];

      // Draft tokens: the worker-side draftDedupeToken convention
      // (`draft:<draftId>:<householdId>:<phase>` — see activities/annualDraft.ts;
      // the week slot carries the TOKEN, so no consumer resolving refs back to
      // weeks can mistake a draft fact for a booking — M5c-2's honesty rule).
      const draftToken = (householdId: string, phase: string): string =>
        `draft:${draftId}:${householdId}:${phase}`;
      const anchorOf = (householdId: string): string => {
        const idx = householdIds.indexOf(householdId);
        return MEMBERS.find((m) => m.line === idx)!.id;
      };
      const deadlineText = deadline.toISOString().replace("T", " ").replace(":00.000Z", " UTC");

      deliveries.push({
        recipientUserId: anchorOf(draftRotation[2]),
        kind: "draft_turn_open",
        weekSlot: draftToken(draftRotation[2], "turn_open"),
        payloadRefCabinSlot: cabinId,
        title: `Annual draft — your pick window is open (season ${draftSeason})`,
        body: `${LINES[householdIds.indexOf(draftRotation[2])]}: choose this season's weeks before ${deadlineText}. Unclaimed picks fall back to last season's unclaimed weeks when the window lapses.`,
        extra: {
          draftId,
          seasonYear: draftSeason,
          householdId: draftRotation[2],
          phase: "turn_open",
          weekStarts: [],
          deadline: deadline.toISOString(),
        },
        actorUserId: null, // system-caused (the workflow opened the turn)
        at: new Date(now.getTime() - 30 * 60_000),
      });
      for (let i = 0; i < 2; i += 1) {
        const householdId = draftRotation[i];
        deliveries.push({
          recipientUserId: anchorOf(householdId),
          kind: "draft_picked",
          weekSlot: draftToken(householdId, "picked"),
          payloadRefCabinSlot: cabinId,
          title: `Pick recorded — ${LINES[householdIds.indexOf(householdId)]} (season ${draftSeason})`,
          body: `Your family line holds: ${pickWeeks[i]}. The next family line's window is opening now.`,
          extra: {
            draftId,
            seasonYear: draftSeason,
            householdId,
            phase: "picked",
            weekStarts: [pickWeeks[i]],
          },
          actorUserId: anchorOf(householdId), // the anchor submitted their own line's pick
          at: submittedAt[i],
        });
      }

      for (const d of deliveries) {
        await tx`
          insert into notification_deliveries
            (tenant_id, user_id, kind, channel, state, payload, payload_ref,
             attempts, last_error, dedupe_key, actor_user_id, created_at)
          values
            (${DEMO.tenantId}, ${d.recipientUserId}, ${d.kind}, 'in_app', 'delivered',
             ${JSON.stringify({ title: d.title, body: d.body, ...d.extra })},
             ${`booking:${d.payloadRefCabinSlot}:${d.weekSlot}`},
             1, null,
             ${deliveryDedupeKey({
               weekStart: d.weekSlot,
               event: d.kind,
               channel: "in_app",
               recipientUserId: d.recipientUserId,
             })},
             ${d.actorUserId}, ${d.at})`;
      }
    });

    /* ─── Post-commit proof: count what actually landed (RLS-scoped) ────── */
    await sql.begin(async (tx) => {
      await tx`select set_config('app.tenant_id', ${DEMO.tenantId}, true)`;
      const [res] = await tx`
        select
          count(*)::int as total,
          count(*) filter (where owner_user_id is not null)::int as held,
          count(*) filter (where household_id is not null and owner_user_id is null)::int as allocated_unheld,
          count(*) filter (where household_id is null)::int as open_weeks
        from week_reservations`;
      const kinds = await tx`
        select kind, count(*)::int as n from notification_deliveries group by kind order by kind`;
      const [others] = await tx`
        select
          (select count(*)::int from households)::int as households,
          (select count(*)::int from memberships)::int as memberships,
          (select count(*)::int from annual_draft_picks)::int as picks,
          (select count(*)::int from annual_drafts where status = 'collecting')::int as collecting_drafts`;
      console.log(
        [
          `demo tenant seeded: ${DEMO.tenantName} / ${DEMO.cabinName} (id ${DEMO.tenantId})`,
          `shared demo login: ${DEMO.loginEmail} (fixed public literal — see seedDemo.ts header)`,
          `week_reservations: ${res.total} total = ${res.held} held + ${res.allocated_unheld} allocated-unheld + ${res.open_weeks} open`,
          `notification_deliveries: ${kinds.map((k) => `${k.kind}=${k.n}`).join(", ")}`,
          `households=${others.households} memberships=${others.memberships} picks=${others.picks} collecting_drafts=${others.collecting_drafts}`,
        ].join("\n"),
      );
    });
  } finally {
    await sql.end();
  }
}

main().catch((error) => {
  if (error instanceof DemoSeedRefusedError) {
    console.error(`db:seed:demo refused: ${error.message}`);
  } else {
    console.error("db:seed:demo failed:", error);
  }
  process.exitCode = 1;
});
