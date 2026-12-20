import { count, eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";

import { handleStripeWebhook } from "@/server/billing/webhook";
import * as schema from "@/server/db/schema";

import { bookingValues, connectTestDb, createFixtureBusiness } from "../support/db";
import {
  event,
  fakeStripe,
  signed,
  subscriptionObject,
  uniqueId,
  WEBHOOK_SECRET,
} from "../support/stripe";

/*
 * POST /api/webhooks/stripe's handler against the local database, with
 * Stripe-signed fixtures (no network): signature checks, replays, events out
 * of order, downgrades that keep every row, and the demo business, which has
 * no Stripe subscription and is never downgraded.
 */

type Fixture = Awaited<ReturnType<typeof createFixtureBusiness>>;

describe("Stripe webhook", () => {
  const { db, close } = connectTestDb();
  const fixtures: Fixture[] = [];
  const secret = WEBHOOK_SECRET;

  const deliver = (fixture: ReturnType<typeof event>, deps = {}) => {
    const { payload, signature } = signed(fixture);
    return handleStripeWebhook(payload, signature, { secret, stripe: null, ...deps });
  };

  async function business(overrides: Partial<typeof schema.businesses.$inferInsert> = {}) {
    const fixture = await createFixtureBusiness(db);
    fixtures.push(fixture);
    const customer = uniqueId("cus");
    await db
      .update(schema.businesses)
      .set({ stripeCustomerId: customer, ...overrides })
      .where(eq(schema.businesses.id, fixture.business.id));
    return { fixture, customer, id: fixture.business.id };
  }

  const state = async (businessId: string) => {
    const [b] = await db
      .select({ plan: schema.businesses.plan, customer: schema.businesses.stripeCustomerId })
      .from(schema.businesses)
      .where(eq(schema.businesses.id, businessId));
    const [s] = await db
      .select()
      .from(schema.subscriptions)
      .where(eq(schema.subscriptions.businessId, businessId));
    return { plan: b?.plan, customer: b?.customer, subscription: s ?? null };
  };

  const subscriptionEvent = (
    type: "created" | "updated" | "deleted",
    sub: Parameters<typeof subscriptionObject>[0],
    created?: number,
  ) => event(`customer.subscription.${type}`, subscriptionObject(sub), { created });

  afterAll(async () => {
    for (const fixture of fixtures) await fixture.cleanup();
    await close();
  });

  it("refuses a missing, forged or stale signature and changes nothing", async () => {
    const { id, customer } = await business();
    const fixture = subscriptionEvent("created", {
      id: uniqueId("sub"),
      customer,
      status: "active",
    });
    const { payload } = signed(fixture);

    expect(await handleStripeWebhook(payload, null, { secret })).toMatchObject({ status: 400 });
    const forged = signed(fixture, "whsec_someone_else").signature;
    expect(await handleStripeWebhook(payload, forged, { secret })).toMatchObject({
      status: 400,
      body: { error: "bad_signature" },
    });
    // Signed, then tampered with.
    const { signature } = signed(fixture);
    const tampered = payload.replace('"active"', '"trialing"');
    expect(await handleStripeWebhook(tampered, signature, { secret })).toMatchObject({
      status: 400,
    });
    // Unconfigured: 503, so Stripe retries once the secret is set.
    expect(await handleStripeWebhook(payload, signature, { secret: "" })).toMatchObject({
      status: 503,
    });

    expect((await state(id)).plan).toBe("free");
    const [stored] = await db
      .select({ n: count() })
      .from(schema.stripeEvents)
      .where(eq(schema.stripeEvents.id, fixture.id));
    expect(stored!.n).toBe(0);
  });

  it("upgrades on an active subscription and stores its period", async () => {
    const { id, customer } = await business();
    const sub = uniqueId("sub");
    const periodEnd = Math.floor(Date.now() / 1000) + 20 * 86_400;
    const result = await deliver(
      subscriptionEvent("created", { id: sub, customer, status: "active", periodEnd }),
    );
    expect(result).toEqual({ status: 200, body: { received: true, outcome: "applied" } });
    const after = await state(id);
    expect(after.plan).toBe("pro");
    expect(after.subscription).toMatchObject({
      stripeSubscriptionId: sub,
      status: "active",
      stripePriceId: "price_pro_test",
      currentPeriodEnd: new Date(periodEnd * 1000),
    });
  });

  it("applies a replayed event once, even when both copies arrive together", async () => {
    const { id, customer } = await business();
    const sub = uniqueId("sub");
    const active = subscriptionEvent("updated", { id: sub, customer, status: "active" }, 1000);
    const results = await Promise.all([deliver(active), deliver(active), deliver(active)]);
    expect(results.map((r) => r.body.outcome).sort()).toEqual([
      "applied",
      "duplicate",
      "duplicate",
    ]);

    // A later cancellation, then the old "active" replayed: still cancelled.
    await deliver(subscriptionEvent("deleted", { id: sub, customer, status: "canceled" }, 2000));
    expect((await deliver(active)).body.outcome).toBe("duplicate");
    expect(await state(id)).toMatchObject({ plan: "free", subscription: { status: "canceled" } });
  });

  it("keeps the newest state when events arrive out of order", async () => {
    const { id, customer } = await business();
    const sub = uniqueId("sub");
    // Stripe sent created (incomplete) at t=100 and updated (active) at t=105;
    // the updated one arrives first.
    expect(
      (await deliver(subscriptionEvent("updated", { id: sub, customer, status: "active" }, 105)))
        .body.outcome,
    ).toBe("applied");
    expect(
      (
        await deliver(
          subscriptionEvent("created", { id: sub, customer, status: "incomplete" }, 100),
        )
      ).body.outcome,
    ).toBe("stale");
    // Same second, earlier in the lifecycle: also stale.
    expect(
      (
        await deliver(
          subscriptionEvent("created", { id: sub, customer, status: "incomplete" }, 105),
        )
      ).body.outcome,
    ).toBe("stale");
    expect(await state(id)).toMatchObject({ plan: "pro", subscription: { status: "active" } });

    // Cancelled at t=200; an "updated: active" from t=150 delivered late can't revive it.
    await deliver(subscriptionEvent("deleted", { id: sub, customer, status: "canceled" }, 200));
    await deliver(subscriptionEvent("updated", { id: sub, customer, status: "active" }, 150));
    expect(await state(id)).toMatchObject({ plan: "free", subscription: { status: "canceled" } });

    // Resubscribed (a new subscription): the old one's late events don't touch it.
    const next = uniqueId("sub");
    await deliver(subscriptionEvent("created", { id: next, customer, status: "active" }, 300));
    await deliver(subscriptionEvent("deleted", { id: sub, customer, status: "canceled" }, 310));
    expect(await state(id)).toMatchObject({
      plan: "pro",
      subscription: { stripeSubscriptionId: next, status: "active" },
    });
  });

  it("downgrades to Free without deleting anything", async () => {
    const { fixture, id, customer } = await business({ aiEnabled: true });
    const extra = await db
      .insert(schema.staff)
      .values([
        { businessId: id, name: "Jonah", color: "violet", active: true },
        { businessId: id, name: "Aiko", color: "pink", active: true },
      ])
      .returning({ id: schema.staff.id });
    await db
      .insert(schema.bookings)
      .values([
        bookingValues(fixture, new Date("2030-01-02T01:00:00Z")),
        bookingValues(fixture, new Date("2030-01-03T01:00:00Z"), { staffId: extra[0]!.id }),
      ]);
    const sub = uniqueId("sub");
    await deliver(subscriptionEvent("created", { id: sub, customer, status: "active" }, 10));
    expect((await state(id)).plan).toBe("pro");

    const counts = async () => {
      const n = async (
        table: typeof schema.staff | typeof schema.bookings | typeof schema.services,
      ) => (await db.select({ n: count() }).from(table).where(eq(table.businessId, id)))[0]!.n;
      const [b] = await db
        .select({ ai: schema.businesses.aiEnabled })
        .from(schema.businesses)
        .where(eq(schema.businesses.id, id));
      return {
        staff: await n(schema.staff),
        bookings: await n(schema.bookings),
        services: await n(schema.services),
        aiEnabled: b!.ai,
      };
    };
    const before = await counts();
    await deliver(subscriptionEvent("deleted", { id: sub, customer, status: "canceled" }, 20));
    expect((await state(id)).plan).toBe("free");
    expect(await counts()).toEqual(before);
    expect(before).toMatchObject({ staff: 3, bookings: 2, aiEnabled: true });
  });

  it("never downgrades the demo business, which has no Stripe subscription", async () => {
    const demo = await createFixtureBusiness(db);
    fixtures.push(demo);
    await db
      .update(schema.businesses)
      .set({ isDemo: true, plan: "pro" })
      .where(eq(schema.businesses.id, demo.business.id));
    const stranger = uniqueId("cus");

    // A cancellation for a customer we don't know: acknowledged, nothing changes.
    const deleted = await deliver(
      subscriptionEvent("deleted", { id: uniqueId("sub"), customer: stranger, status: "canceled" }),
    );
    expect(deleted.body.outcome).toBe("unknown_customer");
    // A Checkout naming the demo business can't attach a customer to it either.
    const sub = uniqueId("sub");
    const checkout = await deliver(
      event("checkout.session.completed", {
        id: uniqueId("cs"),
        mode: "subscription",
        customer: stranger,
        client_reference_id: demo.business.id,
        subscription: sub,
      }),
      {
        stripe: fakeStripe({
          subscriptions: {
            [sub]: subscriptionObject({ id: sub, customer: stranger, status: "canceled" }),
          },
        }).stripe,
      },
    );
    expect(checkout.body.outcome).toBe("unknown_customer");
    expect(await state(demo.business.id)).toMatchObject({
      plan: "pro",
      customer: null,
      subscription: null,
    });

    // Even if a customer were attached by hand, a subscription event leaves its plan alone.
    const attached = uniqueId("cus");
    await db
      .update(schema.businesses)
      .set({ stripeCustomerId: attached })
      .where(eq(schema.businesses.id, demo.business.id));
    await deliver(
      subscriptionEvent("deleted", { id: uniqueId("sub"), customer: attached, status: "canceled" }),
    );
    expect((await state(demo.business.id)).plan).toBe("pro");
  });

  it("links the customer on checkout.session.completed and syncs the subscription", async () => {
    const fixture = await createFixtureBusiness(db);
    fixtures.push(fixture);
    const customer = uniqueId("cus");
    const sub = uniqueId("sub");
    const { stripe, calls } = fakeStripe({
      subscriptions: { [sub]: subscriptionObject({ id: sub, customer, status: "active" }) },
    });
    const result = await deliver(
      event("checkout.session.completed", {
        id: uniqueId("cs"),
        mode: "subscription",
        customer,
        client_reference_id: fixture.business.id,
        subscription: sub,
      }),
      { stripe },
    );
    expect(result.body.outcome).toBe("applied");
    expect(calls.map((c) => c.method)).toEqual(["subscriptions.retrieve"]);
    expect(await state(fixture.business.id)).toMatchObject({
      plan: "pro",
      customer,
      subscription: { stripeSubscriptionId: sub, status: "active" },
    });

    // Another business's Checkout can't take over this one's customer link.
    const other = await createFixtureBusiness(db);
    fixtures.push(other);
    await deliver(
      event("checkout.session.completed", {
        id: uniqueId("cs"),
        mode: "subscription",
        customer: uniqueId("cus"),
        client_reference_id: fixture.business.id,
        subscription: null,
      }),
    );
    expect((await state(fixture.business.id)).customer).toBe(customer);
  });

  it("marks a failed payment until the subscription is paid again", async () => {
    const { id, customer } = await business();
    const sub = uniqueId("sub");
    await deliver(subscriptionEvent("created", { id: sub, customer, status: "active" }, 100));
    const failed = await deliver(
      event(
        "invoice.payment_failed",
        { id: uniqueId("in"), customer, parent: { subscription_details: { subscription: sub } } },
        { created: 200 },
      ),
    );
    expect(failed.body.outcome).toBe("applied");
    await deliver(subscriptionEvent("updated", { id: sub, customer, status: "past_due" }, 201));
    expect(await state(id)).toMatchObject({
      plan: "pro", // Stripe is still retrying
      subscription: { status: "past_due", paymentFailedAt: new Date(200_000) },
    });

    await deliver(subscriptionEvent("updated", { id: sub, customer, status: "active" }, 300));
    expect((await state(id)).subscription).toMatchObject({
      status: "active",
      paymentFailedAt: null,
    });

    // The same failure's late twin (another event id) doesn't bring the banner back.
    await deliver(
      event(
        "invoice.payment_failed",
        { id: uniqueId("in"), customer, subscription: sub },
        { created: 200 },
      ),
    );
    expect((await state(id)).subscription?.paymentFailedAt).toBeNull();

    // Retries gave up: unpaid is Free, and nothing is deleted.
    await deliver(subscriptionEvent("updated", { id: sub, customer, status: "unpaid" }, 400));
    expect((await state(id)).plan).toBe("free");
  });

  it("acknowledges events it doesn't use without storing anything", async () => {
    const fixture = event("customer.created", { id: uniqueId("cus") });
    expect(await deliver(fixture)).toEqual({
      status: 200,
      body: { received: true, outcome: "ignored" },
    });
    const malformed = event("customer.subscription.updated", { id: "sub_x", status: "exploded" });
    expect(await deliver(malformed)).toMatchObject({ status: 400 });
  });
});
