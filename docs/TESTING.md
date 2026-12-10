# Test report

Environment: Linux sandbox, Node 20+, PostgreSQL 16, headless Chromium (Playwright). **No real Supabase project was available.**

## Verified by actually running it
| Area | Result |
|---|---|
| `npm install`, `tsc` (strict), `vite build` | pass |
| `supabase/setup.sql` on PostgreSQL 16 (with stubbed `auth`/`storage` schemas and roles) | applies cleanly, twice-run safe (idempotent statements) |
| Board creation creates owner membership + 6 default tiers | pass |
| Bulk add logs one activity entry, a move logs one entry, tier delete logs one entry | pass |
| Invitation tokens are not stored in plaintext (only hashes) | pass |
| Stranger sees no boards; editor can move cards; editor cannot create invitations, read invitations, delete the board, write members or activity directly | pass |
| Viewer can read, cannot move, add friends, insert tiers or reorder tiers | pass |
| Bogus token rejected; revoked token rejected; revoke-and-remove-members removes the editor and he loses access | pass |
| Cross-board tier assignment and cross-board image path rejected | pass |
| Layout RPC, tier reorder, tier delete, duplicate board, `anon` role has no table or function access | pass |
| UI in headless Chromium against a **mocked** Supabase HTTP API: landing, create dialog, board load, 6 tiers + Not ranked, friend dialog, activity panel | pass |
| Dragging a card to another tier sends the expected update; UI reflects it | pass |
| Same data in Iceberg (card moved in Classic appears in the S layer; a drag in Iceberg sends the update) | pass |
| Network failure: drag reverts, indicator shows "Not saved", toast appears | pass |
| Mobile viewport (390 px): no horizontal overflow, dock layout, iceberg scaled | pass |
| Light/dark theme toggle, no console errors | pass |
| PNG export (Classic and Iceberg) downloads a correct image | pass |

## Not verified (needs your Supabase project)
- Real Supabase Realtime WebSocket delivery between two browsers, and Presence counts.
- Real Storage upload, signed URLs, and image appearance on other devices (also image CORS in PNG export with real pictures).
- Supabase anonymous sign-in, the storage policies on the hosted `storage.objects` table, and email linking.
- Touch-drag on physical phones (the touch sensor is configured: 200 ms press-and-hold; not exercised on a device).
- Deployment to Vercel/Netlify.

Suggested manual check once configured: create a board in one browser, open the invite link in a second browser (or a phone), move a
card in each and confirm both update; change the title; upload pictures; revoke the link; open the board as a viewer and confirm it is read-only.
