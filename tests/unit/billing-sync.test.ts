import { describe, expect, it } from "vitest";

import { isLiveStatus, planForStatus, SUBSCRIPTION_STATUSES } from "@/lib/plans";
import { readEvent, toSnapshot } from "@/server/billing/events";
import {
  failureStillCurrent,
  paymentFailedAfter,
  shouldApply,
  type StoredSubscription,
  type SubscriptionSnapshot,
} from "@/server/billing/sync";

const T = (seconds: number) => new Date(Date.UTC(2026, 11, 1) + seconds * 1000);

const snap = (overrides: Partial<SubscriptionSnapshot> = {}): SubscriptionSnapshot => ({
  id: "sub_1",
  customerId: "cus_1",
  status: "active",
  priceId: "price_pro",
  currentPeriodEnd: T(30 * 86_400),
  cancelAtPeriodEnd: false,
  eventAt: T(10),
  ...overrides,
});

const stored = (overrides: Partial<StoredSubscription> = {}): StoredSubscription => ({
  stripeSubscriptionId: "sub_1",
  status: "active",
  lastEventAt: T(10),
  paymentFailedAt: null,
  ...overrides,
});

describe("plans", () => {
  it("keeps Pro while Stripe retries a card, and only then", () => {
    const pro = SUBSCRIPTION_STATUSES.filter((s) => planForStatus(s) === "pro");
    expect(pro.sort()).toEqual(["active", "past_due", "trialing"]);
    expect(isLiveStatus("unpaid")).toBe(false);
  });
});

describe("shouldApply", () => {
  it("applies the first event for a business", () => {
    expect(shouldApply(null, snap({ status: "incomplete" }))).toBe(true);
  });

  it("applies newer events and ignores older ones that arrive late", () => {
    expect(shouldApply(stored(), snap({ status: "past_due", eventAt: T(11) }))).toBe(true);
    // customer.subscription.created (incomplete) delivered after the updated (active)
    expect(shouldApply(stored(), snap({ status: "incomplete", eventAt: T(9) }))).toBe(false);
  });

  it("orders events from the same second by lifecycle", () => {
    const sameSecond = stored({ status: "active" });
    expect(shouldApply(sameSecond, snap({ status: "incomplete" }))).toBe(false);
    expect(shouldApply(sameSecond, snap({ status: "past_due" }))).toBe(true);
    expect(shouldApply(sameSecond, snap({ status: "canceled" }))).toBe(true);
    expect(shouldApply(stored({ status: "incomplete" }), snap({ status: "active" }))).toBe(true);
  });

  it("never revives a canceled subscription", () => {
    const over = stored({ status: "canceled", lastEventAt: T(10) });
    expect(shouldApply(over, snap({ status: "active", eventAt: T(20) }))).toBe(false);
    expect(shouldApply(over, snap({ status: "canceled", eventAt: T(20) }))).toBe(true);
  });

  it("lets a new running subscription replace an ended one, never the reverse", () => {
    const ended = stored({ status: "canceled", lastEventAt: T(100) });
    expect(shouldApply(ended, snap({ id: "sub_2", status: "active", eventAt: T(50) }))).toBe(true);
    // The old subscription's late "deleted" doesn't touch the new one.
    const running = stored({ stripeSubscriptionId: "sub_2", status: "active", lastEventAt: T(50) });
    expect(shouldApply(running, snap({ id: "sub_1", status: "canceled", eventAt: T(60) }))).toBe(
      false,
    );
    expect(shouldApply(running, snap({ id: "sub_1", status: "active", eventAt: T(40) }))).toBe(
      false,
    );
  });
});

describe("payment failures", () => {
  it("clears the mark once active again as of a later event", () => {
    const failed = stored({ status: "past_due", paymentFailedAt: T(20) });
    expect(paymentFailedAfter(failed, snap({ status: "active", eventAt: T(30) }))).toBeNull();
    expect(paymentFailedAfter(failed, snap({ status: "active", eventAt: T(15) }))).toEqual(T(20));
    expect(paymentFailedAfter(failed, snap({ status: "past_due", eventAt: T(30) }))).toEqual(T(20));
    expect(paymentFailedAfter(failed, snap({ id: "sub_2", eventAt: T(30) }))).toBeNull();
  });

  it("ignores a failure older than the subscription's recovery", () => {
    expect(failureStillCurrent(stored({ status: "active", lastEventAt: T(30) }), T(20))).toBe(
      false,
    );
    expect(failureStillCurrent(stored({ status: "past_due", lastEventAt: T(30) }), T(20))).toBe(
      true,
    );
  });
});

describe("readEvent", () => {
  const subscription = {
    id: "sub_1",
    object: "subscription",
    customer: "cus_1",
    status: "active",
    cancel_at_period_end: true,
    items: {
      data: [{ price: { id: "price_pro" }, current_period_end: 1_800_000_000 }],
    },
  };

  it("reads a subscription, with the period on its items (API 2025-03-31 and later)", () => {
    const read = readEvent({
      id: "evt_1",
      type: "customer.subscription.updated",
      created: 1_700_000_000,
      data: { object: subscription },
    });
    expect(read).toEqual({
      kind: "subscription",
      subscription: {
        id: "sub_1",
        customerId: "cus_1",
        status: "active",
        priceId: "price_pro",
        currentPeriodEnd: new Date(1_800_000_000_000),
        cancelAtPeriodEnd: true,
        eventAt: new Date(1_700_000_000_000),
      },
    });
  });

  it("reads the older shapes too (period on the subscription, invoice.subscription)", () => {
    const legacy = toSnapshot(
      {
        ...subscription,
        customer: { id: "cus_1" },
        current_period_end: 1_750_000_000,
        items: { data: [{ price: { id: "price_pro" } }] },
      },
      T(0),
    );
    expect(legacy.currentPeriodEnd).toEqual(new Date(1_750_000_000_000));
    expect(legacy.customerId).toBe("cus_1");
    expect(
      readEvent({
        id: "evt_2",
        type: "invoice.payment_failed",
        created: 1_700_000_000,
        data: { object: { customer: "cus_1", subscription: "sub_1" } },
      }),
    ).toMatchObject({ kind: "payment_failed", subscriptionId: "sub_1" });
    expect(
      readEvent({
        id: "evt_3",
        type: "invoice.payment_failed",
        created: 1_700_000_000,
        data: {
          object: {
            customer: "cus_1",
            parent: { subscription_details: { subscription: "sub_9" } },
          },
        },
      }),
    ).toMatchObject({ kind: "payment_failed", subscriptionId: "sub_9" });
  });

  it("reads a subscription Checkout and ignores one-off payments", () => {
    const session = (mode: string) => ({
      id: "evt_4",
      type: "checkout.session.completed",
      created: 1_700_000_000,
      data: {
        object: { mode, customer: "cus_1", client_reference_id: "biz", subscription: "sub_1" },
      },
    });
    expect(readEvent(session("subscription"))).toMatchObject({
      kind: "checkout",
      customerId: "cus_1",
      businessId: "biz",
      subscriptionId: "sub_1",
    });
    expect(readEvent(session("payment"))).toEqual({ kind: "ignored" });
  });

  it("refuses a handled event it can't read", () => {
    expect(() =>
      readEvent({
        id: "evt_5",
        type: "customer.subscription.deleted",
        created: 1,
        data: { object: { id: "sub_1", status: "exploded" } },
      }),
    ).toThrow();
  });
});
