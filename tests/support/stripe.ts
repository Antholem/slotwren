import { randomBytes } from "node:crypto";

import Stripe from "stripe";

import type { SubscriptionStatus } from "@/lib/plans";
import type { BillingStripe } from "@/server/billing/stripe";

/*
 * Stripe fixtures: event payloads shaped like the API's, signed with a test
 * secret the way Stripe signs webhooks. No network: CI has no Stripe keys.
 */

export const WEBHOOK_SECRET = `whsec_test_${randomBytes(8).toString("hex")}`;

let counter = 0;
export const uniqueId = (prefix: string) =>
  `${prefix}_test${Date.now().toString(36)}${(counter++).toString(36)}${randomBytes(3).toString("hex")}`;

export type StripeEventFixture = {
  id: string;
  object: "event";
  type: string;
  created: number;
  api_version: string;
  livemode: false;
  data: { object: Record<string, unknown> };
};

export function event(
  type: string,
  object: Record<string, unknown>,
  { created = Math.floor(Date.now() / 1000), id = uniqueId("evt") } = {},
): StripeEventFixture {
  return {
    id,
    object: "event",
    type,
    created,
    api_version: "2026-12-16.endive",
    livemode: false,
    data: { object },
  };
}

export function subscriptionObject({
  id,
  customer,
  status,
  periodEnd = Math.floor(Date.now() / 1000) + 30 * 86_400,
  cancelAtPeriodEnd = false,
}: {
  id: string;
  customer: string;
  status: SubscriptionStatus;
  periodEnd?: number;
  cancelAtPeriodEnd?: boolean;
}) {
  return {
    id,
    object: "subscription",
    customer,
    status,
    cancel_at_period_end: cancelAtPeriodEnd,
    items: {
      object: "list",
      data: [
        {
          id: `si_${id}`,
          object: "subscription_item",
          price: { id: "price_pro_test" },
          current_period_end: periodEnd,
        },
      ],
    },
    metadata: {},
  };
}

/** The body and stripe-signature header Stripe would send. */
export function signed(fixture: StripeEventFixture, secret = WEBHOOK_SECRET) {
  const payload = JSON.stringify(fixture);
  const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret });
  return { payload, signature };
}

/** A fake of the Stripe calls Slotwren makes, recording them. */
export function fakeStripe(
  options: { subscriptions?: Record<string, Record<string, unknown>>; fail?: boolean } = {},
) {
  const calls: { method: string; params: unknown; options?: unknown }[] = [];
  const maybeFail = () => {
    if (options.fail) throw new Stripe.errors.StripeConnectionError({ message: "offline" });
  };
  const stripe = {
    customers: {
      create: async (params: unknown, requestOptions?: unknown) => {
        calls.push({ method: "customers.create", params, options: requestOptions });
        maybeFail();
        return { id: uniqueId("cus") };
      },
    },
    checkout: {
      sessions: {
        create: async (params: unknown) => {
          calls.push({ method: "checkout.sessions.create", params });
          maybeFail();
          return { id: uniqueId("cs"), url: "https://checkout.stripe.test/session" };
        },
      },
    },
    billingPortal: {
      sessions: {
        create: async (params: unknown) => {
          calls.push({ method: "billingPortal.sessions.create", params });
          maybeFail();
          return { id: uniqueId("bps"), url: "https://billing.stripe.test/portal" };
        },
      },
    },
    subscriptions: {
      retrieve: async (id: string) => {
        calls.push({ method: "subscriptions.retrieve", params: id });
        maybeFail();
        const found = options.subscriptions?.[id];
        if (!found) throw new Error(`no fake subscription ${id}`);
        return found;
      },
    },
  } as unknown as BillingStripe;
  return { stripe, calls };
}
