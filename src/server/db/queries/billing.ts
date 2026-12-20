import "server-only";

import { and, asc, eq, gte, lt, ne, sql } from "drizzle-orm";

import { monthWindow } from "@/lib/ai-guardrails";
import { PLAN_LIMITS, type Plan, type SubscriptionStatus } from "@/lib/plans";

import { type RlsClaims, withRls } from "../client";
import { bookings, businesses, staff, subscriptions } from "../schema";
import { bookingsCreatedIn, staffSeatsInUse, takesSeat } from "./plan-usage";

/*
 * Settings → Billing and the plan checks behind owner actions (withRls).
 * The subscription row is readable by owners only (RLS), so staff get null.
 */

export type BillingOverview = {
  plan: Plan;
  isDemo: boolean;
  hasStripeCustomer: boolean;
  subscription: {
    status: SubscriptionStatus;
    currentPeriodEnd: Date;
    cancelAtPeriodEnd: boolean;
    paymentFailedAt: Date | null;
  } | null;
  month: { start: Date; end: Date };
  staff: { id: string; name: string; color: "teal" | "violet" | "pink" }[];
  bookingsThisMonth: number;
  /** When this month's Free limit was (or would have been) reached; null if not yet. */
  limitReachedAt: Date | null;
  ai: { enabled: boolean; bookingsThisMonth: number };
};

export async function getBillingOverview(
  claims: RlsClaims,
  businessId: string,
  now: Date,
): Promise<BillingOverview | null> {
  return withRls(claims, async (tx) => {
    const [business] = await tx
      .select({
        plan: businesses.plan,
        isDemo: businesses.isDemo,
        stripeCustomerId: businesses.stripeCustomerId,
        aiEnabled: businesses.aiEnabled,
        timezone: businesses.timezone,
      })
      .from(businesses)
      .where(eq(businesses.id, businessId));
    if (!business) return null;
    const month = monthWindow(now, business.timezone);

    const [subscription] = await tx
      .select({
        status: subscriptions.status,
        currentPeriodEnd: subscriptions.currentPeriodEnd,
        cancelAtPeriodEnd: subscriptions.cancelAtPeriodEnd,
        paymentFailedAt: subscriptions.paymentFailedAt,
      })
      .from(subscriptions)
      .where(eq(subscriptions.businessId, businessId));

    const people = await tx
      .select({ id: staff.id, name: staff.name, color: staff.color })
      .from(staff)
      .where(and(eq(staff.businessId, businessId), takesSeat(businessId, now)))
      .orderBy(asc(staff.sortOrder), asc(staff.createdAt));

    const inMonth = and(
      eq(bookings.businessId, businessId),
      gte(bookings.createdAt, month.start),
      lt(bookings.createdAt, month.end),
      ne(bookings.status, "cancelled"),
    );
    const total = await bookingsCreatedIn(tx, businessId, month);
    const limit = PLAN_LIMITS.free.monthlyBookings!;
    const [nth] = await tx
      .select({ createdAt: bookings.createdAt })
      .from(bookings)
      .where(inMonth)
      .orderBy(asc(bookings.createdAt))
      .offset(limit - 1)
      .limit(1);
    const [ai] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(bookings)
      .where(and(inMonth, eq(bookings.source, "ai")));

    return {
      plan: business.plan,
      isDemo: business.isDemo,
      hasStripeCustomer: business.stripeCustomerId !== null,
      subscription: subscription ?? null,
      month: { start: month.start, end: month.end },
      staff: people,
      bookingsThisMonth: total,
      limitReachedAt: nth?.createdAt ?? null,
      ai: { enabled: business.aiEnabled, bookingsThisMonth: ai?.n ?? 0 },
    };
  });
}

/** What the checkout and portal actions need: the plan, the customer and the subscription. */
export async function getBillingAccount(claims: RlsClaims, businessId: string) {
  return withRls(claims, async (tx) => {
    const [row] = await tx
      .select({
        name: businesses.name,
        plan: businesses.plan,
        isDemo: businesses.isDemo,
        stripeCustomerId: businesses.stripeCustomerId,
        subscriptionStatus: subscriptions.status,
      })
      .from(businesses)
      .leftJoin(subscriptions, eq(subscriptions.businessId, businesses.id))
      .where(eq(businesses.id, businessId));
    return row ?? null;
  });
}

/**
 * The plan, how many staff seats are taken by everyone but `staffId`, and
 * whether `staffId` holds one already (Staff page actions).
 */
export async function getStaffSeats(
  claims: RlsClaims,
  businessId: string,
  { now, staffId }: { now: Date; staffId?: string },
): Promise<{ plan: Plan; others: number; seated: boolean } | null> {
  return withRls(claims, async (tx) => {
    const [business] = await tx
      .select({ plan: businesses.plan })
      .from(businesses)
      .where(eq(businesses.id, businessId));
    if (!business) return null;
    const [self] = staffId
      ? await tx
          .select({ id: staff.id })
          .from(staff)
          .where(
            and(
              eq(staff.id, staffId),
              eq(staff.businessId, businessId),
              takesSeat(businessId, now),
            ),
          )
      : [];
    return {
      plan: business.plan,
      others: await staffSeatsInUse(tx, businessId, { now, exceptStaffId: staffId }),
      seated: Boolean(self),
    };
  });
}
