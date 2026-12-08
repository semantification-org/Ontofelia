#!/usr/bin/env node
// Print the CHANGELOG.md section of one version, without its heading line.
//
//   node scripts/extract-changelog.mjs 0.1.0
//
// Exits 1 with a message on stderr when the section is missing or empty, so a
// release job cannot publish blank notes.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const version = (process.argv[2] ?? '').replace(/^v/, '');
if (!version) {
  console.error('usage: extract-changelog.mjs <version>');
  process.exit(1);
}

const file = join(dirname(fileURLToPath(import.meta.url)), '..', 'CHANGELOG.md');
const lines = readFileSync(file, 'utf8').split(/\r?\n/);

const isHeading = (line) => /^## \[/.test(line);
const start = lines.findIndex((line) => {
  const m = /^## \[([^\]]+)\]/.exec(line);
  return m !== null && m[1] === version;
});
if (start === -1) {
  console.error(`CHANGELOG.md has no section for version ${version}`);
  process.exit(1);
}

let end = lines.findIndex((line, i) => i > start && isHeading(line));
if (end === -1) end = lines.length;

const body = lines.slice(start + 1, end).join('\n').trim();
if (body === '') {
  console.error(`The CHANGELOG.md section for version ${version} is empty`);
  process.exit(1);
}
process.stdout.write(body + '\n');
