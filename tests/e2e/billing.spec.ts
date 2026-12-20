import { expect, type Page, test } from "@playwright/test";
import { eq } from "drizzle-orm";

import * as schema from "@/server/db/schema";

import { bookingValues } from "../support/db";
import { collectConsoleErrors, expectNoAxeViolations } from "../support/e2e";
import { liveBusinesses } from "../support/e2e-business";

// Needs the local Supabase stack (Auth, Mailpit) and DATABASE_URL (.env.local).
// The page's states come from the database (as the webhook leaves them); the
// Checkout and Portal actions are covered in tests/integration/billing-limits.test.ts.

const businesses = liveBusinesses();
const { db } = businesses;
test.afterAll(() => businesses.cleanup());

const DAY = 86_400_000;

async function subscribe(
  businessId: string,
  overrides: Partial<typeof schema.subscriptions.$inferInsert> = {},
) {
  await db
    .update(schema.businesses)
    .set({ plan: "pro", stripeCustomerId: `cus_e2e_${businessId.slice(0, 8)}` })
    .where(eq(schema.businesses.id, businessId));
  await db.insert(schema.subscriptions).values({
    businessId,
    stripeSubscriptionId: `sub_e2e_${businessId.slice(0, 8)}`,
    stripePriceId: "price_pro_test",
    status: "active",
    currentPeriodEnd: new Date(Date.now() + 12 * DAY),
    lastEventAt: new Date(),
    ...overrides,
  });
}

const openBilling = async (page: Page) => {
  await page.goto("/app/settings/billing");
  await expect(page.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
};

test("Free: usage against the limits and an upgrade button", async ({ page }) => {
  test.setTimeout(120_000);
  const errors = collectConsoleErrors(page);
  await businesses.signInWithBusiness(page, "owner", "billing-free");
  await openBilling(page);

  const usage = page.getByRole("region", { name: "Usage this month" });
  await expect(usage.getByRole("meter", { name: "Staff used" })).toHaveAttribute(
    "aria-valuenow",
    "1",
  );
  await expect(usage.getByRole("meter", { name: "Bookings used" })).toHaveAttribute(
    "aria-valuemax",
    "50",
  );
  await expect(usage.getByText("Part of Pro.")).toBeVisible();
  const free = page.getByRole("region", { name: "Free plan" });
  await expect(free.getByText("Current plan")).toBeVisible();
  const pro = page.getByRole("region", { name: "Pro plan" });
  await expect(pro.getByRole("button", { name: "Upgrade to Pro" })).toBeEnabled();
  // No Stripe customer yet: nothing to manage.
  await expect(page.getByRole("button", { name: "Manage billing" })).toHaveCount(0);
  await expectNoAxeViolations(page);

  // The Staff page says why a second person needs Pro.
  await page.goto("/app/staff");
  await expect(page.getByRole("link", { name: "upgrade to Pro" })).toHaveAttribute(
    "href",
    "/app/settings/billing",
  );
  expect(errors).toEqual([]);
});

test("Free at 50 bookings this month: online booking is paused", async ({ page }) => {
  test.setTimeout(120_000);
  const { fixture } = await businesses.signInWithBusiness(page, "owner", "billing-full");
  const start = new Date("2031-03-01T01:00:00Z").getTime();
  await db
    .insert(schema.bookings)
    .values(
      Array.from({ length: 50 }, (_, i) => bookingValues(fixture, new Date(start + i * DAY))),
    );
  await openBilling(page);
  await expect(page.getByText(/Online booking is paused until/)).toBeVisible();
  await expectNoAxeViolations(page);

  // Customers hear it on the booking page before they start, not only at Confirm.
  await page.goto(`/b/${fixture.business.slug}`);
  await expect(
    page.getByRole("status").filter({ hasText: "Online booking is paused this month" }),
  ).toContainText(`please contact ${fixture.business.name}`);
  await expect(page.getByText("Powered by")).toBeVisible();
  await expectNoAxeViolations(page);
});

test("Pro: current plan, renewal, and Manage billing", async ({ page }) => {
  test.setTimeout(120_000);
  const errors = collectConsoleErrors(page);
  const { fixture } = await businesses.signInWithBusiness(page, "owner", "billing-pro");
  await subscribe(fixture.business.id);
  await openBilling(page);

  const pro = page.getByRole("region", { name: "Pro plan" });
  await expect(pro.getByText("Current plan")).toBeVisible();
  await expect(pro.getByText(/^Renews .+ for \$19\./)).toBeVisible();
  await expect(page.getByText("Pro has no limits", { exact: false })).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Free plan" }).getByRole("button", { name: "Switch to Free" }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Manage billing" }).first()).toBeVisible();
  await expect(page.getByRole("region", { name: "Payment and invoices" })).toContainText(
    "next charge $19",
  );
  await expect(page.getByRole("alert").filter({ hasText: "payment" })).toHaveCount(0);
  await expectNoAxeViolations(page);
  expect(errors).toEqual([]);
});

test("a cancelled subscription keeps Pro until the period ends", async ({ page }) => {
  test.setTimeout(120_000);
  const { fixture } = await businesses.signInWithBusiness(page, "owner", "billing-ending");
  await subscribe(fixture.business.id, { cancelAtPeriodEnd: true });
  await openBilling(page);
  await expect(
    page.getByRole("region", { name: "Pro plan" }).getByText(/^Cancelled: you keep Pro until/),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Switch to Free" })).toHaveCount(0);
});

test("a failed payment shows a banner with Update card", async ({ page }) => {
  test.setTimeout(120_000);
  const { fixture } = await businesses.signInWithBusiness(page, "owner", "billing-failed");
  await subscribe(fixture.business.id, { status: "past_due", paymentFailedAt: new Date() });
  await openBilling(page);
  const banner = page.getByRole("alert").filter({ hasText: "Your last payment didn’t go through" });
  await expect(banner).toBeVisible();
  await expect(banner.getByRole("button", { name: "Update card" })).toBeVisible();
  await expectNoAxeViolations(page);
});

test("staff don't see the plan, usage or payments", async ({ page }) => {
  test.setTimeout(120_000);
  const { fixture } = await businesses.signInWithBusiness(page, "staff", "billing-staff");
  await subscribe(fixture.business.id);
  await openBilling(page);
  await expect(
    page.getByRole("heading", { name: "Billing is managed by the owners" }),
  ).toBeVisible();
  await expect(page.getByRole("region", { name: "Pro plan" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Manage billing|Upgrade/ })).toHaveCount(0);
});

test.describe("dark", () => {
  test.use({ colorScheme: "dark" });

  test("Billing stays readable (axe)", async ({ page }) => {
    test.setTimeout(120_000);
    const { fixture } = await businesses.signInWithBusiness(page, "owner", "billing-dark");
    await subscribe(fixture.business.id, { status: "past_due", paymentFailedAt: new Date() });
    await openBilling(page);
    await expect(page.getByRole("region", { name: "Pro plan" })).toBeVisible();
    await expectNoAxeViolations(page);
  });
});
