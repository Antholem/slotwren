import "server-only";

import { env } from "@/env";
import { isLiveStatus } from "@/lib/plans";
import { err, ok, type Result } from "@/lib/result";
import type { Actor } from "@/server/catalog/services";
import { getBillingAccount } from "@/server/db/queries/billing";
import { linkStripeCustomer } from "@/server/db/queries/system/billing";
import { demoRefused } from "@/server/demo/guard";

import { type BillingStripe, getStripe } from "./stripe";

/*
 * Settings → Billing's two buttons. Each returns a Stripe-hosted URL for the
 * browser to open; neither changes the plan (only the webhook does).
 * - Upgrade: Stripe Checkout for the Pro price. The business gets its Stripe
 *   customer first (stored here, so every later event finds the business);
 *   the session also names the business (client_reference_id) as a fallback.
 * - Manage billing: the Customer Portal (card, invoices, cancel).
 *
 * Tested in tests/integration/billing-checkout.test.ts with a fake client.
 */

export type BillingError =
  "forbidden" | "billing_unavailable" | "demo" | "already_pro" | "no_customer" | "stripe_error";

const FORBIDDEN = "Only owners can manage billing.";
const UNAVAILABLE = "Billing isn't set up yet. Please try again later.";
const STRIPE_DOWN = "We couldn't reach our payment provider. Please try again in a minute.";

export type BillingDeps = {
  stripe?: BillingStripe | null;
  /** Default STRIPE_PRO_PRICE_ID. */
  priceId?: string;
  email?: string | null;
};

const billingUrl = (status?: "success" | "cancelled") =>
  new URL(
    `/app/settings/billing${status ? `?checkout=${status}` : ""}`,
    env.NEXT_PUBLIC_APP_URL,
  ).toString();

export async function startCheckout(
  actor: Actor,
  deps: BillingDeps = {},
): Promise<Result<{ url: string }, BillingError>> {
  if (actor.role !== "owner") return err("forbidden", FORBIDDEN);
  const stripe = deps.stripe === undefined ? getStripe() : deps.stripe;
  const price = deps.priceId ?? env.STRIPE_PRO_PRICE_ID;
  if (!stripe || !price) return err("billing_unavailable", UNAVAILABLE);

  const account = await getBillingAccount(actor.claims, actor.businessId);
  if (!account) return err("forbidden", FORBIDDEN);
  if (account.isDemo) return demoRefused("billing");
  if (account.subscriptionStatus && isLiveStatus(account.subscriptionStatus)) {
    return err("already_pro", "You're already on Pro. Use Manage billing to change it.");
  }

  try {
    let customerId = account.stripeCustomerId;
    if (!customerId) {
      const customer = await stripe.customers.create(
        {
          name: account.name,
          email: deps.email ?? actor.claims.email ?? undefined,
          metadata: { businessId: actor.businessId },
        },
        // Two quick clicks make one customer.
        { idempotencyKey: `customer-${actor.businessId}` },
      );
      customerId =
        (await linkStripeCustomer({ businessId: actor.businessId, customerId: customer.id })) ??
        customer.id;
    }
    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      customer: customerId,
      client_reference_id: actor.businessId,
      line_items: [{ price, quantity: 1 }],
      subscription_data: { metadata: { businessId: actor.businessId } },
      success_url: billingUrl("success"),
      cancel_url: billingUrl("cancelled"),
    });
    if (!session.url) return err("stripe_error", STRIPE_DOWN);
    return ok({ url: session.url });
  } catch (error) {
    console.error("[billing] checkout failed:", (error as Error).name);
    return err("stripe_error", STRIPE_DOWN);
  }
}

export async function openBillingPortal(
  actor: Actor,
  deps: BillingDeps = {},
): Promise<Result<{ url: string }, BillingError>> {
  if (actor.role !== "owner") return err("forbidden", FORBIDDEN);
  const stripe = deps.stripe === undefined ? getStripe() : deps.stripe;
  if (!stripe) return err("billing_unavailable", UNAVAILABLE);
  const account = await getBillingAccount(actor.claims, actor.businessId);
  if (!account) return err("forbidden", FORBIDDEN);
  if (account.isDemo) return demoRefused("billing");
  if (!account.stripeCustomerId) {
    return err("no_customer", "There's nothing to manage yet: upgrade to Pro first.");
  }
  try {
    const session = await stripe.billingPortal.sessions.create({
      customer: account.stripeCustomerId,
      return_url: billingUrl(),
    });
    return ok({ url: session.url });
  } catch (error) {
    console.error("[billing] portal failed:", (error as Error).name);
    return err("stripe_error", STRIPE_DOWN);
  }
}
