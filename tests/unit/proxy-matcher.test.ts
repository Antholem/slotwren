import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/*
 * The proxy (session refresh, sign-in redirects, booking-link 404s) must never
 * run in front of routes that callers without a session reach: Inngest Cloud
 * and Stripe sign their own requests, and any website fetches the widget's
 * config (CORS *). Kept apart from the route tests: this Next testing module
 * expects Next's server runtime, which plain Vitest doesn't set up.
 */

type Matcher = (url: string) => boolean;
let runs: Matcher;

beforeAll(async () => {
  vi.resetModules();
  const stub = {
    SKIP_ENV_VALIDATION: "false",
    REQUIRE_FEATURE_KEYS: "false",
    NEXT_PUBLIC_APP_URL: "https://slotwren.example",
    NEXT_PUBLIC_SUPABASE_URL: "https://project.supabase.co",
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_test",
    DATABASE_URL: "postgresql://postgres:postgres@localhost:54322/postgres",
    SUPABASE_SECRET_KEY: "sb_secret_test",
  };
  for (const [key, value] of Object.entries(stub)) vi.stubEnv(key, value);
  const { config } = await import("@/proxy");
  const nextConfig = (await import("../../next.config")).default;
  runs = (url) => unstable_doesMiddlewareMatch({ config, nextConfig, url });
}, 60_000);

afterAll(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("proxy matcher", () => {
  it.each(["/api/inngest", "/api/webhooks/stripe", "/api/embed/lumen-studio"])(
    "never runs in front of %s",
    (url) => {
      expect(runs(url)).toBe(false);
    },
  );

  it.each(["/app", "/app/bookings", "/onboarding", "/sign-in", "/b/lumen-studio"])(
    "runs on %s",
    (url) => {
      expect(runs(url)).toBe(true);
    },
  );
});
