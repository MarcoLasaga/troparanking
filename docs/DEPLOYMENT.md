# Deployment checklist — static SPA

**Current status (2026-12-10):** not deployed. No Vercel/Netlify credentials are configured in this environment.
The hosted Supabase project is fully migrated and verified; the remaining step is choosing a static host.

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

## 4. Supabase Auth URL configuration

In Supabase **Authentication → URL Configuration**:

- **Site URL:** the deployed origin, e.g. `https://ranked.example`.
- **Additional Redirect URLs:** the deployed origin and `/boards`, e.g.
  `https://ranked.example/boards` (magic links redirect there).

The hosted `Ranked` project has **anonymous sign-ins enabled** (verified 2026-12-10), so guests can use the app
without signing up. For any new project, enable **Authentication → Sign In / Providers → Allow anonymous sign-ins**
(README step 6).

## 5. Post-deploy verification

- [ ] `GET /` returns the app.
- [ ] Deep link `GET /b/<uuid>` returns the app (SPA rewrite works).
- [ ] Invitation link `GET /join/<token>` returns the app and sends `Referrer-Policy: no-referrer`.
- [ ] The browser bundle contains only the anon key; search the built assets for `service_role`, `sb_secret`,
      or the service key prefix.
- [ ] Create a board; defaults appear.
- [ ] Upload a real image; the signed URL renders and the image survives refresh.
- [ ] Move a card in Classic and Iceberg; refresh; confirm persistence.
- [ ] Open a second browser/session; confirm Realtime row updates and Presence.
- [ ] Create a viewer link and an editor link; confirm viewer read-only, then viewer→editor upgrade.
- [ ] Replace and delete an image, then delete the board; confirm `storage_cleanup_queue` drains and the objects
      disappear through the hosted worker/cron.
- [ ] Mobile viewport has no horizontal overflow.
- [ ] Browser console has no errors.

## 6. Rollback

- Redeploy the previous static build from the host dashboard.
- Database migrations are additive and already applied; do not roll them back unless a new migration is required.
- The storage cleanup worker and cron are already live and do not depend on the static host.
