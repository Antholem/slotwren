import "server-only";

import { eq } from "drizzle-orm";

import { monthWindow } from "@/lib/ai-guardrails";
import { PLAN_LIMITS } from "@/lib/plans";

import { adminQuery, type TenantScoped } from "../../admin";
import { businesses } from "../../schema";
import { bookingsCreatedIn } from "../plan-usage";

/**
 * Whether online booking is paused: a Free business that has used this
 * month's bookings (business timezone). The booking page says so before the
 * customer starts; booking/service.ts still decides at Confirm (under a lock).
 * Only the boolean leaves the database, never the plan or the count.
 */
export const isOnlineBookingPaused = adminQuery(
  async (db, { businessId, now }: TenantScoped & { now: Date }): Promise<boolean> => {
    const [business] = await db
      .select({ plan: businesses.plan, timezone: businesses.timezone })
      .from(businesses)
      .where(eq(businesses.id, businessId));
    if (!business) return false;
    const limit = PLAN_LIMITS[business.plan].monthlyBookings;
    if (limit === null) return false;
    const used = await db.transaction((tx) =>
      bookingsCreatedIn(tx, businessId, monthWindow(now, business.timezone)),
    );
    return used >= limit;
  },
);
