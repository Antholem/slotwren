/**
 * Writes the Lumen Studio demo business (3 staff, 6 services, weekly hours,
 * time off, 8 FAQs, 40 customers, ~120 bookings over the last 4 weeks and ~30
 * over the next 2, five AI receptionist chats) inside the caller's transaction.
 * It deletes any existing lumen-studio business first (cascading to every row
 * visitors added), so running it again gives the same data for the same `now`.
 *
 * Shared by `pnpm db:seed` (scripts/seed.ts, its own connection) and the
 * nightly demo reset (src/server/demo/reset.ts). No `server-only`: tsx scripts
 * import it.
 */
import { eq, sql } from "drizzle-orm";

import { generateToken, hashToken } from "../../booking/tokens";
import type { Transaction } from "../../db/client";
import * as schema from "../../db/schema";

import { seedAiConversations } from "./ai-conversations";
import { generateLumenData, type GeneratedBooking } from "./generate";
import {
  BUSINESS,
  CUSTOMERS,
  DEMO_OWNER,
  FAQS,
  HOURS,
  SERVICES,
  STAFF,
  type ServiceKey,
  type StaffKey,
} from "./lumen-studio";

/** Two resets at once (cron, the owner's button, a first visitor) take turns. */
const RESET_LOCK = "slotwren:demo-reset";

/** Hold the demo reset lock until the transaction ends (re-entrant). */
export async function lockDemoReset(tx: Transaction): Promise<void> {
  await lockDemoReset(tx);
}

export type SeedSummary = {
  businessId: string;
  past: GeneratedBooking[];
  upcoming: GeneratedBooking[];
  timeOff: number;
  conversations: number;
};

const emailFor = (name: string) =>
  `${name
    .toLowerCase()
    .replace(/[^a-z]+/g, ".")
    .replace(/^\.|\.$/g, "")}@example.com`;

function bookingEvents(
  booking: GeneratedBooking & { id: string },
  businessId: string,
  ownerId: string,
): (typeof schema.bookingEvents.$inferInsert)[] {
  const createdBy = { ai: "ai", manual: "staff", page: "customer", widget: "customer" } as const;
  const events: (typeof schema.bookingEvents.$inferInsert)[] = [
    {
      businessId,
      bookingId: booking.id,
      type: "created",
      actor: createdBy[booking.source],
      actorUserId: booking.source === "manual" ? ownerId : null,
      data: { source: booking.source },
      createdAt: booking.createdAt,
    },
  ];
  if (booking.status === "cancelled") {
    events.push({
      businessId,
      bookingId: booking.id,
      type: "cancelled",
      actor: "customer",
      createdAt: booking.cancelledAt!,
    });
  }
  if (booking.status === "completed" || booking.status === "no_show") {
    events.push({
      businessId,
      bookingId: booking.id,
      type: booking.status,
      actor: "staff",
      actorUserId: ownerId,
      createdAt: booking.endsAt,
    });
  }
  return events;
}

export async function seedLumenStudio(
  tx: Transaction,
  { now, ownerId }: { now: Date; ownerId: string },
): Promise<SeedSummary> {
  const generated = generateLumenData({ now });
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${RESET_LOCK}, 0))`);

  await tx.delete(schema.businesses).where(eq(schema.businesses.slug, BUSINESS.slug));

  await tx
    .insert(schema.profiles)
    .values({ id: ownerId, fullName: DEMO_OWNER.fullName })
    .onConflictDoUpdate({
      target: schema.profiles.id,
      set: { fullName: DEMO_OWNER.fullName },
    });

  const [business] = await tx
    .insert(schema.businesses)
    .values({ ...BUSINESS, setupStep: 4, onboardedAt: now })
    .returning({ id: schema.businesses.id });
  const businessId = business!.id;

  await tx.insert(schema.memberships).values({ businessId, userId: ownerId, role: "owner" });

  // Staff, in mockup order so colours come out Mia teal, Jonah violet, Aiko pink.
  const staffRows = await tx
    .insert(schema.staff)
    .values(
      STAFF.map((member, index) => ({
        businessId,
        userId: member.key === "mia" ? ownerId : null,
        name: member.name,
        email: member.email,
        title: member.key === "mia" ? `${member.title} · Admin` : member.title,
        color: schema.staffColorFor(index),
        sortOrder: index,
      })),
    )
    .returning({ id: schema.staff.id });
  const staffId = Object.fromEntries(
    STAFF.map((member, index) => [member.key, staffRows[index]!.id]),
  ) as Record<StaffKey, string>;

  const serviceRows = await tx
    .insert(schema.services)
    .values(
      SERVICES.map((service, index) => ({
        businessId,
        name: service.name,
        description: service.description,
        durationMin: service.durationMin,
        priceCents: service.priceCents,
        bufferBeforeMin: service.bufferBeforeMin,
        bufferAfterMin: service.bufferAfterMin,
        sortOrder: index,
      })),
    )
    .returning({ id: schema.services.id });
  const serviceId = Object.fromEntries(
    SERVICES.map((service, index) => [service.key, serviceRows[index]!.id]),
  ) as Record<ServiceKey, string>;

  await tx.insert(schema.staffServices).values(
    SERVICES.flatMap((service) =>
      service.staff.map((key) => ({
        businessId,
        staffId: staffId[key],
        serviceId: serviceId[service.key],
      })),
    ),
  );

  await tx.insert(schema.availabilityRules).values(
    STAFF.flatMap((member) =>
      HOURS[member.key].map((range) => ({
        businessId,
        staffId: staffId[member.key],
        weekday: range.weekday,
        startTime: `${range.start}:00`,
        endTime: `${range.end}:00`,
      })),
    ),
  );

  await tx.insert(schema.timeOff).values(
    generated.timeOff.map((off) => ({
      businessId,
      staffId: staffId[off.staff],
      startsAt: off.startsAt,
      endsAt: off.endsAt,
      allDay: off.allDay,
      reason: off.reason,
    })),
  );

  await tx
    .insert(schema.faqs)
    .values(FAQS.map((faq, index) => ({ businessId, ...faq, sortOrder: index })));

  const customerRows = await tx
    .insert(schema.customers)
    .values(
      CUSTOMERS.map((customer, index) => ({
        businessId,
        name: customer.name,
        email: emailFor(customer.name),
        phone: customer.phone ?? null,
        timezone: customer.timezone ?? BUSINESS.timezone,
        notes: customer.notes ?? null,
        notesUpdatedAt: customer.notes ? generated.customerSince[index] : null,
        notesUpdatedBy: customer.notes ? ownerId : null,
        createdAt: generated.customerSince[index],
      })),
    )
    .returning({ id: schema.customers.id });

  const bookingRows = await tx
    .insert(schema.bookings)
    .values(
      generated.bookings.map((booking) => ({
        businessId,
        code: booking.code,
        serviceId: serviceId[booking.service],
        staffId: staffId[booking.staff],
        customerId: customerRows[booking.customerIndex]!.id,
        startsAt: booking.startsAt,
        endsAt: booking.endsAt,
        bufferedStart: booking.bufferedStart,
        bufferedEnd: booking.bufferedEnd,
        status: booking.status,
        source: booking.source,
        priceCents: booking.priceCents,
        customerName: CUSTOMERS[booking.customerIndex]!.name,
        customerPhone: CUSTOMERS[booking.customerIndex]!.phone ?? null,
        customerNotes: booking.customerNotes,
        customerTimezone: booking.customerTimezone,
        createdByUserId: booking.source === "manual" ? ownerId : null,
        cancelledAt: booking.cancelledAt,
        cancelledBy: booking.cancelledAt ? ("customer" as const) : null,
        createdAt: booking.createdAt,
        updatedAt: booking.cancelledAt ?? booking.createdAt,
      })),
    )
    .returning({ id: schema.bookings.id });

  // One manage link per active booking. Seeded links are never sent, so the
  // raw tokens are discarded; only hashes exist, like real ones.
  const live = generated.bookings
    .map((booking, index) => ({ booking, id: bookingRows[index]!.id }))
    .filter(({ booking }) => booking.status === "confirmed" || booking.status === "pending");
  if (live.length > 0) {
    await tx.insert(schema.manageTokens).values(
      live.map(({ booking, id }) => ({
        businessId,
        bookingId: id,
        tokenHash: hashToken(generateToken()),
        purpose: "created" as const,
        expiresAt: booking.endsAt,
      })),
    );
  }

  await tx
    .insert(schema.bookingEvents)
    .values(
      generated.bookings.flatMap((booking, index) =>
        bookingEvents({ ...booking, id: bookingRows[index]!.id }, businessId, ownerId),
      ),
    );

  // Five AI receptionist chats, one per outcome on /app/ai.
  const ai = seedAiConversations({
    now,
    bookings: generated.bookings,
    timeOff: generated.timeOff,
    emailFor: (index) => emailFor(CUSTOMERS[index]!.name),
    customerName: (index) => CUSTOMERS[index]!.name,
  });
  const conversationRows = await tx
    .insert(schema.aiConversations)
    .values(
      ai.conversations.map((c) => ({
        businessId,
        channel: "page" as const,
        customerId: c.customerIndex === null ? null : customerRows[c.customerIndex]!.id,
        visitorName: c.visitorName,
        visitorEmail: c.visitorEmail,
        outcome: c.outcome,
        startedAt: c.startedAt,
        lastMessageAt: c.lastMessageAt,
      })),
    )
    .returning({ id: schema.aiConversations.id });
  const conversationId = Object.fromEntries(
    ai.conversations.map((c, i) => [c.key, conversationRows[i]!.id]),
  );
  const aiBookingRows = await tx
    .insert(schema.bookings)
    .values(
      ai.bookings.map((b) => {
        const svc = SERVICES.find((s) => s.key === b.service)!;
        return {
          businessId,
          code: b.code,
          serviceId: serviceId[b.service],
          staffId: staffId[b.staff],
          customerId: customerRows[b.customerIndex]!.id,
          startsAt: b.startsAt,
          endsAt: b.endsAt,
          bufferedStart: new Date(b.startsAt.getTime() - svc.bufferBeforeMin * 60_000),
          bufferedEnd: new Date(b.endsAt.getTime() + svc.bufferAfterMin * 60_000),
          status: b.status,
          source: b.source,
          priceCents: svc.priceCents,
          customerName: CUSTOMERS[b.customerIndex]!.name,
          customerTimezone: BUSINESS.timezone,
          // Booked in the chat; the others were changed there.
          aiConversationId: b.key === "booked" ? conversationId.booked : null,
          cancelledAt: b.cancelledAt,
          cancelledBy: b.cancelledAt ? ("customer" as const) : null,
          createdAt: b.createdAt,
          updatedAt: b.cancelledAt ?? b.createdAt,
        };
      }),
    )
    .returning({ id: schema.bookings.id });
  const aiBookingId = Object.fromEntries(
    ai.bookings.map((b, i) => [b.key, aiBookingRows[i]!.id]),
  ) as Record<(typeof ai.bookings)[number]["key"], string>;
  await tx.insert(schema.manageTokens).values(
    ai.bookings
      .filter((b) => b.status === "confirmed")
      .map((b) => ({
        businessId,
        bookingId: aiBookingId[b.key],
        tokenHash: hashToken(generateToken()),
        purpose: "created" as const,
        expiresAt: b.endsAt,
      })),
  );
  await tx.insert(schema.bookingEvents).values(
    ai.bookings.flatMap((b): (typeof schema.bookingEvents.$inferInsert)[] => {
      const bookingId = aiBookingId[b.key];
      const created = {
        businessId,
        bookingId,
        type: "created" as const,
        actor: "customer" as const,
        data: { source: b.source },
        createdAt: b.createdAt,
      };
      if (b.key === "moved") {
        const movedAt = ai.conversations.find((c) => c.key === "moved")!.lastMessageAt;
        return [
          created,
          {
            businessId,
            bookingId,
            type: "rescheduled" as const,
            actor: "customer" as const,
            data: {
              from: { startsAt: b.movedFrom!.toISOString(), staffId: staffId[b.staff] },
              to: { startsAt: b.startsAt.toISOString(), staffId: staffId[b.staff] },
            },
            createdAt: movedAt,
          },
        ];
      }
      if (b.cancelledAt) {
        return [
          created,
          {
            businessId,
            bookingId,
            type: "cancelled" as const,
            actor: "customer" as const,
            data: { reason: null, notified: true },
            createdAt: b.cancelledAt,
          },
        ];
      }
      return [created];
    }),
  );
  await tx.insert(schema.aiMessages).values(
    ai.conversations.flatMap((c) =>
      c.messages(aiBookingId).map((m) => ({
        businessId,
        conversationId: conversationId[c.key]!,
        role: m.role,
        content: m.content,
        parts: m.parts,
        inputTokens: m.inputTokens,
        outputTokens: m.outputTokens,
        createdAt: m.createdAt,
      })),
    ),
  );
  await tx.insert(schema.handoffRequests).values(
    ai.conversations
      .filter((c) => c.question && c.customerIndex !== null)
      .map((c) => ({
        businessId,
        conversationId: conversationId[c.key]!,
        customerId: customerRows[c.customerIndex!]!.id,
        name: CUSTOMERS[c.customerIndex!]!.name,
        email: emailFor(CUSTOMERS[c.customerIndex!]!.name),
        message: c.question!,
        createdAt: c.lastMessageAt,
      })),
  );

  return {
    businessId,
    past: generated.bookings.filter((b) => b.endsAt <= now),
    upcoming: generated.bookings.filter((b) => b.startsAt >= now),
    timeOff: generated.timeOff.length,
    conversations: ai.conversations.length,
  };
}
