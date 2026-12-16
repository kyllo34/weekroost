import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";

import { createOwnerDb, type OwnerDb } from "../db/owner";
import {
  authAccounts,
  authSessions,
  authUsers,
  authVerifications,
} from "../db/schema";
import { loadEnv } from "./env";

/**
 * Identity layer (PLAN §7, M1d): better-auth over the drizzle adapter, on
 * the OWNER-role connection.
 *
 * Two rules encoded here:
 *  - Invite-only (PLAN §4): `disableSignUp` closes the public sign-up
 *    endpoint. Accounts arrive only through provisioning (provision.ts),
 *    which is the same path the future email-invite flow will use.
 *  - Identity is global: the adapter only ever touches the four better-auth
 *    core tables (below); tenant data stays behind withTenant()/RLS.
 */

/**
 * better-auth resolves models by singular name and looks them up by key in
 * the schema map (our drizzle exports have descriptive JS names).
 */
export const authSchemaMap = {
  user: authUsers,
  session: authSessions,
  account: authAccounts,
  verification: authVerifications,
};

export interface AuthConfig {
  /** Owner-role URL for the identity tables (DATABASE_URL). */
  ownerUrl: string;
  baseURL: string;
  secret: string;
}

export function createAuthHandle(config: AuthConfig) {
  const owner: OwnerDb = createOwnerDb(config.ownerUrl);

  const auth = betterAuth({
    appName: "weekroost",
    baseURL: config.baseURL,
    secret: config.secret,

    database: drizzleAdapter(owner.db, {
      provider: "pg",
      schema: authSchemaMap,
      // Multi-row identity writes (user+account, session cleanup) run in a
      // transaction on the owner connection.
      transaction: true,
    }),

    advanced: {
      cookiePrefix: "weekroost",
      database: { generateId: "uuid" },
    },

    emailAndPassword: {
      enabled: true,
      // Invite-only: no public sign-up. (sign-in remains enabled; accounts
      // are created by provisioning, see src/db/provision.ts.)
      disableSignUp: true,
      minPasswordLength: 10,
    },

    // No socialProviders: in better-auth 1.7.30 social sign-in creates
    // accounts implicitly, so mounting GitHub OAuth would re-open public
    // self-sign-up regardless of disableSignUp (which only gates
    // email/password). Re-add GitHub OAuth in M6 together with an
    // invite-gated flow (account creation only for a redeemed invite).
  });

  return {
    auth,
    owner,
    close: () => owner.end(),
  };
}

export type AuthHandle = ReturnType<typeof createAuthHandle>;

let defaultHandle: AuthHandle | null = null;

/** The app-wide better-auth handle (lazy: `next build` runs without .env). */
export function getAuth(): AuthHandle {
  if (!defaultHandle) {
    const env = loadEnv();
    defaultHandle = createAuthHandle({
      ownerUrl: env.DATABASE_URL,
      baseURL: env.BETTER_AUTH_URL,
      secret: env.BETTER_AUTH_SECRET,
    });
  }
  return defaultHandle;
}

/** The better-auth instance for route handlers / server code. */
export function auth() {
  return getAuth().auth;
}
