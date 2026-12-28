import { createHmac, randomBytes } from "node:crypto";

import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type * as RouteModule from "@/app/api/inngest/route";

/*
 * /api/inngest in cloud mode (production): reachable with no session, cookies
 * or same-origin headers, so Inngest Cloud can sync and run the functions. The
 * SDK, not our code, decides: a request signed with INNGEST_SIGNING_KEY (or
 * INNGEST_SIGNING_KEY_FALLBACK during a rotation) gets the introspection, and
 * anything else gets the SDK's own 401.
 */

const keyHex = () => randomBytes(32).toString("hex");
const SIGNING_KEY = `signkey-prod-${keyHex()}`;
const FALLBACK_KEY = `signkey-prod-${keyHex()}`;
const ORIGIN = "https://slotwren.example";
const URL_ = `${ORIGIN}/api/inngest`;

/** What Inngest Cloud sends: HMAC-SHA256 of body + timestamp, keyed by the key without its prefix. */
function sign(body: string, signingKey: string) {
  const t = Math.round(Date.now() / 1000).toString();
  const key = signingKey.replace(/^signkey-\w+-/, "");
  const s = createHmac("sha256", key)
    .update(body + t)
    .digest("hex");
  return `t=${t}&s=${s}`;
}

type Route = typeof RouteModule;
let route: Route;
let functionCount: number;

beforeAll(async () => {
  vi.resetModules();
  const stub = {
    SKIP_ENV_VALIDATION: "false",
    REQUIRE_FEATURE_KEYS: "false",
    NEXT_PUBLIC_APP_URL: ORIGIN,
    NEXT_PUBLIC_SUPABASE_URL: "https://project.supabase.co",
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_test",
    DATABASE_URL: "postgresql://postgres:postgres@localhost:54322/postgres",
    SUPABASE_SECRET_KEY: "sb_secret_test",
    VERCEL_ENV: "production",
    INNGEST_DEV: "0",
    INNGEST_EVENT_KEY: "test-event-key",
    INNGEST_SIGNING_KEY: SIGNING_KEY,
    INNGEST_SIGNING_KEY_FALLBACK: FALLBACK_KEY,
  };
  for (const [key, value] of Object.entries(stub)) vi.stubEnv(key, value);
  route = await import("@/app/api/inngest/route");
  functionCount = (await import("@/server/jobs/functions")).functions.length;
  // The route pulls in every job's code (bookings, email, AI retention): slow to load cold.
}, 60_000);

afterAll(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

/** A request with no cookies, Origin, Referer or Sec-Fetch-* headers, like Inngest Cloud's. */
function request(method: string, { body, signature }: { body?: string; signature?: string } = {}) {
  const headers = new Headers({ "content-type": "application/json" });
  if (signature) headers.set("x-inngest-signature", signature);
  return new NextRequest(URL_, { method, headers, body });
}

describe("GET /api/inngest", () => {
  it("answers Inngest's signed introspection in cloud mode", async () => {
    const res = await route.GET(request("GET", { signature: sign("", SIGNING_KEY) }), undefined);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      mode: "cloud",
      authentication_succeeded: true,
      app_id: "slotwren",
      has_signing_key: true,
      has_event_key: true,
      function_count: functionCount,
    });
    expect(body.signing_key_hash).toEqual(expect.any(String));
    expect(body.signing_key_fallback_hash).toEqual(expect.any(String));
  });

  it("accepts the fallback key during a rotation", async () => {
    const res = await route.GET(request("GET", { signature: sign("", FALLBACK_KEY) }), undefined);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ authentication_succeeded: true });
  });

  it("answers the SDK's own 401, not a sign-in redirect, without a valid signature", async () => {
    for (const signature of [undefined, sign("", `signkey-prod-${keyHex()}`)]) {
      const res = await route.GET(request("GET", { signature }), undefined);
      expect(res.status).toBe(401);
      expect(res.headers.get("location")).toBeNull();
      expect(await res.json()).toEqual({ message: "Unauthorized" });
    }
  });
});

describe("PUT /api/inngest (Inngest Cloud's 'Sync')", () => {
  it("syncs in band when the request is signed", async () => {
    const body = JSON.stringify({ url: URL_ });
    const req = request("PUT", { body, signature: sign(body, SIGNING_KEY) });
    req.headers.set("x-inngest-sync-kind", "in_band");
    const res = await route.PUT(req, undefined);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-inngest-sync-kind")).toBe("in_band");
    const sync = await res.json();
    expect(sync.app_id).toBe("slotwren");
    expect(sync.functions).toHaveLength(functionCount);
  });

  it("refuses an in-band sync signed with another key", async () => {
    const body = JSON.stringify({ url: URL_ });
    const req = request("PUT", { body, signature: sign(body, `signkey-prod-${keyHex()}`) });
    req.headers.set("x-inngest-sync-kind", "in_band");
    const res = await route.PUT(req, undefined);
    expect(res.status).toBe(401);
  });
});
