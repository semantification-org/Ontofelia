import * as fs from 'fs/promises';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';

// Internal helper shared by saveConfig and updateConfigField. It is not re-exported from the
// package index.

const MAX_SYMLINK_HOPS = 40;

// Mode of a newly created config file: readable and writable by the owner only, independent
// of the umask. The config holds API keys and tokens.
export const PRIVATE_FILE_MODE = 0o600;

// Follow symbolic links (also chains and relative links into other directories) so the write
// lands on the final target and the link itself stays a link. A dangling link resolves to the
// path it points at, which is then created. A path that does not exist is returned as is.
export async function resolveWriteTarget(configPath: string): Promise<string> {
  let current = configPath;
  for (let hops = 0; hops <= MAX_SYMLINK_HOPS; hops++) {
    let st;
    try {
      st = await fs.lstat(current);
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        return current;
      }
      throw e;
    }
    if (!st.isSymbolicLink()) {
      return current;
    }
    const linkTarget = await fs.readlink(current);
    current = path.resolve(path.dirname(current), linkTarget);
  }
  throw new Error('Config not written: too many symbolic links');
}

// Write `text` to an already resolved target atomically: temp file next to the target (same
// filesystem), exclusive create with a private mode, write, fsync, explicit chmod, rename.
// `options.mode` is the mode of an existing file and is kept; without it the file is private
// (0o600). On any failure before the rename the target is untouched and the own temp file is
// removed.
export async function writeFileAtomic(
  targetPath: string,
  text: string,
  options: { mode?: number } = {}
): Promise<void> {
  const mode = options.mode ?? PRIVATE_FILE_MODE;
  const tmpPath = `${targetPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const handle = await fs.open(tmpPath, 'wx', PRIVATE_FILE_MODE);
  try {
    try {
      await handle.writeFile(text, 'utf-8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    // Explicit chmod, so the result does not depend on the umask.
    await fs.chmod(tmpPath, mode);
    await fs.rename(tmpPath, targetPath);
  } catch (e: unknown) {
    try {
      await fs.unlink(tmpPath);
    } catch (unlinkError: unknown) {
      if ((unlinkError as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw e;
      }
    }
    throw e;
  }
}
