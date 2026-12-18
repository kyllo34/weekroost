import { describe, expect, it } from "vitest";

import {
  parsePushBody,
  pushSubscribeBodySchema,
  pushUnsubscribeBodySchema,
} from "./push-subscription";

/**
 * Unit lane for the push subscription API's request validation (M4 Phase 2).
 * The route handler itself needs next/headers + the authz chokepoint (recorded
 * deviation class: web surfaces are proven by the build + browser lanes); what
 * IS provable here is the fail-closed body contract every route decision rests
 * on — and these exact schemas are what the route imports, so the proof carries.
 */

const TENANT = "0a0a0a0a-0000-4000-8000-00000000000a";
const ENDPOINT = "https://push.example.test/send/abc123";

describe("pushSubscribeBodySchema", () => {
  it("accepts a well-formed browser PushSubscription body", () => {
    const parsed = parsePushBody(pushSubscribeBodySchema, {
      tenantId: TENANT,
      subscription: {
        endpoint: ENDPOINT,
        keys: { p256dh: "BEl62iUYgUivxIkv69yViEuiP4YC2j6fY1nYq9Q8xk0", auth: "7Gkg9vRQ0Jk1nJq5xZy1A" },
      },
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.data.tenantId).toBe(TENANT);
      expect(parsed.data.subscription.endpoint).toBe(ENDPOINT);
    }
  });

  it("rejects non-UUID tenant ids", () => {
    const parsed = parsePushBody(pushSubscribeBodySchema, {
      tenantId: "not-a-uuid",
      subscription: {
        endpoint: ENDPOINT,
        keys: { p256dh: "BEl62iUYgUivxIkv69yViEuiP4YC2j6fY1nYq9Q8xk0", auth: "7Gkg9vRQ0Jk1nJq5xZy1A" },
      },
    });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.issues.join(" ")).toContain("tenantId");
  });

  it("rejects http:// endpoints (push services are TLS-only)", () => {
    const parsed = parsePushBody(pushSubscribeBodySchema, {
      tenantId: TENANT,
      subscription: {
        endpoint: "http://push.example.test/send/abc",
        keys: { p256dh: "BEl62iUYgUivxIkv69yViEuiP4YC2j6fY1nYq9Q8xk0", auth: "7Gkg9vRQ0Jk1nJq5xZy1A" },
      },
    });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.issues.join(" ")).toContain("endpoint");
      expect(parsed.issues.join(" ")).toContain("https");
    }
  });

  it("rejects missing or malformed keys", () => {
    const noKeys = parsePushBody(pushSubscribeBodySchema, {
      tenantId: TENANT,
      subscription: { endpoint: ENDPOINT },
    });
    expect(noKeys.ok).toBe(false);

    const badAuth = parsePushBody(pushSubscribeBodySchema, {
      tenantId: TENANT,
      subscription: {
        endpoint: ENDPOINT,
        keys: { p256dh: "BEl62iUYgUivxIkv69yViEuiP4YC2j6fY1nYq9Q8xk0", auth: "has spaces and!!" },
      },
    });
    expect(badAuth.ok).toBe(false);
    if (!badAuth.ok) expect(badAuth.issues.join(" ")).toContain("keys.auth");
  });

  it("rejects garbage bodies entirely (null, arrays, strings)", () => {
    for (const body of [null, [], "subscribe-me", 42]) {
      expect(parsePushBody(pushSubscribeBodySchema, body).ok).toBe(false);
    }
  });
});

describe("pushUnsubscribeBodySchema", () => {
  it("accepts a well-formed unsubscribe body", () => {
    const parsed = parsePushBody(pushUnsubscribeBodySchema, {
      tenantId: TENANT,
      endpoint: ENDPOINT,
    });
    expect(parsed.ok).toBe(true);
  });

  it("rejects non-UUID tenant ids and non-https endpoints", () => {
    expect(
      parsePushBody(pushUnsubscribeBodySchema, { tenantId: "x", endpoint: ENDPOINT }).ok,
    ).toBe(false);
    expect(
      parsePushBody(pushUnsubscribeBodySchema, {
        tenantId: TENANT,
        endpoint: "ftp://push.example.test/x",
      }).ok,
    ).toBe(false);
  });
});