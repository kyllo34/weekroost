import { NativeConnection, Worker } from "@temporalio/worker";

import { activities as bookingActivities } from "../activities/booking";
import { activities as notifyActivities } from "../activities/notify";
import { loadTemporalConfig } from "./config";

/**
 * The booking WORKER (M3c) — a plain node entry point, NEVER imported by the
 * Next.js app (which is why the web build stays Temporal-free). Run it with:
 *
 *   npm run temporal:worker          # tsx, reads the repo's .env lazily
 *
 * It bundles `src/workflows/booking.ts` (webpack via the SDK's
 * `bundleWorkflowCode` — no extra tooling) and registers the booking +
 * notification activities on the configured task queue. The worker is the
 * sole runtime holder of the DB commit path: `finalizeBooking` is reachable
 * only through the activity this worker registers (review I-2 — the binding
 * conditions live in `src/activities/booking.ts`).
 */

const WORKFLOWS_PATH = new URL("../workflows/booking.ts", import.meta.url)
  .pathname;

async function main(): Promise<void> {
  const config = loadTemporalConfig();

  const connection = await NativeConnection.create({
    address: config.address,
  });

  const worker = await Worker.create({
    connection,
    namespace: config.namespace,
    workflowsPath: WORKFLOWS_PATH,
    activities: { ...bookingActivities, ...notifyActivities },
    taskQueue: config.taskQueue,
  });

  // The worker dials config.address/namespace itself (SDK defaults come from
  // the same env contract); failure to reach the server surfaces here as a
  // startup error.
  console.info(
    `booking worker: queue=${config.taskQueue} ` +
      `address=${config.address} namespace=${config.namespace} — polling, Ctrl-C to stop`,
  );

  await worker.run();
}

main().catch((error) => {
  console.error("booking worker failed:", error);
  process.exitCode = 1;
});
