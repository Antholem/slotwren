-- Existing rows (if any) count as last updated now; new rows always give the event time.
ALTER TABLE "subscriptions" ADD COLUMN "last_event_at" timestamp with time zone NOT NULL DEFAULT now();--> statement-breakpoint
ALTER TABLE "subscriptions" ALTER COLUMN "last_event_at" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "payment_failed_at" timestamp with time zone;
