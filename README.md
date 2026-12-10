# RANKED

**Everyone has a place. Some are just deeper than others.**

RANKED is a collaborative friend-ranking site. Create a board, upload pictures of your friends, rank them on a
tier board or an iceberg, and share a link so everyone can edit the same board live from their own device.

- Classic tier board and Iceberg view driven by **one shared dataset** (move someone in either view, the other updates)
- Real shared persistence in **Supabase Postgres**, live sync through **Supabase Realtime**, images in **Supabase Storage**
- Owner / Editor / Viewer roles enforced by **Row Level Security**, joined through hashed, revocable invitation links
- Guests need no sign-up (Supabase anonymous sessions)
- Presence, activity history, undo/redo, bulk upload, PNG export, duplicate board, light/dark theme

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

### 6. Allow guest (anonymous) sign-ins
**Authentication -> Sign In / Providers** -> turn on **Allow anonymous sign-ins** -> Save.
RANKED uses these guest sessions so friends can join without creating accounts.
(Authorization is still enforced in the database, see "Security model" below.)

### 7. Run the database setup SQL
1. In Supabase open **SQL Editor -> New query**.
2. Open `supabase/setup.sql` in VS Code, copy everything, paste it into the editor, and click **Run**.
   You should see "Success. No rows returned".

This single file creates tables, constraints, indexes, triggers, the RPC functions, Row Level Security policies,
the **private `friend-images` storage bucket + storage policies**, and adds the tables to the
**`supabase_realtime` publication** (that is how Realtime is enabled). It is safe to re-run.

Check it worked:
- **Storage**: a bucket named `friend-images` exists and is **not** public.
- **Database -> Publications -> supabase_realtime**: `boards`, `board_members`, `tiers`, `friends`, `board_activity` are listed.

`setup.sql` is generated from the files in `supabase/migrations/` (run `npm run setup:sql` after editing them).
If you use the Supabase CLI you can instead run `supabase link` and `supabase db push`.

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
**Vercel** (simplest): push the project to GitHub -> https://vercel.com -> **Add New -> Project** -> import the repo ->
add the two environment variables (`VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`) -> **Deploy**. `vercel.json` already
rewrites all routes to `index.html`, which invitation links (`/join/...`) and board links (`/b/...`) need.

**Netlify**: build command `npm run build`, publish directory `dist`, add the same two variables. `public/_redirects` handles routing.

After deploying, in Supabase **Authentication -> URL Configuration** set **Site URL** to your deployed URL
(only needed for the optional "link an email to my guest account" feature).

---

## How it works

| Piece | What it does |
|---|---|
| `boards`, `tiers`, `friends` | The shared ranking. `friends.tier_id = NULL` means Not ranked. Positions are fractional indexes, so two people moving different cards never overwrite each other. |
| `board_members` | Who may do what (owner / editor / viewer). Written only by SQL functions. |
| `board_invitations` | Only a SHA-256 **hash** of each token is stored. Links expire and can be revoked (optionally removing everyone who joined through them). |
| `board_activity` | Written by database triggers, so history cannot be forged from the browser. |
| Storage bucket `friend-images` | Private. Images are shown through short-lived signed URLs, and only members of the board can sign them. |
| Realtime channel `board:<id>` | Row changes + Presence (the "online" avatars show real connections). |

Conflict handling: friend/tier edits carry a `version`; a stale save is rejected and the dialog tells you someone else
changed it. Moves are last-writer-wins per card. After a reconnect the app refetches the board so nothing missed is lost.
Failed network writes are retried with backoff, then reverted in the UI and shown as **Not saved**; the "Saved" indicator
only appears after the database confirmed the write.

## Security model

- The anon key in the browser can do nothing without a session; every table has RLS enabled and `anon` has no table privileges.
- Knowing a board UUID grants nothing. Access requires a row in `board_members`, obtained through a valid invitation token.
- Viewers cannot write (RLS + function checks). Only owners can create/revoke invitations, change roles, remove people, delete the board.
- No service-role key is used anywhere in this project.
- Guest sessions are tied to the browser. If a guest clears site data they lose access to boards they own. In
  **Settings -> Keep access on other devices** a guest can link an email to keep their account.

## Features and notes

- **Undo / redo** (Ctrl+Z / Ctrl+Shift+Z) covers card moves, tier edits and reorders, randomize and clear. Deleting a tier clears the history.
- **Clear rankings** moves everyone back to Not ranked (tiers and pictures stay). It is undoable.
- **Duplicate board** copies tiers, friends, and picture files into a new board you own.
- **Export PNG** renders the current view (Classic or Iceberg) with the title. Pictures need to be loaded first.
- Keyboard: focus a card, press **E** to edit or **Space** to pick it up and move it with the arrow keys.
- Limits: 50 boards per owner, 100 friends per bulk add, 25 active invitation links per board, 5 MB per stored image (uploads are resized to 900 px automatically).

## Project structure

```
src/components/{board,collaboration,layout,ui}   UI building blocks
src/hooks/            auth, theme, board state + realtime + signed URLs
src/lib/              Supabase client, typed API wrappers, images, export, validation
src/pages/            Landing, Boards, Board, Join, NotFound
supabase/migrations/  schema, functions, RLS, storage + realtime
supabase/setup.sql    all migrations in one paste-able file (generated)
supabase/seed.sql     optional demo board
docs/                 architecture and test report
```

## Troubleshooting

- **"Anonymous sign-ins are disabled"**: step 6.
- **"permission denied" / "function ... does not exist"**: the SQL from step 7 has not been run on this project.
- **Pictures stay grey**: check the `friend-images` bucket exists and the storage policies ran (step 7).
- **Realtime shows "Reconnecting" forever**: check the five tables are in the `supabase_realtime` publication, and that your network allows WebSockets.
- **Blank page after deploy on refresh**: the host must rewrite unknown paths to `index.html` (already configured for Vercel and Netlify).

See `docs/TESTING.md` for exactly what has and has not been verified.
