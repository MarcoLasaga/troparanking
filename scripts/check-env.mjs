// Quick sanity check for your .env file. Run with: npm run check:env
import { existsSync, readFileSync } from 'node:fs';

if (!existsSync('.env')) {
  console.error('No .env file found. Copy .env.example to .env and fill it in.');
  process.exit(1);
}
const env = Object.fromEntries(
  readFileSync('.env', 'utf8').split(/\r?\n/).filter((l) => l && !l.startsWith('#')).map((l) => {
    const i = l.indexOf('=');
    return [l.slice(0, i).trim(), l.slice(i + 1).trim()];
  }),
);
let ok = true;
if (!/^https:\/\/[a-z0-9-]+\.supabase\.co\/?$/.test(env.VITE_SUPABASE_URL ?? '')) {
  console.error('VITE_SUPABASE_URL should look like https://<project-ref>.supabase.co'); ok = false;
}
const key = env.VITE_SUPABASE_ANON_KEY ?? '';
if (key.length < 20 || key.includes('your-anon')) { console.error('VITE_SUPABASE_ANON_KEY is missing.'); ok = false; }
try {
  const payload = JSON.parse(Buffer.from(key.split('.')[1] ?? '', 'base64url').toString());
  if (payload.role === 'service_role') { console.error('STOP: that is the service_role key. Use the anon/public key.'); ok = false; }
} catch { /* publishable keys (sb_publishable_...) are not JWTs, that is fine */ }
console.log(ok ? 'Environment looks good.' : 'Fix the problems above and run this again.');
process.exit(ok ? 0 : 1);
