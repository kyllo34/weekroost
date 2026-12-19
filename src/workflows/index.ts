/**
 * The worker bundle entry (M5b-2) — `bundleWorkflowCode` resolves ONE entry
 * module and follows its import graph, so both signature workflows ride the
 * single worker: this tiny module re-exports them explicitly (no side-effect-
 * import subtleties). It lives under src/workflows/ (worker territory — the
 * web surface never reaches it; the static scan in booking.test.ts pins that).
 */

export { BookingWorkflow } from "./booking";
export { AnnualDraftWorkflow, SESSION_WINDOW_MS } from "./annualDraft";