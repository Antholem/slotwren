# ADR 0006: Stripe webhooks are the only writer of the plan

- Status: accepted
- Date: 2026-12-20

## Context

Pro unlocks unlimited staff, unlimited online bookings and the AI receptionist (brief,
"Billing"). The plan must follow Stripe, but Stripe delivers webhooks at least once, in no
guaranteed order, and retries for days. The demo business (Lumen Studio) is Pro by seed with
no Stripe customer, and a bug that downgraded it would switch off the public demo's AI.

## Decision

1. **One writer.** `businesses.plan` changes only in `POST /api/webhooks/stripe`
   (`server/billing/webhook.ts` → `db/queries/system/billing.ts`). Checkout and the Portal
   only return Stripe URLs; owners can't write the column (RLS column grants).
2. **Verified, then once.** The signature is checked on the raw body. In one transaction the
   event id goes into `stripe_events` first (`on conflict do nothing`): a replay, even a
   concurrent one, changes nothing. If the transaction fails, the id rolls back with it and
   Stripe's retry gets another go.
3. **Tenant by customer.** The business is found by `stripe_customer_id`, created and stored
   before the first Checkout. `checkout.session.completed` may also link it through our own
   `client_reference_id`, but only to a business that has no customer and isn't a demo.
4. **Newest state wins.** `subscriptions.last_event_at` is the `created` time of the event
   the row reflects; an older event is ignored. Ties in one second go by lifecycle
   (incomplete < running < over). A canceled subscription is final. Another subscription
   id replaces the row only if it is running, so a late `deleted` for an old subscription
   can't downgrade a new one. `checkout.session.completed` retrieves the subscription from
   Stripe (current state) rather than trusting order.
5. **Plan from status.** Pro for `active`, `trialing`, `past_due` (with a payment-failed
   banner while Stripe retries); Free otherwise. Only a business with a subscription row is
   ever set from an event, and `is_demo` is excluded in the `UPDATE` as well.
6. **Downgrades keep data.** Limits block _adding_: a second seated staff member, online
   bookings past 50 in the business's calendar month (the team can still book by hand), and
   switching the AI on. Nothing is deleted or deactivated.

## Consequences

- Webhook handling is testable without Stripe: signed fixtures with a test secret
  (`tests/support/stripe.ts`), a fake client for retrieve/Checkout/Portal.
- Up to a few seconds after Checkout the page can still show Free; it says so.
- The monthly booking count takes a per-business advisory lock on Free, so two customers
  can't both take the 50th booking. Pro skips it.
