# Lessons — repo-wide traps future builders should not re-learn

> Appended at the END of milestone rounds (handoff: "Self-observation"). Keep
> homelab-neutral: no host paths, no infrastructure details. One lesson per
> bullet, root cause first.

- **2026-12-18 (M4) — Concurrent signal bursts have no defined outcome; do not
  assert one.** A test firing contradictory workflow signals fully concurrently
  (`Promise.allSettled` over `handle.signal` RPCs) bets on favorable transport
  scheduling: Temporal appends signals in server-RECEIVE order, so under load a
  decline can legitimately leapfrog an approve, and the machine honoring the
  first answer it receives is CORRECT consent semantics (server receipt order
  authoritative; sender timestamps are claims). Fix pattern: dispatch ordered
  (await each delivery acknowledgement — it locks the history order) when the
  winner must be deterministic; keep late/duplicate/contradicting signals
  landing AFTER the outcome to prove absorption. The same class bit the
  allocations savepoint-race test: the competitor's INSERT must be gated to
  reach Postgres BEFORE the racing statement starts, or the interleave goes
  either way and an unhandled rejection masquerades as a timeout while the
  test's premise silently breaks. Both repairs preserve the original proof;
  both were root-caused from the observed failure, never guessed.

- **2026-12-18 (M4) — A headless Chromium with zero resolvable fonts FATAL-
  traps its renderer, and it looks like a network/server error.** When
  fontconfig resolves to no usable font (missing system fonts, or a
  FONTCONFIG_FILE pointing at a config whose includes/dirs do not exist),
  Skia's FontConfig interface hits `FATAL ... Not implemented` (SIGTRAP) on
  the first text layout — the browser process dies mid-navigation and Playwright
  reports the misleading "Target page, context or browser has been closed".
  ldd-clean shared libraries alone are NOT enough. Fix pattern: point
  FONTCONFIG_FILE at a minimal self-contained config (real font `<dir>` +
  writable `<cachedir>` + family aliases); capture `DEBUG=pw:browser` before
  guessing — the fatal line is in the browser stderr, not the test report.

- **2026-12-18 (M4) — Idempotence proofs belong at the constraint level, not
  the application level.** The no-double-notify guarantee is strongest when the
  DATABASE makes duplication impossible (UNIQUE `(tenant, dedupe_key)` checked
  BEFORE any send attempt) and every consumer path — workflow replay, signal
  redelivery, manual DLQ retry — collides on that one row by construction.
  Tests then assert structure (duplicate insert rejects; retries reopen IN
  PLACE; counts stay stable) instead of counting side effects across racy
  timing. The same shape generalizes: give every retryable effect a durable
  identity key and let the unique index be the arbiter.