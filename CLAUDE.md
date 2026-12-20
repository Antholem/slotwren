@AGENTS.md

# Slotwren

Multi-tenant booking SaaS for small service businesses (salons, clinics, tutors, consultants): branded booking page, embeddable widget, reminders, owner dashboard and an AI receptionist that books through tool calls, always after the customer confirms. Portfolio-grade: it must look and behave like a product a client would pay for.

- Product brief and roadmap: `docs/brief.md`
- Mockups, one folder per page: `docs/design/`. Match them.
- Approved data model and RLS strategy: `docs/proposal-foundation.md`
- Decision records: `docs/adr/`
- Auth setup (Google sign-in, local email viewer): `docs/auth-setup.md`
- Billing setup (Stripe product, webhooks locally and in production): `docs/billing-setup.md`

## Stack

Don't substitute any of these without asking.

| Layer        | Choice                                                                                                     |
| ------------ | ---------------------------------------------------------------------------------------------------------- |
| Framework    | Next.js 16 App Router (`cacheComponents` on), React 19, TypeScript strict, pnpm 12                         |
| UI           | Tailwind CSS v4, shadcn/ui (Radix base, Nova preset), lucide-react                                         |
| Data         | Supabase Postgres, Auth (magic link + Google), Realtime, Storage                                           |
| ORM          | Drizzle ORM + drizzle-kit; custom SQL migrations for RLS and constraints                                   |
| Forms        | Zod 4 + React Hook Form                                                                                    |
| Dates        | date-fns + @date-fns/tz. Store `timestamptz` (UTC); each business has an IANA timezone                     |
| Jobs / email | Inngest; Resend + React Email                                                                              |
| Billing      | Stripe Billing (test mode)                                                                                 |
| AI           | Vercel AI SDK; `AI_PROVIDER` (gemini \| anthropic) + `AI_MODEL` pick the model. Claude: `claude-haiku-5-5` |
| Ops          | Upstash rate limiting, Sentry                                                                              |
| Tests / CI   | Vitest, Playwright + axe, GitHub Actions, Vercel                                                           |

## Commands

```bash
pnpm dev                 # Next dev server (needs .env.local; see .env.example)
pnpm db:start            # local Supabase (Docker), minus logflare/vector/edge-runtime/imgproxy/supavisor
pnpm db:reset            # recreate local DB from supabase/migrations
pnpm db:seed             # Lumen Studio demo data (idempotent: replaces the demo business)
pnpm stripe:setup        # Slotwren Pro product + $19/month price in Stripe test mode; prints the price id
pnpm jobs:dev            # Inngest dev server on :8288 (needs INNGEST_DEV=1 and pnpm dev on :3000)
pnpm embed:build         # website widget → public/embed.js + embed/v/<hash>.js; fails at 10 kB gzipped

pnpm check               # lint + typecheck + format:check + unit/component tests
pnpm lint | typecheck | format | test
pnpm test:integration    # against local Supabase (pnpm db:start first)
pnpm test:e2e            # Playwright, desktop + mobile, with axe
pnpm ai:eval             # the 19 scripted AI conversations against the REAL model (manual only)

pnpm db:generate --name <what>    # migration from schema.ts changes
pnpm db:migration --name <what>   # empty custom SQL migration (RLS, constraints, triggers)
pnpm db:migrate                   # apply pending migrations locally
```

Fresh `.env.local` from the running stack:

```bash
pnpm exec supabase status -o env --override-name api.url=NEXT_PUBLIC_SUPABASE_URL \
  --override-name auth.publishable_key=NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY \
  --override-name auth.secret_key=SUPABASE_SECRET_KEY --override-name db.url=DATABASE_URL
```

## Folder map

```text
src/
  proxy.ts               auth session refresh; protects /app, /onboarding (Next 16: not middleware.ts)
  env.ts                 Zod-validated env. Import `env` / `clientEnv`, never process.env
  app/
    (marketing)/         landing
    (auth)/              sign-in, auth/callback, onboarding
    app/                 owner dashboard (protected): today, calendar, bookings, customers,
                         services, staff, ai, insights, settings/*, live (booking link + QR).
                         layout.tsx is the shell; server actions per page call src/server/catalog
    b/[slug]/            public booking flow (URL state: lib/booking-page.ts), booked/[id] + .ics, opengraph-image
    m/[token]/           manage booking (reschedule / cancel)
    api/slots/[slug]/    open and taken times for the booking page (customer timezone)
    api/chat/[slug]/     AI receptionist: POST streams, GET = history; confirm/ (only AI write path), handoff/
    api/embed/[slug]/    the widget's public config (CORS *, 403 outside "Allowed websites")
    api/webhooks/stripe/ billing webhooks
    api/inngest/         background jobs
  components/
    ui/                  shadcn primitives (generated; edit sparingly)
    booking/ dashboard/ chat/ settings/ marketing/ shared/
  emails/                React Email templates
  hooks/                 client hooks (Realtime, media queries, customer timezone)
  lib/                   client-safe pure helpers: result.ts, money, dates, hours, time-off, theme,
                         zone-clock, brand-theme (brand colour as AA tokens), calendar (.ics), utils
  server/                server-only (`import "server-only"`)
    db/schema.ts         Drizzle schema
    db/client.ts         withRls() (and the raw adminDb, used only by db/admin.ts)
    db/admin.ts          adminQuery() / tenantLookup(): the only doors to adminDb
    db/queries/          dashboard data access via withRls, one file per aggregate
    db/queries/public/   adminQuery-based reads for booking page, embed, manage, AI
    db/queries/system/   adminQuery-based access for webhooks and jobs
    booking/slots.ts     PURE slot engine
    booking/service.ts   the ONE booking write path
    booking/public-slots.ts  availability for the booking page (same engine and data)
    ai/                  model.ts, prompt.ts, tools.ts, receptionist.ts (tool logic), confirm.ts
    catalog/             services etc.: auth + validation + Result, behind server actions
    email/send.ts        sendEmail(): Resend, or logs the email when RESEND_API_KEY is unset
    auth/ billing/ jobs/ supabase/ rate-limit.ts
                         auth/dashboard.ts: getDashboardContext() (user, business, role)
embed/embed.ts           widget source (plain TS, no deps); scripts/build-embed.ts → public/ (gitignored)
scripts/seed.ts          Lumen Studio seed
supabase/                config.toml, migrations/ (drizzle output + custom SQL)
tests/                   unit/, components/, integration/, e2e/, support/
```

## Architecture rules

These are hard rules. If a task seems to need breaking one, stop and ask.

1. **Multi-tenant.** Every tenant table has `business_id`. Isolation is enforced twice:
   Postgres RLS **and** an explicit `business_id` filter in every query in
   `src/server/db/queries`. Never query tenant data from client components (ESLint
   blocks `@/server` imports from `components/`, `hooks/` and `lib/`). A new table
   needs RLS enabled and policies in a custom migration:
   `tests/integration/rls-coverage.test.ts` fails otherwise, and `rls.test.ts` picks up
   any table with `business_id` and fails until `fillTenant()` creates a row in it.
2. **Two ways into the database** (`src/server/db/client.ts`):
   - `withRls(claims, fn)`: anything done as a signed-in user (dashboard). Runs as the
     `authenticated` role with the user's JWT claims, so RLS applies.
   - `adminDb`: bypasses RLS. Only for paths with no signed-in user: public booking
     page, manage links, AI chat, webhooks, jobs, seed. **Every adminDb query function
     takes `businessId` as a required parameter**. The only exceptions are the lookups
     that resolve a tenant (by slug, manage-token hash, Stripe customer ID).
     Enforced: never import `adminDb` directly. Define queries with `adminQuery` (requires
     `businessId` by type) or `tenantLookup` from `src/server/db/admin.ts`, and only in
     `src/server/db/queries/public/` or `queries/system/`. ESLint blocks everything else.
   - Who may do what under RLS (owner vs staff) is in `docs/adr/0002-rls-strategy.md`.
   - **Public queries select explicit public columns** and return `Public…` types. Never
     customer emails or phones, private notes, token hashes, Stripe IDs or internal
     settings. `tests/integration/public-data.test.ts` enforces this; add it with the
     first public query.
3. **One booking write path.** All booking creates, reschedules, cancels and status
   changes go through `src/server/booking/service.ts`. The public page, embed, dashboard
   and AI tools all call it.
4. **Double booking is impossible in the database.** The `no_double_booking` exclusion
   constraint covers `(staff_id, tstzrange(buffered_start, buffered_end, '[)'))` for
   pending/confirmed bookings. Don't pre-check and trust it; map SQLSTATE `23P01` to
   "That time was just taken".
5. **The slot engine is pure.** `src/server/booking/slots.ts` has no DB access, no
   `Date.now()` (take `now` as input), no env. It is computed in the business timezone,
   DST-safe, and unit-tested exhaustively.
6. **Server actions** validate input with Zod and return `Result<T>` from
   `src/lib/result.ts`: `{ ok: true, data } | { ok: false, error: { code, message } }`.
   Expected failures are values, not throws. `message` must be safe to show users.
7. **The AI never writes.** AI tools read or _propose_. A booking is created or changed
   only when the customer taps Confirm in the UI, which calls `booking/service.ts`.
8. **Accessibility: WCAG 2.2 AA.** Every interactive element is keyboard-reachable with
   visible focus, inputs have labels, text contrast is 4.5:1, and touch targets are at
   least 44 px on the booking flow.

## Conventions

- **Theme.** `src/app/globals.css` is a copy of `docs/design/globals.css` (the source of
  truth) plus one `shadcn/tailwind.css` import. Use the tokens (`bg-primary`,
  `text-success-text`, `bg-staff-violet-soft`, `text-mono`, `text-heading`…); don't invent
  colours or use raw palette classes like `bg-teal-600`. Times, prices and booking codes
  use `font-mono tabular-nums`.
- **Staff colours** cycle teal → violet → pink (`staffColorFor(index)`). Always show the
  staff name next to the colour.
- **Time.** Persist instants as UTC `timestamptz`. Convert at the edges with
  `@date-fns/tz` (`TZDate`). Working hours are local wall-clock `time` in the business
  timezone. Show customers their own timezone and note the business's. Print business
  dates with `formatInZone()` (`src/lib/dates.ts`), never `Intl`/`toLocale…String` without
  a timezone: the server and the browser would disagree (and hydration mismatch).
- **Money input.** `parsePriceToCents(text, currency)` reads "35,50" and "1.234,56";
  ambiguous "1,234" follows the currency and is refused rather than guessed.
- **Theme.** Light, dark or system, applied before first paint by `THEME_SCRIPT`
  (`src/lib/theme.ts`); the account menu switches it. Check new pages in dark (e2e
  `dark-mode.spec.ts` runs axe over them).
- **Hours and time off.** Weekly hours: `src/lib/hours.ts` (`weekSchemaFor` on the slot
  grid) edited with `components/shared/week-editor.tsx` (onboarding and the staff sheet).
  Time off: `src/lib/time-off.ts` converts business-local dates to instants; all-day runs
  midnight to midnight, so DST days are 23 or 25 h. The business's opening hours live in
  `businesses.settings.openingHours` (written by onboarding): display and a soft warning
  only; bookable times come from each staff member's `availability_rules`.
- **Changing timezone or slot grid** (Settings → Business, `server/catalog/settings.ts`):
  hours keep their clock times, upcoming time off moves to the same local dates and times,
  bookings never move. A coarser grid refuses off-grid staff hours unless the owner asks to
  round them inward (`roundRangeInward`).
- **Money.** Integer cents plus the business's `currency`. `0` displays as "Free".
- **Tokens** (manage links, invites): random, returned once, stored SHA-256 hashed. Manage
  links live in `manage_tokens`: several per booking, issued only through
  `private.mint_manage_token()` (`store.mintManageToken`), expiring when the appointment
  ends, all revoked on cancel; a customer's own reschedule revokes the rest. The
  confirmation page gets its token once from `bookAction` and keeps it in `sessionStorage`.
- **Email** goes out from `booking/notify.ts` after a change commits, never inside the
  transaction, and never fails the booking. Templates in `src/emails` share `components/`.
- **AI receptionist** (`/api/chat/[slug]`). The model comes from `getChatModel()`
  (`server/ai/model.ts`; no key → 503, never a crash). The system prompt is built by the pure
  `systemPromptParts()` from `getAiContext()`: a `stable` part (rules plus one business's
  public data, all inside one escaped `<business_data>` JSON block; cached on Claude) and a
  `live` part (clock, calendar, booking status). FAQs are cut at 8,000 characters and service
  descriptions at 300 (`PROMPT_LIMITS`). The client sends only `{ conversationId?, text,
timezone? }`, as JSON from the same origin (`server/same-site.ts`, on every chat POST);
  history (tool calls included, in `ai_messages.parts`) is replayed from the database, never
  taken from the request. A reply cut short is saved as far as it got (`interrupted`), and
  every call's usage is saved (a `system` row when the reply was empty). Runs only when
  `ai_enabled` **and** plan is Pro.
  Never log prompts, messages or keys. Tests use `MockLanguageModelV4` (`ai/test`); CI has
  no AI keys. Try it live with `pnpm ai:ask "<question>"`.
- **AI tools** (`server/ai/tools.ts`, ADR 0005). Read: `listServices`, `checkAvailability`,
  `lookUpBooking` (code **and** email). Propose: `proposeBooking`, `proposeReschedule`,
  `proposeCancel` only insert an `ai_proposals` row (server-only, 10-minute expiry) for the
  Confirm card. The scope (business, conversation, now, timezone) is bound by the route;
  tool schemas never take a business, price or status. Only `POST /api/chat/[slug]/confirm`
  writes: it claims the proposal once and calls `booking/service.ts` (source `ai`; changes use
  the `chat` access kind, held to the cancellation window). What was confirmed reaches the
  model through the prompt's "Booking status" section, built from `ai_proposals`.
- **Chat UI** (`components/chat/`). `chat-launcher.tsx` is the only chat code in the booking
  page bundle; the panel loads with `next/dynamic` on first tap. Desktop: non-modal side
  panel; phones: modal bottom sheet (Radix Dialog). The browser keeps only the conversation
  id (`sessionStorage`); `GET /api/chat/[slug]?conversationId=` rebuilds the chat after a
  refresh (`server/ai/history.ts`). Replies are announced once finished (one polite live
  region). Confirm cards collect the name and email the chat didn't get. Hand-off:
  `offerHandoff` shows a form; `POST /api/chat/[slug]/handoff` saves an open question on the
  customer's profile (shown as "email not verified" everywhere, Today included) and emails the
  owners after the response (`server/ai/handoff-notify.ts`, Reply-To the customer, 5 an hour per
  business). The address is unverified: a hand-off never links the chat to an existing customer.
  Playwright runs with `AI_PROVIDER=mock` (`server/ai/mock-model.ts`).
- **AI guardrails** (`server/ai/guardrails.ts`, `lib/ai-guardrails.ts`), all before any model
  call: the business's monthly token budget (`businesses.ai_monthly_token_budget`, default
  500,000; month = the 1st to the 1st in the business timezone; owners emailed once at 80%; at
  100% the chat answers 503 `ai_resting` and the hand-off form still works), with each call's
  estimated tokens **reserved** first in the shared store (`reserveTokens`, released once the
  usage is saved) so parallel messages can't overshoot it; the shared daily cap
  `AI_DAILY_MODEL_CALL_CAP` (default 450 **model calls** a day, taken before each step) and one
  business's share of it, `AI_BUSINESS_CALL_SHARE` (default 0.25); capped mid-turn the reply
  ends with `CAPPED_MESSAGE`, otherwise 503 `ai_unavailable`. The `ai:*` limits and the
  reservations **fail closed**, and on Vercel Production the chat stays off without Upstash
  (`aiStoreReady`). Per IP: 20 messages a minute, 40 a day, 15 new chats a day; per
  conversation: 20 messages and `CONVERSATION_TOKEN_LIMIT` (80,000) tokens (422
  `conversation_limit`). A provider 429 / quota / overload error shows `UNAVAILABLE_MESSAGE`,
  logged by name and status only. Per message: last 12 turns, 5 model calls, 400 output
  tokens. Integration tests always use the in-memory limiter, even when `.env.local` names
  Upstash (`vitest.config.mts`). Replies pass through
  `sanitizeReply()` (plain text, only the business's own links) wherever they're shown.
  Hand-offs: their own bucket per business (`handoff:business`, never the booking limits),
  honeypot `website`, 3/hour per IP, 3/day per email _from one IP_, 3/day and 3 open per chat
  (never counted by email alone, which anyone can type). What
  happened is in `ai_guardrail_events` (server writes, members read; once-per-`period` kinds
  use a unique index).
- **AI dashboard** (`/app/ai`). Transcripts (filters, search, page and the open one `?c=` in
  the URL, `lib/ai-transcripts.ts`), usage, the FAQ editor and the switch. Outcomes are
  classified in SQL from what members may read (Confirm's `data-confirmation` parts in
  `ai_messages`, hand-off questions), never from `ai_proposals` (server-only). Owners edit
  FAQs, switch the receptionist (on needs Pro) and mark questions answered; staff read. With
  it off, the chat routes answer 503 `ai_unavailable` and the open chat says so. Transcripts
  are deleted 90 days after their last message (`server/ai/retention.ts`, daily Inngest job);
  bookings, customers and questions stay.
- **Website widget** (`embed/embed.ts`, `lib/embed.ts`, Settings → Embed). The snippet loads
  `/embed.js` (5-minute cache), which loads the content-hashed, immutable `/embed/v/<hash>.js`.
  Shadow DOM only, no globals but the `__slotwren` queue. It frames `/b/<slug>?embed=1&host=<origin>`;
  `components/booking/embed-bridge.tsx` posts only `slotwren:resize|close|booked` to that origin, and
  the widget accepts them only from the app's origin and its own iframe. Never send customer data.
  While its panel is open the host page is `inert`; one Escape closes it, chat open or not (the
  chat panel is marked `data-chat-panel`); focus rings are white inside near-black, for any site.
  The config (`/api/embed/<slug>`) is `public` cached only without an allowed list, else `private`.
  Framing: `proxy.ts` sets `frame-ancestors` from the business's allowed websites for `?embed=1`
  (empty list: any http(s) site); every other page is `X-Frame-Options: DENY` + `frame-ancestors
'none'` (`next.config.ts`). Bookings made in it have source `widget`; its chats, channel `widget`.
  Playwright frames it from `tests/support/embed-host.mjs` on :3200.
- **Billing** (ADR 0006, `docs/billing-setup.md`). Plans and limits: `lib/plans.ts` (Free: 1
  staff seat, 50 bookings created a month in the business timezone, no AI). The Stripe webhook
  (`server/billing/webhook.ts` → `db/queries/system/billing.ts`) is the **only** writer of
  `businesses.plan`: signature on the raw body, event id stored in the same transaction
  (replays are no-ops), the newest event wins (`subscriptions.last_event_at`, pure rules in
  `server/billing/sync.ts`). Pro = `active | trialing | past_due`. Checkout and the Portal
  (`server/billing/checkout.ts`, owners only) just return Stripe URLs; the Stripe customer is
  created and stored before the first Checkout. Limits block adding, never delete: a seat is
  an active staff member or one with a pending invite (`db/queries/plan-usage.ts`); only
  online bookings (page, widget, AI) pause at 50 (`plan_limit`, advisory lock in
  `bookingStore.onlineBookingAllowed`), the team can still book by hand. Tests use signed
  fixtures and a fake client (`tests/support/stripe.ts`); CI has no Stripe keys.
- **Commits.** Small, conventional (`feat(booking): …`, `fix(db): …`, `test: …`,
  `chore: …`, `docs: …`).

## Gotchas

- Drizzle renders a column inside a raw `sql` fragment in a `select` **unqualified**
  (`"id"`), so in a correlated subquery it binds to the inner table. Reference the outer
  row with `sql.raw("table.column")` (see `outer` in `server/db/queries/ai.ts`).
- Start local Supabase with `pnpm db:start`, not bare `supabase start`. The full stack
  fails its health checks on the dev machine (Docker has ~6 GB RAM), so the script skips
  analytics (logflare, vector), edge functions, image transforms and the pooler. Nothing
  in the app uses them locally. Mailpit, Studio, Auth, Storage and Realtime still run.

- Next.js 16.4 differs from older versions. Read `node_modules/next/dist/docs/` before
  using an API you're unsure of (see AGENTS.md).
- `LayoutProps` / `PageProps` are generated globals: `pnpm typecheck` runs `next typegen`
  first.
- `shadcn` CLI: `components.json` must point at `src/app/globals.css`. It once rewrote
  `docs/design/globals.css`; never let it touch `docs/`. Generated files import `cn` from
  `"cn"`; switch them to `@/lib/utils` (it knows the type scale). Answer "no" when it asks
  to overwrite `button.tsx` (it has our AA hover colour).
- `cn()` doesn't treat variant-prefixed classes as conflicts: to resize a `SheetContent`,
  use `data-[side=right]:sm:max-w-lg`, not `sm:max-w-lg`.
- `text-muted-foreground` on `bg-muted` is 4.39:1, which fails AA. Put muted text on
  `bg-card`/`bg-background` (4.6:1+), or use a bordered badge instead of a muted fill.
- Node 22.19 or later: jsdom 30 (component tests) pulls in undici 8, which needs it. On older
  Node the components project fails to start its worker.
- Public endpoints are rate-limited per IP (`src/server/rate-limit.ts`). Playwright tests
  that book call `asNewVisitor(page)` (a fresh `x-forwarded-for`), or the suite trips the limit.
- Next skips `.env.local` when `NODE_ENV=test`, so `vitest.config.mts` reads it directly.
- Code under `src/server` imports `server-only`; scripts run with tsx can't import it, so
  `scripts/` builds its own Drizzle connection.
- Drizzle connects as `postgres`, which **bypasses RLS**. RLS only applies inside
  `withRls`.
- `pnpm test:e2e` reuses a running `pnpm dev`, which compiles routes and server actions on
  first use and can stall under parallel tests. For a reliable local run (what CI does):
  `pnpm build`, `pnpm start --port 3100`, then `PLAYWRIGHT_BASE_URL=http://localhost:3100
pnpm test:e2e --workers=1` (CI also uses one worker; the dev machine stalls Auth and
  overlays under two). Magic links are followed by path, so any port works.
- Creating a business via `withRls`: generate the id with `crypto.randomUUID()` and insert
  **without** `.returning()`. A trigger makes the creator the owner, but Postgres checks
  RETURNING against the select policy before that trigger runs (error 42501).
- Booking transactions set `lock_timeout` to 2 s (`boundLockWaits`, `booking-store.ts`). Inserts
  racing for one slot can wait on each other in the exclusion index for 20 s and more without
  Postgres reporting a deadlock; 55P03 is retried like 40P01, then answered "just taken".
- Under `withRls`, an UPDATE or DELETE that RLS filters out affects 0 rows without an
  error; check the row count. Blocked INSERTs and missing column grants raise 42501.
- Env keys for unbuilt features (AI, Resend, Stripe, Inngest, Upstash) are optional
  everywhere, including Vercel Production, until `REQUIRE_FEATURE_KEYS=true`. That's set
  on Vercel Production at launch (Phase 5). When you add a feature key to `src/env.ts`,
  use `featureKey()` and mark it `(launch)` in `.env.example`.

## Phase 5 notes

- **Demo mode** (`docs/demo-setup.md`). The seed lives in `src/server/demo/seed/`
  (`seedLumenStudio(tx, { now, ownerId })`, no `server-only`: `scripts/seed.ts` imports it).
  The nightly reset (Inngest cron `demoReset`, 03:00 Asia/Manila), "Reset demo now" (owners in
  `DEMO_ADMIN_EMAILS`) and the first demo sign-in all run it through
  `db/queries/system/demo.ts` (tenant lookup kind `demoBusiness`), behind an advisory lock.
  It deletes and recreates Lumen Studio (bookings over the last 4 weeks and next 2, the five AI
  chats, Pro, AI on), so keep the whole seed in that one function.
- **Demo guardrails are server-side** (`server/demo/guard.ts`): `inDemo(actor)` reads
  `is_demo` from the database; `isDemoAccount(claims)` is the shared demo owner. A new action
  that could break the demo for the next visitor, reach a real person or leave the demo must
  refuse with `demoRefused(...)` (code `demo`) and get a case in `tests/integration/demo.test.ts`.
  Demo emails pass `logOnly` to `sendEmail` (only a visitor's own booking confirmation is
  sent); its AI has its own daily cap (`ai:calls:demo`). The sign-in is server-side (admin
  `generateLink` + `verifyOtp`), 10 an hour per IP.
- **The Stripe webhook must never downgrade a business that has no Stripe subscription.**
  `plan` is a plain column: the demo business (Lumen Studio, `is_demo`) is Pro by seed, with
  no Stripe customer, and its AI receptionist needs Pro. Only a business with a subscription
  row may be set to `free` by a subscription event. Same for the nightly demo reset: it keeps
  `plan = 'pro'`.

## Definition of done

A task is done only when all of these hold:

- [ ] `pnpm check` passes (lint, types, formatting, unit/component tests)
- [ ] `pnpm test:integration` passes if anything under `src/server` or `supabase/` changed
- [ ] New logic has tests: slot/timing rules exhaustively, service functions against
      the local DB, and a Playwright path for any new user flow
- [ ] Every new page or async component has **loading, empty and error states**
- [ ] A11y checked: keyboard-only walkthrough, visible focus, and axe clean in Playwright
- [ ] **No console errors or warnings** in the browser or server log for the flow
- [ ] Matches the mockup in `docs/design/` in light and dark, at mobile and desktop widths
- [ ] No secrets in code; new env vars added to `src/env.ts` and `.env.example`
- [ ] Committed in small conventional commits; summary says what changed and what's next
