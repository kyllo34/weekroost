import crypto from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  loadVapidKeys,
  sendWebPush,
  vapidAuthorization,
  type PushMessage,
  type PushTarget,
  type VapidKeys,
} from "./push";

/**
 * The web-push transport's proof suite (M4, PLAN §8). The crypto fix under
 * test here: the payload coding is `aes128gcm` (RFC 8188 header + RFC 8291
 * §3.4 derivation + trailing padding) — NOT the legacy `aesgcm` KDF the
 * predecessor had bolted onto an aes128gcm header.
 *
 * Proof strategy (no network in this lane, so no live push-service vectors):
 *
 *  1. ROUND TRIP WITH RECORDED KEYS — the brief's sanctioned proof: a
 *     "browser" key pair is generated once and RECORDED (private key +
 *     p256dh + auth); `sendWebPush` runs through the fetchImpl seam; the
 *     captured body is decrypted by an INDEPENDENTLY WRITTEN receiver below
 *     (written from the subscription side: it consumes the header's ephemeral
 *     public key + the recorded private key) and must recover the exact JSON.
 *  2. STRUCTURE — the RFC 8188 header layout (salt | rs=4096 | idlen=65 |
 *     uncompressed point) and the exact body-length arithmetic
 *     (header + key + padded-plaintext-to-16-boundary + 16-byte GCM tag).
 *  3. BINDING — wrong auth secret / wrong subscriber private key / flipped
 *     ciphertext bit all FAIL to decrypt: the key material genuinely depends
 *     on every input, and AES-GCM's tag is doing its job.
 *  4. VAPID — the Authorization header parses as `vapid t=<JWT>, k=<spki>`;
 *     the ES256 signature VERIFIES against the public key (node verifies the
 *     ieee-p1363 form), claims carry the endpoint origin + expiry.
 */

const FIXED_NOW_S = 1_800_000_000; // deterministic VAPID exp

const MESSAGE: PushMessage = {
  title: "Reminder: your approval window closes soon",
  body: "The week of 2027-01-19 is still awaiting an answer.",
  tag: "booking:cab-1:2027-01-19:reminder",
  url: "/t/tenant-a/inbox",
};

// ---------------------------------------------------------------------------
// Fixtures: the recorded subscription + a VAPID pair
// ---------------------------------------------------------------------------

interface RecordedSubscription {
  /** The browser-side PRIVATE key — recorded here, never leaves the test. */
  privateKey: crypto.KeyObject;
  target: PushTarget; // what the server stores (endpoint + public material)
}

function makeSubscription(): RecordedSubscription {
  const pair = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const point = Buffer.from(
    pair.publicKey.export({ type: "spki", format: "der" }).subarray(-65),
  );
  return {
    privateKey: pair.privateKey,
    target: {
      endpoint: "https://push.example.test/send/recorded-subscription",
      p256dh: point.toString("base64url"),
      auth: crypto.randomBytes(16).toString("base64url"),
    },
  };
}

function makeVapidKeys(): VapidKeys {
  const pair = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return {
    publicKey: Buffer.from(
      pair.publicKey.export({ type: "spki", format: "der" }),
    ).toString("base64url"),
    privateKey: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

// ---------------------------------------------------------------------------
// The independent receiver (decrypt side of the round trip)
// ---------------------------------------------------------------------------

const SPKI_P256_PREFIX = Buffer.from(
  "3059301306072a8648ce3d020106082a8648ce3d030107034200",
  "hex",
);

function pointToPublicKey(point: Buffer): crypto.KeyObject {
  if (point.length !== 65 || point[0] !== 0x04) {
    throw new Error("receiver: not an uncompressed P-256 point");
  }
  return crypto.createPublicKey({
    key: Buffer.concat([SPKI_P256_PREFIX, point]),
    format: "der",
    type: "spki",
  });
}

interface DecryptResult {
  content: string;
  paddedLength: number;
}

/**
 * Decrypt one aes128gcm body as the SUBSCRIBER side would: parse the RFC
 * 8188 header, ECDH against the recorded private key, re-derive per RFC 8291
 * §3.4 (auth secret keys an HMAC over the DH secret; HKDF expands with the
 * header salt and the two-public-key context), AES-GCM-decrypt, then strip
 * the trailing padding (zeros, then the 0x01 delimiter). Throws on ANY
 * mismatch — including a GCM tag failure, which is how the binding tests
 * prove the key material depends on every input.
 */
function decryptAsSubscriber(
  body: Buffer,
  subscription: RecordedSubscription,
  authOverride?: string,
  privateKeyOverride?: crypto.KeyObject,
): DecryptResult {
  const HEADER_LEN = 16 + 4 + 1;
  if (body.length < HEADER_LEN + 65 + 16 + 1) {
    throw new Error("receiver: body too short for aes128gcm");
  }
  const salt = body.subarray(0, 16);
  const rs = body.readUInt32BE(16);
  const idlen = body[20]!;
  if (rs !== 4096) throw new Error(`receiver: rs field is ${rs}, want 4096`);
  if (idlen !== 65) throw new Error(`receiver: idlen is ${idlen}, want 65`);
  const uaPublic = body.subarray(HEADER_LEN, HEADER_LEN + idlen);
  const sealed = body.subarray(HEADER_LEN + idlen);
  if (sealed.length < 16 + 1) throw new Error("receiver: no ciphertext/tag");

  const dh = Buffer.from(
    crypto.diffieHellman({
      privateKey: privateKeyOverride ?? subscription.privateKey,
      publicKey: pointToPublicKey(uaPublic),
    }),
  );
  const authSecret = Buffer.from(authOverride ?? subscription.target.auth, "base64url");
  const asPublic = Buffer.from(subscription.target.p256dh, "base64url");

  // RFC 8291 §3.4 derivation, receiver-side mirror of the sender's stages.
  const prk = crypto.createHmac("sha256", authSecret).update(dh).digest();
  const info = Buffer.concat([
    Buffer.from("WebPush: info", "utf8"),
    Buffer.from([0x00]),
    uaPublic,
    asPublic,
  ]);
  const okm = Buffer.from(crypto.hkdfSync("sha256", prk, salt, info, 32));

  const decipher = crypto.createDecipheriv(
    "aes-128-gcm",
    okm.subarray(0, 16),
    okm.subarray(16, 28),
    { authTagLength: 16 },
  );
  decipher.setAuthTag(sealed.subarray(sealed.length - 16));
  const padded = Buffer.concat([
    decipher.update(sealed.subarray(0, sealed.length - 16)),
    decipher.final(), // throws on any tag/integrity mismatch
  ]);

  // Strip the trailing padding: zero octets, then the 0x01 delimiter.
  let end = padded.length;
  while (end > 0 && padded[end - 1] === 0x00) end -= 1;
  if (end === 0 || padded[end - 1] !== 0x01) {
    throw new Error("receiver: missing trailing pad delimiter (0x01)");
  }
  return {
    content: padded.subarray(0, end - 1).toString("utf8"),
    paddedLength: padded.length,
  };
}

// ---------------------------------------------------------------------------
// The fetchImpl seam capture
// ---------------------------------------------------------------------------

interface CapturedRequest {
  url: string;
  init: RequestInit;
}

async function captureSend(
  subscription: RecordedSubscription,
  message: PushMessage,
  keys: VapidKeys,
  status = 200,
): Promise<{ captured: CapturedRequest; outcome: Awaited<ReturnType<typeof sendWebPush>> }> {
  let captured: CapturedRequest | undefined;
  const fetchImpl: typeof fetch = async (url, init) => {
    captured = { url: String(url), init: init ?? {} };
    return new Response(null, { status });
  };
  const outcome = await sendWebPush(subscription.target, message, keys, {
    fetchImpl,
    now: FIXED_NOW_S,
  });
  if (!captured) throw new Error("fetchImpl was never called");
  return { captured, outcome };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("sendWebPush — aes128gcm round trip with recorded keys", () => {
  it("the push service receives a body that decrypts back to the exact message", async () => {
    const sub = makeSubscription();
    const keys = makeVapidKeys();
    const { captured, outcome } = await captureSend(sub, MESSAGE, keys);

    expect(outcome).toEqual({ ok: true });
    const body = Buffer.from(captured.init.body as Uint8Array);
    const { content, paddedLength } = decryptAsSubscriber(body, sub);
    expect(JSON.parse(content)).toEqual(MESSAGE);

    // Trailing-padding framing: content ‖ 0x01 ‖ zeros to a 16-byte boundary.
    expect(paddedLength % 16).toBe(0);
    expect(paddedLength).toBeGreaterThanOrEqual(MESSAGE.title.length + 1);
  });

  it("builds the exact RFC 8188 header + body-length arithmetic", async () => {
    const sub = makeSubscription();
    const keys = makeVapidKeys();
    const { captured } = await captureSend(sub, MESSAGE, keys);
    const body = Buffer.from(captured.init.body as Uint8Array);

    expect(body.readUInt32BE(16)).toBe(4096); // rs
    expect(body[20]).toBe(65); // idlen — uncompressed point
    expect(body[21]).toBe(0x04); // the point's uncompressed marker
    // header(21) + public key(65) + padded plaintext(to 16-boundary) + tag(16)
    const paddedLength = Math.ceil((JSON.stringify(MESSAGE).length + 1) / 16) * 16;
    expect(body.length).toBe(21 + 65 + paddedLength + 16);
  });

  it("two sends to one subscription produce distinct salted bodies", async () => {
    const sub = makeSubscription();
    const keys = makeVapidKeys();
    const a = await captureSend(sub, MESSAGE, keys);
    const b = await captureSend(sub, MESSAGE, keys);
    const bodyA = Buffer.from(a.captured.init.body as Uint8Array);
    const bodyB = Buffer.from(b.captured.init.body as Uint8Array);
    expect(bodyA.subarray(0, 16).equals(bodyB.subarray(0, 16))).toBe(false); // fresh salt
    expect(bodyA.equals(bodyB)).toBe(false);
    // …and BOTH decrypt — the fresh material is consistent, not just different.
    expect(JSON.parse(decryptAsSubscriber(bodyA, sub).content)).toEqual(MESSAGE);
    expect(JSON.parse(decryptAsSubscriber(bodyB, sub).content)).toEqual(MESSAGE);
  });
});

describe("sendWebPush — key-material binding and AEAD integrity", () => {
  it("a wrong auth secret cannot decrypt the body", async () => {
    const sub = makeSubscription();
    const keys = makeVapidKeys();
    const { captured } = await captureSend(sub, MESSAGE, keys);
    const body = Buffer.from(captured.init.body as Uint8Array);
    const rogueAuth = crypto.randomBytes(16).toString("base64url");
    expect(() => decryptAsSubscriber(body, sub, rogueAuth)).toThrow();
  });

  it("a wrong subscriber private key cannot decrypt the body", async () => {
    const sub = makeSubscription();
    const impostor = makeSubscription(); // different recorded private key
    const keys = makeVapidKeys();
    const { captured } = await captureSend(sub, MESSAGE, keys);
    const body = Buffer.from(captured.init.body as Uint8Array);
    expect(() => decryptAsSubscriber(body, sub, undefined, impostor.privateKey)).toThrow();
  });

  it("one flipped ciphertext bit breaks the GCM tag", async () => {
    const sub = makeSubscription();
    const keys = makeVapidKeys();
    const { captured } = await captureSend(sub, MESSAGE, keys);
    const body = Buffer.from(captured.init.body as Uint8Array);
    const tampered = Buffer.from(body);
    const sealedStart = 21 + 65; // first ciphertext octet
    tampered[sealedStart] ^= 0x01;
    expect(() => decryptAsSubscriber(tampered, sub)).toThrow();
  });
});

describe("sendWebPush — request shape and outcome vocabulary", () => {
  it("posts aes128gcm octet-stream with TTL and a vapid Authorization", async () => {
    const sub = makeSubscription();
    const keys = makeVapidKeys();
    const { captured } = await captureSend(sub, MESSAGE, keys);

    expect(captured.url).toBe(sub.target.endpoint);
    expect(captured.init.method).toBe("POST");
    const headers = captured.init.headers as Record<string, string>;
    expect(headers["Content-Encoding"]).toBe("aes128gcm");
    expect(headers["Content-Type"]).toBe("application/octet-stream");
    expect(headers.TTL).toBe("600");
    expect(headers.Authorization?.startsWith("vapid t=")).toBe(true);
  });

  it("maps 404/410 to gone, other failures to retryable errors", async () => {
    const sub = makeSubscription();
    const keys = makeVapidKeys();

    const gone404 = await captureSend(sub, MESSAGE, keys, 404);
    expect(gone404.outcome).toMatchObject({ ok: false, gone: true });
    const gone410 = await captureSend(sub, MESSAGE, keys, 410);
    expect(gone410.outcome).toMatchObject({ ok: false, gone: true });
    const serverError = await captureSend(sub, MESSAGE, keys, 500);
    expect(serverError.outcome).toMatchObject({ ok: false, gone: false });
  });

  it("a thrown transport error is a retryable failure, never a throw", async () => {
    const sub = makeSubscription();
    const keys = makeVapidKeys();
    const outcome = await sendWebPush(sub.target, MESSAGE, keys, {
      fetchImpl: (async () => {
        throw new Error("socket hang up");
      }) as unknown as typeof fetch,
    });
    expect(outcome).toMatchObject({ ok: false, gone: false });
    expect((outcome as { error: string }).error).toContain("socket hang up");
  });

  it("a subscription with a short auth secret fails as an error, not a crash", async () => {
    const sub = makeSubscription();
    sub.target.auth = crypto.randomBytes(8).toString("base64url"); // < 16 bytes
    const keys = makeVapidKeys();
    const outcome = await sendWebPush(sub.target, MESSAGE, keys, {
      fetchImpl: (async () => new Response(null, { status: 200 })) as typeof fetch,
    });
    expect(outcome).toMatchObject({ ok: false, gone: false });
    expect((outcome as { error: string }).error).toContain("auth secret");
  });
});

describe("vapidAuthorization — RFC 8292 JOSE ES256", () => {
  it("produces a verifiable vapid t=…, k=… header", () => {
    const keys = makeVapidKeys();
    const endpoint = "https://push.example.test/send/abc";
    const header = vapidAuthorization(endpoint, keys, FIXED_NOW_S);

    expect(header.startsWith("vapid t=")).toBe(true);
    const [, rest] = header.split("t=", 2);
    const [jwt, kPart] = rest!.split(", k=");
    expect(kPart).toBeDefined();

    const [b64Header, b64Claims, b64Sig] = jwt!.split(".");
    const headerJson = JSON.parse(Buffer.from(b64Header!, "base64url").toString("utf8"));
    expect(headerJson).toEqual({ typ: "JWT", alg: "ES256" });

    const claims = JSON.parse(Buffer.from(b64Claims!, "base64url").toString("utf8"));
    expect(claims.aud).toBe(new URL(endpoint).origin);
    expect(claims.exp).toBe(FIXED_NOW_S + 12 * 60 * 60);

    // The signature verifies against the PUBLIC key — the whole point of
    // VAPID: the push service can check authorship without our private key.
    const publicKey = crypto.createPublicKey({
      key: Buffer.from(keys.publicKey, "base64url"),
      format: "der",
      type: "spki",
    });
    const verified = crypto.verify(
      "sha256",
      Buffer.from(`${b64Header}.${b64Claims}`, "utf8"),
      { key: publicKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(b64Sig!, "base64url"),
    );
    expect(verified).toBe(true);

    // k= carries the application server's public key (SPKI, base64url).
    expect(kPart).toBe(keys.publicKey);
  });
});

describe("loadVapidKeys — lazy env contract", () => {
  it("returns null unless BOTH keys are present (next build stays env-free)", () => {
    expect(loadVapidKeys({})).toBeNull();
    expect(
      loadVapidKeys({ NEXT_PUBLIC_VAPID_PUBLIC_KEY: "pub-only" }),
    ).toBeNull();
    expect(loadVapidKeys({ VAPID_PRIVATE_KEY: "priv-only" })).toBeNull();
    const keys = loadVapidKeys({
      NEXT_PUBLIC_VAPID_PUBLIC_KEY: "pub",
      VAPID_PRIVATE_KEY: "priv",
    });
    expect(keys).toEqual({ publicKey: "pub", privateKey: "priv" });
  });
});