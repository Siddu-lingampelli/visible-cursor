import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DaemonResponse, SessionMetadata } from '../types.js';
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
  width?: number;
  height?: number;
  speed?: number;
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

async function checkHealth(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    if (!res.ok) return false;
    const json = (await res.json()) as DaemonResponse<{ connected?: boolean }>;
    return Boolean(json.ok && json.data?.connected);
  } catch {
    return false;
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
    if (existing && (await checkHealth(existing.daemonPort))) {
      return existing;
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
    if (options.width) args.push('--width', String(options.width));
    if (options.height) args.push('--height', String(options.height));
    if (options.speed) args.push('--speed', String(options.speed));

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
      if (meta && (await checkHealth(meta.daemonPort))) {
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
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, args }),
    });
    const body = (await res.json()) as DaemonResponse<T>;
    if (!body.ok) {
      throw new Error(body.error ?? `Action "${action}" failed`);
    }
    return (body.data ?? {}) as T;
  }

  async closeIfRunning(): Promise<boolean> {
    const existing = readMetadata(this.session);
    if (!existing) return false;
    if (!(await checkHealth(existing.daemonPort))) {
      const file = getSessionFilePath(this.session);
      if (fs.existsSync(file)) fs.unlinkSync(file);
      return false;
    }
    await fetch(`http://127.0.0.1:${existing.daemonPort}/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'close', args: {} }),
    }).catch(() => {});

    const file = getSessionFilePath(this.session);
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      if (!fs.existsSync(file) && !(await checkHealth(existing.daemonPort))) {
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
      if (await checkHealth(meta.daemonPort)) {
        active.push(meta);
      } else {
        fs.unlinkSync(full);
      }
    } catch {
      // ignore malformed
    }
  }

  return active;
}
