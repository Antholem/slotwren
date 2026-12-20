import { handleStripeWebhook } from "@/server/billing/webhook";

/*
 * POST /api/webhooks/stripe: Stripe Billing events (test mode). The raw body
 * is what Stripe signed, so it's read as text and verified before parsing
 * (src/server/billing/webhook.ts). The only writer of `businesses.plan`.
 * Local: `stripe listen --forward-to localhost:3000/api/webhooks/stripe`.
 */

const MAX_BODY = 512 * 1024;

export async function POST(request: Request) {
  const payload = await request.text();
  if (payload.length > MAX_BODY) {
    return Response.json({ received: false, error: "too_large" }, { status: 413 });
  }
  const { status, body } = await handleStripeWebhook(
    payload,
    request.headers.get("stripe-signature"),
  );
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}
