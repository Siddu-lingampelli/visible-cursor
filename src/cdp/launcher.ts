import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export interface LaunchChromeOptions {
  chromePath?: string;
  userDataDir: string;
  cdpPort?: number;
  width?: number;
  height?: number;
  headless?: boolean;
  proxy?: string;
  proxyBypass?: string;
  startUrl?: string;
  extraArgs?: string[];
}

export interface LaunchedChrome {
  pid: number;
  cdpPort: number;
  wsEndpoint: string;
  chromePath: string;
  userDataDir: string;
  process: ChildProcess;
}

interface JsonVersionResponse {
  Browser?: string;
  webSocketDebuggerUrl?: string;
}

/** Finds an available local TCP port. */
export async function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to resolve free port')));
        return;
      }
      const port = addr.port;
      srv.close(() => resolve(port));
    });
  });
}

/** Locates an installed Chrome, Chromium, or Edge binary on the local machine. */
export function resolveChromeExecutable(explicitPath?: string): string {
  const candidates: string[] = [];

  if (explicitPath) candidates.push(explicitPath);
  if (process.env.CURSOR_BROWSER_CHROME_PATH) {
    candidates.push(process.env.CURSOR_BROWSER_CHROME_PATH);
  }

  if (process.platform === 'win32') {
    const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files';
    const programFilesX86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
    const localAppData = process.env.LocalAppData ?? path.join(os.homedir(), 'AppData', 'Local');

    candidates.push(
      path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(programFiles, 'Chromium', 'Application', 'chrome.exe'),
      path.join(localAppData, 'Chromium', 'Application', 'chrome.exe'),
      path.join(programFiles, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      path.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
    );

    const agentBrowserBrowsers = path.join(os.homedir(), '.agent-browser', 'browsers');
    if (fs.existsSync(agentBrowserBrowsers)) {
      for (const entry of fs.readdirSync(agentBrowserBrowsers)) {
        const win64 = path.join(agentBrowserBrowsers, entry, 'chrome-win64', 'chrome.exe');
        const direct = path.join(agentBrowserBrowsers, entry, 'chrome.exe');
        candidates.push(win64, direct);
      }
    }
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
    );
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium'
    );
  }

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    'Could not find Chrome or Chromium executable. Set CURSOR_BROWSER_CHROME_PATH or pass --chrome-path.'
  );
}

/** Fetches the browser WebSocket debugger URL from a running Chrome CDP port. */
export async function fetchCdpWebSocketUrl(cdpPort: number, timeoutMs = 15_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;

  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${cdpPort}/json/version`);
      if (res.ok) {
        const data = (await res.json()) as JsonVersionResponse;
        if (data.webSocketDebuggerUrl) {
          return data.webSocketDebuggerUrl;
        }
      }
    } catch (err) {
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, 120));
  }

  throw new Error(
    `Chrome CDP endpoint on port ${cdpPort} did not become ready within ${timeoutMs}ms` +
      (lastError ? `: ${String(lastError)}` : '')
  );
}

/** Attempts to auto-discover an active Chrome remote-debugging port on localhost. */
export async function discoverRunningChromeCdp(preferredPort?: number): Promise<{ cdpPort: number; wsEndpoint: string }> {
  if (preferredPort) {
    const wsEndpoint = await fetchCdpWebSocketUrl(preferredPort, 4000);
    return { cdpPort: preferredPort, wsEndpoint };
  }

  const portsToCheck = [9222, 9223, 9333];
  const localAppData = process.env.LocalAppData ?? path.join(os.homedir(), 'AppData', 'Local');
  const activePortFiles = [
    path.join(localAppData, 'Google', 'Chrome', 'User Data', 'DevToolsActivePort'),
    path.join(localAppData, 'Chromium', 'User Data', 'DevToolsActivePort'),
  ];

  for (const file of activePortFiles) {
    if (fs.existsSync(file)) {
      const firstLine = fs.readFileSync(file, 'utf8').split(/\r?\n/)[0]?.trim();
      const parsed = Number(firstLine);
      if (Number.isInteger(parsed) && parsed > 0 && !portsToCheck.includes(parsed)) {
        portsToCheck.unshift(parsed);
      }
    }
  }

  for (const port of portsToCheck) {
    try {
      const wsEndpoint = await fetchCdpWebSocketUrl(port, 800);
      return { cdpPort: port, wsEndpoint };
    } catch {
      // keep scanning
    }
  }

  throw new Error(
    'No running Chrome with remote debugging found. Launch Chrome with --remote-debugging-port=9222 or omit --cdp to let cursor-browser launch a visible Chrome window.'
  );
}

/** Launches a headed (visible) Chrome/Chromium instance wired for CDP inspection & real human cursor input. */
export async function launchHeadedChrome(options: LaunchChromeOptions): Promise<LaunchedChrome> {
  const chromePath = resolveChromeExecutable(options.chromePath);
  const cdpPort = options.cdpPort ?? (await findFreePort());
  const width = options.width ?? 1366;
  const height = options.height ?? 880;

  fs.mkdirSync(options.userDataDir, { recursive: true });

  const args = [
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${options.userDataDir}`,
    `--window-size=${width},${height}`,
    ...(options.headless ? ['--headless=new'] : []),
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    ...(options.proxy ? [`--proxy-server=${options.proxy}`] : []),
    ...(options.proxyBypass ? [`--proxy-bypass-list=${options.proxyBypass}`] : []),
    ...(options.extraArgs ?? []),
    options.startUrl ?? 'about:blank',
  ];

  const child = spawn(chromePath, args, {
    stdio: 'ignore',
    detached: false,
    windowsHide: Boolean(options.headless),
  });

  if (!child.pid) {
    throw new Error(`Failed to start Chrome from ${chromePath}`);
  }

  const wsEndpoint = await fetchCdpWebSocketUrl(cdpPort, 15_000);

  return {
    pid: child.pid,
    cdpPort,
    wsEndpoint,
    chromePath,
    userDataDir: options.userDataDir,
    process: child,
  };
}
