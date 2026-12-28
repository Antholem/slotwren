# Demo mode and background jobs in production

"Try the live demo" (the sign-in page, later the landing page) signs a visitor straight into
**Lumen Studio**, a shared demo business, as its owner. Inngest resets the demo every night,
and also runs the reminder, cancellation-email and transcript-retention jobs.

## How it works

| Piece                        | Where                                                            |
| ---------------------------- | ---------------------------------------------------------------- |
| Sign-in (no email)           | `server/demo/sign-in.ts`, `startDemo` in `app/(auth)/actions.ts` |
| Guardrails                   | `server/demo/guard.ts` (+ a Storage policy for logos)            |
| Banner                       | `components/dashboard/demo-banner.tsx` in `app/app/layout.tsx`   |
| Reset (seed relative to now) | `server/demo/reset.ts` → `server/demo/seed/seed-lumen.ts`        |
| Nightly cron                 | `demoReset` in `server/jobs/functions.ts` (03:00 Asia/Manila)    |

- **Sign-in.** The server asks Supabase Auth's admin API (secret key) for a one-time
  magic-link token for `demo-owner@lumen-studio.example.com`. No email is sent. It then
  verifies the token with the visitor's cookie-bound client, which sets their session. The
  key and the token never reach the browser, and there is no password. The limit is 10 sign-ins
  an hour per IP (`demo:ip`). If the demo business doesn't exist yet (a new database), the
  first click creates it.
- **Guardrails (server-side).**
  - Refused: billing, inviting staff by email, changing the booking link, contact email or
    logo, deleting services or FAQs, switching staff or the AI receptionist off, renaming the
    shared account, accepting invites, creating other businesses (`/onboarding` redirects).
  - Emails from the demo business are logged, not sent. The exception: a visitor who books
    on the public page, widget or chat gets their confirmation, if Resend is configured.
  - The AI receptionist is on, with its own daily cap of model calls
    (`AI_DEMO_DAILY_CALL_CAP`, default 60), inside the usual shared cap.
- **Reset.** One transaction deletes Lumen Studio, along with everything visitors added, then
  seeds it again relative to now:
  - about 120 bookings over the last 4 weeks and 30 over the next 2,
  - the 5 sample AI conversations,
  - plan Pro, AI on.

  Running it twice at the same `now` gives the same data
  (`tests/integration/demo.test.ts`). Resets take turns behind an advisory lock.

## Environment variables (Vercel → Production)

| Name                     | Value                                                                |
| ------------------------ | -------------------------------------------------------------------- |
| `INNGEST_EVENT_KEY`      | Inngest Cloud → your environment (Production) → Manage → Event Keys  |
| `INNGEST_SIGNING_KEY`    | Inngest Cloud → Production → Manage → Signing Key (`signkey-prod-…`) |
| `INNGEST_DEV`            | **Unset** (env.ts refuses `1` on Production)                         |
| `SUPABASE_SECRET_KEY`    | Already set: the demo sign-in and reset use it (server only)         |
| `DEMO_ADMIN_EMAILS`      | Optional: your sign-in email, for "Reset demo now"                   |
| `AI_DEMO_DAILY_CALL_CAP` | Optional: default 60                                                 |

The Inngest keys are `(launch)` keys: required once `REQUIRE_FEATURE_KEYS=true`.

## Setting up Inngest Cloud

You can do this either way:

- **A. Vercel integration (recommended).** Vercel → Integrations → Inngest → Add, then pick
  this project. It sets `INNGEST_EVENT_KEY` and `INNGEST_SIGNING_KEY` for Production (and
  Preview) and re-syncs the app on every deploy.
- **B. By hand.**
  1. In [app.inngest.com](https://app.inngest.com), create an account and pick the
     **Production** environment.
  2. Copy the Event Key and the Signing Key into Vercel (Production), as in the table
     above.
  3. Redeploy, so the functions read the keys.
  4. Inngest → Apps → **Sync new app** → `https://<your-domain>/api/inngest`. Use the
     production domain, not a deployment URL. Re-sync after a deploy that adds or changes
     functions, or turn on automatic syncing from Vercel.

Then check:

- Inngest → Apps → slotwren lists **4 functions**: Booking reminder, Cancellation emails,
  AI transcript retention, Demo nightly reset.
- Functions → **Demo nightly reset** → **Invoke** runs it once now. This is the first run, and
  it creates Lumen Studio on production. The run's output shows `businessId`, `bookings`
  and `at`.
- If Vercel Deployment Protection is on for Production, Inngest can't reach `/api/inngest`.
  Leave Production unprotected, or add Inngest's bypass header.

### "Unauthorized" when syncing

- **Opening `/api/inngest` in a browser answers `{"message":"Unauthorized"}`.** That's
  expected. In cloud mode the SDK answers only requests signed with the signing key, so
  this proves the route is up and the proxy isn't in the way (nothing gates `/api`).
- **"Sync manually" fails with "Unauthorized response from URL"** (Vercel logs:
  `Signature validation failed` / `Invalid signature`). Inngest signed the sync with a
  key the deployment doesn't hold, so you're syncing in a different Inngest organization
  or environment from the one whose key is in Vercel. Option A (the Vercel Marketplace
  integration) creates its **own** Inngest organization. Open it from Vercel → Integrations
  → Inngest → **Open in Inngest**, not by signing in at app.inngest.com directly. It
  syncs on every deploy, so the app is usually listed there already.
- **Rotating the signing key:** set the old key as `INNGEST_SIGNING_KEY_FALLBACK` and the
  new one as `INNGEST_SIGNING_KEY`, redeploy, finish the rotation in Inngest, then remove
  the fallback.

## Creating the demo on production without waiting

Any one of these works:

- Invoke **Demo nightly reset** in Inngest (above).
- Set `DEMO_ADMIN_EMAILS=<your email>`, redeploy, then use Settings → Business → **Reset demo
  now** (shown only to owners whose email is listed there).
- Click **Try the live demo**: when the demo is missing, the first click creates it.

Locally: `pnpm db:seed` (the same seed), or `INNGEST_DEV=1` + `pnpm jobs:dev` and invoke the
function from the dev server UI at <http://localhost:8288>.
