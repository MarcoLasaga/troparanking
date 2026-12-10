# Deployment checklist — static SPA

**Current status (2026-12-10):** deployed at https://troparanking.vercel.app. The Vercel
project builds the private fork `TrishchanJimenez/troparanking`; the canonical
`MarcoLasaga/troparanking` repo is not owned by the deploying account. Push `main` to the
`fork` remote to trigger a deploy (the checkout has both `origin` and `fork` configured).
The hosted Supabase project is fully migrated (through `20261210000015`), and the checklist in
section 5 passed on 2026-12-10 against commit `2103cbd`.

The app is a Vite SPA. Any host that serves `dist/` and rewrites unknown routes to `index.html` works.

## 1. Build

```bash
npm ci
npm run typecheck
npm run build
```

The production output is `dist/`.

## 2. Environment variables

Set only these in the host's project settings:

| Variable | Value |
|---|---|
| `VITE_SUPABASE_URL` | `https://fdtgvcgrmctivtozorqz.supabase.co` |
| `VITE_SUPABASE_ANON_KEY` | the project's anon/publishable key |

- Never set `SUPABASE_SERVICE_ROLE_KEY`, `SERVICE_ROLE_KEY`, `SUPABASE_SECRET_KEY`, or any secret key in a
  `VITE_` variable. Anything with `VITE_` is bundled into the browser.
- Do not commit `.env`.

## 3. Host configuration

### Vercel

1. Import the repository as a new project.
2. Framework preset: Vite. Build command: `npm run build`. Output directory: `dist`.
3. Add the two environment variables above for Production (and Preview if desired).
4. Deploy. `vercel.json` already provides:
   - SPA rewrite: every path → `/index.html`
   - `Referrer-Policy: no-referrer` on all responses

### Netlify

1. Build command: `npm run build`; publish directory: `dist`.
2. Add the two environment variables.
3. Deploy. `public/_headers` supplies `Referrer-Policy: no-referrer`; add an SPA redirect
   (`/* /index.html 200`) if it is not already present in `public/_redirects`.

## 4. Supabase Auth configuration

In Supabase **Authentication → Sign In / Providers**:

- Enable **Google** with the Client ID and Client Secret from a Google Cloud **Web application**
  OAuth client. Its Authorized redirect URI is
  `https://YOUR-PROJECT-REF.supabase.co/auth/v1/callback`.
- Enable **Manual linking**. Guests keep the boards made in their browser by linking Google to
  the same anonymous account, and `linkIdentity()` requires this setting.
- Keep **Allow anonymous sign-ins** enabled.

In **Authentication → URL Configuration**:

- **Site URL:** the deployed origin, e.g. `https://ranked.example`.
- **Additional Redirect URLs:** the deployed origin, `/signin`, and `/boards`, e.g.
  `https://ranked.example/signin` and `https://ranked.example/boards` (the Google round trip
  returns to `/signin`).

The app serves `/privacy` and `/terms`; use those URLs in **Google Auth Platform → Branding**
and replace the contact address in `src/lib/legal.ts` before publishing.

The hosted `Ranked` project has **anonymous sign-ins enabled** (verified 2026-12-10), so guests can use the app
without signing up. For any new project, enable **Authentication → Sign In / Providers → Allow anonymous sign-ins**
(README step 6).

## 5. Post-deploy verification

Verified 2026-12-10 against the Vercel deployment with a temporary deployed-mode Playwright
spec driving the real UI (Chromium, desktop and a 390 px viewport), plus `curl` for the HTTP
checks. The hosted Auth API rate-limits repeated anonymous sign-ups, so a single clean pass
is the meaningful result; re-running immediately can fail with `over_request_rate_limit`
before the app boots.

- [x] `GET /` returns the app.
- [x] Deep link `GET /b/<uuid>` returns the app (SPA rewrite works).
- [x] Invitation link `GET /join/<token>` returns the app and sends `Referrer-Policy: no-referrer`.
- [x] The browser bundle contains only the anon key; search the built assets for `service_role`, `sb_secret`,
      or the service key prefix. (The only `sb_secret_` hit is supabase-js's own key-type detector.)
- [x] Create a board; defaults appear.
- [x] Upload a real image; the signed URL renders and the image survives refresh.
- [x] Move a card in Classic and Iceberg; refresh; confirm persistence.
- [x] Open a second browser/session; confirm Realtime row updates and Presence.
- [x] Create a viewer link and an editor link; confirm viewer read-only, then viewer→editor upgrade.
- [x] Replace and delete an image, then delete the board; confirm `storage_cleanup_queue` drains and the objects
      disappear through the hosted worker/cron. (The old signed URLs stopped resolving within the poll window.)
- [x] Mobile viewport has no horizontal overflow.
- [x] Browser console has no errors.

## 6. Rollback

- Redeploy the previous static build from the host dashboard.
- Database migrations are additive and already applied; do not roll them back unless a new migration is required.
- The storage cleanup worker and cron are already live and do not depend on the static host.
