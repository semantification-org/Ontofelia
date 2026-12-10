/**
 * Regression guard: the build lock covers the directory a build really targets.
 *
 * A build-like command locks the root of its run cwd plus every directory named
 * by `cd <dir>` or by `--dir`/`-C`/`--prefix`, so `pnpm --dir <repo> install`
 * from a parent directory and `pnpm install` inside the repo are never run at
 * the same time, while builds in unrelated repos stay independent.
 *
 * Only the process runner is replaced (a sandbox stub whose first `exec`
 * stays pending until the test resolves it); no install is ever started.
 * The later calls' `exec` resolves at once, so a call that is NOT refused
 * simply succeeds and the test needs no timing.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ToolContext, ToolResult } from '@ontofelia/core';
import { ExecTool } from '../exec.js';

let parent: string;
let repo: string;

beforeAll(() => {
  parent = fs.mkdtempSync(path.join(os.tmpdir(), 'exec-lockdir-'));
  repo = path.join(parent, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true }); // a repo root marker
});
afterAll(() => {
  fs.rmSync(parent, { recursive: true, force: true });
});

const ctxFor = (cwd: string): ToolContext => ({
  agentId: 'a1', sessionId: 's1', workspacePath: cwd, channelType: 'cli', senderId: 'usr', isOwner: true,
});
const refused = (r: ToolResult): boolean =>
  (r.output as { exitCode?: number } | null)?.exitCode === 126
  && (r.auditEntry.output as { reason?: string } | null)?.reason === 'build-in-progress';

/** A tool whose first exec stays pending until `release()`; later execs resolve at once. */
function pendingFirstTool(): { tool: ExecTool; release: () => void; execCalls: () => number } {
  let release!: () => void;
  const done = { exitCode: 0, stdout: '', stderr: '', timedOut: false, durationMs: 1 };
  const exec = vi.fn()
    .mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(done); }))
    .mockResolvedValue(done);
  const sandbox = { getOrCreate: vi.fn().mockResolvedValue('sb'), exec } as unknown as ConstructorParameters<typeof ExecTool>[0];
  return { tool: new ExecTool(sandbox), release: () => release(), execCalls: () => exec.mock.calls.length };
}

/**
 * Starts `first` (stays pending), runs `second` to completion, then releases `first`.
 * Not vacuous: the first call must have reached the runner before the second one starts.
 */
async function overlap(first: { command: string; cwd: string }, second: { command: string; cwd: string }): Promise<ToolResult> {
  const { tool, release, execCalls } = pendingFirstTool();
  const a = tool.execute({ command: first.command, cwd: first.cwd }, ctxFor(first.cwd));
  // `execute` runs synchronously up to its first await; the runner call follows after getOrCreate resolves.
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  expect(execCalls()).toBe(1);
  try {
    return await tool.execute({ command: second.command, cwd: second.cwd }, ctxFor(second.cwd));
  } finally {
    release();
    await a;
  }
}

describe('ExecTool build lock and the real target directory', () => {
  it('control: two builds with the identical cwd are refused', async () => {
    const second = await overlap(
      { command: 'pnpm install', cwd: repo },
      { command: 'pnpm install', cwd: repo },
    );
    expect(refused(second)).toBe(true);
  });

  it('refuses `pnpm install` in the repo while `pnpm --dir <repo> install` runs from the parent', async () => {
    expect(ExecTool.isBuildLike(`pnpm --dir ${repo} install`)).toBe(true); // the classifier knows it is a build
    const second = await overlap(
      { command: `pnpm --dir ${repo} install`, cwd: parent },
      { command: 'pnpm install', cwd: repo },
    );
    expect(refused(second)).toBe(true);
  });

  it('refuses `pnpm install` in the repo while `cd <repo> && pnpm install` runs from the parent', async () => {
    expect(ExecTool.isBuildLike(`cd ${repo} && pnpm install`)).toBe(true);
    const second = await overlap(
      { command: `cd ${repo} && pnpm install`, cwd: parent },
      { command: 'pnpm install', cwd: repo },
    );
    expect(refused(second)).toBe(true);
  });

  it('refuses `pnpm --dir=<repo> install` and `npm --prefix <repo> install` from the parent while a build runs in the repo', async () => {
    for (const command of [`pnpm --dir=${repo} install`, `npm --prefix ${repo} install`, `npm --prefix=${repo} install`, `pnpm -C ${repo} install`]) {
      const second = await overlap(
        { command: 'pnpm install', cwd: repo },
        { command, cwd: parent },
      );
      expect(refused(second), command).toBe(true);
    }
  });

  it('follows chained `cd` segments relative to the cwd in effect', async () => {
    const second = await overlap(
      { command: 'pnpm install', cwd: repo },
      { command: 'cd repo && pnpm install', cwd: parent },
    );
    expect(refused(second)).toBe(true);
  });

  it('does not refuse builds in two different repos', async () => {
    const other = path.join(parent, 'other');
    fs.mkdirSync(path.join(other, '.git'), { recursive: true });
    const second = await overlap(
      { command: 'pnpm install', cwd: repo },
      { command: `pnpm --dir ${other} install`, cwd: parent },
    );
    expect(refused(second)).toBe(false);
    expect(second.success).toBe(true);
  });

  it('leaks no key after a refused call or after a finished call', async () => {
    const refusedSecond = await overlap(
      { command: 'pnpm install', cwd: repo },
      { command: `pnpm --dir ${repo} install`, cwd: parent },
    );
    expect(refused(refusedSecond)).toBe(true);
    const done = { exitCode: 0, stdout: '', stderr: '', timedOut: false, durationMs: 1 };
    const sandbox = { getOrCreate: vi.fn().mockResolvedValue('sb'), exec: vi.fn().mockResolvedValue(done) } as unknown as ConstructorParameters<typeof ExecTool>[0];
    const tool = new ExecTool(sandbox);
    const afterRefused = await tool.execute({ command: 'pnpm install', cwd: repo }, ctxFor(repo));
    expect(refused(afterRefused)).toBe(false);
    const afterFinished = await tool.execute({ command: `pnpm --dir ${repo} install`, cwd: parent }, ctxFor(parent));
    expect(refused(afterFinished)).toBe(false);
  });
});
