/**
 * Seeds the Lumen Studio demo business: 3 staff, 6 services, weekly hours,
 * time off, 8 FAQs, 40 customers and ~120 past (last 4 weeks) + ~30 upcoming
 * (next 2 weeks) bookings, five AI receptionist conversations (one per outcome),
 * plus a demo owner login linked to Mia.
 *
 *   pnpm db:seed                 # local Supabase (default)
 *   SEED_ALLOW_REMOTE=true pnpm db:seed   # anywhere else, deliberately
 *
 * Idempotent: it deletes the existing lumen-studio business (cascading to all
 * its rows) and recreates it. The nightly demo reset (an Inngest cron, see
 * src/server/demo/reset.ts) runs the same seedLumenStudio() inside the app.
 *
 * Runs outside Next.js, so it builds its own connection instead of importing
 * src/server/db/client.ts (which is server-only).
 */
import { loadEnvConfig } from "@next/env";
import { createClient } from "@supabase/supabase-js";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import * as schema from "../src/server/db/schema";
import { ensureDemoOwner } from "../src/server/demo/seed/demo-owner";
import type { GeneratedBooking } from "../src/server/demo/seed/generate";
import {
  BUSINESS,
  CUSTOMERS,
  DEMO_OWNER,
  FAQS,
  SERVICES,
  STAFF,
} from "../src/server/demo/seed/lumen-studio";
import { seedLumenStudio } from "../src/server/demo/seed/seed-lumen";

loadEnvConfig(process.cwd(), true);

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set. See .env.example.`);
  return value;
}

const DATABASE_URL = requireEnv("DATABASE_URL");
const SUPABASE_URL = requireEnv("NEXT_PUBLIC_SUPABASE_URL");
const SUPABASE_SECRET_KEY = requireEnv("SUPABASE_SECRET_KEY");

// Refuse to wipe a remote database by accident.
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "host.docker.internal"]);
if (!LOCAL_HOSTS.has(new URL(DATABASE_URL).hostname) && process.env.SEED_ALLOW_REMOTE !== "true") {
  console.error(
    `Refusing to seed ${new URL(DATABASE_URL).hostname}: not a local database.\n` +
      "Set SEED_ALLOW_REMOTE=true if you really mean it.",
  );
  process.exit(1);
}

async function main() {
  const started = Date.now();
  const now = new Date();
  const supabase = createClient(SUPABASE_URL, SUPABASE_SECRET_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const ownerId = await ensureDemoOwner(supabase);

  const client = postgres(DATABASE_URL, { prepare: false, max: 1, onnotice: () => {} });
  const db = drizzle(client, { schema });
  let summary;
  try {
    summary = await db.transaction((tx) => seedLumenStudio(tx, { now, ownerId }));
  } finally {
    await client.end();
  }

  const byStatus = (list: GeneratedBooking[]) =>
    Object.entries(Object.groupBy(list, (b) => b.status))
      .map(([status, rows]) => `${status} ${rows!.length}`)
      .join(", ");

  console.log(`Seeded ${BUSINESS.name} (/b/${BUSINESS.slug}) in ${Date.now() - started} ms`);
  console.log(
    `  staff ${STAFF.length}, services ${SERVICES.length}, FAQs ${FAQS.length}, customers ${CUSTOMERS.length}`,
  );
  console.log(`  past bookings ${summary.past.length} (${byStatus(summary.past)})`);
  console.log(`  upcoming bookings ${summary.upcoming.length} (${byStatus(summary.upcoming)})`);
  console.log(`  time off ${summary.timeOff}; demo owner ${DEMO_OWNER.email}`);
  console.log("  AI conversations 5 (booked, rescheduled, cancelled, handed off, FAQ)");
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
