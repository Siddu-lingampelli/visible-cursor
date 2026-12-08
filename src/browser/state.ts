import fs from 'node:fs';
import path from 'node:path';
import type { CdpClient } from '../cdp/client.js';
import type { BrowserCookie, SavedBrowserState } from '../types.js';
import { decryptVaultData, encryptVaultData, isEncryptedEnvelope } from './security.js';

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

/** Exports cookies and multi-origin `localStorage` via CDP `DOMStorage`, optionally encrypted. */
export async function exportBrowserState(
  cdp: CdpClient,
  sessionId: string,
  filePath: string,
  options: { visitedOrigins?: Iterable<string>; passphrase?: string } = {}
): Promise<{ filePath: string; cookieCount: number; originCount: number; encrypted: boolean }> {
  const cookies = await getAllCookies(cdp, sessionId);

  const originSet = new Set<string>(options.visitedOrigins ?? []);
  const currentRes = await cdp.send<{ result?: { value?: string } }>(
    'Runtime.evaluate',
    { expression: 'location.origin', returnByValue: true },
    sessionId
  );
  const currentOrigin = currentRes.result?.value;
  if (currentOrigin && currentOrigin !== 'null') {
    originSet.add(currentOrigin);
  }

  await cdp.send('DOMStorage.enable', {}, sessionId).catch(() => {});

  const origins: SavedBrowserState['origins'] = [];
  for (const origin of originSet) {
    if (!origin || origin === 'null') continue;
    try {
      const storageRes = await cdp.send<{ entries?: Array<[string, string]> }>(
        'DOMStorage.getDOMStorageItems',
        { storageId: { securityOrigin: origin, isLocalStorage: true } },
        sessionId
      );
      const entries = (storageRes.entries ?? []).map(([name, value]) => ({ name, value }));
      if (entries.length > 0 || origin === currentOrigin) {
        origins.push({ origin, localStorage: entries });
      }
    } catch {
      // Fallback to Runtime.evaluate for active origin if DOMStorage fails
      if (origin === currentOrigin) {
        const evalRes = await cdp.send<{
          result?: { value?: Array<{ name: string; value: string }> };
        }>(
          'Runtime.evaluate',
          {
            expression: `(() => {
              const out = [];
              for (let i = 0; i < localStorage.length; i++) {
                const name = localStorage.key(i);
                if (name !== null) out.push({ name, value: localStorage.getItem(name) || '' });
              }
              return out;
            })()`,
            returnByValue: true,
          },
          sessionId
        );
        origins.push({ origin, localStorage: evalRes.result?.value ?? [] });
      }
    }
  }

  const state: SavedBrowserState = {
    savedAt: new Date().toISOString(),
    cookies,
    origins,
  };

  const pass = options.passphrase ?? process.env.CURSOR_BROWSER_VAULT_KEY;
  const payload = pass ? encryptVaultData(state, pass) : state;

  const absPath = path.resolve(filePath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, JSON.stringify(payload, null, 2), 'utf8');

  return {
    filePath: absPath,
    cookieCount: cookies.length,
    originCount: origins.length,
    encrypted: Boolean(pass),
  };
}

/** Restores cookies and multi-origin `localStorage` from a plain or encrypted state file. */
export async function importBrowserState(
  cdp: CdpClient,
  sessionId: string,
  filePath: string,
  options: { passphrase?: string } = {}
): Promise<{
  filePath: string;
  cookieCount: number;
  originsRestored: number;
  originRestored: boolean;
  pendingOrigins: Array<{ origin: string; localStorage: Array<{ name: string; value: string }> }>;
}> {
  const absPath = path.resolve(filePath);
  if (!fs.existsSync(absPath)) {
    throw new Error(`Saved state file not found: ${absPath}`);
  }

  const rawParsed = JSON.parse(fs.readFileSync(absPath, 'utf8')) as unknown;
  const pass = options.passphrase ?? process.env.CURSOR_BROWSER_VAULT_KEY ?? '';
  const state = isEncryptedEnvelope(rawParsed)
    ? decryptVaultData<SavedBrowserState>(rawParsed, pass)
    : (rawParsed as SavedBrowserState);

  if (Array.isArray(state.cookies) && state.cookies.length > 0) {
    await cdp.send('Network.setCookies', { cookies: state.cookies }, sessionId);
  }

  await cdp.send('DOMStorage.enable', {}, sessionId).catch(() => {});
  const currentRes = await cdp.send<{ result?: { value?: string } }>(
    'Runtime.evaluate',
    { expression: 'location.origin', returnByValue: true },
    sessionId
  );
  const currentOrigin = currentRes.result?.value;

  let originsRestored = 0;
  let currentOriginRestored = false;
  const pendingOrigins: Array<{ origin: string; localStorage: Array<{ name: string; value: string }> }> = [];

  for (const entry of state.origins ?? []) {
    if (!entry.origin || entry.localStorage.length === 0) continue;

    if (entry.origin === currentOrigin) {
      await cdp.send(
        'Runtime.evaluate',
        {
          expression: `(() => {
            for (const item of ${JSON.stringify(entry.localStorage)}) {
              localStorage.setItem(item.name, item.value);
            }
          })()`,
        },
        sessionId
      );
      originsRestored++;
      currentOriginRestored = true;
      continue;
    }

    // Try CDP DOMStorage directly; also queue for origin-matched init injection on next navigation
    let restoredViaCdp = false;
    try {
      for (const item of entry.localStorage) {
        await cdp.send(
          'DOMStorage.setDOMStorageItem',
          {
            storageId: { securityOrigin: entry.origin, isLocalStorage: true },
            key: item.name,
            value: item.value,
          },
          sessionId
        );
      }
      restoredViaCdp = true;
      originsRestored++;
    } catch {
      restoredViaCdp = false;
    }

    if (!restoredViaCdp) {
      pendingOrigins.push(entry);
    }
  }

  return {
    filePath: absPath,
    cookieCount: state.cookies?.length ?? 0,
    originsRestored,
    originRestored: currentOriginRestored,
    pendingOrigins,
  };
}
