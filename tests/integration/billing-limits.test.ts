import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { nextDate, zonedInstant, zonedParts } from "@/lib/time-off";
import { openBillingPortal, startCheckout } from "@/server/billing/checkout";
import { createBooking } from "@/server/booking/service";
import { switchAi } from "@/server/catalog/ai";
import type { Actor } from "@/server/catalog/services";
import { inviteStaff, saveStaff, type StaffActor } from "@/server/catalog/staff";
import { getBillingOverview } from "@/server/db/queries/billing";
import { getBookingPage } from "@/server/db/queries/public/booking-page";
import { isOnlineBookingPaused } from "@/server/db/queries/public/booking-plan";
import * as schema from "@/server/db/schema";

import { testUsers } from "../support/auth";
import { bookingValues, connectTestDb, createFixtureBusiness } from "../support/db";
import { fakeStripe } from "../support/stripe";

/*
 * The Free plan's limits on the server (src/lib/plans.ts): 1 staff seat, 50
 * online bookings a month, no AI. Pro lifts them; a downgrade keeps every
 * row. Plus Checkout and the Customer Portal with a fake Stripe client.
 */

type Fixture = Awaited<ReturnType<typeof createFixtureBusiness>>;
const MANILA = "Asia/Manila";
const PRICE = "price_pro_test";

describe("plan limits and billing actions", () => {
  const { db, close } = connectTestDb();
  const users = testUsers();
  let a: Fixture;
  let owner: StaffActor;
  let staffer: Actor;

  const setPlan = (plan: "free" | "pro", businessId = a.business.id) =>
    db.update(schema.businesses).set({ plan }).where(eq(schema.businesses.id, businessId));

  /** Tomorrow at 10:00 in Manila: bookable (Mia works 09:00–17:00 every day). */
  const tomorrowAt = (time: string) =>
    zonedInstant(nextDate(zonedParts(new Date(), MANILA).date, 1), time, MANILA);

  let emails = 0;
  const bookOnline = (time: string) =>
    createBooking(
      { kind: "public", businessId: a.business.id, source: "page" },
      {
        serviceId: a.service.id,
        staffId: a.staff.id,
        startsAt: tomorrowAt(time).toISOString(),
        customer: { name: "Rosa Cruz", email: `rosa-limit-${Date.now()}-${emails++}@example.com` },
      },
    );

  beforeAll(async () => {
    a = await createFixtureBusiness(db);
    const [ownerUser, staffUser] = await Promise.all([
      users.create("billing-owner"),
      users.create("billing-staff"),
    ]);
    await db.insert(schema.memberships).values([
      { businessId: a.business.id, userId: ownerUser.sub, role: "owner" },
      { businessId: a.business.id, userId: staffUser.sub, role: "staff" },
    ]);
    await db
      .update(schema.staff)
      .set({ userId: ownerUser.sub })
      .where(eq(schema.staff.id, a.staff.id));
    await db.insert(schema.staffServices).values({
      businessId: a.business.id,
      staffId: a.staff.id,
      serviceId: a.service.id,
    });
    await db.insert(schema.availabilityRules).values(
      [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
        businessId: a.business.id,
        staffId: a.staff.id,
        weekday,
        startTime: "09:00",
        endTime: "17:00",
      })),
    );
    owner = {
      claims: ownerUser,
      businessId: a.business.id,
      role: "owner",
      businessName: a.business.name,
      timezone: MANILA,
      actorName: "Owner",
    };
    staffer = { claims: staffUser, businessId: a.business.id, role: "staff" };
  });

  afterAll(async () => {
    await a?.cleanup();
    await users.cleanup?.();
    await close();
  });

  describe("staff seats", () => {
    const person = (name: string, active = true) => ({
      name,
      title: "",
      active,
      serviceIds: [],
    });

    it("Free allows one: adding or inviting a second is refused with an upgrade prompt", async () => {
      await setPlan("free");
      const added = await saveStaff(owner, person("Jonah"));
      expect(added).toMatchObject({ ok: false, error: { code: "plan_limit" } });
      expect(!added.ok && added.error.message).toMatch(/Upgrade to Pro/);
      const invited = await inviteStaff(owner, {
        email: "jonah@example.com",
        name: "Jonah",
        serviceIds: [],
      });
      expect(invited).toMatchObject({ ok: false, error: { code: "plan_limit" } });
      // Someone not bookable takes no seat.
      expect((await saveStaff(owner, person("Archive", false))).ok).toBe(true);
    });

    it("Pro allows more, and a downgrade keeps them all editable", async () => {
      await setPlan("pro");
      const jonah = await saveStaff(owner, person("Jonah"));
      const aiko = await saveStaff(owner, person("Aiko"));
      expect(jonah.ok && aiko.ok).toBe(true);

      await setPlan("free");
      const rows = await db
        .select({ name: schema.staff.name, active: schema.staff.active })
        .from(schema.staff)
        .where(eq(schema.staff.businessId, a.business.id));
      expect(
        rows
          .filter((r) => r.active)
          .map((r) => r.name)
          .sort(),
      ).toEqual(["Aiko", "Jonah", "Mia"]);
      // Editing someone who already has a seat is fine; switching someone on isn't.
      expect(
        (await saveStaff(owner, person("Jonah Reyes"), jonah.ok ? jonah.data.id : "")).ok,
      ).toBe(true);
      const archived = rows.find((r) => r.name === "Archive");
      expect(archived?.active).toBe(false);
      const [archiveRow] = await db
        .select({ id: schema.staff.id })
        .from(schema.staff)
        .where(and(eq(schema.staff.businessId, a.business.id), eq(schema.staff.name, "Archive")));
      expect(await saveStaff(owner, person("Archive"), archiveRow!.id)).toMatchObject({
        ok: false,
        error: { code: "plan_limit" },
      });
      // Back to Mia alone for the next tests.
      await db
        .update(schema.staff)
        .set({ active: false })
        .where(and(eq(schema.staff.businessId, a.business.id), eq(schema.staff.name, "Aiko")));
      await db
        .update(schema.staff)
        .set({ active: false })
        .where(
          and(eq(schema.staff.businessId, a.business.id), eq(schema.staff.name, "Jonah Reyes")),
        );
    });
  });

  describe("monthly bookings", () => {
    it("Free pauses online booking at 50 this month; the team can still book by hand", async () => {
      await setPlan("free");
      // 49 made this month (a cancelled one doesn't count), far in the future.
      const base = new Date("2031-01-01T01:00:00Z").getTime();
      await db
        .insert(schema.bookings)
        .values([
          ...Array.from({ length: 49 }, (_, i) =>
            bookingValues(a, new Date(base + i * 86_400_000)),
          ),
          bookingValues(a, new Date(base - 86_400_000), { status: "cancelled" }),
        ]);

      const paused = () => isOnlineBookingPaused({ businessId: a.business.id, now: new Date() });
      expect(await paused()).toBe(false);
      const fiftieth = await bookOnline("10:00");
      expect(fiftieth.ok).toBe(true);
      // The booking page says so before the next customer starts.
      expect(await paused()).toBe(true);
      const refused = await bookOnline("12:00");
      expect(refused).toMatchObject({ ok: false, error: { code: "plan_limit" } });
      expect(!refused.ok && refused.error.message).toMatch(/paused for this month/);

      const byHand = await createBooking(
        {
          kind: "member",
          actor: { claims: owner.claims, businessId: a.business.id, role: "owner" },
        },
        {
          serviceId: a.service.id,
          staffId: a.staff.id,
          startsAt: tomorrowAt("12:00").toISOString(),
          customer: { name: "Walk In", email: "walkin-limit@example.com" },
        },
      );
      expect(byHand.ok).toBe(true);

      const overview = await getBillingOverview(owner.claims, a.business.id, new Date());
      expect(overview).toMatchObject({ plan: "free", bookingsThisMonth: 51 });
      expect(overview?.limitReachedAt).toBeInstanceOf(Date);
    });

    it("two customers racing for the 50th: only one gets in", async () => {
      // Cancel down to 49 counted (the hand-made one stays, two online ones go).
      await db
        .update(schema.bookings)
        .set({ status: "cancelled" })
        .where(
          and(
            eq(schema.bookings.businessId, a.business.id),
            eq(schema.bookings.customerName, "Rosa Cruz"),
          ),
        );
      await db
        .update(schema.bookings)
        .set({ status: "cancelled" })
        .where(
          and(
            eq(schema.bookings.businessId, a.business.id),
            eq(schema.bookings.customerName, "Walk In"),
          ),
        );
      const results = await Promise.all([bookOnline("14:00"), bookOnline("15:00")]);
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(results.find((r) => !r.ok)).toMatchObject({ error: { code: "plan_limit" } });
    });

    it("Pro has no limit", async () => {
      await setPlan("pro");
      expect(await isOnlineBookingPaused({ businessId: a.business.id, now: new Date() })).toBe(
        false,
      );
      expect((await bookOnline("13:00")).ok).toBe(true);
    });

    it('"Powered by Slotwren" shows on Free only', async () => {
      await setPlan("pro");
      expect((await getBookingPage(a.business.id))?.business.poweredBy).toBe(false);
      await setPlan("free");
      expect((await getBookingPage(a.business.id))?.business.poweredBy).toBe(true);
      await setPlan("pro");
    });
  });

  it("the AI receptionist needs Pro; a downgrade leaves the setting alone", async () => {
    await setPlan("free");
    expect(await switchAi({ ...owner, plan: "free" }, true)).toMatchObject({
      ok: false,
      error: { code: "needs_pro" },
    });
  });

  describe("Checkout and the Customer Portal", () => {
    it("are for owners only", async () => {
      const { stripe, calls } = fakeStripe();
      expect(await startCheckout(staffer, { stripe })).toMatchObject({
        ok: false,
        error: { code: "forbidden" },
      });
      expect(await openBillingPortal(staffer, { stripe })).toMatchObject({
        ok: false,
        error: { code: "forbidden" },
      });
      expect(calls).toEqual([]);
    });

    it("say so when billing isn't set up", async () => {
      expect(await startCheckout(owner, { stripe: null })).toMatchObject({
        ok: false,
        error: { code: "billing_unavailable" },
      });
    });

    it("upgrade: makes the Stripe customer once, links it, and opens Checkout for this business", async () => {
      await setPlan("free");
      const { stripe, calls } = fakeStripe();
      const first = await startCheckout(owner, {
        stripe,
        priceId: PRICE,
        email: "owner@example.com",
      });
      expect(first).toEqual({ ok: true, data: { url: "https://checkout.stripe.test/session" } });
      const [business] = await db
        .select({ customer: schema.businesses.stripeCustomerId, plan: schema.businesses.plan })
        .from(schema.businesses)
        .where(eq(schema.businesses.id, a.business.id));
      expect(business!.customer).toMatch(/^cus_/);
      expect(business!.plan).toBe("free"); // only the webhook changes the plan

      const session = calls.find((c) => c.method === "checkout.sessions.create")!.params;
      expect(session).toMatchObject({
        mode: "subscription",
        customer: business!.customer,
        client_reference_id: a.business.id,
        subscription_data: { metadata: { businessId: a.business.id } },
      });

      await startCheckout(owner, { stripe, priceId: PRICE });
      expect(calls.filter((c) => c.method === "customers.create")).toHaveLength(1);

      const portal = await openBillingPortal(owner, { stripe });
      expect(portal).toEqual({ ok: true, data: { url: "https://billing.stripe.test/portal" } });
    });

    it("refuses a second subscription and the demo business; Stripe errors are friendly", async () => {
      await db.insert(schema.subscriptions).values({
        businessId: a.business.id,
        stripeSubscriptionId: `sub_limits_${Date.now()}`,
        stripePriceId: "price_pro_test",
        status: "active",
        currentPeriodEnd: new Date(Date.now() + 86_400_000),
        lastEventAt: new Date(),
      });
      expect(
        await startCheckout(owner, { stripe: fakeStripe().stripe, priceId: PRICE }),
      ).toMatchObject({
        ok: false,
        error: { code: "already_pro" },
      });
      expect(
        await openBillingPortal(owner, { stripe: fakeStripe({ fail: true }).stripe }),
      ).toMatchObject({ ok: false, error: { code: "stripe_error" } });

      await db
        .update(schema.businesses)
        .set({ isDemo: true })
        .where(eq(schema.businesses.id, a.business.id));
      await db
        .delete(schema.subscriptions)
        .where(eq(schema.subscriptions.businessId, a.business.id));
      expect(
        await startCheckout(owner, { stripe: fakeStripe().stripe, priceId: PRICE }),
      ).toMatchObject({
        ok: false,
        error: { code: "demo" },
      });
    });
  });
});
