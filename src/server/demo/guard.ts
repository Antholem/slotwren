import "server-only";

import { err } from "@/lib/result";
import type { RlsClaims } from "@/server/db/client";
import { isDemoBusiness } from "@/server/db/queries/demo";

import { DEMO_OWNER } from "./seed/lumen-studio";

/*
 * Demo guardrails. Every visitor to "Try the live demo" shares one owner
 * account and one business (Lumen Studio), so the actions that would break it
 * for the next visitor, reach real people, or leave the demo are refused here,
 * on the server, whatever the browser sends:
 * - billing (src/server/billing/checkout.ts), inviting staff by email,
 * - the booking link (slug), contact email and logo,
 * - deleting services and FAQs, switching staff or the AI receptionist off,
 * - renaming the shared account, accepting invites, creating other businesses.
 * Everything else works and is undone by the nightly reset (./reset.ts).
 */

export const DEMO_MESSAGES = {
  invite: "The demo doesn't send invites. Create your own business to invite your team by email.",
  slug: "The demo's booking link can't be changed. Create your own business to choose yours.",
  contactEmail: "The demo's contact email can't be changed.",
  logo: "The demo's logo can't be changed. Create your own business to upload yours.",
  removeService: "Services can't be deleted in the demo. Edit them instead.",
  deactivateStaff: "Staff can't be switched off in the demo.",
  aiOff: "The AI receptionist stays on in the demo so every visitor can try it.",
  removeFaq: "FAQs can't be deleted in the demo. Edit them instead.",
  profile: "The demo account's name can't be changed.",
  invitation: "You're in the demo. Sign out of it, then open the invite again.",
  billing: "The demo business is already on Pro, and its billing can't be changed.",
} as const;

export type DemoRefusal = keyof typeof DEMO_MESSAGES;

/** A Result error for a refused demo action; the message is safe to show. */
export const demoRefused = (what: DemoRefusal) => err("demo", DEMO_MESSAGES[what]);

/** The acting business is the shared demo (read from the database). */
export function inDemo(actor: { claims: RlsClaims; businessId: string }): Promise<boolean> {
  return isDemoBusiness(actor.claims, actor.businessId);
}

/** The signed-in user is the shared demo owner (every demo visitor is). */
export function isDemoAccount(claims: { email?: string | null }): boolean {
  return claims.email?.toLowerCase() === DEMO_OWNER.email;
}
