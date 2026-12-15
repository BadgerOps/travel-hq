# Changelog

Versions here follow [semantic versioning](https://semver.org/): the last
number moves when something that already existed stops being wrong, the middle
one when the app can do something it could not do before, and the first is
held back for the day a change breaks a caller or a stored shape rather than
just adding to it. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) — newest release
first, with `Unreleased` at the top collecting what has merged but not yet
shipped. Entries are written for whoever is trying to work out what changed
underneath them, so they say why as well as what, and they name the endpoints
and migrations a release added.

The running version is shown in Settings, under **About this build**, and is
read from `package.json` at build time rather than typed in by hand. That is
the whole point of showing it: a bug report can name the build it came from
instead of describing it, and the number it names cannot have drifted from the
one this file records.

## Unreleased

- **Unified revocable invite links with optional roster pre-seeding in Settings.**
  Under Google sign-in, `HouseholdMembers` now renders a single revocable 14-day
  invite-link form instead of two competing invite forms, removing the
  direct-add form (`Add someone directly`) for existing accounts in Google
  sign-in mode so all invitations flow through revocable links, with helper copy
  documenting both Google and Travel HQ account (password, passkey, email code)
  sign-in. `POST /api/household/invites` and `HouseholdInviteRepo.create` now
  accept optional `addToRoster` and `displayName` fields (requiring
  `addToRoster: true` when `displayName` is supplied) to atomically pre-seed an
  unlinked `person` row (`user_id = NULL`) and record a `person_created` audit
  entry without creating `user` or `household_member` rows until redemption;
  revoking an unaccepted invite cleans up its unlinked, unassigned pre-seeded
  `person` row. Cloudflare Access mode and `POST /api/household/members` remain
  unchanged.

## 0.12.0 — 2026-12-15

- **Interactive Map tab, opt-in async booking geocoding, and one-tap external directions.**
  Added migration `0033_booking_coordinates.sql` (`latitude`, `longitude`,
  `geocoded_at` on `booking`), opt-in non-blocking Nominatim-compatible
  geocoding (`GEOCODING_API_URL`) on booking create, location edit, email
  import accept, and decision promotion, throttled
  `POST /api/bookings/:bookingId/geocode` retry support, a lazy-loaded Leaflet
  `Map` tab in `TripDetail` (with config-only `VITE_MAP_TILE_URL` tiles,
  day/traveler filters, confirmed vs. planned numbered pins, manual coordinate
  editing, and offline/unconfigured fallbacks), plus one-tap Google/Apple Maps
  directions across `BookingDetailDialog`, `SharedAgenda`, `OverviewTab`,
  `TravelPacketTab` (hidden in print), and `DecisionBoard`, and multi-stop
  "Open day route in Maps" links in `DayView` and `Map`.
- **Responsive form grids on narrow mobile screens.** Added a shared `.form-grid`
  responsive CSS utility in `src/client/styles.css` and migrated inline
  two-column grids across trip, import, checklist, profile, card, and perk forms
  so paired date inputs and select controls stack full-width on narrow viewports
  while keeping two columns on desktop.
- **Searchable IANA timezone combobox in booking and decision option forms.**
  Replaced the hardcoded timezone `<select>` lists in `BookingDialog` (start,
  arrival, and cancellation deadline timezones) and `DecisionBoard` (pre-booking
  option timezone) with a shared accessible `TimezonePicker` combobox backed by
  `Intl.supportedValuesOf("timeZone")` (with fallback to curated common zones).
  Travelers can search by region, city, or UTC offset while keeping their local,
  stored, and common timezones pinned at the top.
- **Google OIDC error redirects into the sign-in SPA with tab-scoped invite recovery.**
  `GET /auth/google/callback` now clears `OIDC_STATE_COOKIE` and returns a `302`
  redirect to `/invite?auth_error=<code>` (when the verified state cookie
  carries `inviteHash`) or `safeNextPath(state.next)` with `?auth_error=<code>`
  instead of rendering an unstyled server HTML error page. `InviteLanding`
  persists the `#<token>` invite in tab-scoped `sessionStorage` (30-minute TTL,
  never in URLs or `localStorage`), strips `auth_error` on mount, shows a themed
  `role="alert"` recovery banner on both `InviteLanding` and `SignInScreen`,
  clears stale tokens on `invite_invalid`, successful sign-in, or dismissal, and
  lets invited users retry Google with another account or switch to email,
  one-time code, or passkey without losing invite redemption.
- **Batched notification sweep D1 queries and parallel multi-device test push fan-out.**
  `runNotificationSweep` now discovers due reminders and digests in parallel, prefetches push
  subscriptions once per sweep with in-memory pruning of 404/410 endpoints, reads digest
  entries and checklist items in chunked bulk queries under D1's 100-bind limit, and flushes
  claims, claim closures, and push delivery outcomes via `db.batch()`. `POST /api/notifications/test`
  now fans out device pushes concurrently (bounded by `DEFAULT_CONCURRENCY`), preserves device
  result order, and records prune/success updates in a single `db.batch()` call.
- **Search, status filter chips, and grouped sections on Trips.** `/trips` now
  includes a client-side search input (matching trip title and destination),
  status filter chips (`All`, `Upcoming`, `Past`, `Cancelled`) with counts, and
  grouped sections for **Active & upcoming**, **Past & completed**, and a
  collapsible **Cancelled** disclosure that starts closed on `All` and expands
  when searching or filtering by `Cancelled`. Historical and cancelled trip cards
  use a muted card treatment, and cancelled badges use `tag-danger`.
- **Rejected email visibility and inline one-click allowlist recovery.** The
  `Email extractions` tab badge now counts both `failed` and `rejected` emails,
  and an empty `Upload & review` queue shows a warning callout linking directly
  to the `Rejected` filter when blocked forwards exist. Rejected status pills
  use `tag-warn` across `Email extractions`, `InboundEmailDetailDialog`, and
  `Settings`. Raw `verifySender` / DKIM rejection strings are mapped to
  plain-language guidance (with expandable technical details), and owners and
  admins can allowlist unallowlisted senders in one click via `GET`/`PUT /api/settings`
  without duplicates before re-forwarding the confirmation.
- **Session-aware invite flow with tab-scoped storage and one-click redemption.**
  `/invite#<token>` now persists the token in tab-scoped `sessionStorage` for
  30 minutes after erasing the URL fragment so reloads and browser Back from
  Google OIDC keep the invite active. Added authenticated, JSON-only account
  endpoints `POST /api/account/invites/preview` and
  `POST /api/account/invites/redeem` so already signed-in users can preview and
  accept matching invites in one click or sign out and switch accounts without
  losing the invite. Signed-out `/invite` now defaults to Sign in (surfacing
  passkeys, Google, and email code alongside Create an account), shows a
  loading state instead of a blank screen, renders branded recovery chrome on
  missing tokens, and adds a `Sign in instead` escape action on the signup
  verification screen.
- Scoped morning digest checklist queries for `trip_member` guests to the
  trip-owning household's checklist items so private checklist items created by
  collaborating households on shared trips are never included in another
  household's guest digests.

- Magic-link sign-in now validates `next` with the same same-origin rules as
  the server (`safeNextPath`), so a crafted link can no longer bounce the
  browser to another site after sign-in (#179). OIDC error and success
  redirects also reject dot-segment and protocol-relative `next` paths and
  percent-encode non-ASCII characters instead of failing with a 500 (#185).

- The notification sweep closes a claim as failed (`outcome = 'error'`) when
  building or sending a reminder or digest throws, instead of leaving it open
  forever with no outcome.

- Parsed keyrings, imported CryptoKeys, and VAPID JWTs are cached per Worker
  isolate, cutting repeated key imports and signing on hot paths (#181).

- Zoned date/time conversion lives in one shared module
  (`src/shared/zoned-time.ts`); client forms now also accept times with
  seconds (#186).

- The timezone picker announces "No matching timezones" through the app's
  live announcer instead of a status region inside the listbox (#191).

- Internal: shared checklist task dialog and mutation hook (#192), extracted
  local-auth admission/challenge helpers (#189), Biome now lints and formats
  `scripts/**` (#187), and an a11y guard against inline fixed-fraction grids
  in any client component (#194).

- CI: verification runs on the self-hosted runner pool (#184) as three jobs —
  static checks, build and client tests together, plus a 2-shard server
  matrix — with the required `test` gate on a GitHub-hosted runner (#183).

- Dependencies: @anthropic-ai/sdk 1.20.0, hono 5.0.1, wrangler 4.173.1,
  jsdom 31.2.0, @cloudflare/vitest-plugin 1.11.3, and other patch/minor
  bumps (#195).

## 0.11.1 — 2026-12-13

- **Inline trip checklists, preset packing templates, and shared-trip private checklists.**
  Added `PUT /api/checklist/:id` and `DELETE /api/checklist/:id` (with
  `authorizeChecklistItem` middleware on `/api/checklist/:itemId`), inline add,
  edit, and delete controls in both the trip Checklist tab and the cross-trip
  Checklist page, and preset packing templates (Essentials, International,
  Beach, Cold Weather) that skip duplicate labels. Shared trips now show the
  Checklist tab with a private per-household checklist while keeping
  collaborator viewers read-only.

- Booking forms reflow into full-width fields on narrow screens instead of
  clipping date/time controls. Small-screen dialog headers put the subtitle
  below the title and keep the close button separate.

## 0.11.0 — 2026-12-13

- **Route JSON body parsing is consolidated on `readJsonBody`.** Every route that read
  a request body now goes through `readJsonBody` in `routes/request.ts`, which turns a
  parse failure into a `ValidationError` handled by `app.onError`, so malformed JSON
  gets one consistent 400 and never exposes a raw `SyntaxError` message. Zod
  `safeParse` failures are still handled in the route when it needs its own error label.
- **Actionable empty states, mobile Settings button, and owner roster status.**
  Zero-data and 404 routes now provide direct recovery actions: Today links to
  `/settings#members`, `/trips`, and `/import` (and `/trips` when all trips are
  cancelled); Trips hides its duplicate header `+ New trip` button when empty
  and links to `/settings#members` when no people exist; Checklist links to
  `/trips` when no trips exist; You shows owner/admin-specific guidance with a
  link to `/settings#members` when no personal profile exists yet; and unknown
  routes render a 404 card linking back to `/`. Mobile navigation adds a
  visible `Settings` icon button to the top bar for owners and admins while
  keeping the five-tab bottom bar unchanged. In Settings, owners and admins
  without a `person` row now receive status `no_profile` (`No traveller
  profile`) instead of `guest` (`Trip guest`).
- **Offline reloads and push notification deep links fall back to the cached app shell.**
  `public/sw.js` (bumped to `travelhq-static-v5`) now precaches `/` on install, refreshes
  the canonical `/` entry on successful HTML navigations, falls back to the cached `/`
  app shell when an offline navigation misses its exact URL (such as `/trips/:id` or a
  push deep link `/trips/<id>#days:YYYY-MM-DD`), and serves a self-contained `503` offline
  recovery page with a retry button when Cache Storage is empty.
- **Invite-only signup & early-access billing alignment.** `signInMethods()`
  (returned by `GET /auth/methods` and 401 auth responses) now includes
  `signupMode` (`"invite_only"` or `"open"`). When `signupMode` is
  `"invite_only"` and no invite token is present, `SignInScreen` hides the
  self-serve Sign up header button and registration form and displays an
  invite-only notice with a link to the interactive demo, while keeping full
  registration enabled for invite links and open deployments. The HTTP 403
  `invite_only` Google refusal page now includes links to the interactive demo
  and contact guidance alongside account switching. Visiting
  `/settings?upgrade=1#billing` while `BILLING_ENFORCED` is unset now renders
  and scrolls to an early-access Family Pro status notice in `BillingCard`
  instead of failing silently, while routine `/settings` visits stay hidden.

## 0.10.0 — 2026-12-12

- **Hono 5.** The Worker now runs on Hono 5.0.0 (from 4.13.23). Hono 5 removed
  `c.req.matchedRoutes`, which request logging used to record the matched route
  pattern; it now uses the `matchedRoutes(c)` helper from `hono/route`, so log
  lines carry the same patterns as before. Patch and minor bumps alongside it:
  `@anthropic-ai/sdk` 1.19.0, `jose` 6.3.1, `vite` 8.4.2 and
  `@cloudflare/vitest-plugin` 1.11.1, among others.
- **CI scans every pushed commit for secrets, not just what a local hook saw.**
  `scripts/check-staged-secrets.mjs` gains `--range <base>..<head>` and `--ci`
  modes, and the required `test` job runs it over the pushed range, so a secret
  that skipped the pre-commit hook (`--no-verify`, a web edit, a fork PR) still
  fails the build. The scanner's own test suite now strips the `GIT_*`
  variables git hooks export; without that, running it from a hook pointed its
  scratch repositories at the real one, setting `core.bare=true` and writing a
  test identity into `.git/config`.
- **Server tests run on the production runtime.** `wrangler.test.toml` now
  matches `wrangler.toml`'s `compatibility_date` (`2026-12-04`), flags
  (`nodejs_compat`) and locally emulated bindings, including the
  `TRIP_PHOTOS` R2 bucket.
- **One verification card, one dialog shell, fewer dead auth paths.** The
  sign-up and email-code screens share a single parameterized `CodeVerifyCard`
  (with a guard against double-sending a code), every modal goes through one
  `DialogShell`, and the unused `resolveDevIdentity`, `createAccessVerifier`
  and `resolveVerifier` are gone from `src/server/auth.ts`, which leaves
  `resolveAuthenticator` + `resolveIdentity` as the only route in.
- **The repository moved to the TravelHQ organization**
  (`https://github.com/TravelHQ/travel-hq`). The production deploy is unchanged.
- **Dialogs never hand focus back to a dead control, and Cards delete dialogs land focus somewhere useful.** `restoreDialogFocus` now skips a trigger (or `fallbackFocusTo` target) that is disconnected, disabled, `hidden` or inside an `inert` subtree, instead of only checking `isConnected`, before falling back to `<main>`. The Cards page's delete-card and delete-perk dialogs pass the **Add card** button as `fallbackFocusTo`, so after a delete removes the row whose button opened the dialog, keyboard focus returns to the page's primary action rather than `<main>`.
- **Migrate modal dialogs to native HTML `<dialog>` with `showModal()` and connected-DOM focus restoration.** Replaced the custom backdrop and manual `FOCUSABLE` Tab-trap in `Dialog` and `UpgradeModal` with native `<dialog>` elements opened via `showModal()`, synchronizing Escape dismissal via the `cancel` event and backdrop clicks via an inner panel wrapper. Native top-layer modal containment fixes backward Shift+Tab escape, makes `<details><summary>` disclosures reachable by keyboard, marks background DOM inert for assistive technology, preserves trigger focus across `BookingDetailDialog` -> `BookingDialog` transitions, and falls back to `fallbackFocusTo` or `<main>` after destructive deletes.
- **Gate email-code sign-in on outbound mail configuration and harden local auth error handling.**
  `signInMethods` (`GET /auth/methods`) and `GET /api/account/sign-in-methods` now gate `emailCode` on `outboundEmailConfigured(env)` (`env.EMAIL` and a resolved sender address). `POST /auth/password/signup`, `POST /auth/password/signup/resend`, `POST /auth/password/forgot`, and `POST /auth/email/start` return HTTP `503` before account lookup when mail is unconfigured and await `sendAuthEmail()` delivery status instead of discarding failures in the background. On the client, `SignInScreen` surfaces `verifyPasskey()` errors during conditional passkey autofill in an inline recovery alert, preserves pasted 6-digit codes with surrounding spaces or hyphens (`maxLength={20}`), and prevents duplicate in-flight resend requests; `SignInMethodsCard` ignores `AbortError` when passkey registration is cancelled, renders `PUT /api/account/password` server errors inline inside `PasswordForm`, and requires inline confirmation before removing a password or passkey.
- **Targeted invite admission fixes and cross-tab trip invite sign-in sync.**
  `POST /auth/password/signup`, `POST /auth/password/signup/resend`, and
  `POST /auth/email/start` now evaluate `checkNewAccountAdmission` before
  storing password hashes or issuing verification codes, sending distinct
  mailbox-only refusal emails (`invite_required`, `invite_invalid`,
  `email_mismatch`) instead of codes that fail with `403`. `POST /auth/password/reset`
  and `SignInScreen` now thread household invite tokens through password reset so
  returning users join the invited household upon saving a new password.
  `MagicSignInLanding` broadcasts same-origin `BroadcastChannel` sign-in events
  so an original `/trip-invite` tab reloads into its `sessionStorage` preview,
  preserves `next` on error recovery, and `TripInviteLanding` shows a signed-in
  recovery card when opened without a token in a new tab.
- **Restrict booking source email artifacts to household writers.**
  `GET /api/bookings/:bookingId/artifact` now checks the caller's real
  household role (`householdRoleOf`) and rejects household viewers and
  invited trip guests (including trip editors) with `403`. `BookingRepo`
  redacts `sourceInboundEmailId` for non-household-writers, `InboundEmailRepo.findById`
  enforces the same household-writer gate in depth, and `BookingDetailDialog`
  hides the source artifact section and skips fetching for household viewers
  and manual bookings.
- **Interactive control borders, focus outlines, and mobile focus scrolling now meet WCAG 2.2 AA.** Added a dedicated `--color-control-border` semantic token with at least 3.0:1 contrast against `--color-bg`, `--color-surface`, and `--color-surface-2` in both Light and Dark modes (keeping `--color-divider` subtle for decorative rules), applied it to secondary buttons, form fields, radio buttons, segmented controls, filter/traveler chips, header controls, the Private/Shared switch, and card perk checkboxes; restored native `2px solid var(--color-accent)` focus outlines on form controls for keyboard and Windows Forced Colors Mode visibility; and added mobile `scroll-padding-bottom` so keyboard focus clears `.bottom-tabs`.
- **Relative `rem` typography and 320px/200%-zoom reflow across client views.**
  Defined a semantic `rem` typography token scale (`--text-2xs` through
  `--text-5xl`) in `src/client/styles.css` and replaced all 188 fixed `px`
  `font-size` declarations across all 14 client stylesheets so text scales with
  browser font preferences (WCAG 1.4.4). Replaced fixed-pixel avatar chips and
  time/day gutters with relative `rem` sizing, allowed `.btn`, `.sharing-label`,
  and `.seg` / `.seg-opt` segmented tabs to wrap cleanly on narrow viewports
  instead of scrolling horizontally, removed ellipsis truncation from overview
  checklist rows and trip card day teasers, and wrapped both Travel Packet
  tables in keyboard-focusable (`.table-scroll`, `tabIndex={0}`) scroll regions
  that remain `overflow: visible` in `@media print` (WCAG 1.4.10).
- **Screen-reader status announcements across loading states, errors, and
  transient actions.** Added a persistent `LiveAnnouncerProvider` and
  `useAnnounce` hook mounted in `Shell` alongside shared `StatusMessage` and
  `LoadingState` primitives (`WCAG 2.2 SC 4.1.3`). Page and dialog loading
  states now expose `role="status"`, inline load and unmask errors expose
  `role="alert"`, `DuplicatesCard` scopes `role="status"` to its summary text
  without wrapping the *Review duplicates* button, and copy, reminder,
  decision-board, sharing, calendar-feed, and test-notification actions announce
  concise polite confirmations without moving keyboard focus.
- **Voice-control and screen-reader accessibility (WCAG 2.2 SC 2.5.3 Label in
  Name)**: Replaced mismatched `aria-label` overrides on ten interactive
  controls across navigation, trip overview, day-by-day date pager, cost
  analysis, file import, email extractions, import review queue, household
  invites, and settings with native `<label>` associations, `aria-labelledby` /
  `aria-describedby`, and a shared `<SrOnly>` helper. Every affected control's
  accessible name now begins with its visible label text so speech commands
  match directly, backed by runtime `computeAccessibleName` tests and a
  TypeScript AST guardrail in CI.
- **Batch `GET /api/trip-summaries` endpoint for `Home` and `Trips`.** Loading
  the dashboard and Trips list previously waited for `GET /api/trips` and then
  fired one `GET /api/trips/:id/bookings` request per non-cancelled trip,
  running three D1 queries and decrypting every confirmation number per trip.
  Both pages now fetch `GET /api/trip-summaries` alongside `GET /api/people` in
  one round trip, returning lightweight `BookingSummary` rows via chunked D1
  queries with zero confirmation decryptions while preserving household
  tenancy, `trip_member` viewer scoping, and cross-household sharing rules.
- **Contrast-verified semantic text tokens and zero opacity stacking (WCAG 2.2 AA).**
  `buildThemeVars` in `src/client/lib/theme.ts` now derives opaque
  `--color-text-secondary` and `--color-text-muted` custom properties using a
  WCAG 2.2 relative luminance contrast solver so every secondary/muted text
  token and text-bearing neutral step (`--color-neutral-100` through
  `--color-neutral-600`) meets at least 4.5:1 contrast against `--color-bg`,
  `--color-surface`, and `--color-surface-2` in both Light and Dark themes.
  Recalibrated Dark accent ramp steps (`--color-accent-700` / `--color-accent-100`)
  so all 4 `PersonChip` avatar combinations pass >= 4.5:1, and replaced
  `color-mix(..., transparent)` muted text utilities and text-dimming `opacity`
  rules across `styles.css`, `trip.css`, `audit.css`, `settings.css`, and
  component styles with semantic text tokens.
- **Web Push endpoints are now validated against trusted push service hosts and
  redirects are blocked.** `POST /api/notifications/subscriptions`,
  `NotificationRepo.registerPushSubscription`, `vapidAudience`, and `sendPush`
  now require `https:` endpoints on the default port with no embedded
  credentials and an allowlisted Web Push host (`fcm.googleapis.com`,
  `updates.push.services.mozilla.com`, `push.services.mozilla.com`,
  `web.push.apple.com`, `notify.windows.com`). `sendPush` passes
  `redirect: "error"` to `fetch`, and `POST /api/notifications/test` returns
  safe status-derived diagnostic messages instead of raw upstream response
  bodies.
- **Accessibility: shell landmarks, skip link, per-route page titles, and semantic heading hierarchy.**
  Added a keyboard-focusable "Skip to main content" link at the top of `Shell`, wrapped the top bar in a `<header>` banner landmark with only primary navigation links inside `<nav aria-label="Primary">`, added `id="main-content"` and `tabIndex={-1}` to `<main>`, and removed nested `<main>` landmarks on `/trip-invite`. Added a `usePageTitle` hook so every route updates `document.title` (including dynamic trip titles on `/trips/:id` and `/trip-invite`). Decoupled heading font sizes from HTML tag levels via `.heading-*` classes, promoted each view's primary heading to `<h1>`, and leveled child headings sequentially across all routes without changing visual styling.
- **Offline itinerary cache & offline banner**: Read-only trip, booking,
  itinerary, traveler, and cost rollup requests now use a network-first
  IndexedDB cache (`travel-hq-offline`) partitioned by active household ID,
  with background prefetching for active and upcoming trips. Previously
  revealed booking confirmation numbers are cached with a TTL capped at 7 days
  or the trip's end date (never cached for viewer roles, and identity documents
  such as passports and KTNs are never cached). A compact offline banner in the
  shell displays the last sync time, mutating controls are disabled while
  offline, uncached offline requests show an offline-specific message, and
  signing out or receiving HTTP 401 wipes all IndexedDB stores.
- **In-context Family Pro upgrade modal, direct checkout return routing, and automatic activation polling.**
  Clicking any `UpgradePrompt` CTA across all eight paywalled surfaces now opens
  an in-context `UpgradeModal` over the current route instead of navigating away
  to `/settings#billing`. `New trip` at the Free Starter cap and the `Import`
  dropzone / `Import file` button when locked open `UpgradeModal` immediately
  before any HTTP 402 fires, and both `TripForm` and `Import` catch HTTP 402 via
  `isUpgradeRequiredError` to open the modal instead of showing plain-text
  alerts. `POST /api/billing/checkout` accepts a validated same-origin relative
  `returnTo` path for Stripe `successUrl` and `cancelUrl`, and a shared
  `BillingProvider` caches `/api/billing`, polls automatically on
  `?billing=success` for up to 15 seconds (with a manual refresh fallback), and
  auto-opens the modal for signed-in owners arriving at `/settings?upgrade=1#billing`.
  `BillingCard` also scrolls smoothly into view when `/settings#billing` finishes
  loading.
- **Accessible shared widget primitives and focus-safe async controls**:
  Extracted `ChecklistItemRow` (`aria-pressed` on writer toggles and visually
  hidden completion status text for read-only viewers across Checklist and
  Trip Detail) and `Tabs` (`role="tablist"`, `role="tab"`, `role="tabpanel"`,
  roving `tabIndex`, and ArrowLeft/ArrowRight/Home/End keyboard navigation on
  Trip Detail and Import). Replaced the Account menu household radio list with
  direct-activation buttons (`aria-current="true"` and a leading checkmark) so
  keyboard browsing never switches households or navigates away. Added a
  non-color checkmark, bolder text, and tinted fill to active `.chip-toggle`
  filter chips in Day View and Activity. Replaced native `disabled={busy}`
  with focus-safe `aria-disabled` / `aria-busy` guards in `MaskedValue` (with
  a focusable `Hide` control and `aria-live="polite"` announcements),
  `SharingSlider`, and scoped `DecisionBoard` actions.
- **Screen-reader accessibility for icons, traveler chips, checklists, charts, and travel packet tables.**
  Wrapped the client root in Phosphor's `IconContext.Provider` with
  `aria-hidden="true"` and `focusable="false"` so decorative icon SVGs are
  excluded from the accessibility tree by default while still allowing local
  overrides. Updated `PersonChip` to expose full traveler names via `.sr-only`
  when standalone and hide decorative chips adjacent to visible names
  (`PersonFilter`, `TravelerToggles`, and `OverviewTab`). Converted the
  `OverviewTab` rail checklist to a semantic `<ul>` with programmatic
  "Completed" / "Not completed" status text, paired `DailyCostChart` with a
  dynamic `aria-label` summary and an `aria-describedby`-linked visually hidden
  data table, and added visually hidden `<caption>` elements to both
  `TravelPacketTab` tables.
- **Revoked trip guests and household viewers no longer receive notifications for unshared trips.** Scheduled reminder and morning digest queries now restrict household-wide reachability to `owner` and `admin` roles (matching `TripAccessRepo.roleForTrip`), so household `viewer` accounts only receive notifications for trips where they hold an active `trip_member` row. Removing a guest via `DELETE /api/trips/:tripId/members/:userId` also atomically deletes their `notification_subscription` rows for that trip and its bookings.
- **Local sign-in with passwords, email magic links / 6-digit OTPs, and WebAuthn passkeys alongside Google.** The
  signed-out screen now offers **Continue with Google**, **Sign in with a passkey**
  (Face ID / Touch ID / security keys + Conditional UI autofill), **Email link & code**
  (one-click `/magic-signin#<token>` link + 6-digit OTP in the same email), and
  email + password with *Forgot password?* and password visibility toggles. The
  **/invite** page offers the same, carrying the invite. Invite-only rules are
  unchanged and shared across every method (`admitVerifiedEmail`). Sign-up,
  email-code sign-in, and "forgot password" answer identically for every address;
  which email arrives (a code/link, "you already have an account", or "you need
  an invite") is what tells the mailbox owner, so the forms are not an
  account-existence oracle. Passwords are hashed with PBKDF2-SHA256 (100,000
  iterations), must be at least 12 characters, and are checked against Have I
  Been Pwned's k-anonymity range API (fails open). Codes and magic tokens are
  stored only as SHA-256 hashes, expire after 15 minutes, allow 5 guesses, and
  cap at 5 per address per hour. Passkeys use WebCrypto ES256/RS256 verification
  with hashed 5-minute challenges, origin/rpId checks, and sign-count replay
  detection; expired email and WebAuthn challenges are swept hourly by cron.
  New endpoints: `POST /auth/password/{signup,signup/resend,signup/verify,login,forgot,reset}`,
  `POST /auth/email/{start,verify,magic}`, `POST /auth/passkey/{options,verify}`,
  `GET /auth/methods`, and on the account `GET /api/account/sign-in-methods`,
  `PUT|DELETE /api/account/password`, `POST /api/account/passkeys/{options,verify}`,
  `PATCH|DELETE /api/account/passkeys/:id`, `DELETE /api/account/sessions/:id`,
  `POST /api/account/sessions/sign-out-others`. The **You** page gains a
  *Sign-in methods* card (Google, passkey registration/rename/removal, active
  email link & code status, password management, and signed-in devices).
  Migration `0032_local_password_auth.sql` adds the password columns, session
  `method`/`user_agent`, `email_challenge`, `user_passkey`, and
  `webauthn_challenge`. Config: `PASSWORD_SIGN_IN` (`off` | `on`) and
  `PASSWORD_BREACH_CHECK` (`off`).
- **The multi-household screens now look like the approved Nocturne mockup**
  (`docs/design/multi-tenant-features-mockup.html`). This is a UI-only
  change: no endpoint, payload or permission changed. The **Decision board**
  was unstyled HTML. It is now a grid of option cards with a cost box (cash,
  points, a green "Net $X after credit" line and a CPP pill), *Top pick / Yes
  / Pass* vote pills with live counts, a full-width **Choose** button, and
  the winning option outlined in green while the others dim. The **Private
  ↔ Shared** control is now a two-segment pill: dark *Private*, glowing
  *Shared*. It is still a single `role="switch"`. On a collaborative trip,
  booking cards on Overview and Day by day get a blue (shared) or amber
  (private) left edge. Under each card there is now a bar holding its
  sharing toggles, or a "Private to <household>" note, and your own
  bookings show which card paid for them. The top nav has a pill showing
  the **active household and your role**, which opens the account menu. The
  menu now has *Switch Household* and *Account* sections. Trip pages put
  **Share & Collaborators** next to *Add booking* (it is no longer in the ⋯
  menu) and show a *Shared · N households* / *Shared by …* badge. In
  **Settings**, calendar feeds moved into the page layout as a card, with
  "No costs · No confirmations" / "Includes confirmations" badges. The
  Workers AI allowance is now shown as monthly and daily meters, with a
  "BYO Anthropic Key · Uncapped" badge when the household's own key is in
  use. The cancellation radar, card travel-protection boxes and the trip
  linter were also restyled to match the mockup.
- **Automatic deploys for `BadgerOps`.** Removed manual reviewer gates from
  the `testing` and `production` GitHub environments and tightened
  `.github/workflows/deploy.yml` so same-repo PRs opened/updated by
  `BadgerOps` deploy automatically to `testing` once tests pass, and merges to
  `master` by `BadgerOps` deploy automatically to `production`. Fork PRs,
  Dependabot PRs, and other actors remain excluded from deploy jobs, and
  `production` remains restricted to `master`.
- **Plan a trip with another household (#96, closes #85).** A trip's owners
  and admins can now invite a whole other household onto it from **Share
  trip → Collaborating households**, as a *contributor* (adds its own
  bookings and decision options) or a *viewer*. The invite is a single-use,
  7-day `/trip-invite#<token>` link: the token lives only in the URL
  fragment, is wiped from the address bar before anything renders, reaches
  the server only in a JSON body, and is stored only as a SHA-256 hash.
  Only an **owner** of the receiving household can accept it, a trip can
  never be shared with the household that owns it, and two simultaneous
  redemptions cannot both win (an atomic D1 batch guarded by a random
  `claim_id`). The trip household can list and revoke pending invites,
  change a household's role, or remove it; a collaborating household's owner
  can **Leave shared trip**. Shared trips appear in the other household's
  trip list marked "Shared by …", with `isSharedTrip`, `ownerHouseholdId`,
  `ownerHouseholdName` and `collaboratorRole` on `GET /api/trips`.
- **Private ↔ Shared slider.** Everything a household adds to a shared trip
  is **Private · Only [household]** by default. Sliding it to **Shared ·
  Everyone on trip** shows it to the other households — without its cost or
  confirmation number unless **Share cost** / **Share confirmation #** are
  ticked as well. The slider is on new bookings, inline on Overview and Day
  by day cards, and on Decision Board options. Another household's card,
  travellers, source email, points and (unless shared) cost and
  confirmation are stripped from every read; its private rows are 404 even
  by direct id. Only the owning household's owners/admins can edit, delete
  or re-share an item; the trip household can moderate (un-share or delete)
  another household's *shared* items, never its private ones. Duplicate
  merges across owners are refused, and promoting a decision option keeps
  its owner and visibility.
- **Per-trip key for shared confirmation numbers.** A confirmation number
  shared with the trip is re-sealed under a per-trip data key (`t1.`
  envelopes bound to trip, booking and field); un-sharing, removing a
  household or leaving re-seals it under the owner household's own key at
  once. Another household revealing it is recorded in both households' audit
  logs.
- **Costs split.** The Costs tab and `GET /api/trips/:id/rollup` separate
  **Your household costs** from **Shared trip costs** (only spend another
  household explicitly shared). Points balances, calendar (.ics) feeds,
  reminders, the cancellation radar, checklists and import matching only
  ever see the household's own bookings.
- **Hardening.** Only real members of a household (owners, admins, and
  viewers with a linked person) see trips shared with it -- an individual
  guest on one of its trips does not. Every collaboration-sensitive write
  re-checks the caller's live membership and collaborator role in the same
  SQL statement, so a request in flight when a household is removed (or a
  member demoted) writes nothing. Ordinary option edits never rewrite sharing
  columns. Duplicate merges, reopening a decision, and household removal/leave
  (including the re-seal of shared confirmation numbers) commit
  all-or-nothing behind a one-off `write_claim`, binding a fixed number of
  parameters however many rows are involved; a merge refuses (409) if any column of any row it
  read changed meanwhile. Deleting a trip -- or the whole household that
  hosts it -- is refused (409) while another household, including one that
  has left, still has bookings or options on it; a refused household delete
  also leaves its forward address untouched. Both audit entries for a
  cross-household reveal are written atomically before the value is
  returned. Import matching reads trip-key confirmation numbers. A trip
  invite opened while signed out survives sign-in (tab-scoped
  sessionStorage, 30 minutes, cleared on accept, "Not now" or an invalid
  link).
- **Access is computed per request.** A member's effective role on a shared
  trip is the lower of their household role and the household's
  collaborator role, so demoting the household or removing someone from it
  takes effect on their next request.
- New endpoints: `GET /api/trips/:id/collaborators`,
  `POST /api/trips/:id/collaborator-invites`,
  `DELETE /api/trips/:id/collaborator-invites/:inviteId`,
  `PUT|DELETE /api/trips/:id/collaborators/:householdId`,
  `POST /api/trip-invites/preview`, `POST /api/trip-invites/redeem`,
  `PUT /api/bookings/:id/sharing`,
  `PUT /api/trips/:id/decisions/:groupId/options/:optionId/sharing`.
  Migration `0026_cross_tenant_trip_collab.sql` adds
  `trip_collaborator_household`, `trip_collaborator_invite`, `trip_key`, and
  `owner_household_id` / `visibility` / `share_cost` (/ `share_confirmation`)
  on `booking` and `decision_option`, with triggers that keep ownership
  immutable, keep private rows from sharing anything, and require a linked
  card to belong to the booking's owner household.

- **Free-cancellation radar and refundability (#87).** A booking can now
  record when its free-cancellation window closes (an instant plus the zone
  the property stated it in, always both or neither), whether cancelling
  returns money, only a credit, or nothing, and the policy text itself. Home
  shows every non-cancelled booking whose deadline falls in the next 14 days,
  soonest first, with a countdown badge and a one-click **+ Add 48h checklist
  reminder** that adds a due-dated item to that trip's checklist. Overview
  rows and the booking detail dialog carry a refundability badge. Email and
  PDF imports read the same facts: the model is asked for them, and for a
  single-booking confirmation a conservative pattern reader fills in what it
  left blank ("Free cancellation until Oct 7, 2026 at 6 PM", "48 hours before
  check-in", "non-refundable"). That reader would rather leave a deadline
  unset than print a late one: it parses a stated timezone in full (numeric
  offsets, abbreviations in any case, IANA names, "Eastern Time") and never
  falls back to the booking's zone when that zone is unreadable, keeps the
  earlier instant when an abbreviation is ambiguous, treats "before" as
  exclusive, never invents an end-of-day time, voids invalid times, and never
  reads a negated ("cannot cancel without a fee"), partial-refund,
  fee-bearing or deposit-retaining policy as free cancellation. They are staged on the review draft, can be corrected there,
  and land on the booking at accept; merging duplicate bookings keeps them.
  The radar ignores completed and past trips and bookings that already
  happened, and its reminder is idempotent per booking deadline: a repeat
  or concurrent press returns the existing item (200) instead of a copy. The
  reminder's due date is derived on the server from the stored deadline, and
  a tab that loaded a deadline someone has since moved gets a 409 instead of
  filing a reminder for the old one.
- **Card-linked bookings, travel protections and the travel packet (#89,
  part 1).** A booking can name the household card that paid for it
  (`paidWithCardId`); a card from another household answers 404, exactly like
  one that does not exist, and the database refuses the link even when the
  repository is bypassed. Card ids stay private to household owners and
  admins: household viewers and invited trip guests never see
  `paidWithCardId` in any booking response, and a trip editor who tries to
  set or clear it — directly, or by merging duplicate bookings that carry a
  card link — gets a 403. Cards record their rental-car CDW (primary,
  secondary, none), trip-delay and baggage terms, and benefits hotline —
  still no card numbers. The booking dialog suggests the best card for the
  booking's kind and says why (matching earn multiplier, unspent credits,
  primary CDW or delay cover). Each trip gains a **Travel packet** tab: a
  printable, offline-ready sheet with the itinerary in order and every stop's
  local address, a "What is covered?" table tying each booking to its card's
  protections and hotline, and traveler contacts. Passport and Known Traveler
  numbers are left out entirely by default; an opt-in shows only the masked
  endings.
- Migration `0024_cancellation_and_card_protections.sql` adds nullable
  `cancel_by`, `cancel_by_tz`, `refundability`, `cancellation_terms` to
  `booking` and `draft_booking`, `paid_with_card_id` (ON DELETE SET NULL, with
  same-household triggers) to `booking`, and `rental_cdw`,
  `trip_delay_terms`, `baggage_terms`, `benefits_phone` to `card`, and a
  `dedupe_key` (unique per household when set) to `checklist_item`. The
  existing `POST /api/trips/:tripId/bookings`, `PUT /api/bookings/:bookingId`,
  `PATCH /api/imports/drafts/:draftId`, `/api/cards` and `POST /api/checklist`
  (new optional `cancelReminderBookingId` + `expectedCancelBy`) routes accept the new fields; no
  endpoints were added.
- **Travel HQ can run its own Google sign-in, with invites, and one account can
  belong to several households** (#85, #90, #91, #92). Off unless
  `GOOGLE_CLIENT_ID` is set; Cloudflare Access deployments behave exactly as
  before. With it on: `/auth/google/start` → Google (PKCE, signed state/nonce
  cookie) → `/auth/google/callback` issues a D1-backed `HttpOnly; Secure;
  SameSite=Lax` session, and `POST /auth/logout` revokes it immediately.
  Google's `email_verified` must be `true` and its `sub` is pinned to the
  account on first sign-in. `SIGNUP_MODE` (`invite_only`, the default and the
  fallback for any other value, or `open`) decides whether a stranger may
  found a household; under `invite_only` an uninvited account gets a 403 and
  leaves nothing in the database. Owners make single-use copy-link invites
  (`GET/POST /api/household/invites`, `DELETE /api/household/invites/:id`)
  that only the invited Google address can redeem. A link is
  `/invite#<token>`: the token sits in the fragment, which browsers never
  send, and the `/invite` page posts it as JSON to `POST /auth/google/start`,
  so it never appears in any URL a server or Cloudflare's invocation logs
  see (`GET /auth/google/start?invite=` is refused);
  `INSTANCE_ADMIN_EMAILS` may issue `create_household` invites
  (`/api/admin/invites`). New `GET /api/households` and
  `PUT /api/households/active` back a household switcher in the account
  menu, and the client sends `X-Travel-HQ-Household` on every call (the dev
  bypass now honours it too). Owners can rename (`PATCH /api/household`) or
  delete (`DELETE /api/household`, name-confirmed) the household and remove
  members (`DELETE /api/household/members/:userId`); the last owner can never
  be removed or demoted, even by two co-owners racing. The Anthropic API key
  is now owner-only. Writes authenticated by a browser credential (the
  session cookie or Cloudflare Access) must come from the app's own origin,
  and household, membership, invite, account and admin writes must be
  `application/json` (anything else is a 415). Invites and first-time account
  linking, and open signup, need an email Google can vouch for today: a Gmail address, or a
  Workspace account whose `hd` matches the domain. Removing a member revokes
  their pending invite links. Migration `0023_oidc_sessions_invites.sql` adds `user.display_name`,
  `session` and `invite` (tokens stored only as SHA-256, at most one live
  link per address, and a per-redemption `claim_id`).
- **Home no longer shows the Next best actions panel.** The ranked checklist
  card beside the trip hero was more noise than help, so the hero now has the
  row to itself. Nothing about checklists themselves changed: the full list is
  still on the Checklist page and on each trip's Checklist tab.
- **Every dependency is on its latest release, and every open Dependabot
  alert is closed.** That clears 31 alerts: hono (CSRF, `mount()`, router
  and form-validator bypasses), zod (memory exhaustion), Vite's dev-server
  file and editor-launch issues, and dev-only issues in undici, sharp and
  @vitest/mocker. The majors are Vite 8 with plugin-react 6, Vitest 5,
  jsdom 31 (which moves undici to 8), jest-dom 8, TypeScript 7 and the
  Anthropic SDK 1.x; none needed source changes. `@types/node` deliberately
  stays on 22 to match the Node 22 runtime. The server test pool moved from
  the deprecated `@cloudflare/vitest-pool-workers` to its renamed successor
  `@cloudflare/vitest-plugin`.
- **Nothing deploys without the owner's say-so.** The testing and production
  deploy jobs now run in GitHub environments that require the owner's
  approval, production only from `master`; `master` itself only changes
  through a code-owner-reviewed PR with a green `test` check on an up-to-date
  branch. Workflows may only use GitHub-owned actions pinned to commit SHAs
  (now v7 of checkout and setup-node), run with read-only repository
  permissions, and the deploy jobs no longer restore an npm cache that a PR
  could have poisoned. Dependabot now sends grouped weekly npm and Actions
  updates. See `docs/cloudflare-github-setup.md` §4.
- **Trip check (#86).** The passport banner above a trip's tabs is now a Trip
  Linter that reads the whole itinerary and says what looks wrong before it
  becomes a problem at the airport: nights where any traveller has no lodging
  (worked out per person; an overnight flight counts as a night), two stays for the same people on the same night, a
  traveller booked on two things at once (compared as real instants, so time
  zones cannot hide it), connections under an hour or between two different
  airports, a rental car collected before the flight lands or returned after
  the flight home leaves, someone on the trip but on no booking (or on the
  outbound flight but not the return), someone on a booking but not on the
  trip, and an unspent card credit that would fit a booking still marked
  planned. Findings are grouped as conflicts, gaps and tips with a count badge
  for each; every row links to the booking, tab or Cards page it is about, and
  can be dismissed and later restored. Dismissals are remembered per trip in
  this browser only — they are one person's "I know", not trip data — so no
  migration and no new endpoint. A dismissal reappears if the problem changes
  (a dismissed 55-minute connection rescheduled to 5 minutes comes back), and
  what is stored never includes a passport's expiry date.
- **Each household's secrets now have their own key (#95).** Migration
  `0021_household_keys_and_r2.sql` adds `household_key`: one random 256-bit
  data key per household, stored only wrapped under the server's
  `ENCRYPTION_KEY` ring. Passport, driver's licence, known traveler and redress
  numbers, booking confirmation numbers and raw inbound mail are now sealed as
  `v2.` envelopes under that household key, with AES-GCM additional data
  naming the household, table, row and field — so a sealed value copied into
  another household, another row or another column no longer decrypts.
  Existing `v1.` values keep reading exactly as before; nothing is backfilled.
  The household's Anthropic API key is sealed the same way, so a key copied
  into another household's settings cannot be decrypted or used there.
- **Forwarded mail moves to private object storage.** New raw messages are
  sealed with the household key and written to the new private `BLOBS` R2
  bucket under `tenants/{household}/inbound-email/{id}`; D1 keeps only the
  object key (`inbound_email.raw_r2_key`). Older rows stored in D1 still read,
  and the retention sweep (per-household and cron) deletes the object before
  clearing the row, and only ever deletes the row's own canonical object. An
  hourly reconciliation removes objects no row references (older than a day),
  so a failed write can never strand an encrypted message. A missing or
  malformed `ENCRYPTION_KEY` no longer falls back to storing plaintext: the
  row keeps metadata only, marked failed with a note to resend, and is never
  handed to the global fallback forward address — nor is a matched
  household's mail on any other ingest failure. The same Message-ID is
  accepted again once the key is fixed, and a new partial unique index
  (`idx_inbound_email_stored_message_id`) guarantees concurrent redeliveries
  store exactly one copy. The migration first clears the Message-ID on any
  later duplicate stored copies already present, so the index can be built. Trip photos are now served `Cache-Control: no-store`.
  **Deploy note:** create `travel-hq-testing-blobs` and
  `travel-hq-production-blobs` with `wrangler r2 bucket create` first, and give
  them no public access.

## 0.9.0 — 2026-08-02

- **Your data is yours.** A new **You** section (`/me`) holds your own name,
  date of birth, email and phone, your passport, known traveler and redress
  numbers, and your notification settings — three things that were previously
  split between a roster of everybody and a page of household admin. Everyone
  can edit their own record whatever their role, including a `viewer`: a
  teenager can now fix their own phone number without asking, and can read back
  a passport number they stored instead of only ever seeing `••••2119`. A field
  you can write but never read is a trap — you cannot tell a typo from a
  correct entry.
- **Nothing was taken away to do it.** Self-editing is purely additive: an
  admin still edits every other row in the household. An earlier draft made
  onboarding a handover, so a linked row could only be edited by its owner and
  the household owner. It was dropped because it would have revoked something
  households already use every week — in a family with two adults where only
  one is the owner, the other would have lost the ability to fix their
  partner's details.
- **A pre-seeded person row is now what household membership means.** Signing
  in no longer creates a profile out of thin air; it links you to the row an
  owner made for you. That distinction matters because a shared-trip guest and
  a family teenager have always shared the `viewer` role, and without it
  "viewers may edit their own person" would have handed a weekend guest a
  passport field in a household they barely belong to. If nobody has added you
  yet, `/me` says so plainly instead of showing an empty form that saves
  nowhere.
- **The middle role is renamed from `adult` to `admin`,** because it is now
  something an owner grants and revokes rather than a fact about age. What is
  handed out is the ability to edit everyone: a teenager can be the one who
  keeps the passports current, and a grandparent along for a single trip should
  not be. Two things an owner cannot do, both because they cannot be undone:
  promote somebody to owner, and change their **own** role — checking "am I the
  last owner?" races, and two owners demoting each other would leave a
  household nobody can administer.
- **Household members moved into Settings,** replacing the standalone People
  page, and gained invitations. The list distinguishes *onboarded*, *invited
  but never signed in*, *added but with no account* (a child), and *trip guest*
  — the second is the state an owner most needs to see, and the last is the
  population most easily forgotten. **Inviting does not send anything:**
  Cloudflare Access decides who may sign in at all, and an address it does not
  admit reaches a login wall rather than the app. The invite form says so.
- **Every change is now recorded, not just reveals,** and readable at `/audit`.
  The log names records and fields — never values. There is no column and no
  argument that can carry a passport number into it, deliberately: it is
  append-only, long-lived and unencrypted, and writing values would rebuild in
  the clear exactly what the envelope encryption exists to keep out of the
  database. Self-actions are marked and can be filtered out, because "who
  looked at someone *else's* documents" is what the log exists to answer, and a
  household checking its own passports before a trip would bury it. An owner
  reads the whole household's history; everyone else reads only what they did
  or what was done to them, so "who edited my passport number?" stays
  answerable about your own record.
- Adds `GET /api/people/me`, `GET/POST /api/household/members`,
  `PUT /api/household/members/:userId/role`, `GET /api/audit/activity`, and two
  migrations — one rebuilding `audit_log` for the activity events, one
  rebuilding `household_member` for the role rename. `/people` redirects to the
  members section.

- The `/import` review queue now says how each draft was extracted — **from
  calendar** for an `.ics` attachment the airline wrote, **from AI** for a model
  reading prose. The server had always sent it; the card dropped it. It is the
  fastest signal for how carefully to read the fields underneath, in the same
  wording the inbound-email detail view already used.
- Dismissing an import is now a two-click confirmation on the row itself, and
  works on one draft as well as on a selection. It replaces a native
  `confirm()` dialog that blocked the tab, could name only a count, and made a
  deliberate action look like a browser malfunction. The armed button names what
  is about to go ("Dismiss Flight DL 162?") and the row stays readable while you
  decide.
- The empty queue now links to Settings. "Forwarded emails will appear here" is
  no help to a household that has never set forwarding up, which is exactly the
  household most likely to be looking at an empty queue.
- Every action in the queue is gated on write permission, not just Edit. A
  viewer could not reach any of them in practice — the page swaps out and the
  endpoint is a 403 — but three of the four were relying on that rather than
  saying so.
- **Fixed:** pending drafts from one email are now ordered by the ordinal the
  extraction recorded, so a round trip reads outbound-then-return. It looked
  correct only because UUIDv7 ids happen to ascend within the millisecond that
  an email's drafts all share — a property of the id generator, not of the
  query, and one that stops holding the moment two emails are ingested together.
- **Fixed:** a validation refusal now shows the server's own sentence. "Pending
  imports cannot be added to a cancelled trip" was being replaced with "the app
  sent something the server could not accept — this is a bug", which told a
  reviewer whose action had been correctly refused that the app was broken.
  Schema rejections, which carry a Zod issue list and really are this client's
  bug, still show the generic sentence.
- Pinned two behaviours issue #7 asked for that nothing had been forcing: a
  dismissed draft is kept on file with its status and timestamp rather than
  deleted, and an accept whose draft is resolved by someone else mid-flight
  rolls the *entire* batch back — no orphaned booking, not even for the other
  drafts in the same accept, and a plain retry succeeds. The queue also refuses
  an already-accepted or already-dismissed draft with a 400 that says so.
- Recorded a deliberate departure from issue #7 in the code: viewers are refused
  the pending queue outright rather than given read-only access. A draft has no
  verb a viewer can use, and `draft_booking` stores confirmation numbers in the
  clear — encryption happens at accept — so opening the read would hand a viewer
  plaintext that `requireReveal()` denies them one table over.

- Added push notifications, so Travel HQ can say what the day holds without
  being opened. Two kinds, both per-person rather than per-household, because
  whether and when *I* want to be nudged is not a setting the household shares:
  a **daily digest** at a time you choose, summarising that day's flights,
  check-ins and check-outs, activities and anything on the checklist that is
  due; and a **pre-event reminder** a configurable lead time before anything
  with a real start instant, defaulting to 60 minutes.
- Reminder lead times are a tri-state per booking — inherit, a specific lead,
  or off — edited in the same dialog that already edits every other field.
  `0` means "at start" and is deliberately not the same as "off", so the two
  are separate settings rather than one number with a magic value.
- You are subscribed by default to bookings you are travelling on, can
  subscribe to or unsubscribe from any individual booking, and can follow every
  timed event on a trip in one go — stored as a single trip-scoped row, so
  bookings added to that trip later are covered without revisiting the setting.
  An explicit choice always beats the default, in both directions: unsubscribing
  from a flight you are on stays unsubscribed.
- Reminder send times are computed from the stored instant alone, so no device
  clock or reader's timezone can move them; a booking's own zone affects only
  the wording ("Departs 10:15 AM GMT+9" beats the same moment rendered in a home
  zone you are not in). Only the digest needs a wall clock, so `user.timezone`
  now exists: it holds an IANA name rather than an offset (the name carries DST),
  is refreshed from the device when the app is opened and on returning to the
  foreground, and can be pinned by hand in Settings — a pinned zone is never
  silently overwritten by the next refresh, and there is a one-click reset back
  to the device's.
- **There are no quiet hours, on purpose.** A 05:00 reminder before a 06:00
  flight is the most valuable notification this app can send, and a rule that
  swallowed it would be a bug with a friendly name. The real worry — that 05:00
  is the first you hear of it — is answered by adding rather than suppressing:
  an event firing before about 07:00 local also appears in the previous
  evening's digest.
- Nothing is sent twice, including across overlapping or retried scheduled runs:
  a notification is claimed in a log table before it is sent, and a losing claim
  simply means another run already owns it. The claim is keyed on the event's
  instant rather than the booking id, which is what makes a rescheduled
  departure correctly re-arm instead of silently never notifying again.
- Notification payloads carry titles and times only — never confirmation or
  document numbers. A push payload is stored on a third-party push service and
  shows on a lock screen, so it is held to the same rules as the log stream.
  Tapping one opens the relevant day.
- Settings gained a Notifications section: enable or disable this device, the
  digest and its time, the global lead time, the timezone, the list of
  registered devices, and a **"send me a test notification"** button that stays
  as a permanent diagnostic. On iOS it degrades honestly rather than offering a
  button that cannot work — web push there needs iOS 16.4+ and the app installed
  to the home screen, so a Safari tab is shown the install steps instead, and a
  previously denied permission is explained rather than silently re-requested.
- This is the Worker's first scheduled trigger — a five-minute cron and a
  `scheduled()` handler. It sweeps a *window* rather than looking for "now",
  bounds how far it will catch up after a missed run (an overdue reminder sends;
  a much staler one is dropped with a log line, because a reminder for a flight
  that left forty minutes ago is worse than silence), and prunes subscriptions
  the push service reports as gone, which iOS relies on. The raw-email retention
  purge from #22, which until now had to ride along on request paths for want of
  a timer, runs there too. Adds `GET/PUT /api/notifications/preferences`,
  `PUT /api/notifications/timezone`,
  `GET/POST/DELETE /api/notifications/subscriptions`,
  `POST /api/notifications/test`,
  `GET/PUT /api/bookings/:bookingId/notification`,
  `PUT /api/trips/:tripId/notification`, and a D1 migration. Requires a VAPID
  keypair: `VAPID_PUBLIC_KEY` and `VAPID_SUBJECT` as vars, `VAPID_PRIVATE_KEY`
  as a Worker secret. Until they are set the sweep logs that it is unconfigured
  and takes no claims, so nothing is silently consumed.

## 0.8.0 — 2026-08-01

- Added booking editing. Every field a booking has — kind, title, location,
  both timestamps and their timezones, cost, confirmation number, status,
  travellers, and the per-kind details — can now be changed from an Edit
  button in the booking detail dialog, which reuses the same form as Add
  booking rather than a second one that could disagree with it. Adds
  `PUT /api/bookings/:bookingId`.
- Added excursion logistics to activities: pickup time, pickup location, how
  early to arrive, return time and return location are now first-class,
  editable fields, shown as their own block at the top of the booking detail
  dialog instead of a row in a JSON-shaped grid. Car bookings gained pickup
  and drop-off times alongside their existing locations.
- Taught the email parser to find those facts. A tour confirmation's "Pickup:
  1:30pm at Quarter Circle/West Side Parking Lot […] arrive 15 minutes before
  departure […] Approximate return time: 5:00" is now read out of the prose —
  and out of a calendar attachment's description — and used as the booking's
  location when the extractor found none. The model is asked for the same
  fields first and always wins; the scanner only fills gaps, and stands down
  entirely when one message describes more than one excursion.

- Added duplicate detection to trips, for the bookings a re-forwarded (or
  restated) confirmation email leaves behind: matching bookings are grouped on
  the trip page with the reason they matched, and can be merged into one — the
  survivor keeps its own values and fills its blanks from the others, inherits
  their travelers, the strongest status, and their source emails — or marked
  "not duplicates" so the group is never reported again. Adds
  `GET/POST /api/trips/:tripId/duplicates*`, `DELETE /api/bookings/:bookingId`,
  and a D1 migration.
- Added the same detection to the import review queue, so a re-forwarded
  confirmation is caught before it becomes a booking: a pending import that
  repeats an existing booking (or another import still in the queue) says so
  and names the trip, and accepting a confident match answers 409 until the
  reviewer chooses "Import anyway".
- Fixed duplicate detection treating the legs of one connecting itinerary as
  duplicates of each other — every leg of a ticket shares its record locator,
  so a shared confirmation number now has to be corroborated by the same name
  or the same departure minute.
- Fixed dialogs running off the bottom of the screen on mobile: the panel is
  now capped to the visible viewport, its body scrolls with the title and
  close control pinned above it, it clears the notch and home-indicator safe
  areas, it paints over the bottom tab bar, and the page behind it no longer
  scrolls while it is open.
- Added observability, so a failure is something you can look up rather than
  guess at. Every request now emits one JSON log line carrying a request id,
  the route pattern, the household and user ids, the status and how long it
  took — and returns that id as `X-Request-Id`, so a reported problem can be
  traced from the header alone. A 500 writes the real cause (class, message,
  stack) to the log while the client still gets only `Internal error`;
  previously it left no trace anywhere. Tenancy-scope bugs are logged in
  production too, instead of being silenced in the one environment that
  needed them. Emails, document numbers, confirmation values and raw message
  bodies are kept out of the log stream by a redacting logger with a test
  that asserts it. Reveals of a passport, Known Traveler, redress or
  confirmation number are now recorded in a new `audit_log` table and shown
  to household owners in Settings — who unmasked which record, and when,
  never the value itself. Adds `GET /api/audit/reveals` and a D1 migration.
- Fixed two nested trip routes that did not check the parent in their URL.
  Revealing a booking's confirmation number under a *different* trip's URL now
  answers 404 instead of succeeding (and the audit entry records the validated
  trip), and asking for the travellers of an unknown or other-household trip
  answers 404 instead of an empty list, matching the sibling bookings,
  itinerary and rollup routes.
- Fixed three places where a failure or a second writer could leave the
  database half-changed. Assigning a person to a booking now writes the
  booking and the trip roster in one transaction, so the two can no longer
  disagree about who is on a trip. Marking a forwarded email extracted or
  failed now confirms it actually changed the row, so two overlapping
  extractor runs can no longer both be told they won. And a forward address
  claimed by two households at the same instant now answers the loser with
  the same "already in use" message the ordinary check gives, instead of a
  server error.
- Fixed dates and amounts being validated differently depending on which write
  path you used. Creating a trip accepted "next tuesday", February 30th, or a
  range that ended before it began — all of which updating the same trip had
  always refused — and checklist due dates, dates of birth and passport
  expiries were never checked at all. A booking could be saved with a
  timestamp carrying no timezone, or one landing before it took off, and both
  a cost and a points total could be negative, which quietly subtracted from
  the trip's spend and points rollups. All of these are now the same 400 on
  every path, enforced in the repositories so the email-import path is covered
  too, and an imported booking whose extracted times or price cannot be
  trusted now arrives without them rather than not at all.
- Gave forwarded email an encryption and retention lifecycle. The raw message
  is now sealed at rest with the same envelope crypto and rotatable key ring
  that protect passport and confirmation numbers, and it no longer lives
  forever: the full text is kept for 7 days after a successful extraction and
  up to 30 days while an extraction is still queued or has failed, then
  redacted automatically — the sender, subject, status and the bookings
  extracted from it are kept. Purging is opportunistic (it rides on ingest and
  on import review, since the Worker has no cron trigger), rows written before
  this change stay readable as plaintext, Settings and the ingest activity
  dialog state the policy, and re-running extraction over a message whose
  window has passed answers 410 with the reason instead of silently finding
  nothing. Adds `POST /api/imports/:inboundEmailId/reextract` and a D1
  migration.
- Added editing to the import review queue, so an extraction can be corrected
  before it becomes a booking rather than after: an Edit button on every
  pending import opens the same form as Add booking, pre-filled from the
  draft, and every field it draws — kind, title, location, both timestamps and
  their timezones, confirmation number, cost and the per-kind details — is
  saved onto the draft and committed by the later accept. The queue's
  "Existing trip" picker is now ordered by how well each trip fits the imports
  currently selected — date containment first, then overlap, then the nearest
  gap in days, with a conservative destination match as a tie-break — and each
  option says why it is ranked where it is ("covers these dates · same
  destination"). Adds `PATCH /api/imports/drafts/:draftId`.
- Fixed a booking whose confirmation number can no longer be decrypted taking
  down far more than itself. Duplicate detection reads every booking on a trip
  at once, so one unreadable row — an envelope sealed under a key a rotation
  has since retired, or a value written before envelope encryption existed —
  turned both the trip's duplicates card and the whole import review queue into
  an Internal error, even though every other view of that same booking already
  degrades gracefully. Matching now treats an unreadable confirmation as no
  signal at all and keeps comparing on title, time and location, so the row
  cannot hide a real duplicate either; a duplicate group that cannot be
  rendered is dropped with a logged warning rather than shown half-built.
- Fixed a trip's "Day by day" summary rows opening the day view on the wrong
  day. Clicking Saturday took you to the day-by-day tab, but the tab then
  picked a day for itself — the trip's first day with anything on it for a
  past or future trip, today for one in progress — so the day you clicked was
  thrown away, and for a future trip every row led to the same place. The
  clicked date now comes along, and it comes along in the URL, as
  `#days:2026-10-08` beside the existing `#overview` and `#checklist`: the day
  survives a reload, Back returns to Overview rather than to whichever day the
  view had guessed, and the link can be sent to someone as "here's the wedding
  day". Paging with the arrows keeps the URL current without adding a history
  entry per day. A plain `#days` still means "you decide", exactly as before,
  and a date that this trip no longer has — a stale link, or a booking deleted
  since — quietly falls back to that same choice instead of showing an empty
  day.

## 0.7.0 - 2026-07-27

- Made Recent ingest activity entries clickable, opening a detail dialog with
  the bookings parsed from each email, their extracted details, and the
  stored message content.
- Replaced JSON dumps in the booking-details and ingest-activity dialogs with
  readable label–value rows, and made the booking dialog's confirmation
  number revealable in place.
- Fixed the ingest-activity status chips stretching into ovals next to
  multi-line subjects.
- Added actionable pending-import cards to Home and Trips, with draft
  selection and the same atomic create-trip workflow used by the Import page.
- Added a manual existing-trip selector for unmatched pending imports.
- Added booking details from overview and day cards, including parsed source
  email content and retained calendar artifacts.
- Moved booking prices out of Overview into a dedicated Costs tab with total,
  status, category, booking, points, and filterable day-by-day analysis.
- Added an existing-trip traveler picker so owners and adults can add people
  from the Travelers tab and immediately refresh the trip roster.
- Added optional traveler email and phone contact fields, including create,
  edit, API validation, clickable card display, and a D1 migration.
- Improved app performance by excluding authenticated APIs from service-worker
  caching, batching traveler joins, reusing trip-list requests, lazy-loading
  cost totals, and bounding long-trip chart rendering.

## 0.6.0 - 2026-07-27

- Added authenticated `.eml` file uploads alongside PDF itinerary uploads,
  preserving the original MIME message and sender/subject metadata while using
  the same ICS-first, AI-fallback draft extraction as forwarded email.
- Updated the Import page with one PDF/EML file picker, format-specific size
  guidance, and validation errors.
- Added end-to-end coverage showing PDF uploads, EML uploads, and authenticated
  email forwarding produce the same reviewable drafts.
- Added a pending-import review queue for uploads and forwarded email, grouped
  by source message with explicit accept and dismiss actions.
- Suggested an existing non-cancelled trip only when it uniquely contains an
  import's local date range; ambiguous or unmatched imports remain unassigned.
- Added multi-select trip creation that converts selected drafts into
  source-linked planned bookings in one atomic operation.

## 0.4.0 - 2026-07-24

- Added authenticated PDF itinerary uploads that convert documents with
  Workers AI, preserve an inbound audit record, and create reviewable booking
  drafts through the household's configured extraction provider.
- Replaced the Import placeholder with upload progress, extraction errors, and
  draft previews, while keeping imports unavailable to viewer roles.
- Hardened Workers AI response handling for valid JSON wrapped in Markdown
  fences or model prose without accepting malformed JSON.

## 0.3.1 - 2026-07-23

- Fixed legitimate forwarded-email rejection when Cloudflare omits its
  authentication-result headers by independently verifying aligned DKIM for
  exact-address allowlist entries.
- Kept explicit Cloudflare failures, domain-only fallback, unaligned or
  partial-body signatures, and DNS failures fail-closed; documented the
  production direct/forwarded/spoof smoke test.
- Added a bounded Worker-native RSA/SHA-256 verifier using Web Crypto and a
  fixed DNS-over-HTTPS resolver, with a clean dependency audit.

## 0.3.0 - 2026-07-23

- Added configurable Workers AI and Anthropic extraction providers, encrypted
  per-household Anthropic keys, model selection, and household prompt guidance.
- Added a paste-based extraction dry run and a metadata-only recent ingest
  activity feed to Settings.
- Added runtime fallback to Workers AI when saved Anthropic credentials cannot
  be used, while recording the provider that produced each AI draft.

## 0.2.0 - 2026-07-23

- Added `.ics`-first inbound-email extraction with a Workers AI JSON-mode
  fallback for plain-text, HTML-only, and attached forwarded confirmations,
  using the model configured per household in the app.
- Added transactional pending drafts and source-email provenance for extracted
  and accepted bookings.
- Added the Workers AI binding to every deployment environment and documented
  the required deploy-token permission.
