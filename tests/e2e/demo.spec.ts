import { expect, type Page, test } from "@playwright/test";

import { asNewVisitor } from "../support/booking-flow";
import { collectConsoleErrors, expectNoAxeViolations } from "../support/e2e";

// Needs the local Supabase stack. The first click on a new database creates
// Lumen Studio (the demo), so this runs with or without `pnpm db:seed`.
// Read-only towards the shared demo: refused changes only, nothing saved.

async function startDemo(page: Page) {
  await asNewVisitor(page); // "Try the live demo" is rate-limited per IP
  await page.goto("/sign-in");
  await page.getByRole("button", { name: "Try the live demo" }).click();
  await page.waitForURL(/\/app$/, { timeout: 60_000 });
}

test("Try the live demo signs straight in to Lumen Studio, with the demo banner", async ({
  page,
}) => {
  test.setTimeout(150_000);
  const errors = collectConsoleErrors(page);

  await asNewVisitor(page);
  await page.goto("/sign-in");
  const demo = page.getByRole("region", { name: "Just looking?" });
  await expect(demo.getByRole("button", { name: "Try the live demo" })).toBeVisible();
  await expectNoAxeViolations(page);

  await startDemo(page);
  const banner = page.getByRole("region", { name: "Demo" });
  await expect(banner).toContainText("You’re exploring a demo");
  await expect(banner).toContainText("data resets nightly");
  await expect(page.getByText("Lumen Studio").filter({ visible: true }).first()).toBeVisible();
  await expectNoAxeViolations(page);

  // On every dashboard page, light and dark.
  await page.goto("/app/bookings");
  await expect(banner).toBeVisible();
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/app/ai");
  await expect(banner).toBeVisible();
  await expectNoAxeViolations(page);
  await page.emulateMedia({ colorScheme: "light" });

  // The demo account can't start businesses of its own.
  await page.goto("/onboarding");
  await page.waitForURL(/\/app$/);

  expect(errors).toEqual([]);
});

test("the demo's booking link can't be changed, and other settings explain why", async ({
  page,
}) => {
  test.setTimeout(150_000);
  await startDemo(page);
  await page.goto("/app/settings");
  await expect(
    page.getByText(/booking link, contact email and logo stay as they are/),
  ).toBeVisible();

  const link = page.getByLabel("Booking link");
  await link.fill(`visitor-${Date.now().toString(36)}`);
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "booking link" })).toContainText(
    "The demo's booking link can't be changed",
  );
  await expectNoAxeViolations(page);
});

test("billing is closed in the demo", async ({ page }) => {
  test.setTimeout(150_000);
  await startDemo(page);
  await page.goto("/app/settings/billing");
  await expect(page.getByText(/This is the demo business: Pro is included/)).toBeVisible();
});

test("Create your own business signs the demo out", async ({ page }) => {
  test.setTimeout(150_000);
  await startDemo(page);
  await page
    .getByRole("region", { name: "Demo" })
    .getByRole("button", { name: "Create your own business" })
    .click();
  await page.waitForURL(/\/sign-in/);
  await expect(page.getByRole("heading", { name: "Sign in to Slotwren" })).toBeVisible();

  // Signed out: the dashboard asks to sign in again.
  await page.goto("/app");
  await page.waitForURL(/\/sign-in\?next=/);
});
