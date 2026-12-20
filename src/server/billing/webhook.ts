import "server-only";

import { env } from "@/env";
import { type ApplyOutcome, applyBillingChange } from "@/server/db/queries/system/billing";

import { HANDLED_EVENTS, readEvent, type StripeEventLike, toSnapshot } from "./events";
import { type BillingStripe, getStripe, verifyWebhook } from "./stripe";

/*
 * POST /api/webhooks/stripe, minus the HTTP plumbing. Verifies the signature
 * against the raw body, then applies the event once (stored by id). Returns
 * 2xx for anything Stripe shouldn't retry (including events we don't use and
 * customers we don't know), 400 for a bad signature or payload, 503 when
 * billing isn't configured, and throws (→ 500, Stripe retries) on a database
 * error. Never logs payloads: only the event id, type and outcome.
 *
 * Tested in tests/integration/billing-webhook.test.ts with signed fixtures.
 */

export type WebhookResult = {
  status: number;
  body: { received: boolean; outcome?: ApplyOutcome | "ignored"; error?: string };
};

export type WebhookDeps = {
  secret?: string;
  /** For checkout.session.completed: the subscription it created, current from Stripe. */
  stripe?: BillingStripe | null;
};

const handled: ReadonlySet<string> = new Set(HANDLED_EVENTS);

export async function handleStripeWebhook(
  payload: string,
  signature: string | null,
  deps: WebhookDeps = {},
): Promise<WebhookResult> {
  const secret = deps.secret ?? env.STRIPE_WEBHOOK_SECRET;
  if (!secret) return { status: 503, body: { received: false, error: "billing_unavailable" } };
  if (!signature) return { status: 400, body: { received: false, error: "missing_signature" } };

  let event: StripeEventLike;
  try {
    event = verifyWebhook(payload, signature, secret);
  } catch {
    return { status: 400, body: { received: false, error: "bad_signature" } };
  }
  if (!handled.has(event.type))
    return { status: 200, body: { received: true, outcome: "ignored" } };

  let read: ReturnType<typeof readEvent>;
  try {
    read = readEvent(event);
  } catch {
    console.error(`[billing] unreadable ${event.type} ${event.id}`);
    return { status: 400, body: { received: false, error: "bad_payload" } };
  }

  const ref = { id: event.id, type: event.type };
  let outcome: ApplyOutcome | "ignored";
  switch (read.kind) {
    case "ignored":
      outcome = "ignored";
      break;
    case "subscription":
      outcome = await applyBillingChange({
        event: ref,
        customerId: read.subscription.customerId,
        subscription: read.subscription,
      });
      break;
    case "payment_failed":
      outcome = await applyBillingChange({
        event: ref,
        customerId: read.customerId,
        paymentFailed: { subscriptionId: read.subscriptionId, at: read.eventAt },
      });
      break;
    case "checkout": {
      // The session doesn't carry the subscription's state: ask Stripe for it now.
      // That state is current as of this moment, so it counts as of this event.
      const stripe = deps.stripe === undefined ? getStripe() : deps.stripe;
      const subscription =
        read.subscriptionId && stripe
          ? toSnapshot(await stripe.subscriptions.retrieve(read.subscriptionId), read.eventAt)
          : null;
      outcome = await applyBillingChange({
        event: ref,
        customerId: read.customerId,
        linkBusinessId: read.businessId,
        subscription,
      });
      break;
    }
  }
  if (outcome === "unknown_customer") {
    console.warn(`[billing] ${event.type} ${event.id}: no business for this customer`);
  }
  return { status: 200, body: { received: true, outcome } };
}
