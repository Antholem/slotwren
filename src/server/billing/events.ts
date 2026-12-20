import { z } from "zod";

import { SUBSCRIPTION_STATUSES } from "@/lib/plans";

import type { SubscriptionSnapshot } from "./sync";

/*
 * The webhook events Slotwren acts on, read from Stripe's payloads with Zod:
 * only the fields we use, so API-version changes elsewhere in the objects
 * don't matter. Since API 2025-03-31 a subscription's period lives on its
 * items and an invoice's subscription under `parent.subscription_details`;
 * the older places are read too.
 */

export const HANDLED_EVENTS = [
  "checkout.session.completed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "invoice.payment_failed",
] as const;

export type StripeEventLike = {
  id: string;
  type: string;
  created: number;
  data: { object: unknown };
};

/** What one verified event asks of us. */
export type BillingEvent =
  | { kind: "subscription"; subscription: SubscriptionSnapshot }
  | {
      kind: "checkout";
      customerId: string;
      /** client_reference_id: the business that started Checkout (we set it). */
      businessId: string | null;
      subscriptionId: string | null;
      eventAt: Date;
    }
  | { kind: "payment_failed"; customerId: string; subscriptionId: string | null; eventAt: Date }
  | { kind: "ignored" };

const id = z
  .union([z.string(), z.object({ id: z.string() })])
  .transform((v) => (typeof v === "string" ? v : v.id));
const seconds = z.number().int().nonnegative();

const subscriptionSchema = z.object({
  id: z.string(),
  customer: id,
  status: z.enum(SUBSCRIPTION_STATUSES),
  cancel_at_period_end: z.boolean().optional().default(false),
  current_period_end: seconds.optional(),
  items: z.object({
    data: z
      .array(
        z.object({
          price: z.object({ id: z.string() }),
          current_period_end: seconds.optional(),
        }),
      )
      .min(1),
  }),
});

const checkoutSchema = z.object({
  mode: z.string(),
  customer: id.nullable(),
  client_reference_id: z.string().nullable().optional(),
  subscription: id.nullable().optional(),
});

const invoiceSchema = z.object({
  customer: id,
  subscription: id.nullable().optional(),
  parent: z
    .object({
      subscription_details: z.object({ subscription: id }).nullable().optional(),
    })
    .nullable()
    .optional(),
});

const at = (created: number) => new Date(created * 1000);

/** A subscription object (from an event or a retrieve) as a snapshot at `eventAt`. */
export function toSnapshot(object: unknown, eventAt: Date): SubscriptionSnapshot {
  const sub = subscriptionSchema.parse(object);
  const ends = sub.items.data.map((item) => item.current_period_end ?? sub.current_period_end);
  const end = Math.max(...ends.filter((n): n is number => n !== undefined), 0);
  return {
    id: sub.id,
    customerId: sub.customer,
    status: sub.status,
    priceId: sub.items.data[0]!.price.id,
    currentPeriodEnd: new Date(end * 1000),
    cancelAtPeriodEnd: sub.cancel_at_period_end,
    eventAt,
  };
}

/** Throws (a ZodError) on a handled event whose payload we can't read. */
export function readEvent(event: StripeEventLike): BillingEvent {
  const eventAt = at(event.created);
  switch (event.type) {
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
      return { kind: "subscription", subscription: toSnapshot(event.data.object, eventAt) };
    case "checkout.session.completed": {
      const session = checkoutSchema.parse(event.data.object);
      if (session.mode !== "subscription" || !session.customer) return { kind: "ignored" };
      return {
        kind: "checkout",
        customerId: session.customer,
        businessId: session.client_reference_id ?? null,
        subscriptionId: session.subscription ?? null,
        eventAt,
      };
    }
    case "invoice.payment_failed": {
      const invoice = invoiceSchema.parse(event.data.object);
      return {
        kind: "payment_failed",
        customerId: invoice.customer,
        subscriptionId:
          invoice.parent?.subscription_details?.subscription ?? invoice.subscription ?? null,
        eventAt,
      };
    }
    default:
      return { kind: "ignored" };
  }
}
