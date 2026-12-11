# RANKED

**Everyone has a place. Some are just deeper than others.**

RANKED is a collaborative friend-ranking site. Create a board, upload pictures of your friends, rank them on a
tier board or an iceberg, and share a link so everyone can edit the same board live from their own device.

- Classic tier board and Iceberg view driven by **one shared dataset** (move someone in either view, the other updates)
- Real shared persistence in **Supabase Postgres**, live sync through **Supabase Realtime**, images in **Supabase Storage**
- Owner / Editor / Viewer roles enforced by **Row Level Security**, joined through hashed, revocable invitation links
- Guests need no sign-up (Supabase anonymous sessions)
- Presence, cosmetic activity feed, undo/redo, bulk upload, PNG export, duplicate board, light/dark theme

Stack: React, TypeScript, Vite, Tailwind CSS, dnd-kit, Framer Motion, Lucide, React Router, Zod, Supabase.

---

## Setup on Windows 11 + VS Code (about 15 minutes)

### 1. Extract the ZIP
Right-click `RANKED.zip` -> **Extract All...** -> choose a folder such as `C:\Projects`. You will get `C:\Projects\RANKED`.

### 2. Install Node.js (once)
Download the **LTS** installer from https://nodejs.org and run it with the defaults. Then open a new terminal and check:

```powershell
node -v
npm -v
```
`node -v` must print v18.18 or newer (v20 or v22 is ideal).

### 3. Open the folder in VS Code
VS Code -> **File -> Open Folder...** -> select the `RANKED` folder. Open the terminal with **Terminal -> New Terminal**
(or press Ctrl + `).

> If PowerShell says "running scripts is disabled", run this once and retry:
> `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`
> Or switch the terminal dropdown (the `v` next to `+`) to **Command Prompt**.

### 4. Install dependencies
```powershell
npm install
```

### 5. Create a Supabase project
1. Sign in at https://supabase.com and click **New project**. Pick a name, a database password (save it somewhere), and a region near you.
2. Wait until the project finishes provisioning.
3. Open **Project Settings -> API** and keep this page open. You need the **Project URL** and the **anon / publishable key**.

### 6. Enable guest sessions and Google sign-in
1. **Authentication -> Sign In / Providers -> Allow anonymous sign-ins**: ON. RANKED uses guest sessions so
   friends can join without creating accounts. (Authorization is still enforced in the database, see
   "Security model" below.)
2. **Authentication -> Sign In / Providers -> Google**: enable it and paste the Client ID and Client Secret
   from a Google Cloud **Web application** OAuth client.
   - Authorized JavaScript origin: your app origin, e.g. `http://localhost:5173` or `https://ranked.example`.
   - Authorized redirect URI: `https://YOUR-PROJECT-REF.supabase.co/auth/v1/callback`
     (locally `http://127.0.0.1:54321/auth/v1/callback`).
3. **Authentication -> Sign In / Providers -> Manual linking**: enable it. A guest keeps the boards made in
   this browser by linking Google to the same anonymous account, and `linkIdentity` requires manual linking.
4. **Authentication -> URL Configuration**: Site URL is your app origin; Additional Redirect URLs include
   `https://ranked.example/signin` and `https://ranked.example/boards`.
5. **Google Auth Platform -> Branding**: the app serves `/privacy` and `/terms`; use those URLs for the
   privacy policy and terms links. Replace the contact address in `src/lib/legal.ts` before publishing.

### 7. Run the database setup SQL
1. In Supabase open **SQL Editor -> New query**.
2. Open `supabase/setup.sql` in VS Code, copy everything, paste it into the editor, and click **Run**.
   You should see "Success. No rows returned".

This single file creates tables, constraints, indexes, triggers, the RPC functions, Row Level Security policies,
the **private `friend-images` storage bucket + storage policies**, the **storage cleanup queue**, and adds the
tables to the **`supabase_realtime` publication** (that is how Realtime is enabled). It is safe to re-run.

Check it worked:
- **Storage**: a bucket named `friend-images` exists and is **not** public.
- **Database -> Publications -> supabase_realtime**: `boards`, `board_members`, `tiers`, `friends`, `board_activity` are listed.
- **Realtime -> Settings**: **Allow public access** is **OFF** (confirmed on the hosted **Ranked** project, 2026-12-10). The board channel is private; Realtime Authorization
  policies are only enforced when public Realtime access is disabled. Leaving it on lets anyone who knows a board
  UUID join the channel even though the tables themselves stay protected.

`setup.sql` is generated from the files in `supabase/migrations/` (run `npm run setup:sql` after editing them).
If you use the Supabase CLI you can instead run `supabase link` and `supabase db push`.

### 7b. Deploy the storage cleanup worker

Image files are not deleted from the browser. Removed or replaced paths are queued in
`storage_cleanup_queue`; a scheduled Edge Function removes them with the service role.

```powershell
npx supabase link --project-ref YOUR-PROJECT-REF
npx supabase functions deploy cleanup-storage --no-verify-jwt
npx supabase secrets set CLEANUP_SECRET="YOUR-RANDOM-SECRET"
```

Then schedule `POST https://YOUR-PROJECT-REF.supabase.co/functions/v1/cleanup-storage` every minute
with the header `x-cleanup-secret: YOUR-RANDOM-SECRET`. Use **Dashboard -> Cron** or the SQL template in
`supabase/functions/cleanup-storage/cron.sql.example`. See
`supabase/functions/cleanup-storage/README.md` for details.

After the first deploy, run one reconciliation pass to find files orphaned before the queue existed:

```powershell
curl.exe -X POST -H "x-cleanup-secret: YOUR-RANDOM-SECRET" "https://YOUR-PROJECT-REF.supabase.co/functions/v1/cleanup-storage?reconcile=1"
```

Repeat until the response says `"reconciled": 0`. The cron template also schedules this once a day.

If you skip this step the app still works, but deleted image files remain in the private bucket.

### 8. Configure environment variables
In the VS Code terminal (Command Prompt syntax; in PowerShell use `Copy-Item .env.example .env`):

```powershell
copy .env.example .env
```
Open `.env` and fill in:

```
VITE_SUPABASE_URL=https://YOUR-PROJECT-REF.supabase.co
VITE_SUPABASE_ANON_KEY=YOUR-ANON-PUBLIC-KEY
```
Never use the `service_role` key. Check your file with:

```powershell
npm run check:env
```

### 9. Start the app
```powershell
npm run dev
```
Open http://localhost:5173. Click **Create a Board**, add friends, then **Share** to create an invitation link
and open it in another browser or on your phone. To try it on a phone on the same Wi-Fi, use the `Network:` address Vite prints.

### 10. Build for production
```powershell
npm run build
npm run preview
```
The production site is generated in `dist/`.

### 11. Deploy
See `docs/DEPLOYMENT.md` for the full checklist (host settings, Auth URLs, post-deploy verification, rollback).

**Vercel** (simplest): push the project to GitHub -> https://vercel.com -> **Add New -> Project** -> import the repo ->
add the two environment variables (`VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`) -> **Deploy**. `vercel.json` already
rewrites all routes to `index.html`, which invitation links (`/join/...`) and board links (`/b/...`) need, and sends
`Referrer-Policy: no-referrer`.

**Netlify**: build command `npm run build`, publish directory `dist`, add the same two variables. `public/_headers`
sends `Referrer-Policy: no-referrer`; add an SPA redirect (`/* /index.html 200`) if needed.

After deploying, in Supabase **Authentication -> URL Configuration** set **Site URL** to your deployed URL and add
`<deployed-url>/signin` and `<deployed-url>/boards` as additional redirect URLs for Google sign-in.

---

## How it works

| Piece | What it does |
|---|---|
| `boards`, `tiers`, `friends` | The shared ranking. `friends.tier_id = NULL` means Not ranked. Positions are fractional indexes, so two people moving different cards do not overwrite each other; automatic respacing locks the container so a move that races it still survives. |
| `board_members` | Who may do what (owner / editor / viewer). Written only by SQL functions. Exactly one owner membership exists per board and must match `boards.owner_id`. |
| `board_invitations` | The invitation row stores only a SHA-256 **hash** of each token. Links last 72 hours by default (per-link override), can be capped at 1–100 joins, and can be revoked (optionally removing everyone who joined through them). The idempotency log briefly caches a replay result that includes the raw token for the newly created link; that log is never client-readable and is bounded by `prune_mutation_log`. |
| `board_activity` | A cosmetic feed of recent changes, not an audit log. Genuinely server-verified friend/tier/member events are distinct; randomize, clear, restore and tier-reorder summaries are all one generic `layout_applied` action. |
| `storage_cleanup_queue` | Removed/replaced image paths. A scheduled `cleanup-storage` Edge Function deletes them with the service role. A reconcile mode finds files orphaned before the queue existed. The browser never deletes files directly. Deletion is **eventual**: objects remain in the private bucket until the worker runs, so deploy and schedule it (step 7b). |
| Storage bucket `friend-images` | Private. Images are shown through short-lived signed URLs, and only members of the board can sign them. |
| Realtime channel `board:<id>` | Row changes + Presence. The channel is **private**; `realtime.messages` RLS only lets board members read or track presence. |

### Activity feed

The activity panel is for orientation, not audit or moderation. Any editor can trigger a layout summary, and
the database stores those as the generic `layout_applied` action with a server-derived count; the browser cannot
choose the action name or metadata. Friend, tier and member events written by triggers/RPCs stay distinct, but
the feed is not tamper-evident and should not be used to prove who did what. The panel loads the newest 100 rows
and **Load older activity** pages backwards by the stable `id` cursor. `board_activity.metadata` is a bounded
object (16 KiB, Task 08), and `prune_board_activity(p_days)` (service-role only, 7–3650 days, default 365) is
available for retention; see `supabase/snippets/board-activity-retention.sql.example`.

Conflict handling: friend/tier content edits and their undo/redo carry a `version`; a stale save is rejected and the
dialog tells you someone else changed it, instead of overwriting the newer value. Moves are last-writer-wins per card. After a reconnect the app refetches the board so nothing missed is lost.
Failed network writes are retried with backoff, then reverted in the UI and shown as **Not saved**; the "Saved" indicator
only appears after the database confirmed the write. Mutating actions carry a request id, so a retry replays the first
result instead of creating a second board/friend/tier/invitation; direct edits re-read the row after a lost response.
Uploads reuse the same generated path, so a retry does not fail with 409.

## Security model

- The anon key in the browser can do nothing without a session; every table has RLS enabled and `anon` has no table privileges.
- Knowing a board UUID grants no rows, no images, and no presence. Access requires a row in `board_members`, obtained through a valid invitation token; the Realtime channel is private and its policies check membership. Ephemeral cursor and drag broadcasts are authorized by the same predicate; see `docs/LIVE_COLLABORATION.md`.
- The online avatars use a private Realtime channel (`board:<id>`) and `realtime.messages` RLS, so only members of that
  board can read or publish presence. Presence is cached per connection: removing a member takes effect when their
  channel reconnects or their JWT is refreshed, not instantly. Keep access tokens short-lived (Supabase's default is
  one hour); see `docs/REALTIME_PRESENCE.md`.
- Invitation links default to 72 hours with a per-link expiry override and an optional 1–100 join cap. A viewer who redeems an editor link is upgraded to editor; a link never demotes an editor or the owner, and an upgrade does not consume a join. Tokens travel only in the `/join/:token` path (never a query string or logs); the app sends `Referrer-Policy: no-referrer` and stores only the token hash.
- Viewers cannot write (RLS + function checks). Only owners can create/revoke invitations, change roles, remove people, delete the board.
- Ownership can be transferred in **Settings -> People** to another existing member. The previous owner stays as an editor. A board always has exactly one owner, enforced by a deferred database constraint.
- Deleting an account that still owns a board is blocked (foreign key `RESTRICT`) until ownership is transferred or the board is deleted.
- The only service-role usage is inside the `cleanup-storage` Edge Function; it runs server-side and only deletes queued, unreferenced paths.
- No service-role key is used in the browser.
- Guest sessions are tied to the browser. If a guest clears site data they lose access to boards they own. In
  **Settings -> Keep your boards on every device** a guest can link a Google account to keep their account.

## Features and notes

- **Undo / redo** (Ctrl+Z / Ctrl+Shift+Z) covers card moves, tier edits and reorders, randomize and clear. Deleting a tier clears the history.
- **Clear rankings** moves everyone back to Not ranked (tiers and pictures stay). It is undoable.
- **Duplicate board** copies tiers, friends, and picture files into a new board you own.
- **Transfer ownership** in Settings -> People makes another member the owner; you stay on the board as an editor.
- **Export PNG** renders the current view (Classic or Iceberg) with the title. Pictures need to be loaded first.
- Keyboard: focus a card, press **E** to edit or **Space** to pick it up and move it with the arrow keys.
- Limits: 50 boards per owner, 500 friends and 30 tiers per board, 250 MB of referenced images per board, 60 write operations per minute per user, 100 friends per bulk add, 25 active invitation links per board (each 72-hour default, optional 1–100 join cap), 5 MB per stored image (uploads are resized to 900 px automatically).

### Limits and quotas

The numbers are enforced in the database, not just in the browser. They are verified locally
and against the canonical hosted project (2026-12-10), including the concurrent cap races and
the per-minute write limit.

| Limit | Value | Enforced by |
|---|---|---|
| Boards per owner | 50 | `create_board` / `duplicate_board` with an advisory lock |
| Friends per board | 500 | `add_friends` and a `friends` insert trigger |
| Tiers per board | 30 | `add_tier` and a `tiers` insert trigger |
| Referenced image storage per board | 250 MB (262,144,000 bytes) | `add_friends`, image-path triggers, and the client pre-check |
| Writes per user | 60 per fixed one-minute window | every mutating RPC plus direct-write triggers |

- **Grandfathering:** existing boards above a cap keep every row and can still be edited. Only writes that would add more of the capped resource are blocked. No migration deletes data.
- **Storage accounting:** the 250 MB cap counts only images referenced by `friends.image_path`; sizes come from `storage.objects`. A static SPA cannot stop the Storage upload itself before it happens. The browser calls `get_board_quota()` first and skips an over-limit batch, and the database rejects the write when the image is attached to a friend. An upload that loses the race is unreferenced, does not count for the board, and is removed by the normal cleanup/reconcile worker. The window is therefore eventual, but a board can never keep more than 250 MB of referenced images.
- **Rate limit:** 60 write operations per user per fixed minute. Mutating RPCs each consume one operation; direct table writes (friend moves/renames, tier edits, board edits/deletes) go through a row trigger that consumes one operation per statement. A retried request id does not consume a second operation.
- **Errors:** `board_limit_reached`, `friend_limit_reached`, `tier_limit_reached`, `storage_limit_reached`, and `rate_limited`. The UI maps each to a toast such as “This board already has the maximum of 500 friends. Remove someone before adding more.” or “Too many changes in a minute. Wait a moment and try again.”

## Project structure

```
src/components/{board,collaboration,layout,ui}   UI building blocks
src/hooks/            auth, theme, board state + realtime + signed URLs
src/lib/              Supabase client, typed API wrappers, images, export, validation
src/pages/            Landing, Boards, Board, Join, NotFound
supabase/migrations/  schema, functions, RLS, storage + realtime
supabase/functions/cleanup-storage/  queued image deletion worker
supabase/tests/       SQL regression suite (stubbed Supabase, via Docker)
supabase/setup.sql    all migrations in one paste-able file (generated)
supabase/seed.sql     optional sample board
docs/                 architecture and test report
```

## Troubleshooting

- **"Anonymous sign-ins are disabled"**: step 6.
- **"Google sign-in is not enabled"**: enable the Google provider and manual linking in step 6.
- **"permission denied" / "function ... does not exist"**: the SQL from step 7 has not been run on this project.
- **Pictures stay grey**: check the `friend-images` bucket exists and the storage policies ran (step 7).
- **Deleted pictures remain in Storage**: deploy and schedule the `cleanup-storage` worker (step 7b), then check `storage_cleanup_queue` for `last_error`. For files created before the queue existed, run the `?reconcile=1` pass once.
- **Realtime shows "Reconnecting" forever**: check the five tables are in the `supabase_realtime` publication, and that your network allows WebSockets.
- **Blank page after deploy on refresh**: the host must rewrite unknown paths to `index.html` (already configured for Vercel and Netlify).

See `docs/TESTING.md` for exactly what has and has not been verified.
