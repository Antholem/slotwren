import "server-only";

import { and, eq } from "drizzle-orm";

import { BUSINESS } from "@/server/demo/seed/lumen-studio";
import { lockDemoReset, type SeedSummary, seedLumenStudio } from "@/server/demo/seed/seed-lumen";

import { tenantLookup } from "../../admin";
import type { Database, Transaction } from "../../client";
import { businesses } from "../../schema";

/*
 * The shared demo business (Lumen Studio): found by its fixed slug and the
 * is_demo flag, never by anything a visitor sends.
 */

async function demoIn(db: Database | Transaction): Promise<{ id: string } | null> {
  const [row] = await db
    .select({ id: businesses.id })
    .from(businesses)
    .where(and(eq(businesses.slug, BUSINESS.slug), eq(businesses.isDemo, true)))
    .limit(1);
  return row ?? null;
}

/** The live demo business's id, or null before the first reset. */
export const findDemoBusiness = tenantLookup("demoBusiness", (db, _: Record<string, never>) =>
  demoIn(db),
);

/**
 * The demo business's id, seeding it first when there is none (a new
 * database). Checked again under the reset lock, so two first visitors at once
 * create it once: the second never deletes the first one's demo.
 */
export const createDemoBusinessIfMissing = tenantLookup(
  "demoBusiness",
  (db, { now, ownerId }: { now: Date; ownerId: string }): Promise<string> =>
    db.transaction(async (tx) => {
      await lockDemoReset(tx);
      const existing = await demoIn(tx);
      if (existing) return existing.id;
      return (await seedLumenStudio(tx, { now, ownerId })).businessId;
    }),
);

/**
 * Delete the demo business (and with it everything visitors added) and seed
 * it again, in one transaction: visitors see the old demo or the new one,
 * never half of either. Two resets at once take turns (an advisory lock).
 */
export const reseedDemoBusiness = tenantLookup(
  "demoBusiness",
  (db, { now, ownerId }: { now: Date; ownerId: string }): Promise<SeedSummary> =>
    db.transaction((tx) => seedLumenStudio(tx, { now, ownerId })),
);
