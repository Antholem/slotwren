import "server-only";

import { and, eq, isNull, sql } from "drizzle-orm";

import { planForStatus } from "@/lib/plans";
import {
  failureStillCurrent,
  paymentFailedAfter,
  shouldApply,
  type StoredSubscription,
  type SubscriptionSnapshot,
} from "@/server/billing/sync";

import { adminQuery, type TenantScoped, tenantLookup } from "../../admin";
import type { Transaction } from "../../client";
import { businesses, stripeEvents, subscriptions } from "../../schema";

/*
 * What the Stripe webhook writes (adminDb: no user). The webhook is the only
 * thing that changes `businesses.plan`, and only from a subscription row:
 * a business without one (the demo business is Pro by seed, with no Stripe
 * customer) is never touched, and is_demo is excluded on top.
 */

export type ApplyOutcome = "duplicate" | "applied" | "stale" | "unknown_customer";

export type BillingChange = {
  event: { id: string; type: string };
  /** Stripe customer the event is about. */
  customerId: string;
  /** checkout.session.completed only: our client_reference_id, to link the customer. */
  linkBusinessId?: string | null;
  subscription?: SubscriptionSnapshot | null;
  paymentFailed?: { subscriptionId: string | null; at: Date } | null;
};

/** Record an event with no business to act on (unhandled types), so replays stay no-ops. */
export async function recordStripeEvent(tx: Transaction, event: { id: string; type: string }) {
  const inserted = await tx
    .insert(stripeEvents)
    .values({ id: event.id, type: event.type })
    .onConflictDoNothing()
    .returning({ id: stripeEvents.id });
  return inserted.length > 0;
}

/**
 * Apply one verified event, once. In one transaction: the event id is stored
 * first (a replay, even a concurrent one, finds it and changes nothing), the
 * business is found by its Stripe customer, and the subscription row and plan
 * are written only if this event is newer than what's stored. If anything
 * throws, the event id rolls back too and Stripe's retry gets another go.
 */
export const applyBillingChange = tenantLookup(
  "byStripeCustomerId",
  async (db, change: BillingChange): Promise<ApplyOutcome> =>
    db.transaction(async (tx) => {
      if (!(await recordStripeEvent(tx as Transaction, change.event))) return "duplicate";

      const businessId = await resolveBusiness(tx as Transaction, change);
      if (!businessId) return "unknown_customer";

      const [row] = await tx
        .select({
          stripeSubscriptionId: subscriptions.stripeSubscriptionId,
          status: subscriptions.status,
          lastEventAt: subscriptions.lastEventAt,
          paymentFailedAt: subscriptions.paymentFailedAt,
        })
        .from(subscriptions)
        .where(eq(subscriptions.businessId, businessId))
        .for("update");
      const current: StoredSubscription | null = row ?? null;
      let outcome: ApplyOutcome = "stale";

      const next = change.subscription;
      if (next && next.customerId === change.customerId && shouldApply(current, next)) {
        const values = {
          stripeSubscriptionId: next.id,
          stripePriceId: next.priceId,
          status: next.status,
          currentPeriodEnd: next.currentPeriodEnd,
          cancelAtPeriodEnd: next.cancelAtPeriodEnd,
          lastEventAt: next.eventAt,
          paymentFailedAt: paymentFailedAfter(current, next),
          updatedAt: new Date(),
        };
        await tx
          .insert(subscriptions)
          .values({ businessId, ...values })
          .onConflictDoUpdate({ target: subscriptions.businessId, set: values });
        await tx
          .update(businesses)
          .set({ plan: planForStatus(next.status) })
          .where(and(eq(businesses.id, businessId), eq(businesses.isDemo, false)));
        outcome = "applied";
      }

      const failed = change.paymentFailed;
      if (
        failed &&
        current &&
        (failed.subscriptionId === null ||
          failed.subscriptionId === current.stripeSubscriptionId) &&
        failureStillCurrent(current, failed.at)
      ) {
        await tx
          .update(subscriptions)
          .set({
            paymentFailedAt: sql`greatest(${subscriptions.paymentFailedAt}, ${failed.at.toISOString()}::timestamptz)`,
          })
          .where(eq(subscriptions.businessId, businessId));
        outcome = "applied";
      }
      return outcome;
    }),
);

async function resolveBusiness(tx: Transaction, change: BillingChange): Promise<string | null> {
  const [known] = await tx
    .select({ id: businesses.id })
    .from(businesses)
    .where(eq(businesses.stripeCustomerId, change.customerId))
    .for("update");
  if (known) return known.id;
  // Checkout started from Settings → Billing names its business. Link it only
  // if that business has no Stripe customer yet (and is no demo).
  if (!change.linkBusinessId) return null;
  const [linked] = await tx
    .update(businesses)
    .set({ stripeCustomerId: change.customerId })
    .where(
      and(
        eq(businesses.id, change.linkBusinessId),
        isNull(businesses.stripeCustomerId),
        eq(businesses.isDemo, false),
      ),
    )
    .returning({ id: businesses.id });
  return linked?.id ?? null;
}

/**
 * Store the Stripe customer made for this business before its first Checkout.
 * Returns the customer the business has now: an earlier one wins a race.
 */
export const linkStripeCustomer = adminQuery(
  async (db, { businessId, customerId }: TenantScoped & { customerId: string }) => {
    await db
      .update(businesses)
      .set({ stripeCustomerId: customerId })
      .where(
        and(
          eq(businesses.id, businessId),
          isNull(businesses.stripeCustomerId),
          eq(businesses.isDemo, false),
        ),
      );
    const [row] = await db
      .select({ customerId: businesses.stripeCustomerId })
      .from(businesses)
      .where(eq(businesses.id, businessId));
    return row?.customerId ?? null;
  },
);
