// Vitest globalSetup: gives the whole test run one temporary root.
//
// It creates a directory that is unique to this run and points TMPDIR, TMP and
// TEMP at it. Workers are forked after this runs and inherit the environment,
// so every tmpdir() in a test file (scratch stores, approval and session
// directories) lands inside the root, whether or not the test cleans up after
// itself. The teardown removes that one directory. A file that fails to load
// never reaches its afterAll hook and a killed worker runs no exit handler, so
// the cleanup lives in the main process, which outlives all workers.
//
// Only the directory created below is ever removed, never a glob over the
// system temp directory, so a parallel run (by anyone) is not affected.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export default function setup(): () => void {
  const root = mkdtempSync(join(tmpdir(), 'ontofelia-semantic-memory-run-'));
  const previousTmp = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP };
  process.env.TMPDIR = root;
  process.env.TMP = root;
  process.env.TEMP = root;
  const remove = (): void => {
    for (const [key, value] of Object.entries(previousTmp)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  };
  // Vitest ends the main process without running the teardown when a worker
  // dies abruptly (SIGKILL, out of memory). The exit handler covers that case;
  // removal is idempotent. It is prepended because Vitest's own exit handler
  // calls process.exit() again, which skips every listener registered after it.
  process.prependOnceListener('exit', remove);
  return remove;
}
