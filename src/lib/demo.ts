/**
 * The public-demo landing target (M6a-2). The nightly demo seeder
 * (`src/db/seedDemo.ts`) creates exactly one tenant with a fixed id and a
 * published shared login, so a signed-in visitor on `/` can land directly on
 * it. Other deployments never seed that tenant: their visitors hit the
 * fail-closed authz message on `/t/*` (which links back to `/`), which is
 * the honest answer there.
 */
export const DEMO_TENANT_URL = "/t/d0d0d0d0-0000-4000-8000-000000000001";
