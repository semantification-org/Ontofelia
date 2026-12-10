import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { TokenStore } from '../TokenStore.js';

const describeUnix = process.platform === 'win32' ? describe.skip : describe;

const modeOf = async (p: string): Promise<number> => (await fs.stat(p)).mode & 0o7777;

const tokens = {
  accessToken: 'access-value',
  refreshToken: 'refresh-value',
  expiresAt: '2030-01-01T00:00:00.000Z',
  tokenType: 'Bearer',
  accountId: 'account-1',
};

describeUnix('TokenStore.save keeps auth.json private', () => {
  let dir: string;
  let authFile: string;
  let previousUmask: number;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ontofelia-auth-'));
    authFile = path.join(dir, 'sub', 'auth.json');
    previousUmask = process.umask(0o022);
  });

  afterEach(async () => {
    process.umask(previousUmask);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('creates a new file with mode 0600 and round-trips the tokens', async () => {
    const store = new TokenStore(authFile);
    await store.save(tokens);
    expect(await modeOf(authFile)).toBe(0o600);
    expect(await store.load()).toEqual(tokens);
    expect(await fs.readdir(path.dirname(authFile))).toEqual(['auth.json']);
  });

  it('narrows an existing 0644 file to 0600', async () => {
    await fs.mkdir(path.dirname(authFile), { recursive: true });
    await fs.writeFile(authFile, '{}');
    await fs.chmod(authFile, 0o644);
    const store = new TokenStore(authFile);
    await store.save(tokens);
    expect(await modeOf(authFile)).toBe(0o600);
    expect(await store.load()).toEqual(tokens);
    expect(await fs.readdir(path.dirname(authFile))).toEqual(['auth.json']);
  });
});
