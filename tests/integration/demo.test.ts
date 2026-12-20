import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { defaultWeek } from "@/lib/hours";
import type { BusinessSettingsInput } from "@/lib/validation/settings";
import { allowModelCall } from "@/server/ai/guardrails";
import { openBillingPortal, startCheckout } from "@/server/billing/checkout";
import { removeFaq, saveFaq, switchAi } from "@/server/catalog/ai";
import { saveProfileName } from "@/server/catalog/profile";
import { removeService, saveService, type ServiceActor } from "@/server/catalog/services";
import { saveBusinessSettings } from "@/server/catalog/settings";
import {
  acceptInvite,
  acceptMyInvite,
  inviteExistingStaff,
  inviteStaff,
  resendInvite,
  saveStaff,
  type StaffActor,
} from "@/server/catalog/staff";
import { withRls } from "@/server/db/client";
import { getDashboardMember } from "@/server/db/queries/dashboard";
import * as schema from "@/server/db/schema";
import { isDemoAccount } from "@/server/demo/guard";
import { canResetDemo, ensureDemoBusiness, resetDemo, resetDemoNow } from "@/server/demo/reset";
import { BUSINESS, DEMO_OWNER } from "@/server/demo/seed/lumen-studio";
import { demoSignInToken } from "@/server/demo/sign-in";

import { testUsers } from "../support/auth";
import { connectTestDb, createFixtureBusiness } from "../support/db";

/*
 * Demo mode: the server-side sign-in, the nightly reset (idempotent, removes
 * what visitors add), every refused action, and that the demo account can't
 * reach any other business.
 */
describe("demo mode", () => {
  const { db, close } = connectTestDb();
  const users = testUsers();
  const now = new Date("2026-12-20T02:00:00Z");
  let demoId: string;
  let ownerId: string;
  let other: Awaited<ReturnType<typeof createFixtureBusiness>>;

  const demoClaims = () => ({ sub: ownerId, email: DEMO_OWNER.email });
  const actor = (): ServiceActor => ({
    claims: demoClaims(),
    businessId: demoId,
    role: "owner",
    currency: "USD",
  });
  const inviter = (): StaffActor => ({
    ...actor(),
    businessName: BUSINESS.name,
    timezone: BUSINESS.timezone,
    actorName: "Mia",
  });

  beforeAll(async () => {
    const reset = await resetDemo(now);
    demoId = reset.businessId;
    const [membership] = await db
      .select({ userId: schema.memberships.userId })
      .from(schema.memberships)
      .where(eq(schema.memberships.businessId, demoId));
    ownerId = membership!.userId;
    other = await createFixtureBusiness(db);
  });

  afterAll(async () => {
    await other?.cleanup();
    await users.cleanup();
    await close();
  });

  /** Everything a visitor sees, without generated ids. */
  async function snapshot(businessId: string) {
    const [business] = await db
      .select({
        name: schema.businesses.name,
        slug: schema.businesses.slug,
        plan: schema.businesses.plan,
        aiEnabled: schema.businesses.aiEnabled,
        isDemo: schema.businesses.isDemo,
        contactEmail: schema.businesses.contactEmail,
      })
      .from(schema.businesses)
      .where(eq(schema.businesses.id, businessId));
    const services = await db
      .select({ name: schema.services.name, price: schema.services.priceCents })
      .from(schema.services)
      .where(eq(schema.services.businessId, businessId))
      .orderBy(asc(schema.services.sortOrder));
    const staff = await db
      .select({ name: schema.staff.name, active: schema.staff.active })
      .from(schema.staff)
      .where(eq(schema.staff.businessId, businessId))
      .orderBy(asc(schema.staff.sortOrder));
    const customers = await db
      .select({ name: schema.customers.name, email: schema.customers.email })
      .from(schema.customers)
      .where(eq(schema.customers.businessId, businessId))
      .orderBy(asc(schema.customers.email));
    const bookings = await db
      .select({
        code: schema.bookings.code,
        startsAt: schema.bookings.startsAt,
        status: schema.bookings.status,
        source: schema.bookings.source,
        customer: schema.bookings.customerName,
      })
      .from(schema.bookings)
      .where(eq(schema.bookings.businessId, businessId))
      .orderBy(asc(schema.bookings.startsAt), asc(schema.bookings.code));
    const conversations = await db
      .select({ outcome: schema.aiConversations.outcome, at: schema.aiConversations.startedAt })
      .from(schema.aiConversations)
      .where(eq(schema.aiConversations.businessId, businessId))
      .orderBy(asc(schema.aiConversations.startedAt));
    const faqs = await db
      .select({ question: schema.faqs.question })
      .from(schema.faqs)
      .where(eq(schema.faqs.businessId, businessId))
      .orderBy(asc(schema.faqs.sortOrder));
    return { business, services, staff, customers, bookings, conversations, faqs };
  }

  async function form(businessId = demoId): Promise<BusinessSettingsInput> {
    const [row] = await db
      .select()
      .from(schema.businesses)
      .where(eq(schema.businesses.id, businessId));
    return {
      name: row!.name,
      slug: row!.slug,
      timezone: row!.timezone,
      currency: row!.currency,
      brandColor: row!.brandColor,
      logoUrl: row!.logoUrl,
      contactEmail: row!.contactEmail ?? "",
      phone: row!.phone ?? "",
      address: row!.address ?? "",
      openingHours: defaultWeek(),
      rules: {
        minNoticeMin: row!.minNoticeMin,
        maxDaysAhead: row!.maxDaysAhead,
        slotIntervalMin: row!.slotIntervalMin,
        cancellationWindowHours: row!.cancellationWindowHours,
      },
      roundStaffHours: false,
      confirmTimezone: false,
    } as unknown as BusinessSettingsInput;
  }

  describe("nightly reset", () => {
    it("running it twice gives the same data, and removes what visitors added", async () => {
      const first = await snapshot(demoId);
      expect(first.business).toMatchObject({ plan: "pro", aiEnabled: true, isDemo: true });
      expect(first.conversations).toHaveLength(5);

      // Bookings over the last 4 weeks and the next 2.
      const day = 86_400_000;
      for (const b of first.bookings) {
        expect(b.startsAt.getTime()).toBeGreaterThan(now.getTime() - 29 * day);
        expect(b.startsAt.getTime()).toBeLessThan(now.getTime() + 15 * day);
      }

      // A visitor adds a service and an FAQ.
      const [mia] = await db
        .select({ id: schema.staff.id })
        .from(schema.staff)
        .where(and(eq(schema.staff.businessId, demoId), eq(schema.staff.name, "Mia")));
      const added = await saveService(actor(), {
        name: "Visitor's service",
        description: "",
        durationMin: 30,
        price: "10",
        bufferBeforeMin: 0,
        bufferAfterMin: 0,
        active: true,
        staffIds: [mia!.id],
      });
      expect(added.ok).toBe(true);
      expect(await saveFaq(actor(), { question: "Added?", answer: "By a visitor" })).toMatchObject({
        ok: true,
      });

      const again = await resetDemo(now);
      expect(again.businessId).not.toBe(demoId);
      demoId = again.businessId;
      expect(await snapshot(demoId)).toEqual(first);
    });

    it("only one demo business exists after resets, and the owner is its only member", async () => {
      const demos = await db
        .select({ id: schema.businesses.id })
        .from(schema.businesses)
        .where(eq(schema.businesses.slug, BUSINESS.slug));
      expect(demos).toEqual([{ id: demoId }]);
      const { businesses } = await getDashboardMember(demoClaims());
      expect(businesses.map((b) => [b.id, b.role, b.isDemo])).toEqual([[demoId, "owner", true]]);
    });

    it("'Reset demo now' is for owners listed in DEMO_ADMIN_EMAILS only", async () => {
      expect(canResetDemo("someone@example.com")).toBe(false);
      expect(canResetDemo(null)).toBe(false);
      expect(await resetDemoNow({ role: "owner", email: "someone@example.com" })).toMatchObject({
        ok: false,
        error: { code: "forbidden" },
      });
    });
  });

  describe("sign-in", () => {
    let visitor: SupabaseClient;

    it("issues a one-time token for the demo owner that signs a browser in", async () => {
      const result = await demoSignInToken("203.0.113.10");
      expect(result).toMatchObject({ ok: true, data: { businessId: demoId } });
      if (!result.ok) return;

      visitor = createClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL!,
        process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
        { auth: { persistSession: false } },
      );
      const { data, error } = await visitor.auth.verifyOtp({
        token_hash: result.data.tokenHash,
        type: "magiclink",
      });
      expect(error).toBeNull();
      expect(data.user?.email).toBe(DEMO_OWNER.email);
      expect(isDemoAccount({ email: data.user?.email })).toBe(true);

      // One-time: the same token doesn't sign anyone else in.
      const reused = await createClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL!,
        process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
        { auth: { persistSession: false } },
      ).auth.verifyOtp({ token_hash: result.data.tokenHash, type: "magiclink" });
      expect(reused.error).not.toBeNull();
    });

    it("is rate-limited per IP", async () => {
      const ip = "203.0.113.11";
      for (let i = 0; i < 10; i++) {
        expect((await demoSignInToken(ip)).ok).toBe(true);
      }
      expect(await demoSignInToken(ip)).toMatchObject({
        ok: false,
        error: { code: "rate_limited" },
      });
      // Another visitor is unaffected.
      expect((await demoSignInToken("203.0.113.12")).ok).toBe(true);
    });

    it("can't upload or replace the demo's logo in Storage", async () => {
      const { error } = await visitor.storage
        .from("logos")
        .upload(`${demoId}/logo-${Date.now()}.png`, new Blob(["x"], { type: "image/png" }), {
          contentType: "image/png",
        });
      // Refused by the restrictive policy (logos_not_demo_insert), not by size or type.
      expect(error?.message).toMatch(/row-level security/i);
    });
  });

  describe("refused actions", () => {
    const refused = { ok: false, error: { code: "demo" } };

    it("billing", async () => {
      const stripe = { checkout: {}, billingPortal: {}, customers: {} } as never;
      expect(await startCheckout(actor(), { stripe, priceId: "price_x" })).toMatchObject(refused);
      expect(await openBillingPortal(actor(), { stripe })).toMatchObject(refused);
    });

    it("inviting staff by email", async () => {
      expect(
        await inviteStaff(inviter(), { email: "real.person@example.org", serviceIds: [] }),
      ).toMatchObject(refused);
      const [jonah] = await db
        .select({ id: schema.staff.id })
        .from(schema.staff)
        .where(and(eq(schema.staff.businessId, demoId), eq(schema.staff.name, "Jonah")));
      expect(
        await inviteExistingStaff(inviter(), jonah!.id, { email: "real.person@example.org" }),
      ).toMatchObject(refused);
      expect(await resendInvite(inviter(), crypto.randomUUID())).toMatchObject(refused);
      const invites = await db
        .select()
        .from(schema.staffInvites)
        .where(eq(schema.staffInvites.businessId, demoId));
      expect(invites).toEqual([]);
    });

    it("changing the booking link, contact email or logo", async () => {
      const base = await form();
      expect(await saveBusinessSettings(actor(), { ...base, slug: "visitor-salon" })).toMatchObject(
        refused,
      );
      expect(
        await saveBusinessSettings(actor(), { ...base, contactEmail: "me@example.org" }),
      ).toMatchObject(refused);
      const logo = `${process.env.NEXT_PUBLIC_SUPABASE_URL}/storage/v1/object/public/logos/${demoId}/logo-1.png`;
      expect(await saveBusinessSettings(actor(), { ...base, logoUrl: logo })).toMatchObject(
        refused,
      );
      // Everything else still saves.
      const renamed = await saveBusinessSettings(actor(), { ...base, name: "Lumen Studio BGC" });
      expect(renamed).toMatchObject({ ok: true });
      const [row] = await db
        .select({ slug: schema.businesses.slug, name: schema.businesses.name })
        .from(schema.businesses)
        .where(eq(schema.businesses.id, demoId));
      expect(row).toEqual({ slug: BUSINESS.slug, name: "Lumen Studio BGC" });
    });

    it("deleting services or FAQs, switching staff or the AI off", async () => {
      const [service] = await db
        .select({ id: schema.services.id })
        .from(schema.services)
        .where(eq(schema.services.businessId, demoId))
        .limit(1);
      expect(await removeService(actor(), service!.id)).toMatchObject(refused);

      const [faq] = await db
        .select({ id: schema.faqs.id })
        .from(schema.faqs)
        .where(eq(schema.faqs.businessId, demoId))
        .limit(1);
      expect(await removeFaq(actor(), faq!.id)).toMatchObject(refused);

      expect(await switchAi({ ...actor(), plan: "pro" }, false)).toMatchObject(refused);
      expect(await switchAi({ ...actor(), plan: "pro" }, true)).toMatchObject({ ok: true });

      const [aiko] = await db
        .select()
        .from(schema.staff)
        .where(and(eq(schema.staff.businessId, demoId), eq(schema.staff.name, "Aiko")));
      expect(
        await saveStaff(
          actor(),
          { name: "Aiko", title: aiko!.title ?? "", email: "", active: false, serviceIds: [] },
          aiko!.id,
        ),
      ).toMatchObject(refused);

      const counts = await snapshot(demoId);
      expect(counts.services).toHaveLength(6);
      expect(counts.faqs).toHaveLength(8);
      expect(counts.staff.every((s) => s.active)).toBe(true);
      expect(counts.business?.aiEnabled).toBe(true);
    });

    it("renaming the shared account and accepting invites", async () => {
      expect(await saveProfileName(demoClaims(), { name: "Hacker" })).toMatchObject(refused);
      expect(await acceptInvite(demoClaims(), "x".repeat(43))).toMatchObject(refused);
      expect(await acceptMyInvite(demoClaims(), crypto.randomUUID())).toMatchObject(refused);
    });

    it("has its own, smaller daily AI cap", async () => {
      let allowed = 0;
      while (allowed < 500 && (await allowModelCall(demoId, { demo: true }))) allowed++;
      expect(allowed).toBe(60); // AI_DEMO_DAILY_CALL_CAP's default
      const events = await db
        .select({ kind: schema.aiGuardrailEvents.kind })
        .from(schema.aiGuardrailEvents)
        .where(eq(schema.aiGuardrailEvents.businessId, demoId));
      expect(events.map((e) => e.kind)).toContain("global_cap");
    });
  });

  describe("other businesses", () => {
    it("the demo account can't read or change them", async () => {
      const intoOther: ServiceActor = { ...actor(), businessId: other.business.id };
      const read = await withRls(demoClaims(), (tx) =>
        tx
          .select({ id: schema.bookings.id })
          .from(schema.bookings)
          .where(eq(schema.bookings.businessId, other.business.id)),
      );
      expect(read).toEqual([]);
      expect(await removeService(intoOther, other.service.id)).toMatchObject({
        ok: false,
        error: { code: "not_found" },
      });
      const [service] = await db
        .select({ id: schema.services.id })
        .from(schema.services)
        .where(eq(schema.services.id, other.service.id));
      expect(service).toBeDefined();
      expect(
        await saveBusinessSettings(intoOther, {
          ...(await form(other.business.id)),
          name: "Taken over",
        }),
      ).toMatchObject({ ok: false });
      const [business] = await db
        .select({ name: schema.businesses.name })
        .from(schema.businesses)
        .where(eq(schema.businesses.id, other.business.id));
      expect(business?.name).not.toBe("Taken over");
    });

    it("a normal owner is never treated as the demo", async () => {
      const owner = await users.create("demo-check-owner");
      expect(isDemoAccount(owner)).toBe(false);
    });
  });

  describe("a new database", () => {
    it("the first visitors create the demo once, even when two click at the same moment", async () => {
      await db.delete(schema.businesses).where(eq(schema.businesses.slug, BUSINESS.slug));
      const [first, second] = await Promise.all([ensureDemoBusiness(), ensureDemoBusiness()]);
      expect(first).toBe(second);
      const demos = await db
        .select({ id: schema.businesses.id })
        .from(schema.businesses)
        .where(eq(schema.businesses.slug, BUSINESS.slug));
      expect(demos).toEqual([{ id: first }]);
      expect(await ensureDemoBusiness()).toBe(first);
      demoId = first;
    });
  });
});
