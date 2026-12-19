"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { headers } from "next/headers";

import { authorizeAdmin } from "@/lib/authz";
import { getCabin, materializeSeason } from "@/db/grid";
import { CrossTenantRefError } from "@/db/allocations";

/**
 * The week-grid materialization action (M5c phase 2 — closes M2c follow-up #3:
 * materialization moves OFF GET). Opening a season's open-week rows is a WRITE;
 * it therefore lives in an admin-gated server action instead of the grid render
 * path (the GET route is read-only). The shape mirrors the draft trigger
 * actions (`src/app/t/[tenantId]/draft/admin/actions.ts`): the actor comes from
 * the SESSION via the authorizeAdmin() chokepoint (a server action is a
 * reachable endpoint — the admin-only BUTTON on the page is display-layer
 * redundancy, not the boundary); the form carries only references (tenantId +
 * the displayed seasonYear), never state; every outcome — gap-filled, already
 * materialized, no cabin — comes back as an honest redirect notice.
 *
 * Idempotence is structural: materializeSeason is an ON CONFLICT DO NOTHING
 * gap-fill that never disturbs an existing row, so a repeated trigger (or a
 * double tap) lands on the same state — the admin sees "already fully
 * materialized", not duplicates.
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

/** Same season bounds the grid page accepts (?season= must be 1..9999). */
function parseSeason(value: string): number | null {
  const year = Number(value);
  return Number.isInteger(year) && year >= 1 && year <= 9999 ? year : null;
}

function backToGrid(
  tenantId: string,
  seasonYear: number | null,
  notice: string,
): never {
  const query = new URLSearchParams({ notice });
  if (seasonYear !== null) query.set("season", String(seasonYear));
  redirect(`/t/${tenantId}/week-grid?${query.toString()}`);
}

/** Gap-fill one season's open weeks on the tenant's cabin (idempotent). */
export async function materializeSeasonForViewer(
  formData: FormData,
): Promise<void> {
  const tenantId = formString(formData, "tenantId");
  if (!tenantId) throw new Error("Missing tenant id.");

  const seasonYear = parseSeason(formString(formData, "seasonYear"));
  if (seasonYear === null) {
    backToGrid(tenantId, null, "Season must be a positive year (e.g. 2027).");
  }

  await adminActor(tenantId); // 401/403 fail closed before any write

  // The cabin is resolved SERVER-SIDE under the tenant scope — the form never
  // names one, so a forged POST cannot steer the write at another tenant's row.
  const cabin = await getCabin({ tenantId });
  if (!cabin) {
    backToGrid(
      tenantId,
      seasonYear,
      "This tenant has no cabin yet — there is nothing to materialize.",
    );
  }

  let created: string[];
  try {
    created = await materializeSeason({
      tenantId,
      cabinId: cabin.id,
      seasonYear,
    });
  } catch (error) {
    // Defensive: the cabin came from THIS tenant's own scope, so a cross-tenant
    // rejection should be unreachable — surface it honestly if it ever fires.
    if (error instanceof CrossTenantRefError) {
      backToGrid(
        tenantId,
        seasonYear,
        `Could not materialize season ${seasonYear}: the cabin reference was rejected as cross-tenant. Nothing was changed.`,
      );
    }
    throw error;
  }

  revalidatePath(`/t/${tenantId}/week-grid`);

  if (created.length === 0) {
    backToGrid(
      tenantId,
      seasonYear,
      `Season ${seasonYear} was already fully materialized — nothing new to add.`,
    );
  }
  backToGrid(
    tenantId,
    seasonYear,
    `Materialized ${created.length} new open week${created.length === 1 ? "" : "s"} for season ${seasonYear}.`,
  );
}
