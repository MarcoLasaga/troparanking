// Concatenates every migration into supabase/setup.sql so you can paste ONE file
// into the Supabase SQL Editor. Run with: npm run setup:sql
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'supabase');
const dir = join(root, 'migrations');
const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
const body = files.map((f) => `-- ===== ${f} =====\n${readFileSync(join(dir, f), 'utf8')}`).join('\n\n');
writeFileSync(join(root, 'setup.sql'), `-- RANKED: complete database setup (generated). Paste into Supabase -> SQL Editor -> Run.\n\n${body}\n`);
console.log(`Wrote supabase/setup.sql from ${files.length} migrations.`);
