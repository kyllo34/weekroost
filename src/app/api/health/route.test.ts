import net from "node:net";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { APP_URL } from "../../../db/testenv";
import { GET } from "./route";

/**
 * Route-level lane for GET /api/health (M6a-1).
 *
 * Style note (the repo's recorded web-surface deviation class, same shape as
 * src/lib/push-subscription.test.ts): the Vitest node lane proves the handler
 * CONTRACT directly — this suite imports the REAL route handler and exercises
 * every branch against real infrastructure: the healthy 200 against the dev
 * app DB, the refused-connection 503, and the 2 s ceiling against a server
 * that accepts TCP but never speaks. What the node lane cannot reach (the
 * Next runtime's own header treatment) stays on the build/browser lanes, per
 * the standing deviation record.
 *
 * Prerequisite (shared with every DB suite): the dev stack is up
 * (`npm run services:up`) so APP_URL answers.
 */

describe("GET /api/health", () => {
  const originalAppUrl = process.env.DATABASE_APP_URL;

  /** A real Request object — the handler reads request.url as its documented
   *  Cache-Components dynamic signal (route.ts header). */
  const ping = (): Promise<Response> =>
    GET(new Request("http://localhost/api/health"));

  afterEach(() => {
    // Restore the process env exactly — later suites share this worker.
    if (originalAppUrl === undefined) delete process.env.DATABASE_APP_URL;
    else process.env.DATABASE_APP_URL = originalAppUrl;
  });

  it("answers 200 {ok:true} when the app DB responds to SELECT 1", async () => {
    process.env.DATABASE_APP_URL = APP_URL;
    const response = await ping();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    // No cache headers are set by the handler (the brief's contract): the
    // native Response.json carries none, and the route adds none itself.
    expect(response.headers.get("cache-control")).toBeNull();
  });

  it("answers 503 {ok:false} when the database refuses connections", async () => {
    // Loopback port 1: nothing listens, the refusal is immediate — the 503
    // path must not wait out the 2 s ceiling.
    process.env.DATABASE_APP_URL =
      "postgresql://weekroost_app:weekroost_app@127.0.0.1:1/weekroost";
    const started = Date.now();
    const response = await ping();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ ok: false });
  });

  it("caps a silent database at the 2 s ceiling and answers 503", async () => {
    // Accepts the TCP connection then never speaks protocol: without the
    // race the ping would hang; with it, the answer lands at ~2 s.
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => {}); // swallow; the point is silence
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      process.env.DATABASE_APP_URL = `postgresql://weekroost_app:weekroost_app@127.0.0.1:${port}/weekroost`;
      const started = Date.now();
      const response = await ping();
      const elapsed = Date.now() - started;
      expect(elapsed).toBeGreaterThanOrEqual(2_000); // the ceiling really fired
      expect(elapsed).toBeLessThan(6_000); // …and stayed bounded
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ ok: false });
    } finally {
      for (const socket of sockets) socket.destroy();
      server.close();
    }
  });
});
