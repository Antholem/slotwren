import "server-only";

import { eq } from "drizzle-orm";

import { type RlsClaims, withRls } from "../client";
import { businesses } from "../schema";

/**
 * Whether this business is the shared demo (Lumen Studio). Asked by every
 * demo guardrail (src/server/demo/guard.ts) from the database, never from
 * what the caller says. False for a business the user can't see.
 */
export async function isDemoBusiness(claims: RlsClaims, businessId: string): Promise<boolean> {
  const [row] = await withRls(claims, (tx) =>
    tx.select({ isDemo: businesses.isDemo }).from(businesses).where(eq(businesses.id, businessId)),
  );
  return row?.isDemo === true;
}
