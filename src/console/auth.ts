import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import { ConsoleError, input, workspacePath } from './files.ts';

const derive = promisify(scrypt);
const cookieName = '__Host-phm-console';
const idleLimit = 30 * 60_000;
const sessionLimit = 8 * 60 * 60_000;
const token = () => randomBytes(32).toString('hex');
const passwordPath = () => workspacePath('state/console/password.json');
const passwordValid = (value: unknown): value is string =>
  typeof value === 'string' && value.length >= 14 && Buffer.byteLength(value) <= 256 && !/[\r\n\0]/.test(value);

export async function initializePassword(password: string) {
  input(passwordValid(password), 'Use a password of at least 14 characters and at most 256 UTF-8 bytes.');
  const path = await passwordPath();
  const salt = token();
  const hash = (await derive(password, salt, 64) as Buffer).toString('hex');
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, JSON.stringify({ salt, hash }) + '\n', { mode: 0o600, flag: 'wx' }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'EEXIST') throw new ConsoleError(409, 'A Console password is already set.');
    throw error;
  });
}

export async function passwordVerifier() {
  const path = await passwordPath();
  const info = await lstat(path).catch(() => undefined);
  input(info?.isFile() && !(info.mode & 0o077), 'Initialize an owner-only password with npm run console -- init.');
  const { salt, hash } = JSON.parse(await readFile(path, 'utf8'));
  input(typeof salt === 'string' && /^[a-f0-9]{64}$/.test(salt) &&
    typeof hash === 'string' && /^[a-f0-9]{128}$/.test(hash), 'Console password file is invalid.');
  const expected = Buffer.from(hash, 'hex');
  return async (value: unknown) => passwordValid(value)
    && timingSafeEqual(expected, await derive(value, salt, 64) as Buffer);
}

const cookie = (value: string, age: number) =>
  `${cookieName}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${age}`;

export function createSessions(verify: (value: unknown) => Promise<boolean>, now = Date.now) {
  const sessions = new Map<string, { csrf: string; expires: number; idle: number }>();
  let nextLogin = 0;
  let checking = false;

  function prune() {
    for (const [id, session] of sessions) {
      if (Math.min(session.idle, session.expires) <= now()) sessions.delete(id);
    }
  }

  function read(header?: string) {
    prune();
    const id = header?.split(';').map(part => part.trim()).find(part => part.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
    const session = id && sessions.get(id);
    if (!id || !session) return;
    return { id, ...session };
  }

  return {
    read(header?: string) {
      const session = read(header);
      if (!session) throw new ConsoleError(401, 'Sign in to continue. The previous session may have expired.');
      return session;
    },
    touch(id: string) {
      const session = sessions.get(id);
      if (session) session.idle = now() + idleLimit;
    },
    async login(value: unknown, header?: string) {
      if (checking || now() < nextLogin) throw new ConsoleError(429, 'Wait briefly before trying again.');
      checking = true;
      try {
        if (!await verify(value)) {
          nextLogin = now() + 1_000;
          throw new ConsoleError(401, 'Incorrect Console password.');
        }
        prune();
        const previous = read(header);
        if (previous) sessions.delete(previous.id);
        if (sessions.size >= 32) sessions.delete(sessions.keys().next().value!);
        const id = token();
        const csrf = token();
        sessions.set(id, { csrf, expires: now() + sessionLimit, idle: now() + idleLimit });
        return { csrf, cookie: cookie(id, sessionLimit / 1000) };
      } finally {
        checking = false;
      }
    },
    logout(id: string) {
      sessions.delete(id);
      return cookie('', 0);
    },
  };
}
