import "server-only";

import Stripe from "stripe";

import { env } from "@/env";

/*
 * The Stripe client, or null when STRIPE_SECRET_KEY isn't set (local dev, CI,
 * previews without billing): the Billing page then says billing isn't set up,
 * and nothing crashes. Test mode only: a live key is refused.
 */

let client: Stripe | null | undefined;

/** The calls Slotwren makes. Tests pass a fake with these. */
export type BillingStripe = {
  customers: { create: Stripe["customers"]["create"] };
  checkout: { sessions: { create: Stripe["checkout"]["sessions"]["create"] } };
  billingPortal: { sessions: { create: Stripe["billingPortal"]["sessions"]["create"] } };
  subscriptions: { retrieve: Stripe["subscriptions"]["retrieve"] };
};

export function getStripe(): BillingStripe | null {
  if (client !== undefined) return client;
  const key = env.STRIPE_SECRET_KEY;
  if (!key) return (client = null);
  if (key.startsWith("sk_live_") || key.startsWith("rk_live_")) {
    throw new Error("STRIPE_SECRET_KEY is a live key; Slotwren runs Stripe in test mode only.");
  }
  client = new Stripe(key, { appInfo: { name: "Slotwren" }, maxNetworkRetries: 2 });
  return client;
}

/** Verify a webhook's signature and parse it. Throws on a bad or stale signature. */
export function verifyWebhook(payload: string, signature: string, secret: string): Stripe.Event {
  return Stripe.webhooks.constructEvent(payload, signature, secret);
}
