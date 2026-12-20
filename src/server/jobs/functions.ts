import "server-only";

import { purgeExpiredTranscripts } from "@/server/ai/retention";
import { sendCancellationEmail } from "@/server/booking/cancellation-emails";
import { sendReminder } from "@/server/booking/reminders";
import { resetDemo } from "@/server/demo/reset";

import {
  CANCELLATION_EMAILS_EVENT,
  cancellationEmailsSchema,
  inngest,
  REMINDER_EVENT,
  reminderEventSchema,
} from "./client";

/**
 * Waits until the planned time, then sends the reminder (if the booking still
 * wants one). A newer plan for the same booking (it moved or was cancelled)
 * cancels this run while it waits; sendReminder() checks again anyway.
 */
export const bookingReminder = inngest.createFunction(
  {
    id: "booking-reminder",
    name: "Booking reminder",
    triggers: [{ event: REMINDER_EVENT }],
    cancelOn: [
      {
        event: REMINDER_EVENT,
        if: "async.data.bookingId == event.data.bookingId && async.data.revision != event.data.revision",
      },
    ],
    retries: 3,
  },
  async ({ event, step }) => {
    const data = reminderEventSchema.parse(event.data);
    if (!data.sendAt) return { skipped: "nothing to send" };
    await step.sleepUntil("wait-until-reminder-time", data.sendAt);
    return step.run("send-reminder", () => sendReminder(data));
  },
);

/**
 * The customers' emails after the team cancels several bookings at once.
 * One step per booking: a retry never sends the same email twice.
 */
export const cancellationEmails = inngest.createFunction(
  {
    id: "booking-cancellation-emails",
    name: "Cancellation emails",
    triggers: [{ event: CANCELLATION_EMAILS_EVENT }],
    retries: 3,
  },
  async ({ event, step }) => {
    const data = cancellationEmailsSchema.parse(event.data);
    let sent = 0;
    for (const bookingId of data.bookingIds) {
      const delivered = await step.run(`email-${bookingId}`, () =>
        sendCancellationEmail(data.businessId, bookingId, data.message),
      );
      if (delivered) sent++;
    }
    return { sent, of: data.bookingIds.length };
  },
);

/**
 * Every night: delete AI transcripts whose last message is over 90 days old
 * (src/server/ai/retention.ts). Bookings and customers stay.
 */
export const transcriptRetention = inngest.createFunction(
  {
    id: "ai-transcript-retention",
    name: "AI transcript retention",
    triggers: [{ cron: "TZ=UTC 30 3 * * *" }],
    retries: 3,
  },
  async ({ step }) => step.run("delete-expired-transcripts", () => purgeExpiredTranscripts()),
);

/**
 * Every night at 03:00 in Manila (Lumen Studio's timezone): recreate the demo
 * business relative to now, removing everything visitors added
 * (src/server/demo/reset.ts). Its first run creates the demo on a new database.
 */
export const demoReset = inngest.createFunction(
  {
    id: "demo-nightly-reset",
    name: "Demo nightly reset",
    triggers: [{ cron: "TZ=Asia/Manila 0 3 * * *" }],
    retries: 3,
    // One reset at a time, even if a retry overlaps the next run.
    concurrency: { limit: 1 },
  },
  async ({ step }) => step.run("reseed-lumen-studio", () => resetDemo()),
);

export const functions = [bookingReminder, cancellationEmails, transcriptRetention, demoReset];
