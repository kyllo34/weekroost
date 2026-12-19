"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { headers } from "next/headers";

import { getActorFacts } from "@/db/grid";
import { AuthzError, authorizeTenant } from "@/lib/authz";
import { parseSeasonParam, signalDraftPick } from "@/lib/draft";
import { isTuesdayStart, seasonWeekStarts } from "@/domain/weeks";

/**
 * The member-side draft actions (M5b-2 Phase 2) — the ONLY mutation the draft
 * board performs: submitting ONE household pick submission. Fail-closed design
 * (same contract as the inbox/DLQ actions):
 *
 *  - identity comes from the SESSION; the form carries only references
 *    (tenantId + seasonYear + the claimed week starts);
 *  - authorization runs INSIDE the action via authorizeTenant() — a server
 *    action is a reachable POST endpoint and rendering-time gating is not a
 *    security boundary;
 *  - the HOUSEHOLD is resolved server-side from the session (getActorFacts),
 *    never trusted from the form — a member can only ever signal for the line
 *    they anchor; non-anchor members get an honest refusal (the recorded
 *    anchor-only lineage limitation);
 *  - every week is RE-VALIDATED here (canonical Tuesday starts of the drafted
 *    season) before it reaches the wire seam — the machine judges the final
 *    verdict, but garbage never leaves the building;
 *  - the instant (`at`) and the actor stamp are set HERE, server-side: whoever
 *    stamps the clock controls the verdicts (the booking signals convention);
 *  - AuthzError (401/403) propagates; no session, no submission. Domain-level
 *    refusals come back as redirects carrying an honest notice, so a member
 *    never sees a bare error page for something the machine would reject.
 */

async function draftActor(tenantId: string) {
  // Real `Headers` for the chokepoint (better-auth reads the session cookie
  // from it) — same conversion the DLQ/inbox routes do.
  const raw = await headers();
  const reqHeaders = new Headers();
  for (const [key, value] of raw.entries()) reqHeaders.append(key, value);
  return authorizeTenant(reqHeaders, tenantId);
}

function formString(formData: FormData, field: string): string {
  const value = formData.get(field);
  return typeof value === "string" ? value : "";
}

/** Redirect back to the board carrying an honest notice (never a dead end). */
function backToBoard(tenantId: string, seasonYear: number, notice: string): never {
  redirect(
    `/t/${tenantId}/draft?season=${seasonYear}&notice=${encodeURIComponent(notice)}`,
  );
}

/** Submit ONE household pick submission for the current turn. */
export async function submitDraftPick(formData: FormData): Promise<void> {
  const tenantId = formString(formData, "tenantId");
  if (!tenantId) throw new Error("Missing tenant id.");

  const seasonYear = parseSeasonParam(formString(formData, "seasonYear"));
  if (seasonYear === null) throw new Error("Missing or invalid season year.");

  const ctx = await draftActor(tenantId); // 401/403 fail closed

  // The household is RESOLVED, never trusted: only the anchor of the line
  // whose turn it is can submit, and the server decides which line that is.
  const facts = await getActorFacts({ tenantId, userId: ctx.userId });
  if (facts === null) throw new AuthzError(403, "Not a tenant member.");
  if (facts.householdId === null) {
    backToBoard(
      tenantId,
      seasonYear,
      "Only the household anchor submits picks — your account does not anchor a lineage.",
    );
  }

  // Re-validate the selection: canonical Tuesday starts, inside THIS season,
  // deduped and sorted. Anything else is refused here, before the wire.
  const seasonWeeks = new Set(seasonWeekStarts(seasonYear));
  const submitted = formData
    .getAll("weekStarts")
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
  if (submitted.length === 0) {
    backToBoard(tenantId, seasonYear, "Select at least one week to claim.");
  }
  const unique = [...new Set(submitted)];
  const invalid = unique.filter((w) => !isTuesdayStart(w) || !seasonWeeks.has(w));
  if (invalid.length > 0) {
    backToBoard(
      tenantId,
      seasonYear,
      `Refused: ${invalid.join(", ")} ${invalid.length === 1 ? "is" : "are"} not canonical Tuesday starts of season ${seasonYear}.`,
    );
  }

  const result = await signalDraftPick({
    tenantId,
    seasonYear,
    signal: {
      householdId: facts.householdId,
      weekStarts: [...unique].sort(),
      at: new Date().toISOString(),
      actorUserId: ctx.userId,
    },
  });
  if (!result.ok) {
    backToBoard(
      tenantId,
      seasonYear,
      `Pick not delivered (${result.reason}). Nothing was recorded — try again once the draft service is reachable.`,
    );
  }

  revalidatePath(`/t/${tenantId}/draft`);
  backToBoard(
    tenantId,
    seasonYear,
    "Pick submitted — the machine judges it against its own clock; watch the live view for the verdict.",
  );
}