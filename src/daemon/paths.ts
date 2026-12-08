import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function getHomeDir(): string {
  return process.env.CURSOR_BROWSER_HOME
    ? path.resolve(process.env.CURSOR_BROWSER_HOME)
    : path.join(os.homedir(), '.cursor-browser-human');
}

export function sanitizeSessionName(session?: string): string {
  const name = (session ?? 'default').trim() || 'default';
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) {
    throw new Error(
      `Invalid session name ${JSON.stringify(name)}: only letters, numbers, '-' and '_' are allowed.`
    );
  }
  return name;
}

export function getSessionsDir(): string {
  const dir = path.join(getHomeDir(), 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getProfilesDir(): string {
  const dir = path.join(getHomeDir(), 'profiles');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getSessionFilePath(session: string): string {
  return path.join(getSessionsDir(), `${sanitizeSessionName(session)}.json`);
}

export function getProfileDirPath(session: string): string {
  return path.join(getProfilesDir(), sanitizeSessionName(session));
}
