import crypto from "node:crypto";

/**
 * The web-push transport (M4, PLAN §8): RFC 8030 (message submission) +
 * RFC 8291 (aes128gcm payload encryption) + RFC 8292 (VAPID), implemented on
 * `node:crypto` alone — deliberately NO `web-push` dependency (one less
 * unpinned crypto supply chain for a ~150-line protocol), in the same
 * "python3 pywebpush-style" shape the M4 brief prescribes.
 *
 * Pure transport: takes the subscription material and the VAPID key pair as
 * arguments — env reading lives in `loadVapidKeys` below the lazy boundary,
 * and everything above this module decides WHEN to push (flag + rows). It
 * performs no DB work and never throws for a delivery-level failure: the
 * result is a discriminated outcome the dispatch layer feeds into the pure
 * delivery machine (`src/domain/notification.ts`).
 */

/** VAPID key pair (the `web-push generate-vapid-keys` shape: PEM private). */
export interface VapidKeys {
  publicKey: string;
  privateKey: string;
}

/** The JSON body a browser service worker receives. */
export interface PushMessage {
  title: string;
  body: string;
  tag?: string;
  url?: string;
}

export interface PushTarget {
  endpoint: string;
  /** Subscription key `p256dh` (base64url, uncompressed P-256 point). */
  p256dh: string;
  /** Subscription `auth` secret (base64url). */
  auth: string;
}

/**
 * Outcome vocabulary (the transport's ENTIRE failure surface):
 *  - ok       2xx — the push service accepted the payload.
 *  - gone     404/410 — the subscription is dead: retire it, do not retry.
 *  - error    everything else (network, 4xx/5xx, bad material) — retryable.
 * A `gone` result is NOT an error: retrying a dead endpoint burns the
 * delivery budget for nothing (the dispatch layer retires the row's target
 * and counts the send as success when nothing retryable remains).
 */
export type PushOutcome =
  | { ok: true }
  | { ok: false; gone: true; error: string }
  | { ok: false; gone: false; error: string };

const REQUEST_TIMEOUT_MS = 10_000;
const VAPID_VALIDITY_S = 12 * 60 * 60;
/** The `rs` (record size) field of the aes128gcm header — RFC 8188 §2.1's
 *  conventional 4096. NOT an RSA parameter: `rs` bounds the largest record
 *  the encoder may produce; push bodies are far below it. */
const RECORD_SIZE = 4096;

const b64u = (data: Buffer | Uint8Array): string =>
  Buffer.from(data).toString("base64url");

function b64uDecode(value: string): Buffer {
  const buf = Buffer.from(value, "base64url");
  if (buf.length === 0) throw new Error("push: empty base64url value");
  return buf;
}

/** Rebuild a SPKI DER around a raw uncompressed P-256 point (constant
 *  AlgorithmIdentifier prefix for id-ecPublicKey + prime256v1). */
const SPKI_EC_P256_PREFIX = Buffer.from(
  "3059301306072a8648ce3d020106082a8648ce3d030107034200",
  "hex",
);

function publicKeyFromRawPoint(point: Buffer): crypto.KeyObject {
  if (point.length !== 65 || point[0] !== 0x04) {
    throw new Error("push: p256dh must be a 65-byte uncompressed P-256 point");
  }
  return crypto.createPublicKey({
    key: Buffer.concat([SPKI_EC_P256_PREFIX, point]),
    format: "der",
    type: "spki",
  });
}

/** ECDH over raw points (both sides uncompressed, like every push stack). */
function ecdh(privateKey: crypto.KeyObject, peerPoint: Buffer): Buffer {
  return Buffer.from(
    crypto.diffieHellman({ privateKey, publicKey: publicKeyFromRawPoint(peerPoint) }),
  );
}

/** DER ECDSA signature → the 64-byte fixed-width JOSE form (JWS ES256). */
function derToRawSignature(der: Buffer): Buffer {
  // Minimal ASN.1 walk: SEQUENCE { INTEGER r, INTEGER s }.
  if (der[0] !== 0x30) throw new Error("push: bad DER sequence");
  let off = 2;
  if ((der[1] & 0x80) !== 0) off = 2 + (der[1] & 0x7f); // long-form length (never for P-256, but be safe)
  const readInt = (): Buffer => {
    if (der[off] !== 0x02) throw new Error("push: bad DER integer");
    const len = der[off + 1];
    const value = der.subarray(off + 2, off + 2 + len);
    off += 2 + len;
    const unsigned = value[0] === 0x00 ? value.subarray(1) : value;
    return Buffer.concat([Buffer.alloc(32 - unsigned.length), unsigned], 32);
  };
  return Buffer.concat([readInt(), readInt()]);
}

/** VAPID `Authorization: vapid t=…, k=…` (RFC 8292, JOSE ES256). */
export function vapidAuthorization(
  endpoint: string,
  keys: VapidKeys,
  now = Math.floor(Date.now() / 1000),
): string {
  const audience = new URL(endpoint).origin;
  const privateKey = crypto.createPrivateKey(keys.privateKey);
  const header = b64u(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" }), "utf8"));
  const claims = b64u(
    Buffer.from(
      JSON.stringify({ aud: audience, exp: Math.floor(now + VAPID_VALIDITY_S) }),
      "utf8",
    ),
  );
  const signingInput = `${header}.${claims}`;
  const der = crypto.sign("sha256", Buffer.from(signingInput, "utf8"), {
    key: privateKey,
    dsaEncoding: "der",
  });
  const jws = `${signingInput}.${b64u(derToRawSignature(der))}`;
  return `vapid t=${jws}, k=${b64u(b64uDecode(keys.publicKey))}`;
}

/**
 * One aes128gcm payload (RFC 8188 content coding + RFC 8291 §3.4 Web Push
 * key derivation):
 *
 *   body = header ‖ app-server-public-key ‖ AES-128-GCM(padded plaintext)
 *
 *   header = salt(16, random) ‖ rs(uint32 BE = 4096) ‖ idlen(1 = 65)
 *
 * Key derivation — every input has exactly one role:
 *
 *   PRK = HMAC-SHA-256(key = subscription auth secret, message = DH secret)
 *         The HKDF-Extract shape: the long-lived browser↔push-service secret
 *         keys this message's ECDH output, so only a holder of `auth` can
 *         derive the content key — both public keys alone are not enough.
 *
 *   INFO = "WebPush: info\0" ‖ appServerPublic ‖ subscriberPublic
 *         Binds the key material to BOTH endpoints' keys; the receiver
 *         rebuilds this context from the aes128gcm header plus its own
 *         subscription point, so material cannot cross subscriptions.
 *
 *   OKM  = HKDF(salt = header salt, IKM = PRK, info = INFO)[0..32)
 *         The random per-message header salt diversifies the expansion — no
 *         two messages share key material even on one subscription.
 *         CEK = OKM[0..16), nonce = OKM[16..28).
 *
 * Padding (TRAILING, RFC 8188): the encrypted plaintext is
 * `content ‖ 0x01 ‖ 0x00…` — one delimiter octet, then zero octets up to
 * the next 16-byte boundary. A receiver strips trailing zeros and the
 * delimiter to recover the content (JSON bodies never end in 0x00, so the
 * scan is unambiguous).
 */
function encryptPayload(
  plaintext: Buffer,
  target: PushTarget,
  localKeys: { private: crypto.KeyObject; publicPoint: Buffer },
): Buffer {
  const uaPublic = localKeys.publicPoint;
  const asPublic = b64uDecode(target.p256dh);
  const authSecret = b64uDecode(target.auth);
  if (authSecret.length < 16) {
    throw new Error("push: subscription auth secret shorter than 16 bytes");
  }

  const dhSecret = ecdh(localKeys.private, asPublic);
  const salt = crypto.randomBytes(16);

  // Stage 1 — bind the auth secret to the ECDH secret (Extract shape).
  const prk = crypto.createHmac("sha256", authSecret).update(dhSecret).digest();

  // Stage 2 — expand into message key material: bound to both public keys,
  // diversified by the per-message header salt.
  const info = Buffer.concat([
    Buffer.from("WebPush: info", "utf8"),
    Buffer.from([0x00]),
    uaPublic,
    asPublic,
  ]);
  const okm = Buffer.from(crypto.hkdfSync("sha256", prk, salt, info, 32));
  const contentKey = okm.subarray(0, 16);
  const nonce = okm.subarray(16, 28);

  // Trailing padding: content ‖ 0x01 delimiter ‖ zeros to the next 16-byte
  // boundary (see header comment).
  const paddedLength = Math.ceil((plaintext.length + 1) / 16) * 16;
  const padded = Buffer.concat([
    plaintext,
    Buffer.from([0x01]),
    Buffer.alloc(paddedLength - plaintext.length - 1, 0x00),
  ]);

  const cipher = crypto.createCipheriv("aes-128-gcm", contentKey, nonce, {
    authTagLength: 16,
  });
  const ciphertext = Buffer.concat([
    cipher.update(padded),
    cipher.final(),
    cipher.getAuthTag(),
  ]);

  // RFC 8188 header: salt | rs | idlen — then the sender's public key.
  const header = Buffer.alloc(16 + 4 + 1);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header[20] = uaPublic.length;
  return Buffer.concat([header, uaPublic, ciphertext]);
}

/**
 * Send one push message. `fetchImpl` is the test seam (the same convention
 * as the authorize()/scope seams: production never passes it).
 */
export async function sendWebPush(
  target: PushTarget,
  message: PushMessage,
  keys: VapidKeys,
  opts: { fetchImpl?: typeof fetch; now?: number } = {},
): Promise<PushOutcome> {
  try {
    const local = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const publicPoint = Buffer.from(
      local.publicKey.export({ type: "spki", format: "der" }).subarray(-65),
    );
    const plaintext = Buffer.from(JSON.stringify(message), "utf8");
    const body = encryptPayload(plaintext, target, {
      private: local.privateKey,
      publicPoint,
    });

    const fetchImpl = opts.fetchImpl ?? fetch;
    const response = await fetchImpl(target.endpoint, {
      method: "POST",
      headers: {
        TTL: "600",
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        Authorization: vapidAuthorization(target.endpoint, keys, opts.now),
      },
      body: new Uint8Array(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    if (response.ok) return { ok: true };
    if (response.status === 404 || response.status === 410) {
      return { ok: false, gone: true, error: `push service retired the endpoint (HTTP ${response.status})` };
    }
    return { ok: false, gone: false, error: `push service returned HTTP ${response.status}` };
  } catch (e) {
    return { ok: false, gone: false, error: `push send failed: ${String((e as Error)?.message ?? e)}` };
  }
}

/**
 * VAPID keys from the env contract — LAZY (the repo's rule: nothing reads
 * env at module scope; `next build` passes with zero push env). Returns
 * null when push is not configured; the dispatch layer treats that as
 * "push unavailable" and creates NO web_push delivery rows (the in_app row
 * carries the notification), so a flag-off deployment leaves zero DLQ noise.
 */
export function loadVapidKeys(
  env: Record<string, string | undefined> = process.env,
): VapidKeys | null {
  const publicKey = env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
  const privateKey = env.VAPID_PRIVATE_KEY;
  if (!publicKey || !privateKey) return null;
  return { publicKey, privateKey };
}
