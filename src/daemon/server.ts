import fs from 'node:fs';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { HumanBrowserController, type SearchEngine } from '../browser/controller.js';
import type { DaemonResponse, SessionMetadata } from '../types.js';
import { getProfileDirPath, getSessionFilePath, sanitizeSessionName } from './paths.js';

interface ActionRequest {
  action: string;
  args?: Record<string, unknown>;
}

function parseCliArgs(argv: string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      out[key] = next;
      i++;
    } else {
      out[key] = true;
    }
  }
  return out;
}

function sendJson(res: http.ServerResponse, status: number, body: DaemonResponse): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function dispatchAction(
  controller: HumanBrowserController,
  action: string,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const speed = typeof args.speed === 'number' ? args.speed : undefined;
  const seed = typeof args.seed === 'number' ? args.seed : undefined;

  switch (action) {
    case 'open':
      return await controller.open(String(args.url ?? 'about:blank'));
    case 'snapshot':
      return (await controller.snapshot({
        includeContext: Boolean(args.includeContext),
      })) as unknown as Record<string, unknown>;
    case 'move':
      return {
        point: await controller.moveCursorTo(Number(args.x), Number(args.y), {
          speed,
          seed,
          durationMs: typeof args.durationMs === 'number' ? args.durationMs : undefined,
        }),
      };
    case 'click':
      return await controller.click(String(args.target), {
        button: (args.button as 'left' | 'right' | 'middle') ?? 'left',
        clickCount: args.clickCount === 2 ? 2 : 1,
        speed,
        seed,
      });
    case 'dblclick':
      return await controller.click(String(args.target), {
        button: 'left',
        clickCount: 2,
        speed,
        seed,
      });
    case 'rightclick':
      return await controller.click(String(args.target), {
        button: 'right',
        clickCount: 1,
        speed,
        seed,
      });
    case 'hover':
      return await controller.hover(String(args.target), { speed, seed });
    case 'type':
      return await controller.type(String(args.target), String(args.text ?? ''), {
        clear: Boolean(args.clear),
        submit: Boolean(args.submit),
        speed,
        seed,
      });
    case 'search':
      return await controller.search(String(args.query ?? ''), {
        engine: (args.engine as SearchEngine) ?? 'current',
        submit: args.submit !== false,
        speed,
      });
    case 'scroll':
      return await controller.scroll(
        (args.direction as 'up' | 'down' | 'left' | 'right') ?? 'down',
        typeof args.amount === 'number' ? args.amount : 520,
        { speed }
      );
    case 'press':
      return await controller.press(String(args.key ?? 'Enter'), speed);
    case 'back':
      return await controller.back();
    case 'forward':
      return await controller.forward();
    case 'reload':
      return await controller.reload();
    case 'tabs':
      return { tabs: await controller.listTabs() };
    case 'tabNew':
      return { tabs: await controller.newTab(args.url ? String(args.url) : 'about:blank') };
    case 'tabSwitch':
      return { tabs: await controller.switchTab(args.target as string | number) };
    case 'tabClose':
      return {
        tabs: await controller.closeTab(
          args.target === undefined ? undefined : (args.target as string | number)
        ),
      };
    case 'screenshot':
      return await controller.screenshot({
        filePath: args.filePath ? String(args.filePath) : undefined,
        annotate: Boolean(args.annotate),
        fullPage: Boolean(args.fullPage),
      });
    case 'eval':
      return { value: await controller.evalExpression(String(args.expression ?? '')) };
    case 'wait': {
      const ms = Math.max(0, Math.min(30_000, Number(args.ms ?? 500)));
      await new Promise((r) => setTimeout(r, ms));
      return { waitedMs: ms };
    }
    case 'setSpeed':
      return { speed: controller.setSpeed(Number(args.speed ?? 1.0)) };
    case 'cursor':
      return { cursor: controller.getCursorState() };
    default:
      throw new Error(`Unknown browser action: ${action}`);
  }
}

export async function startDaemonProcess(argv: string[]): Promise<void> {
  const flags = parseCliArgs(argv);
  const session = sanitizeSessionName(typeof flags.session === 'string' ? flags.session : 'default');
  const sessionFile = getSessionFilePath(session);
  const userDataDir =
    typeof flags.profile === 'string' ? flags.profile : getProfileDirPath(session);
  const speed = typeof flags.speed === 'string' ? Number(flags.speed) || 1.0 : 1.0;

  const controller = new HumanBrowserController();
  const launchInfo = await controller.start({
    session,
    userDataDir,
    chromePath: typeof flags['chrome-path'] === 'string' ? flags['chrome-path'] : undefined,
    cdpPort: typeof flags.cdp === 'string' ? Number(flags.cdp) : undefined,
    autoConnect: Boolean(flags['auto-connect']),
    width: typeof flags.width === 'string' ? Number(flags.width) : undefined,
    height: typeof flags.height === 'string' ? Number(flags.height) : undefined,
    speed,
  });

  const idleTimeoutMs = Number(process.env.CURSOR_BROWSER_IDLE_MS ?? 3_600_000);
  let idleTimer: NodeJS.Timeout | null = null;
  let closing = false;
  // Serialize browser actions so concurrent CLI requests never interleave mouse/key trajectories
  let queue: Promise<void> = Promise.resolve();

  const cleanupAndExit = async (code = 0) => {
    if (closing) return;
    closing = true;
    if (idleTimer) clearTimeout(idleTimer);
    await controller.close().catch(() => {});
    try {
      if (fs.existsSync(sessionFile)) {
        fs.unlinkSync(sessionFile);
      }
    } catch {
      // ignore
    }
    server.close(() => {
      process.exit(code);
    });
    setTimeout(() => process.exit(code), 800).unref();
  };

  const resetIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    if (idleTimeoutMs > 0) {
      idleTimer = setTimeout(() => {
        void cleanupAndExit(0);
      }, idleTimeoutMs);
      idleTimer.unref();
    }
  };

  const server = http.createServer(async (req, res) => {
    resetIdleTimer();
    const url = req.url ?? '/';

    if (req.method === 'GET' && url === '/health') {
      sendJson(res, 200, {
        ok: true,
        data: {
          session,
          connected: controller.isConnected,
          cursor: controller.getCursorState(),
          cdpPort: launchInfo.cdpPort,
        },
      });
      return;
    }

    if (req.method === 'POST' && url === '/action') {
      try {
        const raw = await readBody(req);
        const body = JSON.parse(raw) as ActionRequest;

        if (body.action === 'close') {
          sendJson(res, 200, { ok: true, data: { closed: true, session } });
          setTimeout(() => void cleanupAndExit(0), 25);
          return;
        }

        const result = await new Promise<Record<string, unknown>>((resolve, reject) => {
          queue = queue.then(
            () => dispatchAction(controller, body.action, body.args ?? {}).then(resolve, reject),
            () => dispatchAction(controller, body.action, body.args ?? {}).then(resolve, reject)
          );
        });

        sendJson(res, 200, { ok: true, data: result });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        sendJson(res, 400, { ok: false, error: message });
      }
      return;
    }

    sendJson(res, 404, { ok: false, error: 'Not found' });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    await cleanupAndExit(1);
    return;
  }

  const metadata: SessionMetadata = {
    session,
    daemonPid: process.pid,
    daemonPort: addr.port,
    cdpPort: launchInfo.cdpPort,
    chromePid: launchInfo.chromePid,
    chromePath: launchInfo.chromePath,
    userDataDir: launchInfo.userDataDir,
    ownedBrowser: launchInfo.ownedBrowser,
    speed,
    createdAt: new Date().toISOString(),
  };

  fs.writeFileSync(sessionFile, JSON.stringify(metadata, null, 2), 'utf8');
  resetIdleTimer();

  process.on('SIGINT', () => void cleanupAndExit(0));
  process.on('SIGTERM', () => void cleanupAndExit(0));
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
  startDaemonProcess(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
