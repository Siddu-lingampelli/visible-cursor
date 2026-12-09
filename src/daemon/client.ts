import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CursorTheme, DaemonResponse, InputMode, SessionMetadata } from '../types.js';
import { getSessionFilePath, getSessionsDir, sanitizeSessionName } from './paths.js';

export interface EnsureDaemonOptions {
  session?: string;
  chromePath?: string;
  profile?: string;
  cdpPort?: number;
  autoConnect?: boolean;
  noAutoDialog?: boolean;
  proxy?: string;
  proxyBypass?: string;
  allowedDomains?: string;
  blockedDomains?: string;
  guardDestructive?: boolean;
  confirmActions?: string;
  allowedSchemes?: string;
  allowedDir?: string;
  width?: number;
  height?: number;
  speed?: number;
  headless?: boolean;
  mode?: InputMode;
  theme?: CursorTheme;
}

function readMetadata(session: string): SessionMetadata | null {
  const file = getSessionFilePath(session);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as SessionMetadata;
  } catch {
    return null;
  }
}

async function checkHealth(port: number, retries = 2, token?: string): Promise<boolean> {
  const result = await probeHealth(port, retries, token);
  return result === 'healthy' || result === 'auth-rejected';
}

/**
 * Probes /health distinguishing "daemon alive but rejecting us (401/403)" from
 * "nothing listening (connection refused/timeout)". Callers must NOT treat an
 * auth rejection as a dead daemon — doing so would unlink the session file of a
 * live daemon and orphan it (the file holds the only copy of its current token).
 */
export async function probeHealth(
  port: number,
  retries = 2,
  token?: string
): Promise<'healthy' | 'auth-rejected' | 'unreachable'> {
  for (let i = 0; i <= retries; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, {
        headers: token ? { Authorization: `Bearer ${token}` } : undefined,
        signal: AbortSignal.timeout(1500),
      });
      if (res.status === 401 || res.status === 403) {
        return 'auth-rejected';
      }
      if (res.ok) {
        const json = (await res.json()) as DaemonResponse<{ connected?: boolean }>;
        if (json.ok && json.data?.connected) return 'healthy';
      }
    } catch {
      // retry briefly in case daemon/Chrome is busy rendering
    }
    if (i < retries) {
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  return 'unreachable';
}

function killPidBestEffort(pid: number | null | undefined): void {
  if (!pid || pid <= 0) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } else {
      process.kill(pid, 'SIGKILL');
    }
  } catch {
    // ignore
  }
}

/**
 * Client for communicating with the persistent background Chrome + visible-cursor daemon.
 * Starts the daemon automatically on first use so consecutive CLI / MCP commands run instantaneously.
 */
export class DaemonClient {
  readonly session: string;

  constructor(session?: string) {
    this.session = sanitizeSessionName(session);
  }

  async ensureStarted(options: EnsureDaemonOptions = {}): Promise<SessionMetadata> {
    const existing = readMetadata(this.session);
    if (existing && (await checkHealth(existing.daemonPort, 2, existing.token))) {
      return existing;
    }

    // If an old owned Chrome/daemon died or hung holding the userDataDir lock, clean it up before relaunching
    if (existing) {
      if (existing.ownedBrowser && existing.chromePid) {
        killPidBestEffort(existing.chromePid);
      }
      killPidBestEffort(existing.daemonPid);
      await new Promise((r) => setTimeout(r, 250));
    }

    // Remove stale session descriptor if daemon/Chrome died
    const sessionFile = getSessionFilePath(this.session);
    if (fs.existsSync(sessionFile)) {
      fs.unlinkSync(sessionFile);
    }

    const thisDir = path.dirname(fileURLToPath(import.meta.url));
    const serverScript = path.join(thisDir, 'server.js');
    const args = [serverScript, '--session', this.session];

    if (options.chromePath) args.push('--chrome-path', options.chromePath);
    if (options.profile) args.push('--profile', options.profile);
    if (options.cdpPort) args.push('--cdp', String(options.cdpPort));
    if (options.autoConnect) args.push('--auto-connect');
    if (options.noAutoDialog) args.push('--no-auto-dialog');
    if (options.proxy) args.push('--proxy', options.proxy);
    if (options.proxyBypass) args.push('--proxy-bypass', options.proxyBypass);
    if (options.allowedDomains) args.push('--allowed-domains', options.allowedDomains);
    if (options.blockedDomains) args.push('--blocked-domains', options.blockedDomains);
    if (options.guardDestructive) args.push('--guard-destructive');
    if (options.confirmActions) args.push('--confirm-actions', options.confirmActions);
    if (options.allowedSchemes) args.push('--allowed-schemes', options.allowedSchemes);
    if (options.allowedDir) args.push('--allowed-dir', options.allowedDir);
    if (options.width) args.push('--width', String(options.width));
    if (options.height) args.push('--height', String(options.height));
    if (options.speed) args.push('--speed', String(options.speed));
    if (options.headless) args.push('--headless');
    if (options.mode) args.push('--mode', options.mode);
    if (options.theme) args.push('--theme', options.theme);

    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: process.env,
    });
    child.unref();

    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const meta = readMetadata(this.session);
      if (meta && (await checkHealth(meta.daemonPort, 2, meta.token))) {
        return meta;
      }
      await new Promise((r) => setTimeout(r, 140));
    }

    throw new Error(
      `Timed out waiting for cursor-browser-human daemon (session "${this.session}") to start Chrome.`
    );
  }

  async call<T = Record<string, unknown>>(
    action: string,
    args: Record<string, unknown> = {},
    startOptions: EnsureDaemonOptions = {}
  ): Promise<T> {
    const meta = await this.ensureStarted(startOptions);
    const res = await fetch(`http://127.0.0.1:${meta.daemonPort}/action`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(meta.token ? { Authorization: `Bearer ${meta.token}` } : {}),
      },
      body: JSON.stringify({ action, args }),
    });
    const body = (await res.json()) as DaemonResponse<T>;
    if (!body.ok) {
      throw new Error(body.error ?? `Action "${action}" failed`);
    }
    return (body.data ?? {}) as T;
  }

  /** Set cursor theme (built-in name or #rrggbb hex) live mid-session. */
  async setTheme(theme: CursorTheme, startOptions: EnsureDaemonOptions = {}): Promise<{ theme: CursorTheme }> {
    return this.call('setTheme', { theme }, startOptions);
  }

  /** Get current cursor theme. */
  async getTheme(startOptions: EnsureDaemonOptions = {}): Promise<{ theme: CursorTheme }> {
    return this.call('getTheme', {}, startOptions);
  }

  async closeIfRunning(): Promise<boolean> {
    const existing = readMetadata(this.session);
    if (!existing) return false;
    if (!(await checkHealth(existing.daemonPort, 2, existing.token))) {
      const file = getSessionFilePath(this.session);
      if (fs.existsSync(file)) fs.unlinkSync(file);
      return false;
    }
    await fetch(`http://127.0.0.1:${existing.daemonPort}/action`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(existing.token ? { Authorization: `Bearer ${existing.token}` } : {}),
      },
      body: JSON.stringify({ action: 'close', args: {} }),
    }).catch(() => {});

    const file = getSessionFilePath(this.session);
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      if (!fs.existsSync(file) && !(await checkHealth(existing.daemonPort, 0, existing.token))) {
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    return true;
  }
}

export async function listActiveSessions(): Promise<SessionMetadata[]> {
  const dir = getSessionsDir();
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  const active: SessionMetadata[] = [];

  for (const file of files) {
    const full = path.join(dir, file);
    try {
      const meta = JSON.parse(fs.readFileSync(full, 'utf8')) as SessionMetadata;
      const probe = await probeHealth(meta.daemonPort, 2, meta.token);
      if (probe === 'healthy') {
        active.push(meta);
      } else if (probe === 'auth-rejected') {
        // Daemon is ALIVE but rejecting our token (stale client / corrupt token).
        // Keep the session file: it holds the only copy of the current token.
        // Surface it as known-but-unverified rather than orphaning the daemon.
        active.push(meta);
      } else {
        // Truly unreachable (connection refused/timeout): safe to clean up.
        fs.unlinkSync(full);
      }
    } catch {
      // ignore malformed
    }
  }

  return active;
}
