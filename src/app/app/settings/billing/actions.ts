"use server";

import { getDashboardContext } from "@/server/auth/dashboard";
import { openBillingPortal, startCheckout } from "@/server/billing/checkout";

/*
 * Settings → Billing: who is acting comes from the session, never the client.
 * Each returns a Stripe-hosted URL; the browser goes there.
 */

async function actor() {
  const { claims, business, role, user } = await getDashboardContext();
  return { actor: { claims, businessId: business.id, role }, email: user.email ?? null };
}

export async function startCheckoutAction() {
  const { actor: who, email } = await actor();
  return startCheckout(who, { email });
}

export async function openBillingPortalAction() {
  const { actor: who } = await actor();
  return openBillingPortal(who);
}
