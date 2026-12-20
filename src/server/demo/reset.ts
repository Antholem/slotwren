import "server-only";

import { env } from "@/env";
import { err, ok, type Result } from "@/lib/result";
import {
  createDemoBusinessIfMissing,
  findDemoBusiness,
  reseedDemoBusiness,
} from "@/server/db/queries/system/demo";
import { supabaseAdmin } from "@/server/supabase/admin";

import { ensureDemoOwner } from "./seed/demo-owner";

/*
 * The demo reset: Lumen Studio seeded afresh relative to now (bookings over
 * the last 4 weeks and the next 2, the five sample AI chats, Pro, AI on),
 * removing everything visitors added. Run nightly by an Inngest cron
 * (src/server/jobs/functions.ts), by an allowed owner's "Reset demo now", and
 * by the first demo sign-in when the demo doesn't exist yet (a new database).
 */

export type ResetOutcome = { businessId: string; bookings: number; at: string };

export async function resetDemo(now = new Date()): Promise<ResetOutcome> {
  const ownerId = await ensureDemoOwner(supabaseAdmin());
  const summary = await reseedDemoBusiness({ now, ownerId });
  return {
    businessId: summary.businessId,
    bookings: summary.past.length + summary.upcoming.length,
    at: now.toISOString(),
  };
}

/** The demo business's id, creating the demo first if it doesn't exist. */
export async function ensureDemoBusiness(): Promise<string> {
  const found = await findDemoBusiness({});
  if (found) return found.id;
  const ownerId = await ensureDemoOwner(supabaseAdmin());
  return createDemoBusinessIfMissing({ now: new Date(), ownerId });
}

/**
 * Who may press "Reset demo now": owners whose sign-in email is listed in
 * DEMO_ADMIN_EMAILS. Unset: nobody (the nightly cron still runs).
 */
export function canResetDemo(email: string | null | undefined): boolean {
  if (!email) return false;
  const allowed = (env.DEMO_ADMIN_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  return allowed.includes(email.toLowerCase());
}

/**
 * "Reset demo now" (Settings → Business): owners whose email is in
 * DEMO_ADMIN_EMAILS only. Runs the same reset as the nightly cron.
 */
export async function resetDemoNow(member: {
  role: "owner" | "staff";
  email: string | null;
}): Promise<Result<ResetOutcome, "forbidden" | "failed">> {
  if (member.role !== "owner" || !canResetDemo(member.email)) {
    return err("forbidden", "Only the demo's admins can reset it.");
  }
  try {
    return ok(await resetDemo());
  } catch (error) {
    console.error("[demo] reset failed", { error: (error as Error)?.name ?? "Unknown" });
    return err("failed", "The demo couldn't be reset. Please try again in a minute.");
  }
}
