import { z } from "zod";

/**
 * Request validation for the push subscription endpoints (M4 Phase 2). The
 * route handler stays thin HTTP glue; every shape decision lives here so it
 * is unit-testable on the Vitest node lane without a web server (the route
 * itself imports next/headers + the authz chokepoint, which the node lane
 * cannot drive — same recorded-deviation class as the RSC pages).
 *
 * Fail-closed rules:
 *  - tenantId must be UUID-shaped (the schema's PK shape) — no free text;
 *  - endpoint must be an ABSOLUTE https:// URL (push services are TLS-only;
 *    browser PushSubscription endpoints always are);
 *  - keys.p256dh / keys.auth must be non-empty base64url strings — the wire
 *    transport re-validates them cryptographically before any send, but a
 *    malformed subscribe is rejected at the door with a clean 400.
 */

const base64url = z
  .string()
  .min(10)
  .regex(/^[A-Za-z0-9_-]+$/, "must be base64url");

export const pushSubscribeBodySchema = z.object({
  tenantId: z.uuid(),
  subscription: z.object({
    endpoint: z
      .url()
      .refine((u) => u.startsWith("https://"), {
        message: "endpoint must be an absolute https:// URL",
      }),
    keys: z.object({
      p256dh: base64url,
      auth: base64url,
    }),
  }),
});

export const pushUnsubscribeBodySchema = z.object({
  tenantId: z.uuid(),
  endpoint: z
    .url()
    .refine((u) => u.startsWith("https://"), {
      message: "endpoint must be an absolute https:// URL",
    }),
});

export type PushSubscribeBody = z.infer<typeof pushSubscribeBodySchema>;
export type PushUnsubscribeBody = z.infer<typeof pushUnsubscribeBodySchema>;

/** Parse + validate an untrusted JSON body; returns a discriminated result so
 *  the route maps failures to 400 without throwing across the HTTP boundary. */
export function parsePushBody<T>(
  schema: z.ZodType<T>,
  body: unknown,
): { ok: true; data: T } | { ok: false; issues: string[] } {
  const parsed = schema.safeParse(body);
  if (parsed.success) return { ok: true, data: parsed.data };
  return {
    ok: false,
    issues: parsed.error.issues.map(
      (issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`,
    ),
  };
}