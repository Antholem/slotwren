# Billing setup (Stripe, test mode)

Slotwren bills with Stripe Billing in **test mode only**: a live key (`sk_live_…`) is
refused at startup. Checkout and the Customer Portal are Stripe-hosted pages, so the app
needs no publishable key.

## Environment variables

| Name                    | Where it comes from                                                  |
| ----------------------- | -------------------------------------------------------------------- |
| `STRIPE_SECRET_KEY`     | Dashboard → Developers → API keys → Secret key (`sk_test_…`)         |
| `STRIPE_PRO_PRICE_ID`   | `pnpm stripe:setup` prints it (`price_…`)                            |
| `STRIPE_WEBHOOK_SECRET` | `stripe listen` locally; the endpoint's signing secret in production |

All three are optional until `REQUIRE_FEATURE_KEYS=true`. Without them, Settings → Billing
shows the plan and usage, and the buttons say billing isn't set up yet.

## 1. Product and Price

```bash
pnpm stripe:setup
```

Creates the **Slotwren Pro** product and its $19/month price (lookup key
`slotwren_pro_monthly`) in the account `STRIPE_SECRET_KEY` belongs to, or finds them if they
exist, and prints `STRIPE_PRO_PRICE_ID=price_…`.

By hand instead: Dashboard (test mode) → Product catalog → Add product → "Slotwren Pro",
recurring, $19.00 USD monthly → copy the price ID.

## 2. Customer Portal

Dashboard (test mode) → Settings → Billing → Customer portal → **Activate**. Allow
updating payment methods, viewing invoices, and cancelling subscriptions ("at end of billing
period", so owners keep Pro until the period ends). Without this, "Manage billing" fails.

## 3. Webhooks locally

```bash
stripe login                     # once
stripe listen --forward-to localhost:3000/api/webhooks/stripe
```

Copy the `whsec_…` it prints into `.env.local` as `STRIPE_WEBHOOK_SECRET` and restart
`pnpm dev`. Then upgrade from Settings → Billing with the test card `4242 4242 4242 4242`
(any future date, any CVC). To try other paths:

```bash
stripe trigger invoice.payment_failed      # needs a customer of yours; easier: use card 4000 0000 0000 0341
stripe events resend evt_…                  # replays an event: answered "duplicate", nothing changes
```

## 4. Production webhook endpoint

Dashboard (test mode) → Developers → Webhooks → **Add destination**:

- Endpoint URL: `https://<production domain>/api/webhooks/stripe`
- Events (exactly these five):
  - `checkout.session.completed`
  - `customer.subscription.created`
  - `customer.subscription.updated`
  - `customer.subscription.deleted`
  - `invoice.payment_failed`
- Payload style: snapshot. API version: the account default is fine; the handler reads both
  the current and the pre-2025-03 shapes.

Copy the endpoint's **signing secret** into Vercel (Production) as `STRIPE_WEBHOOK_SECRET`,
along with `STRIPE_SECRET_KEY` and `STRIPE_PRO_PRICE_ID`, then redeploy. Preview deployments
need their own endpoint (and secret) if you want billing there.

Check it: Dashboard → the endpoint → **Send test event** → `customer.subscription.updated`.
It should answer 200 `{"received":true,"outcome":"unknown_customer"}` (a made-up customer).

## How it behaves

- The webhook (`src/app/api/webhooks/stripe/route.ts` → `src/server/billing/webhook.ts`) is
  the only writer of `businesses.plan`. It verifies the signature on the raw body, stores the
  event id (a replay is a no-op), and applies events newer than what's stored, so late or
  out-of-order deliveries never roll the state back (ADR 0006).
- Pro while the subscription is `active`, `trialing` or `past_due` (Stripe retrying a card:
  the page shows a payment-failed banner); Free otherwise.
- A business without a subscription row is never set to Free by an event. The demo business
  (`is_demo`) is Pro by seed with no Stripe customer and is never touched.
- Downgrades delete nothing: extra staff stay and can be edited, the AI setting is kept (the
  chat just needs Pro to run), and bookings stay.
