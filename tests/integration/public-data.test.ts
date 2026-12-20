import { createHash } from "node:crypto";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { getNextOpenings, getPublicSlots } from "@/server/booking/public-slots";
import { checkAvailability, listServices, lookUpBooking } from "@/server/ai/receptionist";
import { getAiContext } from "@/server/db/queries/public/ai-chat";
import { getEmbedSettings } from "@/server/db/queries/public/embed";
import { getBookingConfirmation, getBookingPage } from "@/server/db/queries/public/booking-page";
import { findBookingByManageToken } from "@/server/db/queries/public/bookings";
import { getPublicBusinessBySlug } from "@/server/db/queries/public/business";
import { getBusinessContact, getManagedBooking } from "@/server/db/queries/public/manage";
import { getInvitePreview, getInviteRecipient } from "@/server/db/queries/public/invites";
import * as schema from "@/server/db/schema";

import { testUsers } from "../support/auth";
import { bookingValues, connectTestDb, createFixtureBusiness } from "../support/db";

/*
 * Public queries (adminDb, no signed-in user) may only return public fields
 * (CLAUDE.md, rule 2). Each one is serialised here and searched for private
 * column names and seeded private values.
 */

const PRIVATE_KEYS = [
  "token_hash",
  "tokenHash",
  "manage_token_hash",
  "manageTokenHash",
  "stripe_customer_id",
  "stripeCustomerId",
  "notes",
  "settings",
  "invitedBy",
  "phone",
  "email",
  "customerId",
  "customerName",
  "contactEmail",
];

describe("public data", () => {
  const { db, close } = connectTestDb();
  let fixture: Awaited<ReturnType<typeof createFixtureBusiness>>;
  const inviteEmail = `private-invitee-${Date.now()}@example.com`;
  const token = "public-data-test-token-0123456789abcdef0123456789";
  const tokenHash = createHash("sha256").update(token).digest("hex");

  beforeAll(async () => {
    fixture = await createFixtureBusiness(db);
    await db
      .update(schema.businesses)
      .set({ stripeCustomerId: `cus_private_${Date.now()}` })
      .where(eq(schema.businesses.id, fixture.business.id));
    await db
      .update(schema.customers)
      .set({ notes: "PRIVATE NOTE do not leak" })
      .where(eq(schema.customers.id, fixture.customer.id));
    await db.insert(schema.staffInvites).values({
      businessId: fixture.business.id,
      staffId: fixture.staff.id,
      email: inviteEmail,
      tokenHash,
      expiresAt: new Date(Date.now() + 86_400_000),
    });
  });

  afterAll(async () => {
    await fixture?.cleanup();
    await close();
  });

  function expectNothingPrivate(value: unknown) {
    const json = JSON.stringify(value);
    for (const key of PRIVATE_KEYS) expect(json, key).not.toContain(`"${key}"`);
    for (const secret of [
      tokenHash,
      token,
      inviteEmail,
      fixture.customer.email,
      "PRIVATE NOTE",
      "cus_private_",
    ]) {
      expect(json, secret).not.toContain(secret);
    }
  }

  it("the invite preview shows the business and a masked email only", async () => {
    const preview = await getInvitePreview({ tokenHash, now: new Date() });
    expect(preview).toMatchObject({
      businessId: fixture.business.id,
      businessName: fixture.business.name,
      emailHint: "p••@example.com",
      status: "pending",
    });
    expectNothingPrivate(preview);
  });

  it("an unknown token reveals nothing", async () => {
    expect(await getInvitePreview({ tokenHash: "0".repeat(64), now: new Date() })).toBeNull();
  });

  it("the booking page sees the business's public fields only, once it's live", async () => {
    // Fixture businesses haven't finished onboarding: no public page yet.
    expect(await getPublicBusinessBySlug(fixture.business.slug)).toBeNull();
    await db
      .update(schema.businesses)
      .set({ onboardedAt: new Date() })
      .where(eq(schema.businesses.id, fixture.business.id));

    const business = await getPublicBusinessBySlug(fixture.business.slug);
    expect(business).toEqual({
      id: fixture.business.id,
      slug: fixture.business.slug,
      name: fixture.business.name,
      logoUrl: null,
      brandColor: fixture.business.brandColor,
      aiEnabled: false, // a boolean only: never the plan itself
    });
    expectNothingPrivate(business);
    expect(await getPublicBusinessBySlug("no-such-business-here")).toBeNull();
  });

  // The one public query that returns an address: server-only, used to email
  // the invitee their sign-in link. The browser gets maskEmail() of it.
  it("the widget's options come with the brand colour, nothing else from settings", async () => {
    await db
      .update(schema.businesses)
      .set({
        settings: {
          embed: { buttonText: "Book a visit", allowedOrigins: ["https://www.example.com"] },
          notifications: { ownerNewBookingEmail: true },
        },
      })
      .where(eq(schema.businesses.id, fixture.business.id));
    const embed = await getEmbedSettings({ businessId: fixture.business.id });
    expect(embed).toEqual({
      embed: {
        buttonText: "Book a visit",
        position: "bottom-right",
        showChat: true,
        open: "booking",
        allowedOrigins: ["https://www.example.com"],
      },
      brandColor: fixture.business.brandColor,
    });
    expectNothingPrivate(embed);
    expect(JSON.stringify(embed)).not.toContain("ownerNewBookingEmail");
  });

  it("a manage link resolves to its business and booking IDs only", async () => {
    const [booking] = await db
      .insert(schema.bookings)
      .values(bookingValues(fixture, new Date("2026-11-03T02:00:00Z")))
      .returning();
    await db.insert(schema.manageTokens).values({
      businessId: fixture.business.id,
      bookingId: booking!.id,
      tokenHash,
      purpose: "created",
      expiresAt: booking!.endsAt,
    });
    const now = new Date("2026-11-01T00:00:00Z");
    const found = await findBookingByManageToken({ tokenHash, now });
    expect(found).toEqual({ businessId: fixture.business.id, bookingId: booking!.id });
    expectNothingPrivate(found);
    expect(await findBookingByManageToken({ tokenHash: "0".repeat(64), now })).toBeNull();
  });

  it("the invite's recipient is found only for a live, pending invite", async () => {
    expect(await getInviteRecipient({ tokenHash, now: new Date() })).toBe(inviteEmail);
    expect(await getInviteRecipient({ tokenHash: "0".repeat(64), now: new Date() })).toBeNull();
    const later = new Date(Date.now() + 2 * 86_400_000); // past expiry
    expect(await getInviteRecipient({ tokenHash, now: later })).toBeNull();
  });

  describe("the booking page", () => {
    // Mia does the haircut. Jonah left (inactive), Kai does nothing yet, Noor
    // has no working hours, one service is archived and another only Jonah
    // did: none of those show.
    let jonahId: string;
    let kaiId: string;
    let noorId: string;
    let retiredId: string;
    let unstaffedId: string;

    beforeAll(async () => {
      const businessId = fixture.business.id;
      await db
        .update(schema.businesses)
        .set({
          address: "12 Lumen Lane",
          phone: "+63 2 8000 0000",
          contactEmail: "owner-private@example.com",
          settings: {
            openingHours: [{ weekday: 2, start: "09:00", end: "18:00" }],
            notifications: { ownerNewBookingEmail: true },
          },
        })
        .where(eq(schema.businesses.id, businessId));
      const [jonah, kai, noor] = await db
        .insert(schema.staff)
        .values([
          { businessId, name: "Jonah", color: "violet", active: false },
          { businessId, name: "Kai", color: "pink" },
          { businessId, name: "Noor", color: "teal" },
        ])
        .returning({ id: schema.staff.id });
      jonahId = jonah!.id;
      kaiId = kai!.id;
      noorId = noor!.id;
      const [retired, unstaffed] = await db
        .insert(schema.services)
        .values([
          { businessId, name: "Retired", durationMin: 30, archivedAt: new Date() },
          { businessId, name: "Only Jonah did this", durationMin: 30 },
        ])
        .returning({ id: schema.services.id });
      retiredId = retired!.id;
      unstaffedId = unstaffed!.id;
      await db.insert(schema.staffServices).values([
        { businessId, staffId: fixture.staff.id, serviceId: fixture.service.id },
        { businessId, staffId: jonahId, serviceId: fixture.service.id },
        { businessId, staffId: noorId, serviceId: fixture.service.id },
        { businessId, staffId: jonahId, serviceId: unstaffedId },
        { businessId, staffId: fixture.staff.id, serviceId: retiredId },
      ]);
      await db.insert(schema.availabilityRules).values(
        [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
          businessId,
          staffId: fixture.staff.id,
          weekday,
          startTime: "09:00",
          endTime: "17:00",
        })),
      );
    });

    it("shows the public profile, bookable services and the people who do them", async () => {
      const page = await getBookingPage(fixture.business.id);
      expect(page).toEqual({
        business: {
          id: fixture.business.id,
          slug: fixture.business.slug,
          name: fixture.business.name,
          logoUrl: null,
          brandColor: fixture.business.brandColor,
          address: "12 Lumen Lane",
          timezone: "Asia/Manila",
          currency: "USD",
          cancellationWindowHours: 24,
          maxDaysAhead: 60,
          openingHours: [{ weekday: 2, start: "09:00", end: "18:00" }],
          poweredBy: true,
        },
        services: [{ id: fixture.service.id, name: "Haircut", durationMin: 45, priceCents: 3500 }],
        staff: [
          {
            id: fixture.staff.id,
            name: "Mia",
            title: null,
            color: "teal",
            serviceIds: [fixture.service.id],
          },
        ],
      });
      expectNothingPrivate(page);
      const json = JSON.stringify(page);
      for (const hidden of [
        "+63 2 8000 0000",
        "owner-private@",
        "ownerNewBookingEmail",
        kaiId, // does nothing bookable
        jonahId, // inactive
        noorId, // no working hours, so no times
        retiredId, // archived
        unstaffedId, // only an inactive person does it
      ]) {
        expect(json).not.toContain(hidden);
      }
    });

    it("has nothing for a business that doesn't exist", async () => {
      expect(await getBookingPage("00000000-0000-4000-8000-000000000000")).toBeNull();
      expect(await getAiContext({ businessId: "00000000-0000-4000-8000-000000000000" })).toBeNull();
    });

    it("gives the AI receptionist the same bookable services and staff, hours, rules and FAQs only", async () => {
      await db.insert(schema.faqs).values({
        businessId: fixture.business.id,
        question: "Is there parking?",
        answer: "Yes, round the back.",
      });
      const context = await getAiContext({ businessId: fixture.business.id });
      expect(context).toEqual({
        business: {
          name: fixture.business.name,
          bookingPageUrl: expect.stringMatching(new RegExp("/b/" + fixture.business.slug + "$")),
          timezone: "Asia/Manila",
          currency: "USD",
          address: "12 Lumen Lane",
          minNoticeMin: 120,
          maxDaysAhead: 60,
          slotIntervalMin: 30,
          cancellationWindowHours: 24,
          openingHours: [{ weekday: 2, start: "09:00", end: "18:00" }],
        },
        services: [
          {
            name: "Haircut",
            description: null,
            durationMin: 45,
            priceCents: 3500,
            staffNames: ["Mia"],
          },
        ],
        staff: [
          {
            name: "Mia",
            title: null,
            hours: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({
              weekday,
              startTime: "09:00:00",
              endTime: "17:00:00",
            })),
          },
        ],
        faqs: [{ question: "Is there parking?", answer: "Yes, round the back." }],
      });
      expectNothingPrivate(context);
      const json = JSON.stringify(context);
      for (const hidden of [
        "+63 2 8000 0000",
        "owner-private@",
        "ownerNewBookingEmail",
        "Ana Santos", // customers never reach the model
        "Kai",
        "Noor",
        "Retired",
        "Only Jonah did this",
      ]) {
        expect(json).not.toContain(hidden);
      }
    });

    it("lists times with labels and staff IDs only", async () => {
      const now = new Date("2026-11-01T00:00:00Z");
      // Booked 13:00 to 14:00 on Tue 3 Nov (Manila), so some times are taken.
      await db
        .insert(schema.bookings)
        .values(bookingValues(fixture, new Date("2026-11-03T05:00:00Z")));
      const slots = await getPublicSlots({
        businessId: fixture.business.id,
        serviceId: fixture.service.id,
        staffId: "any",
        from: new Date("2026-11-02T16:00:00Z"),
        to: new Date("2026-11-03T16:00:00Z"),
        timezone: "Europe/London",
        now,
      });
      const day = slots!.days["2026-11-03"]!;
      expect(day.available[0]).toEqual({
        start: "2026-11-03T01:00:00.000Z",
        end: "2026-11-03T01:45:00.000Z",
        staffId: fixture.staff.id,
        date: "2026-11-03",
        time: "01:00", // on a London clock
        offset: "+00:00",
        zone: "GMT",
        repeated: null,
      });
      expect(day.taken.map((t) => t.start)).toContain("2026-11-03T05:00:00.000Z");
      expect(day.taken.every((t) => t.staffId === null)).toBe(true);
      // The last day has times, so the page never needs the next opening.
      expect(slots!.next).toBeNull();
      expectNothingPrivate(slots);

      // Mia is off all of Wed 4 Nov: with nothing on the window's last day,
      // the next opening (Thursday) comes along.
      const [off] = await db
        .insert(schema.timeOff)
        .values({
          businessId: fixture.business.id,
          staffId: fixture.staff.id,
          startsAt: new Date("2026-11-03T16:00:00Z"),
          endsAt: new Date("2026-11-04T16:00:00Z"),
        })
        .returning();
      try {
        const empty = await getPublicSlots({
          businessId: fixture.business.id,
          serviceId: fixture.service.id,
          staffId: "any",
          from: new Date("2026-11-02T16:00:00Z"),
          to: new Date("2026-11-04T16:00:00Z"),
          timezone: "Asia/Manila",
          now,
        });
        expect(empty!.days["2026-11-04"]?.available ?? []).toEqual([]);
        expect(empty!.next).toMatchObject({ date: "2026-11-05", time: "09:00" });
      } finally {
        await db.delete(schema.timeOff).where(eq(schema.timeOff.id, off!.id));
      }

      const openings = await getNextOpenings({
        businessId: fixture.business.id,
        serviceId: fixture.service.id,
        staffIds: [fixture.staff.id],
        timezone: "Asia/Manila",
        now,
      });
      expect(openings).toEqual({
        // 08:00 Manila plus two hours' notice.
        any: "2026-11-01T02:00:00.000Z",
        [fixture.staff.id]: "2026-11-01T02:00:00.000Z",
      });
    });

    it("lists nothing for a service customers can't book", async () => {
      const window = {
        businessId: fixture.business.id,
        staffId: "any",
        from: new Date("2026-11-02T16:00:00Z"),
        to: new Date("2026-11-03T16:00:00Z"),
        timezone: "Asia/Manila",
        now: new Date("2026-11-01T00:00:00Z"),
      };
      expect(await getPublicSlots({ ...window, serviceId: retiredId })).toBeNull();
      const unstaffed = await getPublicSlots({ ...window, serviceId: unstaffedId });
      expect(Object.values(unstaffed!.days).flatMap((d) => d.available)).toEqual([]);
    });

    it("confirms a booking without anything about the customer", async () => {
      const [booking] = await db
        .insert(schema.bookings)
        .values(
          bookingValues(fixture, new Date("2026-11-04T02:00:00Z"), {
            customerNotes: "PRIVATE NOTE from the customer",
          }),
        )
        .returning({ id: schema.bookings.id, code: schema.bookings.code });
      const confirmation = await getBookingConfirmation({
        businessId: fixture.business.id,
        bookingId: booking!.id,
      });
      expect(confirmation).toEqual({
        id: booking!.id,
        code: booking!.code,
        status: "confirmed",
        startsAt: new Date("2026-11-04T02:00:00Z"),
        endsAt: new Date("2026-11-04T02:45:00Z"),
        serviceName: "Haircut",
        durationMin: 45,
        staffName: "Mia",
        priceCents: 3500,
      });
      expectNothingPrivate(confirmation);
      expect(JSON.stringify(confirmation)).not.toContain("Ana Santos");

      // Another business's ID finds nothing.
      const other = await createFixtureBusiness(db);
      try {
        expect(
          await getBookingConfirmation({ businessId: other.business.id, bookingId: booking!.id }),
        ).toBeNull();
      } finally {
        await other.cleanup();
      }
    });
  });

  describe("the manage page", () => {
    const EARLIER = new Date("2026-11-01T00:00:00Z");
    const manageToken = "manage-page-public-data-token-0123456789abcdef";
    const manageHash = createHash("sha256").update(manageToken).digest("hex");
    let bookingId: string;

    beforeAll(async () => {
      await db
        .update(schema.businesses)
        .set({ phone: "+63 2 8000 0000", contactEmail: "frontdesk@example.com" })
        .where(eq(schema.businesses.id, fixture.business.id));
      const [row] = await db
        .insert(schema.bookings)
        .values(
          bookingValues(fixture, new Date("2026-11-05T02:00:00Z"), {
            customerNotes: "Allergic to lavender",
          }),
        )
        .returning();
      bookingId = row!.id;
      await db.insert(schema.manageTokens).values({
        businessId: fixture.business.id,
        bookingId,
        tokenHash: manageHash,
        purpose: "created",
        expiresAt: row!.endsAt,
      });
    });

    it("shows the token holder their booking: their name and notes, nothing private", async () => {
      const managed = await getManagedBooking({ tokenHash: manageHash, now: EARLIER });
      expect(managed).toMatchObject({
        businessId: fixture.business.id,
        id: bookingId,
        status: "confirmed",
        serviceName: "Haircut",
        staffName: "Mia",
        customerName: "Ana Santos",
        customerNotes: "Allergic to lavender",
      });
      const json = JSON.stringify(managed);
      for (const key of ["email", "phone", "manageTokenHash", "tokenHash", "notes", "customerId"]) {
        expect(json, key).not.toContain(`"${key}"`);
      }
      for (const secret of [manageHash, fixture.customer.email, "PRIVATE NOTE"]) {
        expect(json).not.toContain(secret);
      }
      expect(await getManagedBooking({ tokenHash: "0".repeat(64), now: EARLIER })).toBeNull();
    });

    // The one public query with the business's phone and email: what a
    // customer needs once online changes have closed.
    it("gives the business's contact details, and nothing else", async () => {
      const contact = await getBusinessContact({ businessId: fixture.business.id });
      expect(contact).toEqual({
        businessPhone: "+63 2 8000 0000",
        businessEmail: "frontdesk@example.com",
      });
    });

    it("falls back to the first owner's sign-in email, never a staff member's", async () => {
      const users = testUsers();
      const businessId = fixture.business.id;
      const [first, second, staffer] = [
        await users.create("contact-owner-1"),
        await users.create("contact-owner-2"),
        await users.create("contact-staff"),
      ];
      const earlier = new Date(Date.now() - 60_000);
      await db.insert(schema.memberships).values([
        {
          businessId,
          userId: staffer.sub,
          role: "staff",
          createdAt: new Date(Date.now() - 120_000),
        },
        { businessId, userId: second.sub, role: "owner" },
        { businessId, userId: first.sub, role: "owner", createdAt: earlier },
      ]);
      await db
        .update(schema.businesses)
        .set({ contactEmail: null })
        .where(eq(schema.businesses.id, businessId));
      try {
        expect(await getBusinessContact({ businessId })).toEqual({
          businessPhone: "+63 2 8000 0000",
          businessEmail: first.email,
        });
      } finally {
        await db
          .update(schema.businesses)
          .set({ contactEmail: "frontdesk@example.com" })
          .where(eq(schema.businesses.id, businessId));
        await users.cleanup();
      }
    });

    it("lets a booking being moved see its own time as free", async () => {
      const window = {
        businessId: fixture.business.id,
        serviceId: fixture.service.id,
        staffId: fixture.staff.id,
        from: new Date("2026-11-04T16:00:00Z"),
        to: new Date("2026-11-05T16:00:00Z"),
        timezone: "Asia/Manila",
        now: new Date("2026-11-01T00:00:00Z"),
      };
      const own = "2026-11-05T02:00:00.000Z";
      const before = await getPublicSlots(window);
      expect(before!.days["2026-11-05"]!.taken.map((t) => t.start)).toContain(own);
      const moving = await getPublicSlots({ ...window, excludeBookingId: bookingId });
      expect(moving!.days["2026-11-05"]!.available.map((t) => t.start)).toContain(own);
    });
  });

  describe("AI receptionist read tools", () => {
    it("return no contact details, notes or tokens, even for the customer's own booking", async () => {
      const [booking] = await db
        .insert(schema.bookings)
        .values(
          bookingValues(fixture, new Date("2030-03-05T02:00:00Z"), {
            customerPhone: "+63 917 000 0000",
            customerNotes: "PRIVATE NOTE booking",
          }),
        )
        .returning();
      const [conversation] = await db
        .insert(schema.aiConversations)
        .values({ businessId: fixture.business.id, channel: "page" })
        .returning();
      const scope = {
        businessId: fixture.business.id,
        conversationId: conversation!.id,
        customerTimezone: "Asia/Manila",
        now: new Date("2030-03-01T00:00:00Z"),
      };
      const own = await lookUpBooking(scope, {
        code: booking!.code,
        email: fixture.customer.email,
      });
      expect(own.status).toBe("found");
      for (const output of [
        own,
        await lookUpBooking(scope, { code: booking!.code, email: "wrong@example.com" }),
        await listServices(scope),
        await checkAvailability(scope, { service: fixture.service.id, date: "2030-03-05" }),
      ]) {
        expectNothingPrivate(output);
        expect(JSON.stringify(output)).not.toContain("+63 917");
      }
    });
  });
});
