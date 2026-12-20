import "server-only";

import { err, ok, type Result } from "@/lib/result";
import { limitAll } from "@/server/rate-limit";
import { supabaseAdmin } from "@/server/supabase/admin";

import { ensureDemoBusiness } from "./reset";
import { DEMO_OWNER } from "./seed/lumen-studio";

/*
 * "Try the live demo": a one-time sign-in for the shared demo owner, made on
 * the server. Auth's admin API issues a magic-link token for the demo owner's
 * address (no email is sent); the caller verifies it at once with the
 * visitor's cookie-bound client, which sets their session. The secret key and
 * the token never reach the browser, and there is no password to reuse.
 */

export type DemoSignInError = "rate_limited" | "unavailable";

export async function demoSignInToken(
  ip: string,
  now = Date.now(),
): Promise<Result<{ tokenHash: string; businessId: string }, DemoSignInError>> {
  const limited = await limitAll([["demo:ip", ip]], now);
  if (!limited.ok) return err("rate_limited", limited.message);

  try {
    // A new database: the first visitor's click creates the demo.
    const businessId = await ensureDemoBusiness();
    const { data, error } = await supabaseAdmin().auth.admin.generateLink({
      type: "magiclink",
      email: DEMO_OWNER.email,
    });
    const tokenHash = data?.properties?.hashed_token;
    if (error || !tokenHash) {
      console.error("[demo] generateLink failed", { status: error?.status, code: error?.code });
      return err("unavailable", DEMO_UNAVAILABLE);
    }
    return ok({ tokenHash, businessId });
  } catch (error) {
    console.error("[demo] sign-in failed", { error: (error as Error)?.name ?? "Unknown" });
    return err("unavailable", DEMO_UNAVAILABLE);
  }
}

export const DEMO_UNAVAILABLE = "The demo isn't available right now. Please try again in a minute.";
