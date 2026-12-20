/**
 * pnpm stripe:setup: create (or find) the "Slotwren Pro" Product and its
 * $19/month Price in your Stripe **test** account, then print the Price ID
 * for STRIPE_PRO_PRICE_ID. Safe to run again: it finds the Price by its
 * lookup key instead of making another. Refuses live keys.
 *
 * Reads STRIPE_SECRET_KEY from .env.local (or the environment).
 */
import { loadEnvConfig } from "@next/env";
import Stripe from "stripe";

import { PRO_PRICE } from "../src/lib/plans";

const LOOKUP_KEY = "slotwren_pro_monthly";

async function main() {
  loadEnvConfig(process.cwd());
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new Error("Set STRIPE_SECRET_KEY (a test key, sk_test_…) in .env.local first.");
  if (!key.startsWith("sk_test_") && !key.startsWith("rk_test_")) {
    throw new Error("STRIPE_SECRET_KEY must be a test-mode key (sk_test_…).");
  }
  const stripe = new Stripe(key);

  const existing = await stripe.prices.list({ lookup_keys: [LOOKUP_KEY], limit: 1 });
  let price = existing.data[0];
  if (price) {
    console.log(`Found the Pro price (lookup key ${LOOKUP_KEY}).`);
  } else {
    const product = await stripe.products.create({
      name: "Slotwren Pro",
      description: "Unlimited staff and bookings, and the AI receptionist.",
      metadata: { app: "slotwren", plan: "pro" },
    });
    price = await stripe.prices.create({
      product: product.id,
      currency: PRO_PRICE.currency.toLowerCase(),
      unit_amount: PRO_PRICE.cents,
      recurring: { interval: PRO_PRICE.interval },
      lookup_key: LOOKUP_KEY,
      metadata: { app: "slotwren", plan: "pro" },
    });
    console.log(`Created product ${product.id} and its monthly price.`);
  }
  console.log(`\nSTRIPE_PRO_PRICE_ID=${price.id}\n`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
