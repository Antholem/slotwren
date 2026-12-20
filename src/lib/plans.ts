/**
 * Free and Pro (docs/brief.md, "Billing"): what each plan allows, and how a
 * Stripe subscription status maps to a plan. Client-safe: the Billing page and
 * upgrade prompts read the same numbers the server enforces.
 */

export type Plan = "free" | "pro";

export type PlanLimits = {
  /** Staff members who are bookable or invited. Null: unlimited. */
  staff: number | null;
  /** Bookings created this calendar month (business timezone) before online booking pauses. */
  monthlyBookings: number | null;
  ai: boolean;
};

export const PLAN_LIMITS: Record<Plan, PlanLimits> = {
  free: { staff: 1, monthlyBookings: 50, ai: false },
  pro: { staff: null, monthlyBookings: null, ai: true },
};

/** Shown on the Billing page; Stripe's Price (STRIPE_PRO_PRICE_ID) is what's charged. */
export const PRO_PRICE = { cents: 1900, currency: "USD", interval: "month" } as const;

export const SUBSCRIPTION_STATUSES = [
  "incomplete",
  "incomplete_expired",
  "trialing",
  "active",
  "past_due",
  "canceled",
  "unpaid",
  "paused",
] as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

/**
 * Statuses that keep Pro. `past_due` too: Stripe is retrying the card, and the
 * owner sees the payment-failed banner meanwhile. `unpaid` (retries gave up),
 * `canceled`, `paused` and the incomplete ones are Free.
 */
const LIVE: ReadonlySet<SubscriptionStatus> = new Set(["active", "trialing", "past_due"]);

export const isLiveStatus = (status: SubscriptionStatus) => LIVE.has(status);

export const planForStatus = (status: SubscriptionStatus): Plan =>
  isLiveStatus(status) ? "pro" : "free";

/** Over the Free staff limit: what the Staff page and its actions say. */
export const STAFF_LIMIT_MESSAGE =
  "Free includes 1 staff member. Upgrade to Pro to add your team. Nobody you have now is removed.";

/** What a customer sees when a Free business has used its online bookings for the month. */
export const BOOKINGS_PAUSED_MESSAGE =
  "Online booking is paused for this month. Please contact the business to book.";

/** The booking page's notice, shown before the customer starts. */
export const bookingsPausedNotice = (businessName: string) =>
  `Online booking is paused this month — please contact ${businessName} to book.`;

export const AI_NEEDS_PRO_MESSAGE = "The AI receptionist is part of the Pro plan.";
