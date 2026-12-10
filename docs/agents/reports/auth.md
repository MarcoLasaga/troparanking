# Auth lane report — #6

Branch: `verify/anonymous-auth`
Worktree: `/home/lance/orca/workspaces/troparanking/verify-auth`
Date: 2026-12-10
Status: **complete** — `e2e/auth.spec.ts` passes 6/6 against real local Supabase Auth and Mailpit.

## Result

```text
Running 6 tests using 1 worker

  ✓ 1 anonymous session + board ownership with no email
  ✓ 2 "Keep your boards" promotes the guest and keeps board ownership
  ✓ 3 sign out, then magic-link sign-in from a fresh context restores the board
  ✓ 4 existing email signs into that account instead of duplicating the guest
  ✓ 5 invalid/expired link is readable and leaves no spinner
  ✓ 6 built client bundle has only the public key

  6 passed (19.7s)
```

## What the spec covers

1. **Anonymous guest** — a new browser context gets a real Supabase anonymous user
   (`is_anonymous: true`, no email), creates a board through the real UI, is the
   `owner` in `boards.owner_id` and `board_members.role`, and keeps the board
   across a reload with the same session. The header shows `Sign in`, never
   `Sign out`.
2. **"Keep your boards"** — a guest creates a board, submits
   `guest+<unique>@example.com` on `/signin`, and is promoted **on the same user
   id**. The board stays owned and listed. With email confirmations enabled the
   test reads the confirmation link from Mailpit and opens it; locally the
   provider auto-confirms (see caveat below).
3. **Cross-context/device restore** — signing out replaces the session with a new
   anonymous guest (the board disappears from that browser). A brand-new context
   (no cookies, no localStorage) requests a magic link for the same email, opens
   the real Mailpit message, and is signed back into the original account with
   the board restored.
4. **Existing email** — account A exists. Guest B with its own board enters A's
   email. `updateUser` returns `email_exists`; the page falls back to
   `signInWithOtp`, B opens the real Mailpit magic link, and ends up as A. B's
   board is **not** merged or duplicated (A is not a member of B's board; B's
   board stays owned by the orphaned guest). The pre-submit copy explaining this
   is asserted.
5. **Error handling** — a real GoTrue verify URL with a bad token redirects to
   `/boards#error=access_denied&error_code=otp_expired`. The app shows
   "That sign-in link is invalid or has expired. Request a new one.", still
   creates a usable guest session, and renders the page (no permanent spinner).
6. **Bundle** — a production `vite build` with only the local URL + anon key in
   the environment contains that public key, and does **not** contain the
   service-role JWT, a `sb_secret_…` value, `CLEANUP_SECRET`, its sentinel value,
   or `E2E_SUPABASE_SERVICE_ROLE_KEY`.

## Environment / evidence

- Local Supabase: `http://127.0.0.1:54321`, Mailpit `http://127.0.0.1:54324`
  (`/api/v1/messages`, `/api/v1/message/<id>`).
- Vite dev server for the run: `127.0.0.1:5176` (5173 was the developer dev
  server). GoTrue accepted `redirect_to=http://127.0.0.1:5176/boards` even though
  `additional_redirect_urls` lists only `http://localhost:5173`; the magic links
  redirect to the requested loopback origin.
- `GET /auth/v1/settings` reported `anonymous_users: true`,
  `email: true`, `mailer_autoconfirm: true`.
- `docker inspect supabase_auth_ranked` showed
  `GOTRUE_MAILER_AUTOCONFIRM=true` and `GOTRUE_URI_ALLOW_LIST=http://localhost:5173`.

## Defects

### Fixed — expired/invalid magic links were silent

Repro (before the fix): open
`/auth/v1/verify?token=bogus&type=magiclink&redirect_to=<app>/boards` in a fresh
context. Supabase redirects to `/boards#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired`.
`@supabase/auth-js` records that error during `_initialize()`, but
`supabase.auth.getSession()` only returns storage state and hides it. AuthProvider
then signed the visitor in anonymously, so the visitor silently became a new
guest with no explanation.

Fix (`src/hooks/useAuth.tsx`, `src/pages/SignInPage.tsx`): `readLinkError()`
reads `error`, `error_code`, and `error_description` from the URL fragment/query
before the client initializes, maps expired/invalid/OTP errors to a readable
message, and the message is surfaced on `/boards` (existing `authError`) and on
the `/signin` guest form. Valid links carry `access_token` and are left alone.
The fragment is intentionally not stripped because React StrictMode runs the
effect twice in development.

### Fixed — auto-confirmed linking showed a phantom "Check your email"

With `mailer_autoconfirm=true`, `updateUser({ email })` applies immediately and
no message is sent, but `SignInPage` still switched to "Check your email" for a
message that would never arrive. It now inspects the user returned by
`updateUser` and goes straight to the signed-in view when the account is already
permanent and the email is confirmed. With confirmations enabled the user stays
anonymous until the link is opened, so the "Check your email" screen still
appears as before.

## Gaps / follow-ups

1. **Local E2E cannot exercise the email-change confirmation.** Local
   `supabase/config.toml` leaves email confirmations off
   (`GOTRUE_MAILER_AUTOCONFIRM=true`), so `updateUser({ email })` on a guest is
   applied immediately and GoTrue sends **no** confirmation message. The spec
   therefore branches on `mailer_autoconfirm`: it reads and opens the Mailpit
   confirmation when confirmations are enabled (production behaviour), and
   otherwise asserts immediate promotion and records an annotation.
   To close the gap for local verification, add `[auth.email]
   enable_confirmations = true` (or an equivalent runner override) in a
   coordinated change; the auth container must be recreated, so this should not
   be flipped per-lane on the shared stack. The spec needs no change once the
   setting is on.
2. **Existing-account sign-in has no post-action explanation.** The pre-submit
   copy says an existing email signs into that account, but after the magic link
   the user lands on `/boards` with no notice that the guest's board was left
   behind. A query flag on the redirect (`/signin?account=existing`) and a
   sentence in the signed-in view would close the "UI explains what happened"
   part of #6. Left as a UX follow-up rather than changing the primary
   cross-device sign-in landing page in this verification lane.
3. **Guests are browser-bound.** Clearing site data or switching browsers loses
   an unlinked guest's boards. The Settings dialog already warns about this; the
   docs should state it plainly (text below).

## Commands run

```bash
npm install                        # up to date
npm run typecheck                  # pass
npm run typecheck:e2e              # pass
npm run build                      # pass (2063 modules, built in ~10s)

flock /home/lance/.tmp/ranked-e2e.lock -c \
  'E2E_PORT=5176 npm run test:e2e -- --workers=1 --project=desktop-chromium e2e/auth.spec.ts'
# 6 passed (19.7s)
```

The lock was held for the whole Playwright run. No `supabase stop`, no edits to
`BoardContext.tsx`, `playwright.config.ts`, `package.json`, or the shared docs.

## Proposed doc text for #16

### `README.md`

> **Guest sessions and keeping your boards.** A new visitor is signed in
> anonymously, so a board can be created and shared without an account. That
> guest session lives in this browser's local storage: clearing site data or
> switching browsers loses an unlinked guest's boards. Use **Sign in → Keep your
> boards** to attach an email to the same account; the boards stay yours. On
> another browser or phone, enter the same email and open the magic link to get
> them back. There is no password.

### `docs/TESTING.md`

> ## Auth end to end (real Supabase Auth + Mailpit)
>
> ```bash
> flock /home/lance/.tmp/ranked-e2e.lock -c \
>   'E2E_PORT=5176 npm run test:e2e -- --workers=1 --project=desktop-chromium e2e/auth.spec.ts'
> ```
>
> Use a free `E2E_PORT` when `5173` is already serving the app. The spec uses
> the local stack's real GoTrue instance (`http://127.0.0.1:54321`) and reads
> mail from **Mailpit** at `http://127.0.0.1:54324` (API:
> `/api/v1/messages`). It covers anonymous board ownership, `updateUser` email
> linking, sign-out, magic-link sign-in in a fresh context, the existing-email
> path, invalid/expired links, and a production bundle scan for privileged
> keys.
>
> **Local caveat:** `supabase/config.toml` leaves email confirmations off, so
> linking a *new* email to a guest is auto-confirmed and sends no message; the
> spec asserts that immediate promotion. Magic-link sign-in and the
> existing-email fallback always send real mail and are read from Mailpit. Set
> `[auth.email] enable_confirmations = true` and recreate the stack if you need
> to exercise the email-change confirmation locally.
>
> Last result (2026-12-10): **6 passed (19.7s)**, desktop-chromium, workers=1.

### `docs/ARCHITECTURE.md`

> `AuthProvider` restores the stored session with `supabase.auth.getSession()`
> and falls back to `signInAnonymously()`. A guest can attach an email with
> `updateUser({ email })`; an existing email is handled by the
> `signInWithOtp` fallback. Magic-link redirects land on `/boards` with the
> session in the URL fragment. Because `getSession()` hides URL-level auth
> errors from `@supabase/auth-js`, `useAuth` reads
> `error`/`error_code`/`error_description` before initialization and surfaces a
> readable message; a failed link still leaves the visitor with a working guest
> session.

### `SPEC.md`

> Anonymous sign-in, email linking ("Keep your boards"), magic-link
> cross-device sign-in, and invalid-link handling are verified end to end in
> `e2e/auth.spec.ts` against local Supabase Auth and Mailpit. The browser-bound
> guest session remains a product limitation; attaching an email is the only
> recovery path and is covered by the suite.
