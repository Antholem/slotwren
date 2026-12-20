import { Check, Minus, TriangleAlert } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";

import { PageBody } from "@/components/dashboard/page-header";
import { SettingsHeader } from "@/components/settings/settings-header";
import { formatInZone } from "@/lib/dates";
import { formatPrice } from "@/lib/money";
import { PLAN_LIMITS, PRO_PRICE } from "@/lib/plans";
import { cn } from "@/lib/utils";
import { getDashboardContext } from "@/server/auth/dashboard";
import {
  type BillingOverview,
  getBillingAccount,
  getBillingOverview,
} from "@/server/db/queries/billing";

import { STAFF_AVATAR } from "../../_today/staff-colors";
import { ManageBillingButton, UpgradeButton } from "./billing-buttons";

export const metadata: Metadata = { title: "Billing" };

/**
 * Settings → Billing (docs/design/setup-settings/6-billing-pro-plan,
 * mobile-billing-pro-plan): usage this month against the Free limits, the
 * Free and Pro cards, renewal, the payment-failed banner, and the Stripe
 * Checkout and Customer Portal buttons. Owners only: staff see a note.
 */
export default function BillingSettingsPage(props: PageProps<"/app/settings/billing">) {
  return (
    <PageBody>
      <SettingsHeader
        current="billing"
        description="Your plan, usage and payment details."
        actions={
          <Suspense fallback={null}>
            <HeaderManage />
          </Suspense>
        }
      />
      <Suspense fallback={<BillingSkeleton />}>
        <Billing searchParams={props.searchParams} />
      </Suspense>
    </PageBody>
  );
}

async function HeaderManage() {
  const { claims, business, role } = await getDashboardContext();
  if (role !== "owner") return null;
  const account = await getBillingAccount(claims, business.id);
  if (!account?.stripeCustomerId) return null;
  return <ManageBillingButton label="Manage billing" external />;
}

async function Billing({ searchParams }: { searchParams: Promise<{ checkout?: string }> }) {
  const { claims, business, role } = await getDashboardContext();
  if (role !== "owner") {
    return (
      <section className="rounded-xl border bg-card p-6 text-body">
        <h2 className="text-title">Billing is managed by the owners</h2>
        <p className="mt-2 text-muted-foreground">
          Ask an owner of {business.name} about the plan or invoices.
        </p>
      </section>
    );
  }
  const now = new Date();
  const [overview, { checkout }] = await Promise.all([
    getBillingOverview(claims, business.id, now),
    searchParams,
  ]);
  if (!overview) throw new Error("Billing overview unavailable");
  const zone = business.timezone;
  const day = (date: Date) => formatInZone(date, zone, "EEE d MMM");

  return (
    <div className="flex flex-col gap-6">
      <Notices overview={overview} checkout={checkout} day={day} />
      <Usage overview={overview} zone={zone} now={now} day={day} />
      <div className="grid gap-6 lg:grid-cols-2">
        <ProCard overview={overview} day={day} />
        <FreeCard overview={overview} day={day} />
      </div>
      <Payments overview={overview} day={day} />
    </div>
  );
}

type Part = { overview: BillingOverview; day: (date: Date) => string };

function Notices({ overview, checkout, day }: Part & { checkout?: string }) {
  const sub = overview.subscription;
  const failed =
    sub && (sub.paymentFailedAt || sub.status === "past_due" || sub.status === "unpaid");
  return (
    <>
      {failed && (
        <div
          role="alert"
          className="flex flex-col gap-3 rounded-xl border border-danger/40 bg-danger-soft p-5 sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex gap-3">
            <TriangleAlert aria-hidden className="mt-0.5 size-5 shrink-0 text-danger-text" />
            <div className="text-body text-foreground">
              <p className="text-label">Your last payment didn&rsquo;t go through</p>
              <p>
                {sub.status === "unpaid"
                  ? "Pro is paused and online booking follows the Free limits. Update your card to restore Pro."
                  : `Update your card to keep Pro. Stripe will retry the charge${sub.status === "past_due" ? "" : " soon"}.`}
              </p>
            </div>
          </div>
          <ManageBillingButton label="Update card" />
        </div>
      )}
      {checkout === "success" && (
        <p role="status" className="rounded-xl border bg-card p-5 text-body">
          {overview.plan === "pro"
            ? "Welcome to Pro. Everything is unlocked."
            : "Thanks! We're confirming your payment with Stripe. This page shows Pro within a minute; refresh to check."}
        </p>
      )}
      {checkout === "cancelled" && overview.plan === "free" && (
        <p role="status" className="rounded-xl border bg-card p-5 text-body">
          Checkout was cancelled. You&rsquo;re still on Free, and nothing was charged.
        </p>
      )}
      {overview.isDemo && (
        <p className="rounded-xl border bg-card p-5 text-body">
          This is the demo business: Pro is included, and its billing can&rsquo;t be changed.
          {sub ? ` Renews ${day(sub.currentPeriodEnd)}.` : ""}
        </p>
      )}
    </>
  );
}

function Usage({ overview, zone, now, day }: Part & { zone: string; now: Date }) {
  const pro = overview.plan === "pro";
  const limits = PLAN_LIMITS[overview.plan];
  const freeLimit = PLAN_LIMITS.free.monthlyBookings!;
  const range = `${formatInZone(overview.month.start, zone, "d")} – ${formatInZone(now, zone, "d MMM")}`;
  const resets = formatInZone(overview.month.end, zone, "d MMM");
  const staffCount = overview.staff.length;
  const overStaff = limits.staff !== null && staffCount > limits.staff;
  const bookingsFull =
    limits.monthlyBookings !== null && overview.bookingsThisMonth >= limits.monthlyBookings;

  return (
    <section aria-labelledby="usage" className="rounded-xl border bg-card p-5 sm:p-8">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="usage" className="text-title">
          Usage this month
        </h2>
        <p className="text-body-sm text-muted-foreground">
          {range} · {pro ? "Pro has no limits" : `Resets ${resets}`}
        </p>
      </div>
      <div className="mt-6 grid gap-4 lg:grid-cols-3">
        <Meter
          label="Staff"
          value={staffCount}
          limit={limits.staff}
          aside={
            <ul aria-label="Staff" className="flex -space-x-2">
              {overview.staff.slice(0, 5).map((person) => (
                <li
                  key={person.id}
                  title={person.name}
                  className={cn(
                    "grid size-9 place-items-center rounded-full border-2 border-card text-label",
                    STAFF_AVATAR[person.color],
                  )}
                >
                  <span aria-hidden>{person.name.slice(0, 1).toUpperCase()}</span>
                  <span className="sr-only">{person.name}</span>
                </li>
              ))}
            </ul>
          }
        >
          {overStaff && (
            <p className="text-body-sm text-muted-foreground">
              Over the Free limit: everyone stays, but adding someone needs Pro.
            </p>
          )}
          <TextLink href="/app/staff">Manage staff</TextLink>
        </Meter>
        <Meter label="Bookings" value={overview.bookingsThisMonth} limit={limits.monthlyBookings}>
          <p className="text-body-sm text-muted-foreground">
            {pro
              ? overview.limitReachedAt
                ? `Free would have stopped online booking at ${freeLimit} on ${day(overview.limitReachedAt)}.`
                : "Cancelled bookings don't count."
              : bookingsFull
                ? `Online booking is paused until ${resets}. You can still add bookings by hand.`
                : `Online booking pauses at ${freeLimit}. Cancelled bookings don't count.`}
          </p>
        </Meter>
        <div className="flex flex-col gap-3 rounded-xl border bg-background p-5">
          <h3 className="text-body text-muted-foreground">AI receptionist</h3>
          {pro ? (
            <p className="flex flex-wrap items-center gap-3 text-body">
              <span
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-label",
                  overview.ai.enabled ? "text-success-text" : "text-muted-foreground",
                )}
              >
                <span
                  aria-hidden
                  className={cn(
                    "size-2 rounded-full",
                    overview.ai.enabled ? "bg-success" : "bg-muted-foreground",
                  )}
                />
                {overview.ai.enabled ? "On" : "Off"}
              </span>
              <span>
                <span className="font-mono tabular-nums">{overview.ai.bookingsThisMonth}</span>{" "}
                bookings this month
              </span>
            </p>
          ) : (
            <p className="text-body">Part of Pro.</p>
          )}
          <TextLink href="/app/ai">AI receptionist settings</TextLink>
        </div>
      </div>
    </section>
  );
}

function Meter({
  label,
  value,
  limit,
  aside,
  children,
}: {
  label: string;
  value: number;
  limit: number | null;
  aside?: React.ReactNode;
  children?: React.ReactNode;
}) {
  const ratio = limit === null ? null : Math.min(1, value / limit);
  return (
    <div className="flex flex-col gap-3 rounded-xl border bg-background p-5">
      <h3 className="text-body text-muted-foreground">{label}</h3>
      <div className="flex items-center justify-between gap-3">
        <p className="text-body">
          <span className="font-mono text-heading tabular-nums">{value}</span>{" "}
          <span className="text-muted-foreground">
            of{" "}
            {limit === null ? "unlimited" : <span className="font-mono tabular-nums">{limit}</span>}
          </span>
        </p>
        {aside}
      </div>
      {ratio !== null && (
        <div
          role="meter"
          aria-label={`${label} used`}
          aria-valuemin={0}
          aria-valuemax={limit!}
          aria-valuenow={Math.min(value, limit!)}
          className="h-2 overflow-hidden rounded-full border bg-card"
        >
          <div
            className={cn("h-full rounded-full", ratio >= 1 ? "bg-warning" : "bg-primary")}
            style={{ width: `${ratio * 100}%` }}
          />
        </div>
      )}
      {children}
    </div>
  );
}

function TextLink({ href, children }: { href: "/app/staff" | "/app/ai"; children: string }) {
  return (
    <Link
      href={href}
      className="inline-flex min-h-11 w-fit items-center text-label underline underline-offset-4 focus-visible:rounded focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
    >
      {children}
    </Link>
  );
}

const PRO_FEATURES = [
  "Unlimited staff",
  "Unlimited bookings",
  "AI receptionist on your page and website widget",
  "Booking page and website widget",
  "Email confirmations and reminders",
  "Insights",
];

const FREE_FEATURES: { text: string; included: boolean }[] = [
  { text: "1 staff member", included: true },
  { text: `${PLAN_LIMITS.free.monthlyBookings} online bookings a month`, included: true },
  { text: "Booking page and website widget", included: true },
  { text: "Email confirmations and reminders", included: true },
  { text: "Insights", included: true },
  { text: "No AI receptionist", included: false },
];

const proPrice = formatPrice(PRO_PRICE.cents, PRO_PRICE.currency).replace(/\.00$/, "");

function PlanCard({
  name,
  tagline,
  price,
  current,
  children,
}: {
  name: string;
  tagline?: string;
  price: string;
  current: boolean;
  children: React.ReactNode;
}) {
  return (
    <section
      aria-label={`${name} plan`}
      className={cn(
        "flex flex-col gap-6 rounded-xl border bg-card p-6 sm:p-8",
        current && "border-2 border-primary",
      )}
    >
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-title">{name}</h2>
        {current ? (
          <span className="inline-flex items-center gap-1.5 rounded-full border border-primary/40 px-3 py-1 text-label text-success-text">
            <Check aria-hidden className="size-4" /> Current plan
          </span>
        ) : (
          tagline && <span className="text-body-sm text-muted-foreground">{tagline}</span>
        )}
      </div>
      <p>
        <span className="font-mono text-display tabular-nums">{price}</span>{" "}
        <span className="text-body text-muted-foreground">/ month</span>
      </p>
      {children}
    </section>
  );
}

function ProCard({ overview, day }: Part) {
  const current = overview.plan === "pro";
  const sub = overview.subscription;
  return (
    <PlanCard name="Pro" tagline="For growing teams" price={proPrice} current={current}>
      <ul className="flex flex-col gap-3 text-body">
        {PRO_FEATURES.map((feature) => (
          <li key={feature} className="flex gap-3">
            <Check aria-hidden className="mt-0.5 size-5 shrink-0 text-primary" />
            {feature}
          </li>
        ))}
      </ul>
      {current ? (
        <p className="rounded-xl border bg-background p-4 text-body">
          {!sub
            ? "Pro is included for this business."
            : sub.cancelAtPeriodEnd
              ? `Cancelled: you keep Pro until ${day(sub.currentPeriodEnd)}, then switch to Free. Nothing is deleted.`
              : `Renews ${day(sub.currentPeriodEnd)} for ${proPrice}. Cancel any time; you keep Pro until the end of the period.`}
        </p>
      ) : (
        <UpgradeButton />
      )}
    </PlanCard>
  );
}

function FreeCard({ overview, day }: Part) {
  const current = overview.plan === "free";
  const sub = overview.subscription;
  return (
    <PlanCard
      name="Free"
      tagline="For trying Slotwren solo"
      price={formatPrice(0, "USD").replace(/\.00$/, "")}
      current={current}
    >
      <ul className="flex flex-col gap-3 text-body">
        {FREE_FEATURES.map(({ text, included }) => (
          <li key={text} className="flex gap-3">
            {included ? (
              <Check aria-hidden className="mt-0.5 size-5 shrink-0 text-muted-foreground" />
            ) : (
              <Minus aria-hidden className="mt-0.5 size-5 shrink-0 text-muted-foreground" />
            )}
            {text}
          </li>
        ))}
      </ul>
      {!current && sub && !sub.cancelAtPeriodEnd && (
        <div className="flex flex-col gap-2">
          <ManageBillingButton label="Switch to Free" variant="outline" />
          <p className="text-body-sm text-muted-foreground">
            Cancel in the billing portal: you keep Pro until {day(sub.currentPeriodEnd)}. Nothing is
            deleted; on Free, extra staff stay but new ones need Pro.
          </p>
        </div>
      )}
    </PlanCard>
  );
}

function Payments({ overview, day }: Part) {
  if (!overview.hasStripeCustomer) return null;
  const sub = overview.subscription;
  const next =
    sub && !sub.cancelAtPeriodEnd && sub.status !== "canceled"
      ? ` · next charge ${proPrice} on ${day(sub.currentPeriodEnd)}`
      : "";
  return (
    <section
      aria-labelledby="payments"
      className="flex flex-col gap-4 rounded-xl border bg-card p-6 sm:flex-row sm:items-center sm:justify-between sm:p-8"
    >
      <div>
        <h2 id="payments" className="text-title">
          Payment and invoices
        </h2>
        <p className="mt-1 text-body text-muted-foreground">
          Your card, invoices and receipts are in the billing portal{next}.
        </p>
      </div>
      <ManageBillingButton label="Manage billing" variant="outline" />
    </section>
  );
}

function BillingSkeleton() {
  return (
    <div aria-busy="true" aria-label="Loading billing" className="flex flex-col gap-6">
      <div className="h-64 animate-pulse rounded-xl bg-muted" />
      <div className="grid gap-6 lg:grid-cols-2">
        <div className="h-96 animate-pulse rounded-xl bg-muted" />
        <div className="h-96 animate-pulse rounded-xl bg-muted" />
      </div>
    </div>
  );
}
