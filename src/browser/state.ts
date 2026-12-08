import fs from 'node:fs';
import path from 'node:path';
import type { CdpClient } from '../cdp/client.js';
import type { BrowserCookie, SavedBrowserState } from '../types.js';

export async function getAllCookies(cdp: CdpClient, sessionId: string): Promise<BrowserCookie[]> {
  const res = await cdp.send<{ cookies?: BrowserCookie[] }>('Network.getAllCookies', {}, sessionId);
  return res.cookies ?? [];
}

export async function setBrowserCookie(
  cdp: CdpClient,
  sessionId: string,
  cookie: BrowserCookie
): Promise<boolean> {
  const res = await cdp.send<{ success?: boolean }>(
    'Network.setCookie',
    cookie as unknown as Record<string, unknown>,
    sessionId
  );
  return res.success !== false;
}

export async function clearAllCookies(cdp: CdpClient, sessionId: string): Promise<void> {
  await cdp.send('Network.clearBrowserCookies', {}, sessionId);
}

export async function manageWebStorage(
  cdp: CdpClient,
  sessionId: string,
  kind: 'local' | 'session',
  op: 'get' | 'set' | 'clear',
  key?: string,
  value?: string
): Promise<unknown> {
  const storageRef = kind === 'local' ? 'window.localStorage' : 'window.sessionStorage';

  if (op === 'clear') {
    await cdp.send('Runtime.evaluate', { expression: `${storageRef}.clear()` }, sessionId);
    return { cleared: true, kind };
  }

  if (op === 'set') {
    if (!key) throw new Error('Storage key is required for set.');
    await cdp.send(
      'Runtime.evaluate',
      {
        expression: `${storageRef}.setItem(${JSON.stringify(key)}, ${JSON.stringify(value ?? '')})`,
      },
      sessionId
    );
    return { set: true, kind, key, value: value ?? '' };
  }

  const expr = key
    ? `${storageRef}.getItem(${JSON.stringify(key)})`
    : `(() => { const s = ${storageRef}; const out = {}; for (let i = 0; i < s.length; i++) { const k = s.key(i); if (k !== null) out[k] = s.getItem(k); } return out; })()`;

  const res = await cdp.send<{ result?: { value?: unknown } }>(
    'Runtime.evaluate',
    { expression: expr, returnByValue: true },
    sessionId
  );
  return res.result?.value ?? null;
}

export async function exportBrowserState(
  cdp: CdpClient,
  sessionId: string,
  filePath: string
): Promise<{ filePath: string; cookieCount: number; originCount: number }> {
  const cookies = await getAllCookies(cdp, sessionId);
  const originData = await cdp.send<{
    result?: { value?: { origin: string; entries: Array<{ name: string; value: string }> } };
  }>(
    'Runtime.evaluate',
    {
      expression: `(() => {
        const origin = location.origin;
        const entries = [];
        try {
          for (let i = 0; i < localStorage.length; i++) {
            const name = localStorage.key(i);
            if (name !== null) entries.push({ name, value: localStorage.getItem(name) || '' });
          }
        } catch {}
        return { origin, entries };
      })()`,
      returnByValue: true,
    },
    sessionId
  );

  const origins: SavedBrowserState['origins'] = [];
  const originVal = originData.result?.value;
  if (originVal && originVal.origin && originVal.origin !== 'null') {
    origins.push({ origin: originVal.origin, localStorage: originVal.entries });
  }

  const state: SavedBrowserState = {
    savedAt: new Date().toISOString(),
    cookies,
    origins,
  };

  const absPath = path.resolve(filePath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, JSON.stringify(state, null, 2), 'utf8');
  return { filePath: absPath, cookieCount: cookies.length, originCount: origins.length };
}

export async function importBrowserState(
  cdp: CdpClient,
  sessionId: string,
  filePath: string
): Promise<{ filePath: string; cookieCount: number; originRestored: boolean }> {
  const absPath = path.resolve(filePath);
  if (!fs.existsSync(absPath)) {
    throw new Error(`Saved state file not found: ${absPath}`);
  }
  const state = JSON.parse(fs.readFileSync(absPath, 'utf8')) as SavedBrowserState;

  if (Array.isArray(state.cookies) && state.cookies.length > 0) {
    await cdp.send('Network.setCookies', { cookies: state.cookies }, sessionId);
  }

  let originRestored = false;
  if (Array.isArray(state.origins) && state.origins.length > 0) {
    const currentOriginRes = await cdp.send<{ result?: { value?: string } }>(
      'Runtime.evaluate',
      { expression: 'location.origin', returnByValue: true },
      sessionId
    );
    const currentOrigin = currentOriginRes.result?.value;
    const match = state.origins.find((o) => o.origin === currentOrigin);
    if (match) {
      await cdp.send(
        'Runtime.evaluate',
        {
          expression: `(() => {
            for (const item of ${JSON.stringify(match.localStorage)}) {
              localStorage.setItem(item.name, item.value);
            }
          })()`,
        },
        sessionId
      );
      originRestored = true;
    }
  }

  return {
    filePath: absPath,
    cookieCount: state.cookies?.length ?? 0,
    originRestored,
  };
}
