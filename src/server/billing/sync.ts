import { isLiveStatus, type SubscriptionStatus } from "@/lib/plans";

/*
 * Which Stripe subscription state wins. Pure: the webhook's transaction
 * (db/queries/system/billing.ts) reads the stored row, asks here, and writes.
 *
 * Stripe doesn't promise delivery order, and retries arrive late: a
 * `customer.subscription.created` (incomplete) can land after the `updated`
 * (active) that followed it. Each stored row remembers the creation time of
 * the event it reflects, and an older event never overwrites a newer one.
 * Events in the same second are ordered by how far along the lifecycle their
 * status is; a canceled subscription is final.
 *
 * Tested in tests/unit/billing-sync.test.ts.
 */

/** A subscription as one event saw it. */
export type SubscriptionSnapshot = {
  id: string;
  customerId: string;
  status: SubscriptionStatus;
  priceId: string;
  currentPeriodEnd: Date;
  cancelAtPeriodEnd: boolean;
  /** The Stripe event's `created`. */
  eventAt: Date;
};

/** The business's stored row (one per business). */
export type StoredSubscription = {
  stripeSubscriptionId: string;
  status: SubscriptionStatus;
  lastEventAt: Date;
  paymentFailedAt: Date | null;
};

const FINAL: ReadonlySet<SubscriptionStatus> = new Set(["canceled", "incomplete_expired"]);

/** 0 not started yet, 1 running (in any state), 2 over. */
function stage(status: SubscriptionStatus): number {
  if (status === "incomplete") return 0;
  return FINAL.has(status) ? 2 : 1;
}

export function shouldApply(current: StoredSubscription | null, next: SubscriptionSnapshot) {
  if (!current) return true;

  if (current.stripeSubscriptionId !== next.id) {
    // Another subscription (resubscribed after cancelling, or a stray old one).
    // Only a running one may replace the stored row, and never a newer running one:
    // a late "deleted" for the old subscription must not downgrade the new one.
    if (!isLiveStatus(next.status)) return false;
    return !isLiveStatus(current.status) || next.eventAt >= current.lastEventAt;
  }

  if (FINAL.has(current.status) && !FINAL.has(next.status)) return false;
  const at = next.eventAt.getTime();
  const last = current.lastEventAt.getTime();
  if (at !== last) return at > last;
  return stage(next.status) >= stage(current.status);
}

/**
 * The failed-payment mark after applying `next`: cleared once the
 * subscription is active (or trialing) as of an event no older than the failure.
 */
export function paymentFailedAfter(
  current: StoredSubscription | null,
  next: SubscriptionSnapshot,
): Date | null {
  const failedAt = current?.stripeSubscriptionId === next.id ? current.paymentFailedAt : null;
  if (!failedAt) return null;
  const paid = next.status === "active" || next.status === "trialing";
  return paid && next.eventAt >= failedAt ? null : failedAt;
}

/**
 * Whether an `invoice.payment_failed` at `failedAt` still matters: not if the
 * stored subscription was already active again by a later event.
 */
export function failureStillCurrent(current: StoredSubscription, failedAt: Date) {
  const paid = current.status === "active" || current.status === "trialing";
  return !(paid && current.lastEventAt > failedAt);
}
