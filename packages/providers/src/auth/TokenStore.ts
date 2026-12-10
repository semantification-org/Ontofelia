import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { randomBytes } from 'crypto';
import { OAuthTokens } from './OAuthPKCE.js';

function defaultAuthFile(): string {
  return path.join(os.homedir(), '.ontofelia', 'auth.json');
}

export class TokenStore {
  private readonly authFile: string;

  // The auth file path can be overridden for testing; by default it is derived
  // lazily from os.homedir() so callers/tests can control the home directory.
  constructor(authFile?: string) {
    this.authFile = authFile ?? defaultAuthFile();
  }

  async save(tokens: OAuthTokens): Promise<void> {
    const dir = path.dirname(this.authFile);
    await fs.mkdir(dir, { recursive: true });
    // Persist the full token shape, including the optional accountId (used for
    // the ChatGPT `chatgpt-account-id` header). Fields are written explicitly so
    // the on-disk shape is stable and documented.
    const payload: OAuthTokens = {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt,
      tokenType: tokens.tokenType,
      ...(tokens.accountId ? { accountId: tokens.accountId } : {})
    };
    // Temp file next to the target with exclusive create and mode 0600, then rename: the file is
    // always 0600 afterwards, also when an older, more permissive auth file existed.
    const tmpPath = `${this.authFile}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    const handle = await fs.open(tmpPath, 'wx', 0o600);
    try {
      try {
        await handle.writeFile(JSON.stringify(payload, null, 2), 'utf-8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.chmod(tmpPath, 0o600);
      await fs.rename(tmpPath, this.authFile);
    } catch (e: unknown) {
      await fs.unlink(tmpPath).catch(() => undefined);
      throw e;
    }
  }

  async load(): Promise<OAuthTokens | null> {
    try {
      const content = await fs.readFile(this.authFile, 'utf-8');
      // Backward compatible: old auth.json files have no `accountId`; JSON.parse
      // simply leaves it undefined, which is a valid OAuthTokens value.
      return JSON.parse(content) as OAuthTokens;
    } catch {
      return null;
    }
  }

  async clear(): Promise<void> {
    try {
      await fs.unlink(this.authFile);
    } catch {
      // Ignore if file doesn't exist
    }
  }

  isExpired(tokens: OAuthTokens): boolean {
    return new Date(tokens.expiresAt) <= new Date();
  }
}
