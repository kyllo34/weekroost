# Weekroost production image (M6a-1 — PLAN §10, deploy/README.md).
#
# TWO commands run from this image; the compose stack on the deploy side
# picks which container gets which (nothing here is host-specific):
#
#   WEB (default CMD):    node server.js
#       Serves the Next.js standalone bundle on port 3000 (EXPOSE below).
#
#   TEMPORAL WORKER:      node_modules/.bin/tsx src/temporal/worker.ts
#       Polls the configured task queue. Connection settings (TEMPORAL_*)
#       and DATABASE_* arrive from the deploy environment at runtime —
#       the image bakes NO env and ships NO .env (.dockerignore keeps it
#       out of every stage).
#
# Schema migrations are applied deploy-side, NOT from this image: drizzle-kit
# is a devDependency by design, so `db:migrate` runs wherever the operator's
# tooling runs; the nightly demo re-seed (`npm run db:seed:demo`) DOES run
# inside this image (tsx + src/db/seedDemo.ts ship below).
#
# Hardening notes — the deploy side enforces the rest (no-new-privileges,
# read-only rootfs, resource limits, own network; see deploy/README.md):
#   - Non-root: node:22-alpine carries user `node` (uid 1000) already; the
#     final stage drops to it and needs no root anywhere.
#   - Zero build args, zero secrets at build time; `.env` and `.git` cannot
#     reach any stage (.dockerignore + the explicit COPY lists below).
#
# KNOWN LIMITATION (flagged for the controller in the M6a-1 report — do not
# silently "fix" either side): @temporalio/core-bridge 1.28.0 ships prebuilt
# native binaries for glibc linux ONLY (releases/x86_64-unknown-linux-gnu,
# aarch64-unknown-linux-gnu; its common.js maps linux -> unknown-linux-gnu,
# no musl target). On this alpine/musl base the WEB container is unaffected
# (the standalone server graph never imports @temporalio/*), but the WORKER
# command cannot load the bridge unless the runtime supplies a glibc
# compatibility layer (e.g. `apk add libc6-compat`) or the base moves to a
# glibc image. Not verifiable in a lane without a docker daemon — adjudicate
# before wiring the worker container.

# ── Stage 1: production dependencies ─────────────────────────────────────────
# `--omit=dev` is complete for BOTH roles now that tsx lives in
# dependencies (M6a-1 moved it so the worker command resolves here).
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# ── Stage 2: full install + production build ─────────────────────────────────
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
# Everything else the build reads (respecting .dockerignore: no .env/.git
# can enter here even by accident).
COPY . .
# next.config.ts sets output:"standalone" — emits .next/standalone (server
# entry + traced server chunks + traced node_modules subset).
RUN npm run build

# ── Stage 3: runtime — standalone web server + Temporal worker inputs ────────
FROM node:22-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
# The canonical standalone layout: server.js, its .next server artifacts and
# its own traced node_modules subset.
COPY --from=build /app/.next/standalone ./
# Overlay the FULL production dependency tree over the traced subset: the
# tracer follows the WEB graph only (deliberately Temporal-free), so the
# worker's imports (@temporalio/*, tsx and their transitive deps) come from
# here instead. Identical versions overwrite identically; nothing beyond
# production dependencies ships.
COPY --from=deps /app/node_modules ./node_modules
# Static assets and public/ are not traced by the standalone builder.
COPY --from=build /app/.next/static ./.next/static
COPY --from=build /app/public ./public
# The worker executes from SOURCE (tsx compiles on the fly; the SDK bundles
# workflows at startup via webpack+swc, both production deps of
# @temporalio/worker) — so the app source tree ships too.
COPY --from=build /app/src ./src

# Unprivileged runtime: the base image's built-in `node` user (uid 1000).
USER node
EXPOSE 3000
CMD ["node", "server.js"]
