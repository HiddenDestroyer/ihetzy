// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// Lets `node --test test/venue-api/` run this suite (same pattern as test/ops/all.ts): the test runner loads the
// directory as a module (package.json "main"). Under a glob run the *.test.ts files are picked up directly, so this
// file then imports nothing (no double run).
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const entry = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (entry === here || entry === path.join(here, 'package.json')) {
  for (const f of fs.readdirSync(here).filter((n) => n.endsWith('.test.ts')).sort()) await import(path.join(here, f));
}
