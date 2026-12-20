import "server-only";

import { and, eq, gte, lt, ne, sql } from "drizzle-orm";

import type { Transaction } from "../client";
import { bookings, staff, staffInvites } from "../schema";

/*
 * What counts against the Free plan's limits (src/lib/plans.ts), on whatever
 * transaction the caller has: the booking store's (public or member) and the
 * Billing page's and Staff actions' (withRls). Every query filters by business.
 */

/**
 * Bookings created in `[start, end)`, except cancelled ones: every source
 * counts, but only online booking (page, widget, AI) pauses at the limit.
 */
export async function bookingsCreatedIn(
  tx: Transaction,
  businessId: string,
  { start, end }: { start: Date; end: Date },
): Promise<number> {
  const [row] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(bookings)
    .where(
      and(
        eq(bookings.businessId, businessId),
        gte(bookings.createdAt, start),
        lt(bookings.createdAt, end),
        ne(bookings.status, "cancelled"),
      ),
    );
  return row?.n ?? 0;
}

/**
 * Staff who take a seat: bookable (active), or invited and not yet accepted
 * (the invite switches them on). `exceptStaffId` leaves one out (the person
 * being edited).
 */
export async function staffSeatsInUse(
  tx: Transaction,
  businessId: string,
  { now, exceptStaffId }: { now: Date; exceptStaffId?: string },
): Promise<number> {
  const [row] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(staff)
    .where(
      and(
        eq(staff.businessId, businessId),
        exceptStaffId ? ne(staff.id, exceptStaffId) : undefined,
        takesSeat(businessId, now),
      ),
    );
  return row?.n ?? 0;
}

/** A `where` condition on `staff`: this person takes a seat (see staffSeatsInUse). */
export function takesSeat(businessId: string, now: Date) {
  return sql`(${staff.active} or exists (
    select 1 from ${staffInvites}
    where ${staffInvites.staffId} = ${staff.id}
      and ${staffInvites.businessId} = ${businessId}
      and ${staffInvites.acceptedAt} is null
      and ${staffInvites.expiresAt} > ${now.toISOString()}::timestamptz))`;
}
