"use server";

import type { Route } from "next";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";

import { env } from "@/env";
import { err, ok, type Result } from "@/lib/result";
import { setCurrentBusiness } from "@/server/auth/dashboard";
import { rememberNextPath } from "@/server/auth/next-cookie";
import { hashToken } from "@/server/booking/tokens";
import { getInviteRecipient, maskEmail } from "@/server/db/queries/public/invites";
import { demoSignInToken } from "@/server/demo/sign-in";
import { clientIp } from "@/server/rate-limit";
import { createSupabaseServerClient } from "@/server/supabase/server";

const callbackUrl = () => new URL("/auth/callback", env.NEXT_PUBLIC_APP_URL).toString();

const magicLinkSchema = z.object({
  email: z.email("Enter a valid email address, like you@example.com.").trim().toLowerCase(),
  next: z.string().optional(),
});

/** "Email me a sign-in link" from an invite: the address comes from the invite. */
const inviteTokenSchema = z.string().min(20).max(200);

const INVITE_GONE =
  "This invite isn't valid any more. Ask the person who invited you to send it again.";

export type MagicLinkState = Result<{ email: string }, MagicLinkError> | null;
type MagicLinkError = "invalid_input" | "rate_limited" | "send_failed";

export async function sendMagicLink(
  _previous: MagicLinkState,
  formData: FormData,
): Promise<MagicLinkState> {
  // Invited: send the link to the address the invite went to. The browser
  // only ever sees it masked, so a forwarded link doesn't reveal it.
  const inviteToken = formData.get("invite");
  let shownEmail: string | null = null;
  let inviteEmail: string | null = null;
  if (inviteToken !== null) {
    const token = inviteTokenSchema.safeParse(inviteToken);
    inviteEmail = token.success
      ? await getInviteRecipient({ tokenHash: hashToken(token.data), now: new Date() })
      : null;
    if (!inviteEmail) return err("invalid_input", INVITE_GONE);
    shownEmail = maskEmail(inviteEmail);
  }

  const parsed = magicLinkSchema.safeParse({
    email: inviteEmail ?? formData.get("email"),
    next: formData.get("next") ?? undefined,
  });
  if (!parsed.success) {
    const fieldErrors = z.flattenError(parsed.error).fieldErrors;
    return err("invalid_input", fieldErrors.email?.[0] ?? "Check your email address.", fieldErrors);
  }

  const { email, next } = parsed.data;
  const supabase = await createSupabaseServerClient();
  const { error } = await supabase.auth.signInWithOtp({
    email,
    options: { emailRedirectTo: callbackUrl(), shouldCreateUser: true },
  });

  if (error) {
    if (error.status === 429) {
      return err("rate_limited", "Too many sign-in emails. Wait a minute, then try again.");
    }
    console.error("signInWithOtp failed", { status: error.status, code: error.code });
    return err("send_failed", "We couldn't send your sign-in link. Please try again.");
  }

  await rememberNextPath(next);
  return ok({ email: shownEmail ?? email });
}

export async function signInWithGoogle(formData: FormData) {
  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase.auth.signInWithOAuth({
    provider: "google",
    options: { redirectTo: callbackUrl() },
  });

  if (error || !data.url) {
    console.error("signInWithOAuth failed", { status: error?.status, code: error?.code });
    redirect("/sign-in?error=google");
  }

  const next = formData.get("next");
  await rememberNextPath(typeof next === "string" ? next : undefined);
  // Google's consent screen: an external URL, so typed routes can't check it.
  redirect(data.url as Route);
}

/**
 * "Try the live demo": signs this browser in as the shared demo owner of
 * Lumen Studio, no email involved (src/server/demo/sign-in.ts), and opens the
 * dashboard. Rate-limited per IP. Errors come back as a sign-in notice.
 */
export async function startDemo() {
  const link = await demoSignInToken(clientIp(await headers()));
  if (!link.ok) {
    redirect(
      link.error.code === "rate_limited" ? "/sign-in?error=demo_limited" : "/sign-in?error=demo",
    );
  }
  const supabase = await createSupabaseServerClient();
  const { error } = await supabase.auth.verifyOtp({
    token_hash: link.data.tokenHash,
    type: "magiclink",
  });
  if (error) {
    console.error("[demo] verifyOtp failed", { status: error.status, code: error.code });
    redirect("/sign-in?error=demo");
  }
  await setCurrentBusiness(link.data.businessId);
  redirect("/app");
}
