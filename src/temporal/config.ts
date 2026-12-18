import { loadEnv } from "../lib/env";

/**
 * Temporal connection config for the WORKER side (M3c).
 *
 * The repo's lazy-zod pattern: configuration is only read when a worker-side
 * entry point actually asks for it, so `next build` (and any import graph
 * that merely contains this module) succeeds with ZERO Temporal env vars —
 * `TEMPORAL_ADDRESS` / `TEMPORAL_NAMESPACE` already ride `loadEnv()` with
 * dev defaults (see src/lib/env.ts), and everything else here has a default.
 *
 * This module imports no Temporal SDK code (deliberate: the Next.js build
 * must never touch the SDK); only `src/temporal/worker.ts` — a plain node
 * entry, never imported by the web app — loads the SDK and uses this.
 */

export interface TemporalConfig {
  /** gRPC address of the Temporal frontend (compose: localhost:7233). */
  address: string;
  /** Target namespace (compose dev cluster bootstraps `weekroost`). */
  namespace: string;
  /** Task queue the booking worker polls and the M4 signal client dials. */
  taskQueue: string;
}

/** Optional override; the compose dev stack default queue name. */
const QUEUE_DEFAULT = "booking";

export function loadTemporalConfig(): TemporalConfig {
  const env = loadEnv();
  return {
    address: env.TEMPORAL_ADDRESS,
    namespace: env.TEMPORAL_NAMESPACE,
    taskQueue: process.env.TEMPORAL_TASK_QUEUE?.trim() || QUEUE_DEFAULT,
  };
}
