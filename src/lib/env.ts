import { z } from "zod";

/**
 * Runtime environment contract for Weekroost.
 *
 * Loading is deliberately lazy: `next build` and tooling must work without a
 * filled-in .env. Anything that actually needs configuration calls loadEnv(),
 * which fails fast with a readable summary of every invalid variable.
 */

const EnvSchema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),

  NEXT_PUBLIC_APP_URL: z.url().default("http://localhost:3000"),

  // Owner role (weekroost): migrations, better-auth identity tables,
  // provisioning. NOT used for tenant-scoped queries.
  DATABASE_URL: z
    .string()
    .min(1, "DATABASE_URL is required")
    .refine(
      (v) => v.startsWith("postgresql://") || v.startsWith("postgres://"),
      "DATABASE_URL must be a postgres:// or postgresql:// URL",
    ),

  // Request role (weekroost_app): every tenant-scoped query. Binds row-level
  // security — tenant tables are RLS-enforced against this role (see
  // src/lib/db.ts, withTenant()). Created by compose/init/001-roles.sql.
  DATABASE_APP_URL: z
    .string()
    .min(1, "DATABASE_APP_URL is required")
    .refine(
      (v) => v.startsWith("postgresql://") || v.startsWith("postgres://"),
      "DATABASE_APP_URL must be a postgres:// or postgresql:// URL",
    ),

  BETTER_AUTH_SECRET: z
    .string()
    .min(32, "BETTER_AUTH_SECRET must be at least 32 characters"),
  BETTER_AUTH_URL: z.url().default("http://localhost:3000"),

  TEMPORAL_ADDRESS: z.string().min(1).default("localhost:7233"),
  TEMPORAL_NAMESPACE: z.string().min(1).default("weekroost"),

  // Email is optional in development: inbox + web push work without it.
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().int().positive().optional(),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  EMAIL_FROM: z.string().optional(),

  // Web push (VAPID). Public key is exposed to the browser.
  NEXT_PUBLIC_VAPID_PUBLIC_KEY: z.string().optional(),
  VAPID_PRIVATE_KEY: z.string().optional(),
});

export type Env = z.infer<typeof EnvSchema>;

let cached: Env | null = null;

export function loadEnv(): Env {
  if (cached) return cached;
  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new Error(
      `Invalid environment configuration:\n${issues}\n\nSee .env.example for the expected shape.`,
    );
  }
  cached = parsed.data;
  return cached;
}
