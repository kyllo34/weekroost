"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { headers } from "next/headers";

import { authorizeAdmin } from "@/lib/authz";
import { parseSeasonParam, startDraftRun } from "@/lib/draft";

/**
 * The admin-side draft actions (M5b-2 Phase 2): opening a tenant+season draft
 * run. The trigger surface is gated with authorizeAdmin() at BOTH seams — this
 * render sibling page AND the action itself (a server action is a reachable
 * endpoint; rendering-time gating is not a boundary).
 *
 * Idempotence is structural: the run is started under the deterministic
 * workflow id `annual-draft-<tenantId>-<seasonYear>` (built inside the wire
 * seam), so a second trigger lands on the EXISTING run instead of minting a
 * parallel draft — the admin sees "already running", not a duplicate.
 *
 * Fail-closed design (same contract as the other actions): identity comes from
 * the SESSION; the form carries only references (tenantId + seasonYear);
 * AuthzError (401/403) propagates; every outcome — started, already-running,
 * unreachable — comes back as an honest redirect notice.
 */

async function adminActor(tenantId: string) {
  const raw = await headers();
  const reqHeaders = new Headers();
  for (const [key, value] of raw.entries()) reqHeaders.append(key, value);
  return authorizeAdmin(reqHeaders, tenantId);
}

function formString(formData: FormData, field: string): string {
  const value = formData.get(field);
  return typeof value === "string" ? value : "";
}

function backToAdmin(tenantId: string, notice: string): never {
  redirect(`/t/${tenantId}/draft/admin?notice=${encodeURIComponent(notice)}`);
}

/** Open (or find) the draft run for one tenant+season. */
export async function startDraftForSeason(formData: FormData): Promise<void> {
  const tenantId = formString(formData, "tenantId");
  if (!tenantId) throw new Error("Missing tenant id.");

  const seasonYear = parseSeasonParam(formString(formData, "seasonYear"));
  if (seasonYear === null) {
    backToAdmin(tenantId, "Season must be a positive year (e.g. 2027).");
  }

  const ctx = await adminActor(tenantId); // 401/403 fail closed

  const result = await startDraftRun({
    tenantId,
    seasonYear,
    startedBy: ctx.userId,
  });

  revalidatePath(`/t/${tenantId}/draft`);
  revalidatePath(`/t/${tenantId}/draft/admin`);

  if (!result.ok) {
    backToAdmin(
      tenantId,
      `Could not reach the draft service (${result.reason}). Nothing was started for season ${seasonYear}.`,
    );
  }
  if (result.value.alreadyRunning) {
    backToAdmin(
      tenantId,
      `Season ${seasonYear} already has a registered run — the trigger is idempotent by design (one run per tenant and season); signals and queries go to that run.`,
    );
  }
  backToAdmin(
    tenantId,
    `Draft run started for season ${seasonYear}. The first household window opens shortly.`,
  );
}