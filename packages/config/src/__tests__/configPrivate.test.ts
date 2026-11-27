import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import JSON5 from 'json5';

// A hook lets single tests make the rename step fail; by default every call goes to the real module.
const hooks = vi.hoisted(() => ({
  rename: undefined as undefined | ((from: string, to: string) => Promise<void>),
}));

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  const rename = async (from: string, to: string): Promise<void> =>
    hooks.rename ? hooks.rename(from, to) : actual.rename(from, to);
  return { ...actual, rename, default: { ...actual, rename } };
});

import { getDefaultConfig, saveConfig } from '../index.js';
import { updateConfigField } from '../writer.js';

const realFs = await vi.importActual<typeof import('fs/promises')>('fs/promises');

const describeUnix = process.platform === 'win32' ? describe.skip : describe;

const modeOf = async (p: string): Promise<number> => (await fs.stat(p)).mode & 0o7777;

describeUnix('config files are created private and saveConfig writes atomically', () => {
  let tmpDir: string;
  let configPath: string;
  let previousUmask: number;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ontofelia-private-'));
    configPath = path.join(tmpDir, 'ontofelia.json5');
    previousUmask = process.umask(0o022);
  });

  afterEach(async () => {
    process.umask(previousUmask);
    hooks.rename = undefined;
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  const backups = async (): Promise<string[]> =>
    (await fs.readdir(tmpDir)).filter((n) => n.includes('.backup.'));

  const leftovers = async (): Promise<string[]> =>
    (await fs.readdir(tmpDir)).filter((n) => n.endsWith('.tmp'));

  describe('new files', () => {
    it('saveConfig creates a new config with mode 0600 under umask 022', async () => {
      await saveConfig(getDefaultConfig(), configPath);
      expect(await modeOf(configPath)).toBe(0o600);
      expect(await leftovers()).toEqual([]);
    });

    it('saveConfig creates missing parent directories and the file stays private', async () => {
      const nested = path.join(tmpDir, 'a', 'b', 'ontofelia.json5');
      await saveConfig(getDefaultConfig(), nested);
      expect(await modeOf(nested)).toBe(0o600);
    });

    it('updateConfigField creates a missing config with mode 0600 under umask 022', async () => {
      await updateConfigField(configPath, 'provider.defaultModel', 'fresh');
      expect(JSON5.parse(await fs.readFile(configPath, 'utf-8')).provider.defaultModel).toBe('fresh');
      expect(await modeOf(configPath)).toBe(0o600);
      expect(await leftovers()).toEqual([]);
    });
  });

  describe('existing files keep their mode', () => {
    it('saveConfig keeps 0640', async () => {
      await fs.writeFile(configPath, '{}');
      await fs.chmod(configPath, 0o640);
      await saveConfig(getDefaultConfig(), configPath);
      expect(await modeOf(configPath)).toBe(0o640);
    });

    it('saveConfig keeps 0600', async () => {
      await fs.writeFile(configPath, '{}');
      await fs.chmod(configPath, 0o600);
      await saveConfig(getDefaultConfig(), configPath);
      expect(await modeOf(configPath)).toBe(0o600);
    });

    it('the timestamped backup has the mode of the original', async () => {
      await fs.writeFile(configPath, '{ original: true }');
      await fs.chmod(configPath, 0o640);
      await saveConfig(getDefaultConfig(), configPath);
      const found = await backups();
      expect(found).toHaveLength(1);
      expect(await modeOf(path.join(tmpDir, found[0]))).toBe(0o640);
      expect(await fs.readFile(path.join(tmpDir, found[0]), 'utf-8')).toBe('{ original: true }');
    });

    it('the backup of a 0600 original is 0600 under umask 022', async () => {
      await fs.writeFile(configPath, '{}');
      await fs.chmod(configPath, 0o600);
      await saveConfig(getDefaultConfig(), configPath);
      const found = await backups();
      expect(found).toHaveLength(1);
      expect(await modeOf(path.join(tmpDir, found[0]))).toBe(0o600);
    });
  });

  describe('symbolic links', () => {
    it('saveConfig through a link keeps the link, updates the target and keeps its mode', async () => {
      const realDir = path.join(tmpDir, 'real');
      await fs.mkdir(realDir);
      const real = path.join(realDir, 'ontofelia.json5');
      await fs.writeFile(real, '{}');
      await fs.chmod(real, 0o640);
      await fs.symlink(path.join('real', 'ontofelia.json5'), configPath);

      const config = getDefaultConfig();
      config.gateway.port = 4321;
      await saveConfig(config, configPath);

      expect((await fs.lstat(configPath)).isSymbolicLink()).toBe(true);
      expect(JSON5.parse(await fs.readFile(real, 'utf-8')).gateway.port).toBe(4321);
      expect(await modeOf(real)).toBe(0o640);
      expect(await leftovers()).toEqual([]);
      expect(await fs.readdir(realDir)).toEqual(['ontofelia.json5']);
    });
  });

  describe('atomicity', () => {
    it('a failing rename leaves the original byte-identical and no temp file behind', async () => {
      await fs.writeFile(configPath, '{ // keep\n  gateway: { port: 1111 },\n}\n');
      await fs.chmod(configPath, 0o600);
      const before = await fs.readFile(configPath);
      hooks.rename = async () => {
        throw new Error('injected rename failure');
      };

      await expect(saveConfig(getDefaultConfig(), configPath)).rejects.toThrow('injected rename failure');

      expect(Buffer.compare(await fs.readFile(configPath), before)).toBe(0);
      expect(await leftovers()).toEqual([]);
    });

    it('the new text is never visible in a group or world readable temp file', async () => {
      await fs.writeFile(configPath, '{}');
      await fs.chmod(configPath, 0o600);
      let groupOtherBits: number | undefined;
      hooks.rename = async (from, to) => {
        groupOtherBits = (await realFs.stat(from)).mode & 0o077;
        await realFs.rename(from, to);
      };
      await saveConfig(getDefaultConfig(), configPath);
      expect(groupOtherBits).toBe(0);
    });
  });
});
