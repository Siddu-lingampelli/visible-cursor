import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { HumanBrowserController, type SearchEngine } from '../browser/controller.js';
import type {
  BatchStep,
  BrowserCookie,
  CursorTheme,
  DaemonResponse,
  InputMode,
  SecurityPolicy,
  SemanticLocatorBy,
  SessionMetadata,
} from '../types.js';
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
  if (res.destroyed || res.writableEnded) {
    // Second sendJson call on same response — log and ignore to avoid
    // silent double-response that would hang the client.
    console.error('[daemon] sendJson called after response already sent; ignoring');
    return;
  }
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

/** Max request body accepted by the local daemon (5 MB). */
export const MAX_DAEMON_BODY_BYTES = 5 * 1024 * 1024;

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_DAEMON_BODY_BYTES) {
      // Do NOT destroy the socket: the caller must still be able to send the 413
      // response on it. Drain nothing further and throw; the handler replies 413.
      const err = new Error('Request body exceeds the 5 MB daemon limit.') as Error & { status?: number };
      err.status = 413;
      throw err;
    }
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function timingSafeBearerMatches(header: string | undefined, token: string): boolean {
  if (!header || !token) return false;
  const expected = `Bearer ${token}`;
  const a = Buffer.from(header, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Local-daemon request gate (defense in depth, all on 127.0.0.1):
 *  - Origin must be absent — browsers always send Origin on fetch/XHR, the CLI/MCP client never does.
 *  - Host must be 127.0.0.1/localhost — blocks DNS-rebinding hosts.
 *  - Authorization must be `Bearer <per-boot token>` (constant-time compare).
 * Returns an error string when rejected, or null when the request may proceed.
 */
export function checkDaemonRequestAuth(
  headers: http.IncomingHttpHeaders,
  token: string
): string | null {
  if (headers.origin !== undefined) {
    return 'Request rejected: cross-origin requests (Origin header present) are not allowed.';
  }
  const host = String(headers.host ?? '').toLowerCase();
  if (!host.startsWith('127.0.0.1:') && !host.startsWith('localhost:')) {
    return 'Request rejected: Host header must be 127.0.0.1 or localhost.';
  }
  const auth = headers.authorization;
  if (typeof auth !== 'string' || !timingSafeBearerMatches(auth, token)) {
    return 'Request rejected: missing or invalid daemon bearer token.';
  }
  return null;
}

export async function dispatchControllerAction(
  controller: HumanBrowserController,
  action: string,
  args: Record<string, unknown> = {}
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
        force: Boolean(args.force),
        confirmed: Boolean(args.confirmed),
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
    case 'drag':
      return await controller.drag(String(args.source), String(args.target), { speed, seed });
    case 'select':
      return await controller.select(
        String(args.target),
        Array.isArray(args.values) ? args.values.map(String) : [String(args.value ?? '')],
        {
          by: (args.by as 'value' | 'label' | 'auto') ?? 'auto',
          speed,
        }
      );
    case 'check':
      return await controller.setChecked(String(args.target), true, { speed });
    case 'uncheck':
      return await controller.setChecked(String(args.target), false, { speed });
    case 'upload':
      return await controller.upload(
        String(args.target),
        Array.isArray(args.files) ? args.files.map(String) : [String(args.file ?? '')],
        { speed }
      );
    case 'dialog':
      return await controller.handleDialog(
        (args.op as 'accept' | 'dismiss' | 'status') ?? 'status',
        args.promptText !== undefined ? String(args.promptText) : undefined
      );
    case 'autoDialog':
      return { autoDialog: controller.setAutoDialog(Boolean(args.enabled)) };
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
        url: args.url ? String(args.url) : undefined,
        submit: args.submit !== false,
        speed,
      });
    case 'scroll':
      return await controller.scroll(
        (args.direction as 'up' | 'down' | 'left' | 'right') ?? 'down',
        typeof args.amount === 'number' ? args.amount : 520,
        {
          speed,
          target: args.target ? String(args.target) : undefined,
        }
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
    case 'get':
      return {
        value: await controller.getInfo(
          (args.what as 'text' | 'html' | 'value' | 'attr' | 'url' | 'title') ?? 'text',
          args.target ? String(args.target) : undefined,
          args.attr ? String(args.attr) : undefined
        ),
      };
    case 'highlight':
      return await controller.highlight(
        String(args.target),
        typeof args.durationMs === 'number' ? args.durationMs : 1500
      );
    case 'cookies':
      return (await controller.cookies(
        (args.op as 'get' | 'set' | 'clear') ?? 'get',
        args.cookie as BrowserCookie | undefined
      )) as Record<string, unknown>;
    case 'storage':
      return {
        value: await controller.storage(
          (args.kind as 'local' | 'session') ?? 'local',
          (args.op as 'get' | 'set' | 'clear') ?? 'get',
          args.key !== undefined ? String(args.key) : undefined,
          args.value !== undefined ? String(args.value) : undefined
        ),
      };
    case 'stateSave':
      return await controller.saveState(
        String(args.filePath),
        args.passphrase ? String(args.passphrase) : undefined
      );
    case 'stateLoad':
      return await controller.loadState(
        String(args.filePath),
        args.passphrase ? String(args.passphrase) : undefined
      );
    case 'find':
      return await controller.find(
        {
          by: (args.by as SemanticLocatorBy) ?? 'text',
          value: String(args.value ?? ''),
          nth: typeof args.nth === 'number' ? args.nth : undefined,
          within: args.within ? String(args.within) : undefined,
        },
        (args.findAction as 'click' | 'dblclick' | 'hover' | 'type' | 'check' | 'uncheck' | 'text') ?? 'click',
        {
          text: args.text !== undefined ? String(args.text) : undefined,
          clear: Boolean(args.clear),
          submit: Boolean(args.submit),
          force: Boolean(args.force),
          speed,
        }
      );
    case 'download':
      return (await controller.download(
        String(args.target),
        args.savePath ? String(args.savePath) : undefined,
        {
          speed,
          timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
        }
      )) as unknown as Record<string, unknown>;
    case 'pdf':
      return await controller.pdf(String(args.filePath), {
        landscape: Boolean(args.landscape),
        printBackground: args.printBackground !== false,
      });
    case 'read':
      return await controller.read();
    case 'clipboard':
      return await controller.clipboard(
        (args.op as 'read' | 'write') ?? 'read',
        args.text !== undefined ? String(args.text) : undefined
      );
    case 'setViewport':
      return await controller.setViewport(
        Number(args.width ?? 1280),
        Number(args.height ?? 800),
        typeof args.scale === 'number' ? args.scale : 1,
        Boolean(args.mobile)
      );
    case 'setGeo':
      return await controller.setGeo(
        Number(args.latitude),
        Number(args.longitude),
        typeof args.accuracy === 'number' ? args.accuracy : 25
      );
    case 'setTimezone':
      return await controller.setTimezone(String(args.timezoneId));
    case 'setMedia':
      return await controller.setMedia(
        (args.colorScheme as 'dark' | 'light' | 'no-preference') ?? 'dark',
        Boolean(args.reducedMotion)
      );
    case 'networkRoute':
      return (await controller.routeNetwork({
        urlPattern: String(args.urlPattern ?? '*'),
        abort: Boolean(args.abort),
        status: typeof args.status === 'number' ? args.status : undefined,
        body: args.body !== undefined ? String(args.body) : undefined,
        contentType: args.contentType ? String(args.contentType) : undefined,
        headers: (args.headers as Record<string, string> | undefined) ?? undefined,
      })) as unknown as Record<string, unknown>;
    case 'networkUnroute':
      return await controller.unrouteNetwork(
        args.urlPattern ? String(args.urlPattern) : undefined
      );
    case 'networkBlock':
      return await controller.blockNetworkUrls(
        Array.isArray(args.patterns) ? args.patterns.map(String) : []
      );
    case 'networkBody':
      return await controller.getNetworkResponseBody(String(args.requestId));
    case 'diffSnapshot':
      return (await controller.diffSnapshot()) as unknown as Record<string, unknown>;
    case 'diffUrl':
      return (await controller.diffUrl(String(args.url1), String(args.url2))) as unknown as Record<string, unknown>;
    case 'recordStart':
      return await controller.recordStart(
        String(args.outputPath),
        typeof args.fps === 'number' ? args.fps : 12
      );
    case 'recordStop':
      return (await controller.recordStop()) as unknown as Record<string, unknown>;
    case 'setPolicy':
      return controller.setSecurityPolicy((args.policy as SecurityPolicy) ?? {}) as unknown as Record<string, unknown>;
    case 'getPolicy':
      return controller.getSecurityPolicy() as unknown as Record<string, unknown>;
    case 'pendingConfirms':
      return { pending: controller.listPendingConfirmations() };
    case 'confirm':
      return await controller.confirmPendingAction(String(args.id));
    case 'deny':
      return controller.denyPendingAction(String(args.id));
    case 'authSave':
      return controller.authSave(
        String(args.name),
        String(args.url),
        String(args.username),
        String(args.password),
        args.passphrase ? String(args.passphrase) : undefined
      );
    case 'authLogin':
      return await controller.authLogin(String(args.name), {
        passphrase: args.passphrase ? String(args.passphrase) : undefined,
        usernameSelector: args.usernameSelector ? String(args.usernameSelector) : undefined,
        passwordSelector: args.passwordSelector ? String(args.passwordSelector) : undefined,
        speed,
      });
    case 'authList':
      return { profiles: controller.authList() };
    case 'authDelete':
      return { deleted: controller.authDelete(String(args.name)) };
    case 'console':
      return { entries: controller.getConsoleLogs(Boolean(args.clear)) };
    case 'errors':
      return { entries: controller.getPageErrors(Boolean(args.clear)) };
    case 'network':
      return {
        entries: controller.getNetworkLog(
          Boolean(args.clear),
          args.filter ? String(args.filter) : undefined
        ),
      };
    case 'wait':
      return await controller.waitFor({
        ms: typeof args.ms === 'number' ? args.ms : undefined,
        target: args.target ? String(args.target) : undefined,
        text: args.text ? String(args.text) : undefined,
        urlGlob: args.urlGlob ? String(args.urlGlob) : undefined,
        idle: Boolean(args.idle),
        timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
      });
    case 'waitForHuman':
      return (await controller.waitForHuman({
        prompt: typeof args.prompt === 'string' ? args.prompt : undefined,
        timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
        waitForText: typeof args.waitForText === 'string' ? args.waitForText : undefined,
        waitForSelector:
          typeof args.waitForSelector === 'string' ? args.waitForSelector : undefined,
        resumeOnUrlChange: args.resumeOnUrlChange !== false,
      })) as unknown as Record<string, unknown>;
    case 'batch': {
      const steps = Array.isArray(args.steps) ? (args.steps as BatchStep[]) : [];
      const stopOnError = args.stopOnError !== false;
      const results: Array<{
        index: number;
        action: string;
        ok: boolean;
        data?: Record<string, unknown>;
        error?: string;
      }> = [];
      for (let i = 0; i < steps.length; i++) {
        const s = steps[i];
        if (!s || typeof s.action !== 'string') {
          const msg = `Batch step ${i} is missing "action".`;
          results.push({ index: i, action: '', ok: false, error: msg });
          if (stopOnError) throw new Error(msg);
          continue;
        }
        try {
          const data = await dispatchControllerAction(controller, s.action, s.args ?? s.params ?? {});
          results.push({ index: i, action: s.action, ok: true, data });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          results.push({ index: i, action: s.action, ok: false, error: msg });
          if (stopOnError) {
            throw new Error(`Batch failed at step ${i} (${s.action}): ${msg}`);
          }
        }
      }
      return { executed: results.length, results };
    }
    case 'setSpeed':
      return { speed: controller.setSpeed(Number(args.speed ?? 1.0)) };
    case 'setMode':
      return controller.setMode(args.mode === 'fast' ? 'fast' : 'human') as unknown as Record<string, unknown>;
    case 'setTheme':
      return controller.setTheme(String(args.theme ?? 'glacial-cyan') as CursorTheme) as unknown as Record<string, unknown>;
    case 'getTheme':
      return { theme: controller.getTheme() };
    case 'cursor':
      return { cursor: controller.getCursorState(), ...controller.getMode() };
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
  const headless = Boolean(flags.headless);
  const mode: InputMode = flags.mode === 'fast' ? 'fast' : 'human';

  const splitCsv = (val: unknown): string[] | undefined =>
    typeof val === 'string' && val.trim()
      ? val.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined;

  const securityPolicy: SecurityPolicy = {
    allowedDomains: splitCsv(flags['allowed-domains'] ?? process.env.CURSOR_BROWSER_ALLOWED_DOMAINS),
    blockedDomains: splitCsv(flags['blocked-domains'] ?? process.env.CURSOR_BROWSER_BLOCKED_DOMAINS),
    confirmActions: splitCsv(flags['confirm-actions'] ?? process.env.CURSOR_BROWSER_CONFIRM_ACTIONS),
    guardDestructive: Boolean(flags['guard-destructive']),
    allowedSchemes: splitCsv(flags['allowed-schemes'] ?? process.env.CBH_ALLOWED_SCHEMES),
    uploadAllowedDir:
      (typeof flags['allowed-dir'] === 'string' ? flags['allowed-dir'] : undefined) ??
      process.env.CBH_ALLOWED_DIR ??
      undefined,
  };

  const theme = ((typeof flags.theme === 'string' ? flags.theme : process.env.CURSOR_BROWSER_THEME) ?? 'glacial-cyan') as CursorTheme;

  const controller = new HumanBrowserController();
  const launchInfo = await controller.start({
    session,
    userDataDir,
    chromePath: typeof flags['chrome-path'] === 'string' ? flags['chrome-path'] : undefined,
    cdpPort: typeof flags.cdp === 'string' ? Number(flags.cdp) : undefined,
    autoConnect: Boolean(flags['auto-connect']),
    autoDialog: !Boolean(flags['no-auto-dialog']),
    proxy: typeof flags.proxy === 'string' ? flags.proxy : process.env.CURSOR_BROWSER_PROXY,
    proxyBypass: typeof flags['proxy-bypass'] === 'string' ? flags['proxy-bypass'] : undefined,
    securityPolicy,
    width: typeof flags.width === 'string' ? Number(flags.width) : undefined,
    height: typeof flags.height === 'string' ? Number(flags.height) : undefined,
    speed,
    headless,
    mode,
    theme,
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

  // Per-boot bearer token: zero-config for the CLI/MCP client (read from the session
  // file), but blocks other local processes and any webpage-driven fetch to 127.0.0.1.
  const daemonToken = crypto.randomBytes(32).toString('hex');

  const server = http.createServer(async (req, res) => {
    // Outer safety net: never let a handler throw (e.g. writing to a dead socket)
    // crash the daemon via an unhandled rejection.
    try {
      await handleDaemonRequest(req, res);
    } catch {
      sendJson(res, 400, { ok: false, error: 'Internal daemon error.' });
    }
  });

  async function handleDaemonRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    resetIdleTimer();
    const authError = checkDaemonRequestAuth(req.headers, daemonToken);
    if (authError) {
      sendJson(res, 403, { ok: false, error: authError });
      return;
    }
    const url = req.url ?? '/';

    // Wrapper to ensure handler can't call sendJson twice (would hang client)
    let responseSent = false;
    const safeSend = (status: number, body: DaemonResponse) => {
      if (responseSent) {
        console.error('[daemon] Handler attempted to send response twice; ignoring');
        return;
      }
      responseSent = true;
      sendJson(res, status, body);
    };

    if (req.method === 'GET' && url === '/health') {
      safeSend(200, {
        ok: true,
        data: {
          session,
          connected: controller.isConnected,
          cursor: controller.getCursorState(),
          ...controller.getMode(),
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
          safeSend(200, { ok: true, data: { closed: true, session } });
          setTimeout(() => void cleanupAndExit(0), 25);
          return;
        }

        const result = await new Promise<Record<string, unknown>>((resolve, reject) => {
          queue = queue.then(
            () => dispatchControllerAction(controller, body.action, body.args ?? {}).then(resolve, reject),
            () => dispatchControllerAction(controller, body.action, body.args ?? {}).then(resolve, reject)
          );
        });

        safeSend(200, { ok: true, data: result });
      } catch (err) {
        const status = (err as { status?: number }).status;
        const message = err instanceof Error ? err.message : String(err);
        safeSend(status === 413 ? 413 : 400, { ok: false, error: message });
      }
      return;
    }

    safeSend(404, { ok: false, error: 'Not found' });
  }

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
    token: daemonToken,
    cdpPort: launchInfo.cdpPort,
    chromePid: launchInfo.chromePid,
    chromePath: launchInfo.chromePath,
    userDataDir: launchInfo.userDataDir,
    ownedBrowser: launchInfo.ownedBrowser,
    speed,
    headless,
    mode,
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
