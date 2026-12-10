// Guards the D6 option-B contract: the activity feed is cosmetic, not an audit
// log, and the UI no longer advertises privileged layout events. Run by
// scripts/test-sql.sh after the database checks.
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => readFileSync(join(root, file), 'utf8');

const docs = ['README.md', 'SPEC.md'].map((file) => [file, read(file)]);
const copy = read('src/components/collaboration/ActivityPanel.tsx');
const landing = read('src/pages/LandingPage.tsx');
const describe = read('src/lib/describeActivity.ts');
const board = read('src/hooks/BoardContext.tsx');

const failures = [];
const reject = (file, text, pattern) => {
  if (pattern.test(text)) failures.push(`${file} still matches ${pattern}`);
};
const require = (file, text, phrase) => {
  if (!text.includes(phrase)) failures.push(`${file} does not contain "${phrase}"`);
};

for (const [file, text] of docs) {
  reject(file, text, /cannot be forged|unforgeable|forged from the browser/i);
  require(file, text, 'cosmetic');
}
require('README.md', read('README.md'), 'not an audit');
require('ActivityPanel.tsx', copy, 'not an audit log');
require('LandingPage.tsx', landing, 'cosmetic');
require('describeActivity.ts', describe, "'layout_applied'");
reject('describeActivity.ts', describe, /rankings_(randomized|cleared|restored)|tiers_reordered/);
reject('BoardContext.tsx', board, /rankings_(randomized|cleared|restored)/);

if (failures.length) {
  for (const failure of failures) console.error(`FAIL: ${failure}`);
  process.exit(1);
}
console.log('Activity copy is cosmetic and no longer claims an unforgeable audit trail.');
