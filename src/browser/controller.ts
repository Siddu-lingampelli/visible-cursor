import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CdpClient } from '../cdp/client.js';
import {
  discoverRunningChromeCdp,
  launchHeadedChrome,
  type LaunchedChrome,
} from '../cdp/launcher.js';
import { pressHumanKey, typeHumanText } from '../cursor/keyboard.js';
import {
  createPrng,
  generateHumanPath,
  generateHumanScrollSteps,
  pickHumanTargetPoint,
} from '../cursor/motion.js';
import { buildCursorOverlayScript, resolveThemeRgb } from '../cursor/overlay.js';
import type { CursorTheme } from '../types.js';
import type {
  BrowserCookie,
  ConsoleEntry,
  CursorState,
  DialogInfo,
  DownloadResult,
  ErrorEntry,
  HumanHandoffOptions,
  HumanHandoffResult,
  InputMode,
  MotionOptions,
  NetworkEntry,
  NetworkRouteRule,
  PendingConfirmation,
  Point,
  RecordingResult,
  Rect,
  SecurityPolicy,
  SemanticFindQuery,
  SnapshotDiffResult,
  SnapshotElement,
  SnapshotResult,
  TabInfo,
} from '../types.js';
import { fetchNetworkResponseBody, NetworkInterceptor } from './network.js';
import { ScreencastRecorder } from './recording.js';
import {
  assertUploadPathAllowed,
  checkUrlSecurity,
  deleteVaultEntry,
  listVaultEntries,
  loadVaultEntry,
  matchDestructiveAction,
  saveVaultEntry,
} from './security.js';
import {
  captureAccessibilitySnapshot,
  computeSnapshotDiff,
  extractReadableText,
  findSearchCandidateInSnapshot,
  findSemanticElementObject,
  matchSnapshotElement,
  type FrameSessionRef,
} from './snapshot.js';
import {
  clearAllCookies,
  exportBrowserState,
  getAllCookies,
  importBrowserState,
  manageWebStorage,
  setBrowserCookie,
} from './state.js';

interface TargetRecord {
  targetId: string;
  sessionId: string;
  type: string;
  url: string;
  title: string;
}

interface ElementBoxMetrics {
  found: boolean;
  visible: boolean;
  rect: Rect;
  viewportWidth: number;
  viewportHeight: number;
  tagName: string;
  inputType: string;
  isEditable: boolean;
  checked?: boolean;
}

interface ResolvedTarget {
  objectId: string;
  backendNodeId?: number;
  sessionId: string;
  displayName: string;
  metrics: ElementBoxMetrics;
}

export type SearchEngine = 'google' | 'duckduckgo' | 'bing' | 'youtube' | 'current';

const SEARCH_ENGINE_URLS: Record<Exclude<SearchEngine, 'current'>, string> = {
  google: 'https://www.google.com/',
  duckduckgo: 'https://duckduckgo.com/',
  bing: 'https://www.bing.com/',
  youtube: 'https://www.youtube.com/',
};

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
}

function parseCoordinateTarget(target: string): Point | null {
  const match = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec(target);
  if (!match) return null;
  return { x: Number(match[1]), y: Number(match[2]) };
}

function globToRegex(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '.*')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

function pushRing<T>(arr: T[], item: T, max = 120): void {
  arr.push(item);
  if (arr.length > max) {
    arr.splice(0, arr.length - max);
  }
}

export interface ControllerStartOptions {
  session: string;
  userDataDir: string;
  chromePath?: string;
  cdpPort?: number;
  autoConnect?: boolean;
  autoDialog?: boolean;
  proxy?: string;
  proxyBypass?: string;
  securityPolicy?: SecurityPolicy;
  width?: number;
  height?: number;
  speed?: number;
  headless?: boolean;
  mode?: InputMode;
  theme?: CursorTheme;
}

/**
 * Core Chrome/Chromium automation controller.
 * Reads DOM & Accessibility Tree over CDP (including nested/cross-origin iframes),
 * while performing EVERY action through visible human cursor trajectories and
 * real CDP keyboard/wheel physics (never `page.click()` or silent DOM mutations).
 */
export class HumanBrowserController {
  private cdp: CdpClient | null = null;
  private chromeProcess: ChildProcess | null = null;
  private ownedBrowser = false;
  private cdpPort = 0;
  private chromePath = '';
  private userDataDir = '';

  private targets = new Map<string, TargetRecord>();
  private iframeTargets = new Map<string, FrameSessionRef>();
  private configuredSessions = new Set<string>();
  private configuredIframeSessions = new Set<string>();
  private activeTargetId: string | null = null;

  private cursor: CursorState = {
    x: 240,
    y: 220,
    visible: true,
    mode: 'idle',
  };

  private theme: CursorTheme = 'one';

  private lastSnapshot: SnapshotElement[] = [];
  private lastSnapshotText = '';
  private previousSnapshotText = '';
  private defaultSpeed = 1.0;
  private headless = false;
  private inputMode: InputMode = 'human';

  private autoDialog = true;
  private dialogs: DialogInfo[] = [];
  private pendingDialog: DialogInfo | null = null;

  private pendingRequests = new Map<string, number>();
  private consoleLogs: ConsoleEntry[] = [];
  private pageErrors: ErrorEntry[] = [];
  private networkLog: NetworkEntry[] = [];

  private networkInterceptor = new NetworkInterceptor();
  private recorder = new ScreencastRecorder();
  private securityPolicy: SecurityPolicy = {};
  private pendingConfirmations = new Map<
    string,
    { meta: PendingConfirmation; execute: () => Promise<Record<string, unknown>> }
  >();
  private nextConfirmId = 1;
  private visitedOrigins = new Set<string>();
  private activeDownloads = new Map<string, DownloadResult>();
  private clipboardBuffer = '';

  /** Updates the input execution mode (`human` vs `fast`) at runtime. */
  setMode(mode: InputMode): { mode: InputMode; headless: boolean } {
    this.inputMode = mode === 'fast' ? 'fast' : 'human';
    return { mode: this.inputMode, headless: this.headless };
  }

  /** Returns the current input execution mode (`human` vs `fast`) and headless flag. */
  getMode(): { mode: InputMode; headless: boolean } {
    return { mode: this.inputMode, headless: this.headless };
  }

  /** Updates the cursor theme at runtime ('one', built-in name, or #rrggbb hex). */
  setTheme(theme: CursorTheme): { theme: CursorTheme } {
    this.theme = theme;
    // Inject theme into all active frames.
    // `one` must reach the page as the literal name so the gradient defs apply;
    // solid names/#hex are resolved to "r, g, b" for the CSS custom property.
    const cdp = this.requireCdp();
    const sessions = [...this.configuredSessions, ...this.configuredIframeSessions];
    const themeArg = theme === 'one' ? 'one' : resolveThemeRgbString(theme);
    for (const sessionId of sessions) {
      try {
        cdp.send(
          'Runtime.evaluate',
          { expression: `window.__cbhCursor && window.__cbhCursor.setTheme("${themeArg.replace(/"/g, '')}")` },
          sessionId
        ).catch(() => {});
      } catch {}
    }
    return { theme: this.theme };
  }

  /** Returns the current cursor theme. */
  getTheme(): CursorTheme {
    return this.theme;
  }

  async start(options: ControllerStartOptions): Promise<{
    cdpPort: number;
    chromePid: number | null;
    chromePath: string;
    userDataDir: string;
    ownedBrowser: boolean;
  }> {
    this.defaultSpeed = Math.max(0.25, Math.min(4.0, options.speed ?? 1.0));
    this.headless = Boolean(options.headless);
    this.inputMode = options.mode === 'fast' ? 'fast' : 'human';
    this.autoDialog = options.autoDialog !== false;
    this.securityPolicy = options.securityPolicy ?? {};
    this.userDataDir = options.userDataDir;
    this.theme = options.theme ?? 'one';

    let wsEndpoint: string;
    if (options.cdpPort || options.autoConnect) {
      const discovered = await discoverRunningChromeCdp(options.cdpPort);
      this.cdpPort = discovered.cdpPort;
      wsEndpoint = discovered.wsEndpoint;
      this.ownedBrowser = false;
      this.chromePath = options.chromePath ?? 'attached-chrome';
    } else {
      const launched: LaunchedChrome = await launchHeadedChrome({
        chromePath: options.chromePath,
        userDataDir: options.userDataDir,
        proxy: options.proxy,
        proxyBypass: options.proxyBypass,
        width: options.width,
        height: options.height,
        headless: this.headless,
      });
      this.chromeProcess = launched.process;
      this.cdpPort = launched.cdpPort;
      wsEndpoint = launched.wsEndpoint;
      this.chromePath = launched.chromePath;
      this.ownedBrowser = true;
    }

    const cdp = new CdpClient(wsEndpoint);
    await cdp.connect();
    this.cdp = cdp;

    this.registerTargetListeners(cdp);

    await cdp.send('Target.setDiscoverTargets', { discover: true });
    await cdp.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    });

    await this.refreshTargets();
    const active = this.ensureActiveTarget();
    await this.ensureSessionReady(active.sessionId);

    return {
      cdpPort: this.cdpPort,
      chromePid: this.chromeProcess?.pid ?? null,
      chromePath: this.chromePath,
      userDataDir: this.userDataDir,
      ownedBrowser: this.ownedBrowser,
    };
  }

  get isConnected(): boolean {
    return this.cdp !== null && this.cdp.isOpen;
  }

  getCursorState(): CursorState {
    return { ...this.cursor };
  }

  setSpeed(speed: number): number {
    this.defaultSpeed = Math.max(0.25, Math.min(4.0, speed));
    return this.defaultSpeed;
  }

  setAutoDialog(enabled: boolean): boolean {
    this.autoDialog = enabled;
    return this.autoDialog;
  }

  private registerTargetListeners(cdp: CdpClient): void {
    cdp.on('Target.attachedToTarget', (params: { sessionId?: string; targetInfo?: Record<string, unknown> }) => {
      const info = params.targetInfo ?? {};
      const targetId = String(info.targetId ?? '');
      const type = String(info.type ?? '');
      const sessionId = String(params.sessionId ?? '');
      if (!targetId || !sessionId) return;

      if (type === 'page') {
        this.targets.set(targetId, {
          targetId,
          sessionId,
          type,
          url: String(info.url ?? 'about:blank'),
          title: String(info.title ?? ''),
        });
        if (!this.activeTargetId) {
          this.activeTargetId = targetId;
        }
        void this.ensureSessionReady(sessionId);
      } else if (type === 'iframe') {
        this.iframeTargets.set(targetId, {
          targetId,
          sessionId,
          url: String(info.url ?? ''),
        });
        void this.ensureIframeSessionReady(sessionId);
      }
    });

    cdp.on('Target.targetInfoChanged', (params: { targetInfo?: Record<string, unknown> }) => {
      const info = params.targetInfo ?? {};
      const targetId = String(info.targetId ?? '');
      const existing = this.targets.get(targetId);
      if (existing) {
        existing.url = String(info.url ?? existing.url);
        existing.title = String(info.title ?? existing.title);
      }
      const iframe = this.iframeTargets.get(targetId);
      if (iframe) {
        iframe.url = String(info.url ?? iframe.url);
      }
    });

    cdp.on('Target.targetDestroyed', (params: { targetId?: string }) => {
      const targetId = String(params.targetId ?? '');
      const existing = this.targets.get(targetId);
      if (existing) {
        this.configuredSessions.delete(existing.sessionId);
      }
      this.targets.delete(targetId);

      const iframe = this.iframeTargets.get(targetId);
      if (iframe) {
        this.configuredIframeSessions.delete(iframe.sessionId);
      }
      this.iframeTargets.delete(targetId);

      if (this.activeTargetId === targetId) {
        const next = this.targets.values().next().value;
        this.activeTargetId = next ? next.targetId : null;
      }
    });

    cdp.on('Page.loadEventFired', (_params: unknown, sessionId?: string) => {
      if (sessionId && sessionId === this.activeSessionIdOrNull()) {
        void this.injectOrSyncOverlay(sessionId);
      }
    });

    cdp.on('Page.domContentEventFired', (_params: unknown, sessionId?: string) => {
      if (sessionId && sessionId === this.activeSessionIdOrNull()) {
        void this.injectOrSyncOverlay(sessionId);
      }
    });

    cdp.on('Page.frameNavigated', (params: { frame?: { url?: string; parentId?: string } }, sessionId?: string) => {
      const frameUrl = params.frame?.url;
      if (frameUrl && !params.frame?.parentId) {
        try {
          const parsed = new URL(frameUrl);
          if (parsed.origin && parsed.origin !== 'null') {
            this.visitedOrigins.add(parsed.origin);
          }
        } catch {
          // ignore
        }
      }
      if (sessionId && sessionId === this.activeSessionIdOrNull()) {
        void this.injectOrSyncOverlay(sessionId);
      }
    });

    cdp.on(
      'Fetch.requestPaused',
      (params: { requestId?: string; request?: { url?: string } }, sessionId?: string) => {
        if (sessionId) {
          void this.networkInterceptor.handleRequestPaused(cdp, sessionId, params);
        }
      }
    );

    cdp.on(
      'Page.screencastFrame',
      (params: { data?: string; sessionId?: number }, sessionId?: string) => {
        if (sessionId) {
          this.recorder.handleFrame(cdp, sessionId, params);
        }
      }
    );

    cdp.on(
      'Browser.downloadWillBegin',
      (params: { guid?: string; suggestedFilename?: string; url?: string }) => {
        if (!params.guid) return;
        this.activeDownloads.set(params.guid, {
          guid: params.guid,
          suggestedFilename: String(params.suggestedFilename ?? 'download'),
          filePath: '',
          url: String(params.url ?? ''),
          totalBytes: 0,
          state: 'inProgress',
        });
      }
    );

    cdp.on(
      'Browser.downloadProgress',
      (params: { guid?: string; state?: string; totalBytes?: number; filePath?: string }) => {
        if (!params.guid) return;
        const existing = this.activeDownloads.get(params.guid);
        if (!existing) return;
        if (typeof params.totalBytes === 'number') existing.totalBytes = params.totalBytes;
        if (params.filePath) existing.filePath = params.filePath;
        if (params.state === 'canceled' || params.state === 'completed') {
          existing.state = params.state;
        }
      }
    );

    cdp.on(
      'Page.javascriptDialogOpening',
      (
        params: {
          message?: string;
          type?: 'alert' | 'confirm' | 'prompt' | 'beforeunload';
          url?: string;
          defaultPrompt?: string;
        },
        sessionId?: string
      ) => {
        const entry: DialogInfo = {
          type: params.type ?? 'alert',
          message: String(params.message ?? ''),
          url: String(params.url ?? ''),
          defaultPrompt: params.defaultPrompt,
          handled: false,
          timestamp: new Date().toISOString(),
        };

        if (this.autoDialog && sessionId) {
          entry.handled = true;
          entry.action = 'accept';
          pushRing(this.dialogs, entry, 30);
          this.pendingDialog = null;
          void cdp
            .send(
              'Page.handleJavaScriptDialog',
              {
                accept: true,
                ...(params.defaultPrompt !== undefined ? { promptText: params.defaultPrompt } : {}),
              },
              sessionId
            )
            .catch(() => {});
        } else {
          this.pendingDialog = entry;
          pushRing(this.dialogs, entry, 30);
        }
      }
    );

    cdp.on(
      'Runtime.consoleAPICalled',
      (params: { type?: string; args?: Array<{ value?: unknown; description?: string }> }, sessionId?: string) => {
        if (sessionId && sessionId !== this.activeSessionIdOrNull()) return;
        const text = (params.args ?? [])
          .map((a) => (a.value !== undefined ? String(a.value) : String(a.description ?? '')))
          .join(' ')
          .trim();
        pushRing(this.consoleLogs, {
          level: String(params.type ?? 'log'),
          text,
          timestamp: new Date().toISOString(),
        });
      }
    );

    cdp.on(
      'Runtime.exceptionThrown',
      (
        params: {
          exceptionDetails?: {
            text?: string;
            url?: string;
            lineNumber?: number;
            columnNumber?: number;
            exception?: { description?: string };
          };
        },
        sessionId?: string
      ) => {
        if (sessionId && sessionId !== this.activeSessionIdOrNull()) return;
        const det = params.exceptionDetails;
        pushRing(this.pageErrors, {
          message: String(det?.exception?.description ?? det?.text ?? 'Uncaught exception'),
          url: det?.url,
          line: det?.lineNumber,
          column: det?.columnNumber,
          timestamp: new Date().toISOString(),
        });
      }
    );

    cdp.on('Network.requestWillBeSent', (params: { requestId?: string }, sessionId?: string) => {
      if (sessionId && sessionId !== this.activeSessionIdOrNull()) return;
      if (params.requestId) {
        this.pendingRequests.set(params.requestId, Date.now());
      }
    });

    cdp.on('Network.loadingFinished', (params: { requestId?: string }) => {
      if (params.requestId) this.pendingRequests.delete(params.requestId);
    });

    cdp.on('Network.loadingFailed', (params: { requestId?: string }) => {
      if (params.requestId) this.pendingRequests.delete(params.requestId);
    });

    cdp.on(
      'Network.responseReceived',
      (
        params: {
          requestId?: string;
          type?: string;
          response?: { url?: string; status?: number };
        },
        sessionId?: string
      ) => {
        if (sessionId && sessionId !== this.activeSessionIdOrNull()) return;
        pushRing(this.networkLog, {
          requestId: String(params.requestId ?? ''),
          url: String(params.response?.url ?? ''),
          status: Number(params.response?.status ?? 0),
          type: String(params.type ?? 'Other'),
          timestamp: new Date().toISOString(),
        });
      }
    );
  }

  private async refreshTargets(): Promise<void> {
    const cdp = this.requireCdp();
    const { targetInfos } = await cdp.send<{ targetInfos?: Array<Record<string, unknown>> }>(
      'Target.getTargets'
    );

    const pageTargets = (targetInfos ?? []).filter((t) => t.type === 'page');
    for (const info of pageTargets) {
      const targetId = String(info.targetId ?? '');
      if (!targetId) continue;
      if (!this.targets.has(targetId)) {
        const attached = await cdp.send<{ sessionId: string }>('Target.attachToTarget', {
          targetId,
          flatten: true,
        });
        this.targets.set(targetId, {
          targetId,
          sessionId: attached.sessionId,
          type: 'page',
          url: String(info.url ?? 'about:blank'),
          title: String(info.title ?? ''),
        });
      }
    }

    if (!this.activeTargetId && this.targets.size > 0) {
      const first = this.targets.values().next().value;
      this.activeTargetId = first ? first.targetId : null;
    }
  }

  private activeSessionIdOrNull(): string | null {
    if (!this.activeTargetId) return null;
    return this.targets.get(this.activeTargetId)?.sessionId ?? null;
  }

  private ensureActiveTarget(): TargetRecord {
    if (this.activeTargetId) {
      const found = this.targets.get(this.activeTargetId);
      if (found) return found;
    }
    const first = this.targets.values().next().value;
    if (!first) {
      throw new Error('No open Chrome page tab found.');
    }
    this.activeTargetId = first.targetId;
    return first;
  }

  private requireCdp(): CdpClient {
    if (!this.cdp || !this.cdp.isOpen) {
      throw new Error('Browser CDP session is not connected.');
    }
    return this.cdp;
  }

  private async ensureSessionReady(sessionId: string): Promise<void> {
    if (this.configuredSessions.has(sessionId)) return;
    this.configuredSessions.add(sessionId);

    const cdp = this.requireCdp();
    try {
      await Promise.all([
        cdp.send('Page.enable', {}, sessionId),
        cdp.send('DOM.enable', {}, sessionId),
        cdp.send('Runtime.enable', {}, sessionId),
        cdp.send('Accessibility.enable', {}, sessionId),
        cdp.send('Network.enable', {}, sessionId),
      ]);
      if (!(this.headless && this.inputMode === 'fast')) {
        await cdp.send(
          'Page.addScriptToEvaluateOnNewDocument',
          { source: buildCursorOverlayScript(this.cursor, this.theme) },
          sessionId
        );
      }
      await this.networkInterceptor.attachSession(cdp, sessionId);
      await this.injectOrSyncOverlay(sessionId);
    } catch {
      this.configuredSessions.delete(sessionId);
    }
  }

  private async ensureIframeSessionReady(sessionId: string): Promise<void> {
    if (this.configuredIframeSessions.has(sessionId)) return;
    this.configuredIframeSessions.add(sessionId);

    const cdp = this.requireCdp();
    try {
      await Promise.all([
        cdp.send('Page.enable', {}, sessionId),
        cdp.send('DOM.enable', {}, sessionId),
        cdp.send('Runtime.enable', {}, sessionId),
        cdp.send('Accessibility.enable', {}, sessionId),
      ]);
    } catch {
      this.configuredIframeSessions.delete(sessionId);
    }
  }

  private async injectOrSyncOverlay(sessionId: string): Promise<void> {
    if (this.headless && this.inputMode === 'fast') return;
    const cdp = this.requireCdp();
    try {
      await cdp.send(
        'Runtime.evaluate',
        { expression: buildCursorOverlayScript(this.cursor, this.theme) },
        sessionId
      );
    } catch {
      // Transient navigation race
    }
  }

  private async syncOverlayState(sessionId: string, partial: Partial<CursorState>): Promise<void> {
    Object.assign(this.cursor, partial);
    if (this.headless && this.inputMode === 'fast') return;
    const cdp = this.requireCdp();
    try {
      await cdp.send(
        'Runtime.evaluate',
        {
          expression: `window.__cbhCursor && window.__cbhCursor.setState(${JSON.stringify(this.cursor)})`,
        },
        sessionId
      );
    } catch {
      // ignore transient navigation race
    }
  }

  private async getViewportSize(sessionId: string): Promise<{ width: number; height: number }> {
    const cdp = this.requireCdp();
    const res = await cdp.send<{ result?: { value?: { width: number; height: number } } }>(
      'Runtime.evaluate',
      {
        expression: `({ width: window.innerWidth || 1280, height: window.innerHeight || 800 })`,
        returnByValue: true,
      },
      sessionId
    );
    return res.result?.value ?? { width: 1280, height: 800 };
  }

  /** Navigates the active Chrome tab to `url`, keeping the glowing cursor alive across the load. */
  async open(url: string): Promise<{ url: string; title: string }> {
    const normalizedUrl = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url) ? url : `https://${url}`;
    const policyCheck = checkUrlSecurity(normalizedUrl, this.securityPolicy);
    if (!policyCheck.allowed) {
      throw new Error(policyCheck.reason ?? `Navigation blocked by security policy: ${normalizedUrl}`);
    }

    const target = this.ensureActiveTarget();
    await this.ensureSessionReady(target.sessionId);

    const cdp = this.requireCdp();
    this.pendingRequests.clear();
    await this.syncOverlayState(target.sessionId, { mode: 'moving', label: 'Opening page...' });

    const navPromise = this.waitForPageSettle(target.sessionId, 12_000);
    await cdp.send('Page.navigate', { url: normalizedUrl }, target.sessionId);
    await navPromise;

    await this.injectOrSyncOverlay(target.sessionId);
    await this.syncOverlayState(target.sessionId, { mode: 'idle', label: '' });

    const meta = await this.getPageMeta(target.sessionId);
    try {
      const origin = new URL(meta.url).origin;
      if (origin && origin !== 'null') this.visitedOrigins.add(origin);
    } catch {
      // ignore
    }
    target.url = meta.url;
    target.title = meta.title;
    this.lastSnapshot = [];
    return meta;
  }

  private async getPageMeta(sessionId: string): Promise<{ url: string; title: string }> {
    const cdp = this.requireCdp();
    const res = await cdp.send<{ result?: { value?: { url: string; title: string } } }>(
      'Runtime.evaluate',
      { expression: `({ url: location.href, title: document.title })`, returnByValue: true },
      sessionId
    );
    return res.result?.value ?? { url: '', title: '' };
  }

  private async waitForPageSettle(sessionId: string, timeoutMs = 10_000): Promise<void> {
    const cdp = this.requireCdp();
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(hardTimer);
        cdp.off('Page.loadEventFired', onLoad);
        resolve();
      };

      const onLoad = (_p: unknown, sid?: string) => {
        if (sid === sessionId) {
          setTimeout(done, 90);
        }
      };

      const hardTimer = setTimeout(done, timeoutMs);
      cdp.on('Page.loadEventFired', onLoad);
    });

    const deadline = Date.now() + 1800;
    while (Date.now() < deadline) {
      try {
        const res = await cdp.send<{ result?: { value?: string } }>(
          'Runtime.evaluate',
          { expression: 'document.readyState', returnByValue: true },
          sessionId
        );
        if (res.result?.value === 'complete' || res.result?.value === 'interactive') {
          break;
        }
      } catch {
        // transient
      }
      await sleep(60);
    }

    // Wait briefly for short-lived initial XHR/fetch requests to settle (ignoring long-polling)
    const netDeadline = Date.now() + 450;
    while (Date.now() < netDeadline) {
      const now = Date.now();
      const activeRecent = Array.from(this.pendingRequests.values()).filter((t) => now - t < 3500);
      if (activeRecent.length === 0) break;
      await sleep(60);
    }
  }

  /** Captures an interactive accessibility snapshot across the active tab and attached iframes. */
  async snapshot(options: { includeContext?: boolean } = {}): Promise<SnapshotResult> {
    const target = this.ensureActiveTarget();
    await this.ensureSessionReady(target.sessionId);

    const activeIframes = Array.from(this.iframeTargets.values());
    for (const f of activeIframes) {
      await this.ensureIframeSessionReady(f.sessionId);
    }

    const snap = await captureAccessibilitySnapshot(this.requireCdp(), target.sessionId, {
      includeContext: options.includeContext,
      iframeSessions: activeIframes,
    });
    if (this.lastSnapshotText) {
      this.previousSnapshotText = this.lastSnapshotText;
    }
    this.lastSnapshotText = snap.text;
    this.lastSnapshot = snap.elements;
    target.url = snap.url;
    target.title = snap.title;
    return snap;
  }

  /** Smoothly moves the real CDP pointer & visible glowing cursor along a human Bezier curve. */
  async moveCursorTo(x: number, y: number, options: MotionOptions = {}): Promise<Point> {
    const target = this.ensureActiveTarget();
    await this.ensureSessionReady(target.sessionId);
    const cdp = this.requireCdp();
    const viewport = await this.getViewportSize(target.sessionId);
    const speed = options.speed ?? this.defaultSpeed;

    if (this.inputMode === 'fast') {
      const clamped: Point = {
        x: Math.round(Math.max(1, Math.min(viewport.width - 1, x)) * 10) / 10,
        y: Math.round(Math.max(1, Math.min(viewport.height - 1, y)) * 10) / 10,
      };
      await cdp.send(
        'Input.dispatchMouseEvent',
        {
          type: 'mouseMoved',
          x: clamped.x,
          y: clamped.y,
          pointerType: 'mouse',
        },
        target.sessionId
      );
      this.cursor.x = clamped.x;
      this.cursor.y = clamped.y;
      await this.syncOverlayState(target.sessionId, {
        mode: 'idle',
        ...(options.label !== undefined ? { label: options.label } : {}),
      });
      return clamped;
    }

    await this.syncOverlayState(target.sessionId, {
      mode: 'moving',
      ...(options.label !== undefined ? { label: options.label } : {}),
    });

    const pathPlan = generateHumanPath(
      { x: this.cursor.x, y: this.cursor.y },
      { x, y },
      { ...options, speed, viewport }
    );

    for (const step of pathPlan.points) {
      await cdp.send(
        'Input.dispatchMouseEvent',
        {
          type: 'mouseMoved',
          x: step.x,
          y: step.y,
          pointerType: 'mouse',
        },
        target.sessionId
      );
      this.cursor.x = step.x;
      this.cursor.y = step.y;
      if (step.delayMs > 0) {
        await sleep(step.delayMs);
      }
    }

    await this.syncOverlayState(target.sessionId, { mode: 'idle' });
    return pathPlan.target;
  }

  private async getOopifOffset(mainSessionId: string, frameSessionId: string): Promise<Point> {
    if (frameSessionId === mainSessionId) {
      return { x: 0, y: 0 };
    }
    const cdp = this.requireCdp();
    try {
      const treeRes = await cdp.send<{ frameTree?: { frame?: { id?: string } } }>(
        'Page.getFrameTree',
        {},
        frameSessionId
      );
      const frameId = treeRes.frameTree?.frame?.id;
      if (!frameId) return { x: 0, y: 0 };

      const ownerRes = await cdp.send<{ backendNodeId?: number }>(
        'DOM.getFrameOwner',
        { frameId },
        mainSessionId
      );
      if (!ownerRes.backendNodeId) return { x: 0, y: 0 };

      const resolved = await cdp.send<{ object?: { objectId?: string } }>(
        'DOM.resolveNode',
        { backendNodeId: ownerRes.backendNodeId },
        mainSessionId
      );
      if (!resolved.object?.objectId) return { x: 0, y: 0 };

      const ownerMetrics = await this.measureRawObject(mainSessionId, resolved.object.objectId);
      return { x: ownerMetrics.rect.x, y: ownerMetrics.rect.y };
    } catch {
      return { x: 0, y: 0 };
    }
  }

  private async resolveSnapshotElementObjectId(
    matched: SnapshotElement,
    mainSessionId: string
  ): Promise<{ objectId?: string; sessionId: string }> {
    const cdp = this.requireCdp();
    const targetSessionId = matched.frameSessionId ?? mainSessionId;

    if (matched.domRefKey) {
      const evalRes = await cdp.send<{ result?: { objectId?: string } }>(
        'Runtime.evaluate',
        {
          expression: `globalThis[Symbol.for('cbh.snapshotElements')]?.get(${JSON.stringify(matched.domRefKey)}) || null`,
        },
        targetSessionId
      );
      if (evalRes.result?.objectId) {
        return { objectId: evalRes.result.objectId, sessionId: targetSessionId };
      }
    }

    if (matched.backendDOMNodeId > 0) {
      const resolved = await cdp.send<{ object?: { objectId?: string } }>(
        'DOM.resolveNode',
        { backendNodeId: matched.backendDOMNodeId },
        targetSessionId
      );
      return { objectId: resolved.object?.objectId, sessionId: targetSessionId };
    }

    return { objectId: undefined, sessionId: targetSessionId };
  }

  /** Resolves `@eN`, CSS selector, or visible text/label into a live element and viewport box. */
  private async resolveTargetElement(
    mainSessionId: string,
    targetExpr: string
  ): Promise<ResolvedTarget> {
    const cdp = this.requireCdp();
    let targetSessionId = mainSessionId;
    let objectId: string | undefined;
    let backendNodeId: number | undefined;
    let displayName = targetExpr;

    const isCssExplicit = targetExpr.startsWith('css:');
    if (!isCssExplicit) {
      if (/^@?e\d+$/i.test(targetExpr.trim())) {
        const matched = matchSnapshotElement(this.lastSnapshot, targetExpr);
        if (!matched) {
          throw new Error(
            `Unknown ref ${targetExpr}. Run snapshot first to refresh element refs.`
          );
        }
        displayName = matched.name || matched.role;
        backendNodeId = matched.backendDOMNodeId || undefined;
        const resolved = await this.resolveSnapshotElementObjectId(matched, mainSessionId);
        targetSessionId = resolved.sessionId;
        objectId = resolved.objectId;
      } else {
        let matched = matchSnapshotElement(this.lastSnapshot, targetExpr);
        if (matched) {
          displayName = matched.name || matched.role;
          backendNodeId = matched.backendDOMNodeId || undefined;
          try {
            const resolved = await this.resolveSnapshotElementObjectId(matched, mainSessionId);
            targetSessionId = resolved.sessionId;
            objectId = resolved.objectId;
          } catch {
            objectId = undefined;
          }
        }
        if (!objectId) {
          const fresh = await this.snapshot();
          matched = matchSnapshotElement(fresh.elements, targetExpr);
          if (matched) {
            displayName = matched.name || matched.role;
            backendNodeId = matched.backendDOMNodeId || undefined;
            const resolved = await this.resolveSnapshotElementObjectId(matched, mainSessionId);
            targetSessionId = resolved.sessionId;
            objectId = resolved.objectId;
          }
        }
      }
    }

    // Fallback: CSS selector or DOM attribute search across main session and attached iframes
    if (!objectId) {
      const cssSelector = isCssExplicit ? targetExpr.slice(4).trim() : targetExpr;
      const sessionsToSearch = [
        mainSessionId,
        ...Array.from(this.iframeTargets.values()).map((f) => f.sessionId),
      ];

      for (const sid of sessionsToSearch) {
        try {
          const evalRes = await cdp.send<{ result?: { objectId?: string } }>(
            'Runtime.evaluate',
            {
              expression: `(() => {
                const q = ${JSON.stringify(cssSelector)};
                const explicitCss = ${JSON.stringify(isCssExplicit)};
                const queryDeep = (root, sel) => {
                  const out = [];
                  const visit = (node) => {
                    if (!node || !node.querySelectorAll) return;
                    try {
                      for (const el of node.querySelectorAll(sel)) out.push(el);
                    } catch {}
                    for (const host of node.querySelectorAll('*')) {
                      if (host.shadowRoot) visit(host.shadowRoot);
                    }
                  };
                  visit(root);
                  return out;
                };
                const collectDocs = (rootDoc) => {
                  const docs = [rootDoc];
                  for (const fr of queryDeep(rootDoc, 'iframe')) {
                    try {
                      if (fr.contentDocument) docs.push(...collectDocs(fr.contentDocument));
                    } catch {}
                  }
                  return docs;
                };
                const docs = collectDocs(document);
                if (explicitCss || /^[#.\[]/.test(q)) {
                  for (const doc of docs) {
                    const hit = queryDeep(doc, q)[0];
                    if (hit) return hit;
                  }
                }
                const lower = q.toLowerCase();
                const selector = 'a, button, input, textarea, select, [role], [aria-label], [placeholder], [title], [data-testid], [draggable="true"], [tabindex]';
                const matches = [];
                for (const doc of docs) {
                  for (const el of queryDeep(doc, selector)) {
                    const style = doc.defaultView ? doc.defaultView.getComputedStyle(el) : getComputedStyle(el);
                    if (style.visibility === 'hidden' || style.display === 'none') continue;
                    const rect = el.getBoundingClientRect();
                    if (rect.width <= 0 || rect.height <= 0) continue;
                    const texts = [
                      el.getAttribute('aria-label'),
                      el.getAttribute('placeholder'),
                      el.getAttribute('title'),
                      el.getAttribute('alt'),
                      el.getAttribute('data-testid'),
                      el.innerText,
                      el.value
                    ].filter(Boolean).map((s) => String(s).trim().toLowerCase());
                    if (texts.some((t) => t === lower)) return el;
                    if (texts.some((t) => t.includes(lower))) matches.push(el);
                  }
                }
                return matches[0] || null;
              })()`,
            },
            sid
          );
          if (evalRes.result?.objectId) {
            objectId = evalRes.result.objectId;
            targetSessionId = sid;
            break;
          }
        } catch {
          // ignore inaccessible frame
        }
      }
    }

    if (!objectId) {
      throw new Error(`Could not locate target element: ${targetExpr}`);
    }

    if (!backendNodeId) {
      try {
        const desc = await cdp.send<{ node?: { backendNodeId?: number } }>(
          'DOM.describeNode',
          { objectId },
          targetSessionId
        );
        backendNodeId = desc.node?.backendNodeId;
      } catch {
        // optional
      }
    }

    const metrics = await this.measureObject(targetSessionId, objectId, mainSessionId);
    if (!metrics.found || !metrics.visible) {
      throw new Error(`Target element ${targetExpr} is not visible on the page.`);
    }

    return { objectId, backendNodeId, sessionId: targetSessionId, displayName, metrics };
  }

  private async measureRawObject(sessionId: string, objectId: string): Promise<ElementBoxMetrics> {
    const cdp = this.requireCdp();
    const res = await cdp.send<{ result?: { value?: ElementBoxMetrics } }>(
      'Runtime.callFunctionOn',
      {
        objectId,
        functionDeclaration: `function() {
          if (!this || !this.getBoundingClientRect) {
            return { found: false, visible: false, rect: { x: 0, y: 0, width: 0, height: 0 }, viewportWidth: window.innerWidth, viewportHeight: window.innerHeight, tagName: '', inputType: '', isEditable: false };
          }
          const style = getComputedStyle(this);
          const rects = this.getClientRects ? this.getClientRects() : [];
          const box = (rects.length > 0 && rects[0].width > 1 && rects[0].height > 1) ? rects[0] : this.getBoundingClientRect();

          // Offset coordinates through any same-origin parent iframe elements up to top window
          let offX = 0;
          let offY = 0;
          let win = this.ownerDocument && this.ownerDocument.defaultView;
          while (win && win !== win.top && win.frameElement) {
            const fRect = win.frameElement.getBoundingClientRect();
            offX += fRect.left;
            offY += fRect.top;
            win = win.parent;
          }

          const topWin = (this.ownerDocument && this.ownerDocument.defaultView && this.ownerDocument.defaultView.top) || window;
          const visible = style.display !== 'none' && style.visibility !== 'hidden' && box.width > 0 && box.height > 0;
          const tag = (this.tagName || '').toLowerCase();
          const inputType = (this.type || '').toLowerCase();
          const isEditable = tag === 'input' || tag === 'textarea' || this.isContentEditable === true;
          const ariaChecked = this.getAttribute && this.getAttribute('aria-checked');
          const checked = typeof this.checked === 'boolean'
            ? this.checked
            : ariaChecked === 'true'
              ? true
              : ariaChecked === 'false'
                ? false
                : undefined;

          return {
            found: true,
            visible,
            rect: { x: box.left + offX, y: box.top + offY, width: box.width, height: box.height },
            viewportWidth: topWin.innerWidth || 1280,
            viewportHeight: topWin.innerHeight || 800,
            tagName: tag,
            inputType,
            isEditable,
            ...(checked !== undefined ? { checked } : {})
          };
        }`,
        returnByValue: true,
      },
      sessionId
    );

    return (
      res.result?.value ?? {
        found: false,
        visible: false,
        rect: { x: 0, y: 0, width: 0, height: 0 },
        viewportWidth: 1280,
        viewportHeight: 800,
        tagName: '',
        inputType: '',
        isEditable: false,
      }
    );
  }

  private async measureObject(
    targetSessionId: string,
    objectId: string,
    mainSessionId: string
  ): Promise<ElementBoxMetrics> {
    const raw = await this.measureRawObject(targetSessionId, objectId);
    if (!raw.found || targetSessionId === mainSessionId) {
      return raw;
    }
    const offset = await this.getOopifOffset(mainSessionId, targetSessionId);
    const vp = await this.getViewportSize(mainSessionId);
    return {
      ...raw,
      rect: {
        x: raw.rect.x + offset.x,
        y: raw.rect.y + offset.y,
        width: raw.rect.width,
        height: raw.rect.height,
      },
      viewportWidth: vp.width,
      viewportHeight: vp.height,
    };
  }

  /** Smoothly scrolls the page with real mouse wheel events until the target rect fits comfortably inside the viewport. */
  private async ensureVisibleWithHumanScroll(
    mainSessionId: string,
    resolved: ResolvedTarget,
    speed: number
  ): Promise<ElementBoxMetrics> {
    let metrics = resolved.metrics;

    for (let attempt = 0; attempt < 6; attempt++) {
      const margin = 36;
      const topOk = metrics.rect.y >= margin;
      const bottomOk = metrics.rect.y + metrics.rect.height <= metrics.viewportHeight - margin;
      if (topOk && bottomOk) {
        return metrics;
      }

      const desiredY = metrics.viewportHeight * 0.42;
      const deltaY = Math.round(metrics.rect.y + metrics.rect.height / 2 - desiredY);
      if (Math.abs(deltaY) < 8) return metrics;

      const safeWheelPos: Point = {
        x: Math.max(80, Math.min(metrics.viewportWidth - 80, this.cursor.x)),
        y: Math.max(80, Math.min(metrics.viewportHeight - 80, this.cursor.y)),
      };
      if (Math.hypot(safeWheelPos.x - this.cursor.x, safeWheelPos.y - this.cursor.y) > 25) {
        await this.moveCursorTo(safeWheelPos.x, safeWheelPos.y, { speed: speed * 1.25 });
      }

      await this.dispatchWheelBurst(mainSessionId, deltaY, 0, speed);
      await sleep(Math.round(70 / speed));
      metrics = await this.measureObject(resolved.sessionId, resolved.objectId, mainSessionId);
    }

    return metrics;
  }

  private async dispatchWheelBurst(
    sessionId: string,
    deltaY: number,
    deltaX: number,
    speed: number
  ): Promise<void> {
    const cdp = this.requireCdp();
    if (this.inputMode === 'fast') {
      await cdp.send(
        'Input.dispatchMouseEvent',
        {
          type: 'mouseWheel',
          x: this.cursor.x,
          y: this.cursor.y,
          deltaX,
          deltaY,
        },
        sessionId
      );
      return;
    }

    const steps = generateHumanScrollSteps(deltaY, deltaX, speed);
    await this.syncOverlayState(sessionId, { mode: 'scrolling', label: 'Scrolling...' });

    for (const step of steps) {
      await cdp.send(
        'Input.dispatchMouseEvent',
        {
          type: 'mouseWheel',
          x: this.cursor.x,
          y: this.cursor.y,
          deltaX: step.deltaX,
          deltaY: step.deltaY,
        },
        sessionId
      );
      if (step.delayMs > 0) {
        await sleep(step.delayMs);
      }
    }

    await this.syncOverlayState(sessionId, { mode: 'idle', label: '' });
  }

  /**
   * Verifies via `document.elementFromPoint(x, y)` (piercing Shadow DOM & same-origin iframes)
   * that `point` actually hits the target element rather than a covering banner/modal/header.
   */
  private async checkPointOcclusion(
    mainSessionId: string,
    resolved: ResolvedTarget,
    point: Point
  ): Promise<{ occluded: boolean; blockerDesc?: string }> {
    const cdp = this.requireCdp();
    if (resolved.sessionId !== mainSessionId) {
      // Cross-origin OOPIF: verify top document hits an <iframe> at (point.x, point.y)
      const res = await cdp.send<{ result?: { value?: { ok: boolean; desc: string } } }>(
        'Runtime.evaluate',
        {
          expression: `(() => {
            const hit = document.elementFromPoint(${point.x}, ${point.y});
            if (!hit) return { ok: true, desc: '' };
            if (hit.tagName && hit.tagName.toLowerCase() === 'iframe') return { ok: true, desc: '' };
            const desc = hit.tagName.toLowerCase() + (hit.id ? '#' + hit.id : '') + (hit.className && typeof hit.className === 'string' ? '.' + hit.className.trim().split(/\\s+/).slice(0,2).join('.') : '');
            return { ok: false, desc };
          })()`,
          returnByValue: true,
        },
        mainSessionId
      );
      const val = res.result?.value;
      return val && !val.ok ? { occluded: true, blockerDesc: val.desc } : { occluded: false };
    }

    const res = await cdp.send<{ result?: { value?: { ok: boolean; desc: string } } }>(
      'Runtime.callFunctionOn',
      {
        objectId: resolved.objectId,
        functionDeclaration: `function(px, py) {
          const deepHit = (doc, x, y) => {
            let hit = doc.elementFromPoint(x, y);
            while (hit && hit.shadowRoot && hit.shadowRoot.elementFromPoint) {
              const inner = hit.shadowRoot.elementFromPoint(x, y);
              if (!inner || inner === hit) break;
              hit = inner;
            }
            return hit;
          };

          // Step recursively through any nested same-origin iframes from top document down to ownerDoc
          let hit = deepHit(document, px, py);
          const ownerDoc = this.ownerDocument;
          if (ownerDoc && ownerDoc !== document) {
            const chain = [];
            let curDoc = ownerDoc;
            while (curDoc && curDoc !== document) {
              const win = curDoc.defaultView;
              const fe = win && win.frameElement;
              if (!fe) break;
              chain.unshift({ doc: curDoc, frameEl: fe });
              curDoc = fe.ownerDocument;
            }
            let curX = px;
            let curY = py;
            for (const step of chain) {
              if (!hit || (hit !== step.frameEl && !step.frameEl.contains(hit))) {
                break;
              }
              const fRect = step.frameEl.getBoundingClientRect();
              curX -= fRect.left;
              curY -= fRect.top;
              hit = deepHit(step.doc, curX, curY);
            }
          }

          const selfStyle = (ownerDoc?.defaultView || window).getComputedStyle(this);
          if (selfStyle.pointerEvents === 'none') {
            return { ok: false, desc: 'target has pointer-events:none' };
          }
          if (!hit) return { ok: true, desc: '' };
          if (hit === this || this.contains(hit)) {
            return { ok: true, desc: '' };
          }
          // Allow explicit <label> forwarding when the label points to or wraps the target input
          if (hit.tagName && hit.tagName.toLowerCase() === 'label') {
            if ((this.id && hit.htmlFor === this.id) || hit.contains(this)) {
              return { ok: true, desc: '' };
            }
          }
          const txt = (hit.innerText || hit.getAttribute?.('aria-label') || '').replace(/\\s+/g, ' ').trim().slice(0, 40);
          const cls = typeof hit.className === 'string' && hit.className.trim()
            ? '.' + hit.className.trim().split(/\\s+/).slice(0, 2).join('.')
            : '';
          const desc = '<' + (hit.tagName || 'el').toLowerCase() + (hit.id ? '#' + hit.id : '') + cls + '>' + (txt ? ' "' + txt + '"' : '');
          return { ok: false, desc };
        }`,
        arguments: [{ value: point.x }, { value: point.y }],
        returnByValue: true,
      },
      mainSessionId
    );

    const val = res.result?.value;
    return val && !val.ok ? { occluded: true, blockerDesc: val.desc } : { occluded: false };
  }

  private gateDestructiveAction(
    action: string,
    targetLabel: string,
    execute: () => Promise<Record<string, unknown>>,
    bypassConfirm?: boolean
  ): void {
    if (bypassConfirm) return;
    const reason = matchDestructiveAction(targetLabel, this.securityPolicy);
    if (!reason) return;
    const id = `conf-${this.nextConfirmId++}`;
    const meta: PendingConfirmation = {
      id,
      action,
      target: targetLabel,
      reason,
      createdAt: new Date().toISOString(),
    };
    this.pendingConfirmations.set(id, { meta, execute });
    throw new Error(
      `Confirmation required (${id}): ${reason} Run \`confirm ${id}\` to execute or \`deny ${id}\` to cancel.`
    );
  }

  /** Moves the glowing cursor visibly onto `target` and clicks like a human (never `page.click()`). */
  async click(
    targetExpr: string,
    options: {
      button?: 'left' | 'right' | 'middle';
      clickCount?: 1 | 2;
      speed?: number;
      seed?: number;
      label?: string;
      force?: boolean;
      confirmed?: boolean;
    } = {}
  ): Promise<{ clicked: string; point: Point; url: string }> {
    const target = this.ensureActiveTarget();
    await this.ensureSessionReady(target.sessionId);
    const speed = options.speed ?? this.defaultSpeed;
    const button = options.button ?? 'left';
    const clickCount = options.clickCount ?? 1;
    const prng = createPrng(options.seed);
    const cdp = this.requireCdp();

    let point: Point;
    let labelText: string;

    const coords = parseCoordinateTarget(targetExpr);
    if (coords) {
      this.gateDestructiveAction(
        'click',
        options.label ?? `${coords.x},${coords.y}`,
        () => this.click(targetExpr, { ...options, confirmed: true }),
        options.confirmed
      );
      point = await this.moveCursorTo(coords.x, coords.y, {
        speed,
        seed: options.seed,
        label: options.label ?? 'Clicking...',
      });
      labelText = `${point.x},${point.y}`;
    } else {
      const resolved = await this.resolveTargetElement(target.sessionId, targetExpr);
      labelText = resolved.displayName || targetExpr;
      this.gateDestructiveAction(
        'click',
        labelText,
        () => this.click(targetExpr, { ...options, confirmed: true }),
        options.confirmed
      );

      let visibleMetrics = await this.ensureVisibleWithHumanScroll(
        target.sessionId,
        resolved,
        speed
      );
      let aim = pickHumanTargetPoint(visibleMetrics.rect, prng);

      if (!options.force) {
        const r = visibleMetrics.rect;
        const candidatePoints: Point[] = [
          aim,
          { x: Math.round((r.x + r.width * 0.22) * 10) / 10, y: Math.round((r.y + r.height * 0.35) * 10) / 10 },
          { x: Math.round((r.x + r.width * 0.5) * 10) / 10, y: Math.round((r.y + r.height * 0.22) * 10) / 10 },
          { x: Math.round((r.x + r.width * 0.78) * 10) / 10, y: Math.round((r.y + r.height * 0.35) * 10) / 10 },
        ];

        let clearAim: Point | null = null;
        let lastBlocker = '';
        for (const candidate of candidatePoints) {
          const occ = await this.checkPointOcclusion(target.sessionId, resolved, candidate);
          if (!occ.occluded) {
            clearAim = candidate;
            break;
          }
          lastBlocker = occ.blockerDesc ?? lastBlocker;
        }

        if (!clearAim && visibleMetrics.rect.y < 180) {
          // Try scrolling away from sticky top header once
          await this.dispatchWheelBurst(target.sessionId, -180, 0, speed);
          await sleep(80);
          visibleMetrics = await this.measureObject(resolved.sessionId, resolved.objectId, target.sessionId);
          aim = pickHumanTargetPoint(visibleMetrics.rect, prng);
          const occ = await this.checkPointOcclusion(target.sessionId, resolved, aim);
          if (!occ.occluded) {
            clearAim = aim;
          } else {
            lastBlocker = occ.blockerDesc ?? lastBlocker;
          }
        }

        if (!clearAim) {
          throw new Error(
            `Click blocked at (${aim.x}, ${aim.y}): target ${JSON.stringify(labelText)} is occluded by ${lastBlocker}. Dismiss or scroll past the covering element (or pass --force).`
          );
        }
        aim = clearAim;
      }

      point = await this.moveCursorTo(aim.x, aim.y, {
        speed,
        seed: options.seed,
        targetWidth: visibleMetrics.rect.width,
        label: options.label ?? `Click: ${labelText.slice(0, 24)}`,
      });
    }

    if (this.inputMode !== 'fast') {
      await sleep(Math.max(25, Math.round((45 + prng() * 55) / speed)));
    }

    const knownTargetIds = new Set(this.targets.keys());
    let didStartNavigation = false;
    const onNavStarted = (_params: unknown, sid?: string) => {
      if (sid === target.sessionId) {
        didStartNavigation = true;
      }
    };
    cdp.on('Page.frameStartedNavigating', onNavStarted);
    cdp.on('Page.frameStartedLoading', onNavStarted);

    try {
      for (let c = 1; c <= clickCount; c++) {
        await cdp.send(
          'Input.dispatchMouseEvent',
          {
            type: 'mousePressed',
            x: point.x,
            y: point.y,
            button,
            buttons: button === 'left' ? 1 : button === 'right' ? 2 : 4,
            clickCount: c,
            pointerType: 'mouse',
          },
          target.sessionId
        );
        if (this.inputMode !== 'fast') {
          await this.syncOverlayState(target.sessionId, {
            mode: 'clicking',
            label: options.label ?? '',
          });
          await sleep(Math.max(30, Math.round((45 + prng() * 45) / speed)));
        }

        await cdp.send(
          'Input.dispatchMouseEvent',
          {
            type: 'mouseReleased',
            x: point.x,
            y: point.y,
            button,
            buttons: 0,
            clickCount: c,
            pointerType: 'mouse',
          },
          target.sessionId
        );

        if (c < clickCount && this.inputMode !== 'fast') {
          await sleep(Math.max(35, Math.round((55 + prng() * 35) / speed)));
        }
      }

      await sleep(this.inputMode === 'fast' ? 65 : 320);
      await this.refreshTargets();
      let switchedNewTab = false;
      for (const [tid, rec] of this.targets.entries()) {
        if (!knownTargetIds.has(tid)) {
          this.activeTargetId = tid;
          await this.ensureSessionReady(rec.sessionId);
          await this.waitForPageSettle(rec.sessionId, 6000);
          switchedNewTab = true;
          break;
        }
      }
      if (!switchedNewTab && didStartNavigation) {
        await this.waitForPageSettle(target.sessionId, 6000);
      }
    } finally {
      cdp.off('Page.frameStartedNavigating', onNavStarted);
      cdp.off('Page.frameStartedLoading', onNavStarted);
    }

    const active = this.ensureActiveTarget();
    await this.injectOrSyncOverlay(active.sessionId);
    await this.syncOverlayState(active.sessionId, { mode: 'idle', label: '' });

    const meta = await this.getPageMeta(active.sessionId);
    active.url = meta.url;
    active.title = meta.title;
    return { clicked: labelText, point, url: meta.url };
  }

  /** Visibly drags from `sourceExpr` to `targetExpr` while holding left mouse button. */
  async drag(
    sourceExpr: string,
    targetExpr: string,
    options: { speed?: number; seed?: number } = {}
  ): Promise<{ from: Point; to: Point }> {
    const target = this.ensureActiveTarget();
    await this.ensureSessionReady(target.sessionId);
    const speed = options.speed ?? this.defaultSpeed;
    const prng = createPrng(options.seed);
    const cdp = this.requireCdp();

    const resolvePoint = async (expr: string): Promise<{ pt: Point; width: number }> => {
      const c = parseCoordinateTarget(expr);
      if (c) return { pt: c, width: 40 };
      const res = await this.resolveTargetElement(target.sessionId, expr);
      const vis = await this.ensureVisibleWithHumanScroll(target.sessionId, res, speed);
      return { pt: pickHumanTargetPoint(vis.rect, prng), width: vis.rect.width };
    };

    const src = await resolvePoint(sourceExpr);
    const startPt = await this.moveCursorTo(src.pt.x, src.pt.y, {
      speed,
      seed: options.seed,
      targetWidth: src.width,
      label: 'Drag start',
    });

    if (this.inputMode !== 'fast') {
      await sleep(Math.max(30, Math.round(70 / speed)));
    }
    await cdp.send(
      'Input.dispatchMouseEvent',
      {
        type: 'mousePressed',
        x: startPt.x,
        y: startPt.y,
        button: 'left',
        buttons: 1,
        clickCount: 1,
        pointerType: 'mouse',
      },
      target.sessionId
    );
    await this.syncOverlayState(target.sessionId, { mode: 'dragging', label: 'Dragging...' });
    if (this.inputMode !== 'fast') {
      await sleep(Math.max(40, Math.round(90 / speed)));
    }

    const dst = await resolvePoint(targetExpr);
    if (this.inputMode === 'fast') {
      await cdp.send(
        'Input.dispatchMouseEvent',
        {
          type: 'mouseMoved',
          x: dst.pt.x,
          y: dst.pt.y,
          button: 'left',
          buttons: 1,
          pointerType: 'mouse',
        },
        target.sessionId
      );
      this.cursor.x = dst.pt.x;
      this.cursor.y = dst.pt.y;
      await cdp.send(
        'Input.dispatchMouseEvent',
        {
          type: 'mouseReleased',
          x: dst.pt.x,
          y: dst.pt.y,
          button: 'left',
          buttons: 0,
          clickCount: 1,
          pointerType: 'mouse',
        },
        target.sessionId
      );
      await this.syncOverlayState(target.sessionId, { mode: 'idle', label: '' });
      return { from: startPt, to: dst.pt };
    }

    const viewport = await this.getViewportSize(target.sessionId);
    const pathPlan = generateHumanPath(startPt, dst.pt, {
      speed,
      seed: options.seed,
      targetWidth: dst.width,
      viewport,
    });

    for (const step of pathPlan.points) {
      await cdp.send(
        'Input.dispatchMouseEvent',
        {
          type: 'mouseMoved',
          x: step.x,
          y: step.y,
          button: 'left',
          buttons: 1,
          pointerType: 'mouse',
        },
        target.sessionId
      );
      this.cursor.x = step.x;
      this.cursor.y = step.y;
      if (step.delayMs > 0) await sleep(step.delayMs);
    }

    await sleep(Math.max(35, Math.round(75 / speed)));
    await cdp.send(
      'Input.dispatchMouseEvent',
      {
        type: 'mouseReleased',
        x: pathPlan.target.x,
        y: pathPlan.target.y,
        button: 'left',
        buttons: 0,
        clickCount: 1,
        pointerType: 'mouse',
      },
      target.sessionId
    );

    await this.syncOverlayState(target.sessionId, { mode: 'idle', label: '' });
    return { from: startPt, to: pathPlan.target };
  }

  /** Smoothly hovers the visible glowing cursor over `target`. */
  async hover(targetExpr: string, options: MotionOptions = {}): Promise<{ hovered: string; point: Point }> {
    const target = this.ensureActiveTarget();
    await this.ensureSessionReady(target.sessionId);
    const speed = options.speed ?? this.defaultSpeed;
    const prng = createPrng(options.seed);

    const coords = parseCoordinateTarget(targetExpr);
    if (coords) {
      const point = await this.moveCursorTo(coords.x, coords.y, {
        speed,
        seed: options.seed,
        label: options.label ?? 'Hovering...',
      });
      await this.syncOverlayState(target.sessionId, { mode: 'idle', label: '' });
      return { hovered: `${point.x},${point.y}`, point };
    }

    const resolved = await this.resolveTargetElement(target.sessionId, targetExpr);
    const visibleMetrics = await this.ensureVisibleWithHumanScroll(
      target.sessionId,
      resolved,
      speed
    );
    const aim = pickHumanTargetPoint(visibleMetrics.rect, prng);
    const point = await this.moveCursorTo(aim.x, aim.y, {
      speed,
      seed: options.seed,
      targetWidth: visibleMetrics.rect.width,
      label: options.label ?? `Hover: ${resolved.displayName.slice(0, 22)}`,
    });
    await this.syncOverlayState(target.sessionId, { mode: 'idle', label: '' });
    return { hovered: resolved.displayName, point };
  }

  /**
   * Visibly moves cursor to `target`, clicks it, optionally clears existing text via Ctrl+A + Backspace,
   * and types `text` character-by-character with human cadence.
   */
  async type(
    targetExpr: string,
    text: string,
    options: { clear?: boolean; submit?: boolean; speed?: number; seed?: number } = {}
  ): Promise<{ typed: string; target: string; url: string }> {
    const speed = options.speed ?? this.defaultSpeed;
    const clickRes = await this.click(targetExpr, {
      speed,
      seed: options.seed,
      label: 'Focusing input...',
    });

    const active = this.ensureActiveTarget();
    const cdp = this.requireCdp();

    if (this.inputMode === 'fast') {
      if (options.clear) {
        await pressHumanKey(cdp, active.sessionId, 'Control+a', 4.0);
        await pressHumanKey(cdp, active.sessionId, 'Backspace', 4.0);
      }
      await cdp.send('Input.insertText', { text }, active.sessionId);
      if (options.submit) {
        await pressHumanKey(cdp, active.sessionId, 'Enter', 4.0);
        await sleep(60);
        await this.waitForPageSettle(active.sessionId, 8000);
        await this.injectOrSyncOverlay(active.sessionId);
      }
      const meta = await this.getPageMeta(active.sessionId);
      active.url = meta.url;
      active.title = meta.title;
      return { typed: text, target: clickRes.clicked, url: meta.url };
    }

    await this.syncOverlayState(active.sessionId, { mode: 'typing', label: 'Typing...' });
    await sleep(Math.max(40, Math.round(90 / speed)));

    if (options.clear) {
      await pressHumanKey(cdp, active.sessionId, 'Control+a', speed);
      await sleep(Math.max(30, Math.round(55 / speed)));
      await pressHumanKey(cdp, active.sessionId, 'Backspace', speed);
      await sleep(Math.max(30, Math.round(55 / speed)));
    }

    await typeHumanText(cdp, active.sessionId, text, { speed, seed: options.seed });

    if (options.submit) {
      await sleep(Math.max(50, Math.round(110 / speed)));
      await pressHumanKey(cdp, active.sessionId, 'Enter', speed);
      await sleep(250);
      await this.waitForPageSettle(active.sessionId, 8000);
      await this.injectOrSyncOverlay(active.sessionId);
    }

    await this.syncOverlayState(active.sessionId, { mode: 'idle', label: '' });
    const meta = await this.getPageMeta(active.sessionId);
    active.url = meta.url;
    active.title = meta.title;
    return { typed: text, target: clickRes.clicked, url: meta.url };
  }

  /** Visibly selects option(s) on a native `<select>` or custom ARIA combobox/listbox. */
  async select(
    targetExpr: string,
    values: string[],
    options: { by?: 'value' | 'label' | 'auto'; speed?: number } = {}
  ): Promise<{ selected: string[]; target: string }> {
    if (values.length === 0) {
      throw new Error('At least one option value or label is required.');
    }
    const target = this.ensureActiveTarget();
    await this.ensureSessionReady(target.sessionId);
    const speed = options.speed ?? this.defaultSpeed;
    const by = options.by ?? 'auto';
    const cdp = this.requireCdp();

    const resolved = await this.resolveTargetElement(target.sessionId, targetExpr);
    await this.click(targetExpr, { speed, label: 'Selecting option...' });

    if (resolved.metrics.tagName === 'select') {
      const selectRes = await cdp.send<{ result?: { value?: { ok: boolean; selected: string[]; error?: string } } }>(
        'Runtime.callFunctionOn',
        {
          objectId: resolved.objectId,
          functionDeclaration: `function(wanted, mode) {
            const opts = Array.from(this.options || []);
            const matches = [];
            for (const o of opts) o.selected = false;
            for (const w of wanted) {
              const lower = String(w).trim().toLowerCase();
              const found = opts.find((o) => {
                const v = String(o.value).trim().toLowerCase();
                const l = String(o.textContent || o.label || '').trim().toLowerCase();
                if (mode === 'value') return v === lower;
                if (mode === 'label') return l === lower || l.includes(lower);
                return v === lower || l === lower || l.includes(lower);
              });
              if (found) {
                found.selected = true;
                matches.push(found.value);
              }
            }
            if (matches.length === 0) {
              return { ok: false, selected: [], error: 'No matching option found for ' + wanted.join(', ') };
            }
            this.dispatchEvent(new Event('input', { bubbles: true }));
            this.dispatchEvent(new Event('change', { bubbles: true }));
            return { ok: true, selected: matches };
          }`,
          arguments: [{ value: values }, { value: by }],
          returnByValue: true,
        },
        resolved.sessionId
      );

      // Dismiss native dropdown overlay if open
      await pressHumanKey(cdp, target.sessionId, 'Escape', speed).catch(() => {});
      const out = selectRes.result?.value;
      if (!out?.ok) {
        throw new Error(out?.error ?? `Failed to select ${values.join(', ')}`);
      }
      return { selected: out.selected, target: resolved.displayName };
    }

    // Custom ARIA combobox/listbox: locate rendered option and visibly click it
    await sleep(Math.round(160 / speed));
    const wanted = values[0];
    const snap = await this.snapshot();
    const optionMatch = snap.elements.find(
      (e) =>
        (e.role === 'option' || e.role === 'menuitem') &&
        (e.name.toLowerCase() === wanted.toLowerCase() ||
          e.name.toLowerCase().includes(wanted.toLowerCase()))
    );
    if (optionMatch) {
      await this.click(optionMatch.ref, { speed, label: `Option: ${wanted.slice(0, 18)}` });
      return { selected: [optionMatch.name || wanted], target: resolved.displayName };
    }

    await this.click(wanted, { speed });
    return { selected: [wanted], target: resolved.displayName };
  }

  /** Visibly checks or unchecks a checkbox/switch/radio element only if its current state differs. */
  async setChecked(
    targetExpr: string,
    desired: boolean,
    options: { speed?: number } = {}
  ): Promise<{ changed: boolean; checked: boolean; target: string }> {
    const target = this.ensureActiveTarget();
    await this.ensureSessionReady(target.sessionId);
    const speed = options.speed ?? this.defaultSpeed;

    const resolved = await this.resolveTargetElement(target.sessionId, targetExpr);
    if (resolved.metrics.checked === desired) {
      await this.hover(targetExpr, { speed, label: desired ? 'Already checked' : 'Already unchecked' });
      return { changed: false, checked: desired, target: resolved.displayName };
    }

    await this.click(targetExpr, {
      speed,
      label: desired ? 'Checking...' : 'Unchecking...',
    });

    const after = await this.measureObject(resolved.sessionId, resolved.objectId, target.sessionId);
    return {
      changed: true,
      checked: after.checked ?? desired,
      target: resolved.displayName,
    };
  }

  /**
   * Uploads local file(s) either directly onto `<input type="file">` or by visibly clicking
   * a file-upload trigger button while intercepting Chrome's native OS file chooser dialog.
   */
  async upload(
    targetExpr: string,
    filePaths: string[],
    options: { speed?: number } = {}
  ): Promise<{ files: string[]; target: string }> {
    if (filePaths.length === 0) {
      throw new Error('At least one file path is required for upload.');
    }
    // Realpath-resolve every file (defeats symlink escapes) and, when configured via
    // --allowed-dir / CBH_ALLOWED_DIR / securityPolicy.uploadAllowedDir, require each
    // file to live inside that directory so uploads cannot exfiltrate .env/.ssh/etc.
    const allowedDir =
      this.securityPolicy.uploadAllowedDir ?? process.env.CBH_ALLOWED_DIR ?? undefined;
    const resolvedFiles = filePaths.map((f) => assertUploadPathAllowed(f, allowedDir));

    const target = this.ensureActiveTarget();
    await this.ensureSessionReady(target.sessionId);
    const speed = options.speed ?? this.defaultSpeed;
    const cdp = this.requireCdp();

    const resolved = await this.resolveTargetElement(target.sessionId, targetExpr);
    if (resolved.metrics.tagName === 'input' && resolved.metrics.inputType === 'file') {
      if (!resolved.backendNodeId) {
        throw new Error(`Could not resolve backendNodeId for file input: ${targetExpr}`);
      }
      const aim = pickHumanTargetPoint(resolved.metrics.rect);
      await this.moveCursorTo(aim.x, aim.y, { speed, label: 'Uploading file...' });
      await cdp.send(
        'DOM.setFileInputFiles',
        { backendNodeId: resolved.backendNodeId, files: resolvedFiles },
        resolved.sessionId
      );
      await this.syncOverlayState(target.sessionId, { mode: 'idle', label: '' });
      return { files: resolvedFiles, target: resolved.displayName };
    }

    // Intercept OS file chooser, click trigger visibly, and inject files seamlessly
    let capturedBackendNodeId: number | undefined;
    const onChooser = (params: { backendNodeId?: number }, sid?: string) => {
      if (sid === resolved.sessionId || sid === target.sessionId) {
        capturedBackendNodeId = params.backendNodeId;
      }
    };

    await cdp.send('Page.setInterceptFileChooserDialog', { enabled: true }, resolved.sessionId);
    cdp.on('Page.fileChooserOpened', onChooser);
    try {
      await this.click(targetExpr, { speed, label: 'Opening upload...' });
      const deadline = Date.now() + 2500;
      while (capturedBackendNodeId === undefined && Date.now() < deadline) {
        await sleep(50);
      }
      if (capturedBackendNodeId === undefined) {
        throw new Error(`Clicking ${targetExpr} did not open a file chooser.`);
      }
      await cdp.send(
        'DOM.setFileInputFiles',
        { backendNodeId: capturedBackendNodeId, files: resolvedFiles },
        resolved.sessionId
      );
      return { files: resolvedFiles, target: resolved.displayName };
    } finally {
      cdp.off('Page.fileChooserOpened', onChooser);
      await cdp
        .send('Page.setInterceptFileChooserDialog', { enabled: false }, resolved.sessionId)
        .catch(() => {});
    }
  }

  /** Handles or inspects JavaScript `alert`/`confirm`/`prompt`/`beforeunload` dialogs. */
  async handleDialog(
    action: 'accept' | 'dismiss' | 'status',
    promptText?: string
  ): Promise<{
    pending: DialogInfo | null;
    history: DialogInfo[];
    autoDialog: boolean;
  }> {
    const target = this.ensureActiveTarget();
    const cdp = this.requireCdp();

    if (action !== 'status' && this.pendingDialog) {
      await cdp.send(
        'Page.handleJavaScriptDialog',
        {
          accept: action === 'accept',
          ...(promptText !== undefined ? { promptText } : {}),
        },
        target.sessionId
      );
      this.pendingDialog.handled = true;
      this.pendingDialog.action = action;
      this.pendingDialog = null;
    }

    return {
      pending: this.pendingDialog,
      history: [...this.dialogs],
      autoDialog: this.autoDialog,
    };
  }

  /** Waits for milliseconds, an element/selector, visible page text, URL glob, or network idle. */
  async waitFor(options: {
    ms?: number;
    target?: string;
    text?: string;
    urlGlob?: string;
    idle?: boolean;
    timeoutMs?: number;
  }): Promise<{ waited: string }> {
    const target = this.ensureActiveTarget();
    await this.ensureSessionReady(target.sessionId);
    const timeoutMs = Math.max(200, Math.min(30_000, options.timeoutMs ?? 10_000));

    if (options.idle) {
      await this.waitForPageSettle(target.sessionId, timeoutMs);
      return { waited: 'network-idle' };
    }

    if (options.target) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        try {
          await this.resolveTargetElement(target.sessionId, options.target);
          return { waited: `element:${options.target}` };
        } catch {
          await sleep(140);
        }
      }
      throw new Error(`Timed out waiting for element: ${options.target}`);
    }

    if (options.text) {
      const deadline = Date.now() + timeoutMs;
      const needle = options.text.toLowerCase();
      while (Date.now() < deadline) {
        const bodyText = String((await this.evalExpression('document.body?.innerText || ""')) ?? '');
        if (bodyText.toLowerCase().includes(needle)) {
          return { waited: `text:${options.text}` };
        }
        await sleep(140);
      }
      throw new Error(`Timed out waiting for text: ${options.text}`);
    }

    if (options.urlGlob) {
      const re = globToRegex(options.urlGlob);
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const meta = await this.getPageMeta(target.sessionId);
        if (re.test(meta.url) || meta.url.includes(options.urlGlob)) {
          return { waited: `url:${meta.url}` };
        }
        await sleep(140);
      }
      throw new Error(`Timed out waiting for URL matching: ${options.urlGlob}`);
    }

    const ms = Math.max(0, Math.min(30_000, options.ms ?? 500));
    await sleep(ms);
    return { waited: `${ms}ms` };
  }

  /** High-level human search: opens engine or `url` if needed, finds the search box, clicks, types, and submits. */
  async search(
    query: string,
    options: { engine?: SearchEngine; url?: string; submit?: boolean; speed?: number } = {}
  ): Promise<{ query: string; url: string; title: string }> {
    const engine = options.engine ?? 'current';
    const submit = options.submit !== false;
    const speed = options.speed ?? this.defaultSpeed;
    const active = this.ensureActiveTarget();
    const currentMeta = await this.getPageMeta(active.sessionId);

    if (options.url) {
      await this.open(options.url);
    } else if (engine !== 'current') {
      await this.open(SEARCH_ENGINE_URLS[engine]);
    } else if (!currentMeta.url || currentMeta.url === 'about:blank') {
      await this.open(SEARCH_ENGINE_URLS.duckduckgo);
    }

    const snap = await this.snapshot();
    const candidate = findSearchCandidateInSnapshot(snap.elements);
    const targetExpr = candidate
      ? candidate.ref
      : 'css:input[type="search"], input[name="q"], input[name="field-keywords"], input[name="search_query"], textarea[name="q"], input[type="text"]';

    await this.type(targetExpr, query, { clear: true, submit, speed });
    const updated = this.ensureActiveTarget();
    const meta = await this.getPageMeta(updated.sessionId);
    return { query, url: meta.url, title: meta.title };
  }

  /** Smoothly scrolls the active page (or a target/inner scrollable panel like Google Maps' feed) using human mouse wheel bursts. */
  async scroll(
    direction: 'up' | 'down' | 'left' | 'right',
    amount = 520,
    options: { speed?: number; target?: string } = {}
  ): Promise<{ direction: string; amount: number }> {
    const target = this.ensureActiveTarget();
    await this.ensureSessionReady(target.sessionId);
    const speed = options.speed ?? this.defaultSpeed;
    const viewport = await this.getViewportSize(target.sessionId);
    const cdp = this.requireCdp();

    if (options.target) {
      const resolved = await this.resolveTargetElement(target.sessionId, options.target);
      const r = resolved.metrics.rect;
      const cx = Math.max(20, Math.min(viewport.width - 20, r.x + r.width * 0.5));
      const cy = Math.max(20, Math.min(viewport.height - 20, r.y + r.height * 0.5));
      await this.moveCursorTo(cx, cy, { speed, label: 'Scrolling panel...' });
    } else {
      // If root document doesn't scroll (common in SPAs like Google Maps, Slack, Gmail),
      // automatically move the cursor into the largest visible vertical scrollable panel.
      const containerRes = await cdp.send<{
        result?: { value?: { rootScrolls: boolean; targetPt?: Point } };
      }>(
        'Runtime.evaluate',
        {
          expression: `(() => {
            const docEl = document.documentElement;
            const body = document.body;
            const rootScrolls =
              (docEl && docEl.scrollHeight > window.innerHeight + 24) ||
              (body && body.scrollHeight > window.innerHeight + 24 && getComputedStyle(body).overflowY !== 'hidden');
            if (rootScrolls) return { rootScrolls: true };

            let best = null;
            let bestScore = 0;
            for (const el of document.querySelectorAll('[role="feed"], [role="main"], div, section, ul')) {
              const s = getComputedStyle(el);
              if (s.display === 'none' || s.visibility === 'hidden') continue;
              if (s.overflowY !== 'auto' && s.overflowY !== 'scroll') continue;
              if (el.scrollHeight <= el.clientHeight + 24) continue;
              const r = el.getBoundingClientRect();
              if (r.width < 180 || r.height < 180) continue;
              if (r.right <= 0 || r.left >= window.innerWidth || r.bottom <= 0 || r.top >= window.innerHeight) continue;
              const score = Math.min(r.width * r.height, 900000) + (el.getAttribute('role') === 'feed' ? 500000 : 0);
              if (score > bestScore) {
                bestScore = score;
                best = {
                  x: Math.round(Math.max(20, Math.min(window.innerWidth - 20, r.left + r.width * 0.5))),
                  y: Math.round(Math.max(20, Math.min(window.innerHeight - 20, r.top + r.height * 0.5))),
                };
              }
            }
            return { rootScrolls: false, targetPt: best || undefined };
          })()`,
          returnByValue: true,
        },
        target.sessionId
      );

      const info = containerRes.result?.value;
      if (info && !info.rootScrolls && info.targetPt) {
        if (Math.hypot(info.targetPt.x - this.cursor.x, info.targetPt.y - this.cursor.y) > 30) {
          await this.moveCursorTo(info.targetPt.x, info.targetPt.y, { speed, label: 'Scrolling list...' });
        }
      } else if (
        this.cursor.x < 40 ||
        this.cursor.x > viewport.width - 40 ||
        this.cursor.y < 40 ||
        this.cursor.y > viewport.height - 40
      ) {
        await this.moveCursorTo(viewport.width * 0.52, viewport.height * 0.5, { speed });
      }
    }

    const abs = Math.abs(amount);
    const deltaY = direction === 'down' ? abs : direction === 'up' ? -abs : 0;
    const deltaX = direction === 'right' ? abs : direction === 'left' ? -abs : 0;
    await this.dispatchWheelBurst(target.sessionId, deltaY, deltaX, speed);
    return { direction, amount: abs };
  }

  async press(key: string, speed = this.defaultSpeed): Promise<{ key: string }> {
    const target = this.ensureActiveTarget();
    await this.ensureSessionReady(target.sessionId);
    await pressHumanKey(this.requireCdp(), target.sessionId, key, speed);
    await sleep(120);
    await this.injectOrSyncOverlay(target.sessionId);
    return { key };
  }

  async back(): Promise<{ url: string; title: string }> {
    const target = this.ensureActiveTarget();
    const cdp = this.requireCdp();
    const hist = await cdp.send<{ currentIndex: number; entries: Array<{ id: number }> }>(
      'Page.getNavigationHistory',
      {},
      target.sessionId
    );
    if (hist.currentIndex > 0) {
      const prev = hist.entries[hist.currentIndex - 1];
      const settle = this.waitForPageSettle(target.sessionId, 8000);
      await cdp.send('Page.navigateToHistoryEntry', { entryId: prev.id }, target.sessionId);
      await settle;
      await this.injectOrSyncOverlay(target.sessionId);
    }
    return this.getPageMeta(target.sessionId);
  }

  async forward(): Promise<{ url: string; title: string }> {
    const target = this.ensureActiveTarget();
    const cdp = this.requireCdp();
    const hist = await cdp.send<{ currentIndex: number; entries: Array<{ id: number }> }>(
      'Page.getNavigationHistory',
      {},
      target.sessionId
    );
    if (hist.currentIndex < hist.entries.length - 1) {
      const next = hist.entries[hist.currentIndex + 1];
      const settle = this.waitForPageSettle(target.sessionId, 8000);
      await cdp.send('Page.navigateToHistoryEntry', { entryId: next.id }, target.sessionId);
      await settle;
      await this.injectOrSyncOverlay(target.sessionId);
    }
    return this.getPageMeta(target.sessionId);
  }

  async reload(): Promise<{ url: string; title: string }> {
    const target = this.ensureActiveTarget();
    const settle = this.waitForPageSettle(target.sessionId, 10_000);
    await this.requireCdp().send('Page.reload', {}, target.sessionId);
    await settle;
    await this.injectOrSyncOverlay(target.sessionId);
    return this.getPageMeta(target.sessionId);
  }

  async listTabs(): Promise<TabInfo[]> {
    await this.refreshTargets();
    const out: TabInfo[] = [];
    let index = 0;
    for (const rec of this.targets.values()) {
      const meta = await this.getPageMeta(rec.sessionId).catch(() => ({ url: rec.url, title: rec.title }));
      rec.url = meta.url;
      rec.title = meta.title;
      out.push({
        index: index++,
        targetId: rec.targetId,
        sessionId: rec.sessionId,
        url: rec.url,
        title: rec.title,
        active: rec.targetId === this.activeTargetId,
      });
    }
    return out;
  }

  async newTab(url = 'about:blank'): Promise<TabInfo[]> {
    const cdp = this.requireCdp();
    const normalizedUrl =
      url === 'about:blank' || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url) ? url : `https://${url}`;
    const policyCheck = checkUrlSecurity(normalizedUrl, this.securityPolicy);
    if (!policyCheck.allowed) {
      throw new Error(policyCheck.reason ?? `Navigation blocked by security policy: ${normalizedUrl}`);
    }
    const created = await cdp.send<{ targetId: string }>('Target.createTarget', {
      url: normalizedUrl,
    });
    await sleep(250);
    await this.refreshTargets();
    this.activeTargetId = created.targetId;
    const active = this.ensureActiveTarget();
    await this.ensureSessionReady(active.sessionId);
    if (normalizedUrl !== 'about:blank') {
      await this.waitForPageSettle(active.sessionId, 8000);
      await this.injectOrSyncOverlay(active.sessionId);
    }
    return this.listTabs();
  }

  async switchTab(indexOrId: string | number): Promise<TabInfo[]> {
    const tabs = await this.listTabs();
    const match =
      typeof indexOrId === 'number' || /^\d+$/.test(String(indexOrId))
        ? tabs[Number(indexOrId)]
        : tabs.find((t) => t.targetId === indexOrId);
    if (!match) {
      throw new Error(`Tab not found: ${String(indexOrId)}`);
    }
    this.activeTargetId = match.targetId;
    await this.requireCdp().send('Target.activateTarget', { targetId: match.targetId });
    await this.ensureSessionReady(match.sessionId);
    await this.injectOrSyncOverlay(match.sessionId);
    return this.listTabs();
  }

  async closeTab(indexOrId?: string | number): Promise<TabInfo[]> {
    const tabs = await this.listTabs();
    if (tabs.length <= 1) {
      throw new Error('Cannot close the last remaining tab. Use `close` to close the browser.');
    }
    const targetTab =
      indexOrId === undefined
        ? tabs.find((t) => t.active)
        : typeof indexOrId === 'number' || /^\d+$/.test(String(indexOrId))
          ? tabs[Number(indexOrId)]
          : tabs.find((t) => t.targetId === indexOrId);
    if (!targetTab) {
      throw new Error(`Tab not found: ${String(indexOrId)}`);
    }
    await this.requireCdp().send('Target.closeTarget', { targetId: targetTab.targetId });
    await sleep(150);
    await this.refreshTargets();
    return this.listTabs();
  }

  /** Extracts text, HTML, value, attribute, URL, or title from the page or a target element. */
  async getInfo(
    what: 'text' | 'html' | 'value' | 'attr' | 'url' | 'title',
    targetExpr?: string,
    attrName?: string
  ): Promise<string> {
    const target = this.ensureActiveTarget();
    await this.ensureSessionReady(target.sessionId);
    const cdp = this.requireCdp();

    if (what === 'url' || what === 'title') {
      const meta = await this.getPageMeta(target.sessionId);
      return what === 'url' ? meta.url : meta.title;
    }

    if (!targetExpr) {
      const expr =
        what === 'html'
          ? 'document.documentElement.outerHTML'
          : 'document.body?.innerText || ""';
      return String((await this.evalExpression(expr)) ?? '');
    }

    const resolved = await this.resolveTargetElement(target.sessionId, targetExpr);
    const res = await cdp.send<{ result?: { value?: unknown } }>(
      'Runtime.callFunctionOn',
      {
        objectId: resolved.objectId,
        functionDeclaration: `function(kind, attr) {
          if (kind === 'html') return this.outerHTML || '';
          if (kind === 'value') return String(this.value ?? '');
          if (kind === 'attr') return String(this.getAttribute(attr || '') ?? '');
          return String(this.innerText ?? this.textContent ?? '').trim();
        }`,
        arguments: [{ value: what }, { value: attrName ?? '' }],
        returnByValue: true,
      },
      resolved.sessionId
    );
    return String(res.result?.value ?? '');
  }

  /** Moves cursor over `target` and flashes a cyan highlight outline around it. */
  async highlight(targetExpr: string, durationMs = 1500): Promise<{ highlighted: string; rect: Rect }> {
    const target = this.ensureActiveTarget();
    await this.ensureSessionReady(target.sessionId);
    const cdp = this.requireCdp();

    const resolved = await this.resolveTargetElement(target.sessionId, targetExpr);
    const vis = await this.ensureVisibleWithHumanScroll(target.sessionId, resolved, this.defaultSpeed);
    await this.moveCursorTo(
      vis.rect.x + vis.rect.width * 0.5,
      vis.rect.y + vis.rect.height * 0.5,
      { label: `Highlight: ${resolved.displayName.slice(0, 20)}` }
    );

    await cdp.send(
      'Runtime.evaluate',
      {
        expression: `(() => {
          document.getElementById('__cbh_highlight__')?.remove();
          const box = document.createElement('div');
          box.id = '__cbh_highlight__';
          box.setAttribute('aria-hidden', 'true');
          box.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483645;border:2px solid #38bdf8;border-radius:6px;background:rgba(56,189,248,0.12);box-shadow:0 0 16px rgba(56,189,248,0.6);left:${vis.rect.x}px;top:${vis.rect.y}px;width:${vis.rect.width}px;height:${vis.rect.height}px;';
          document.documentElement.appendChild(box);
          setTimeout(() => box.remove(), ${Math.max(200, Math.min(8000, durationMs))});
        })()`,
      },
      target.sessionId
    );

    return { highlighted: resolved.displayName, rect: vis.rect };
  }

  async cookies(
    op: 'get' | 'set' | 'clear',
    cookie?: BrowserCookie
  ): Promise<unknown> {
    const target = this.ensureActiveTarget();
    await this.ensureSessionReady(target.sessionId);
    const cdp = this.requireCdp();
    if (op === 'get') return { cookies: await getAllCookies(cdp, target.sessionId) };
    if (op === 'set') {
      if (!cookie) throw new Error('Cookie payload is required for cookies set.');
      return { success: await setBrowserCookie(cdp, target.sessionId, cookie) };
    }
    await clearAllCookies(cdp, target.sessionId);
    return { cleared: true };
  }

  async storage(
    kind: 'local' | 'session',
    op: 'get' | 'set' | 'clear',
    key?: string,
    value?: string
  ): Promise<unknown> {
    const target = this.ensureActiveTarget();
    await this.ensureSessionReady(target.sessionId);
    return manageWebStorage(this.requireCdp(), target.sessionId, kind, op, key, value);
  }

  async saveState(
    filePath: string,
    passphrase?: string
  ): Promise<{ filePath: string; cookieCount: number; originCount: number; encrypted: boolean }> {
    const target = this.ensureActiveTarget();
    await this.ensureSessionReady(target.sessionId);
    return exportBrowserState(this.requireCdp(), target.sessionId, filePath, {
      visitedOrigins: this.visitedOrigins,
      passphrase,
    });
  }

  async loadState(
    filePath: string,
    passphrase?: string
  ): Promise<{ filePath: string; cookieCount: number; originsRestored: number; originRestored: boolean }> {
    const target = this.ensureActiveTarget();
    await this.ensureSessionReady(target.sessionId);
    const cdp = this.requireCdp();
    const res = await importBrowserState(cdp, target.sessionId, filePath, { passphrase });

    if (res.pendingOrigins.length > 0) {
      // Auto-restore origin-scoped localStorage as soon as each origin is navigated to
      await cdp.send(
        'Page.addScriptToEvaluateOnNewDocument',
        {
          source: `(() => {
            const map = ${JSON.stringify(res.pendingOrigins)};
            const match = map.find((m) => m.origin === location.origin);
            if (match) {
              for (const item of match.localStorage) {
                try { localStorage.setItem(item.name, item.value); } catch {}
              }
            }
          })()`,
        },
        target.sessionId
      );
    }

    return {
      filePath: res.filePath,
      cookieCount: res.cookieCount,
      originsRestored: res.originsRestored,
      originRestored: res.originRestored,
    };
  }

  /** Finds element(s) by semantic locator (`role`, `text`, `label`, `placeholder`, `testid`, `css`) with `nth` & `within` scope and executes an action visibly. */
  async find(
    query: SemanticFindQuery,
    action: 'click' | 'dblclick' | 'hover' | 'type' | 'check' | 'uncheck' | 'text',
    options: { text?: string; clear?: boolean; submit?: boolean; speed?: number; force?: boolean } = {}
  ): Promise<Record<string, unknown>> {
    const target = this.ensureActiveTarget();
    await this.ensureSessionReady(target.sessionId);
    const cdp = this.requireCdp();
    const speed = options.speed ?? this.defaultSpeed;

    const found = await findSemanticElementObject(cdp, target.sessionId, query);
    if (!found) {
      throw new Error(
        `No element matched find(${query.by}=${JSON.stringify(query.value)}${query.within ? ` within ${query.within}` : ''})`
      );
    }

    const resolved: ResolvedTarget = {
      objectId: found.objectId,
      sessionId: target.sessionId,
      displayName: found.label || query.value,
      metrics: await this.measureObject(target.sessionId, found.objectId, target.sessionId),
    };

    if (action === 'text') {
      const txtRes = await cdp.send<{ result?: { value?: string } }>(
        'Runtime.callFunctionOn',
        {
          objectId: resolved.objectId,
          functionDeclaration: `function() { return String(this.innerText ?? this.textContent ?? this.value ?? '').trim(); }`,
          returnByValue: true,
        },
        target.sessionId
      );
      return {
        text: txtRes.result?.value ?? '',
        matchedIndex: found.matchedIndex,
        totalMatches: found.totalMatches,
      };
    }

    const vis = await this.ensureVisibleWithHumanScroll(target.sessionId, resolved, speed);
    const aim = pickHumanTargetPoint(vis.rect);

    if (action === 'hover') {
      const pt = await this.moveCursorTo(aim.x, aim.y, {
        speed,
        targetWidth: vis.rect.width,
        label: `Hover: ${resolved.displayName.slice(0, 22)}`,
      });
      await this.syncOverlayState(target.sessionId, { mode: 'idle', label: '' });
      return { hovered: resolved.displayName, point: pt, matchedIndex: found.matchedIndex, totalMatches: found.totalMatches };
    }

    if (action === 'check' || action === 'uncheck') {
      const desired = action === 'check';
      if (vis.checked === desired) {
        return { changed: false, checked: desired, matchedIndex: found.matchedIndex, totalMatches: found.totalMatches };
      }
    }

    // Use coordinate click after scroll+hit-test verification on the matched element
    if (!options.force) {
      const occ = await this.checkPointOcclusion(target.sessionId, resolved, aim);
      if (occ.occluded) {
        throw new Error(
          `Click blocked at (${aim.x}, ${aim.y}): matched element ${JSON.stringify(resolved.displayName)} is occluded by ${occ.blockerDesc}`
        );
      }
    }

    const clickOut = await this.click(`${aim.x},${aim.y}`, {
      clickCount: action === 'dblclick' ? 2 : 1,
      speed,
      label: `${action}: ${resolved.displayName.slice(0, 20)}`,
    });

    if (action === 'type') {
      const txt = options.text ?? '';
      await this.syncOverlayState(target.sessionId, { mode: 'typing', label: 'Typing...' });
      if (options.clear) {
        await pressHumanKey(cdp, target.sessionId, 'Control+a', speed);
        await pressHumanKey(cdp, target.sessionId, 'Backspace', speed);
      }
      await typeHumanText(cdp, target.sessionId, txt, { speed });
      if (options.submit) {
        await pressHumanKey(cdp, target.sessionId, 'Enter', speed);
        await sleep(200);
        await this.waitForPageSettle(target.sessionId, 8000);
        await this.injectOrSyncOverlay(target.sessionId);
      }
      await this.syncOverlayState(target.sessionId, { mode: 'idle', label: '' });
      return {
        typed: txt,
        target: resolved.displayName,
        matchedIndex: found.matchedIndex,
        totalMatches: found.totalMatches,
        url: (await this.getPageMeta(target.sessionId)).url,
      };
    }

    return {
      ...clickOut,
      matchedIndex: found.matchedIndex,
      totalMatches: found.totalMatches,
    };
  }

  /** Visibly clicks `targetExpr` and captures the resulting Chrome file download cleanly to `savePath`. */
  async download(
    targetExpr: string,
    savePath?: string,
    options: { speed?: number; timeoutMs?: number } = {}
  ): Promise<DownloadResult> {
    const target = this.ensureActiveTarget();
    await this.ensureSessionReady(target.sessionId);
    const cdp = this.requireCdp();
    const timeoutMs = options.timeoutMs ?? 25_000;

    const absTarget = savePath ? path.resolve(savePath) : path.join(os.tmpdir(), 'cbh-downloads');
    const isDirTarget = !savePath || !path.extname(absTarget);
    const downloadDir = isDirTarget ? absTarget : path.dirname(absTarget);
    fs.mkdirSync(downloadDir, { recursive: true });

    const beforeGuids = new Set(this.activeDownloads.keys());
    await cdp.send('Browser.setDownloadBehavior', {
      behavior: 'allowAndName',
      downloadPath: downloadDir,
      eventsEnabled: true,
    });

    await this.click(targetExpr, { speed: options.speed, label: 'Downloading...' });

    const deadline = Date.now() + timeoutMs;
    let dl: DownloadResult | undefined;

    while (Date.now() < deadline) {
      for (const [guid, item] of this.activeDownloads.entries()) {
        if (!beforeGuids.has(guid)) {
          dl = item;
          break;
        }
      }
      if (dl && dl.state === 'canceled') {
        throw new Error(`Download canceled: ${dl.suggestedFilename || dl.url || dl.guid}`);
      }
      if (dl && dl.filePath && dl.state === 'completed') {
        // Browser.setDownloadBehavior allowAndName names the file by guid inside downloadDir
        const guidPath = path.join(downloadDir, dl.guid);
        const actualPath = fs.existsSync(dl.filePath)
          ? dl.filePath
          : fs.existsSync(guidPath)
            ? guidPath
            : '';
        if (actualPath) {
          const safeSuggested = path.basename(dl.suggestedFilename || '');
          const cleanName =
            safeSuggested && safeSuggested !== '.' && safeSuggested !== '..'
              ? safeSuggested
              : path.basename(actualPath);
          const candidatePath = isDirTarget ? path.resolve(downloadDir, cleanName) : absTarget;
          const resolvedDir = path.resolve(downloadDir);
          if (
            isDirTarget &&
            candidatePath !== resolvedDir &&
            !candidatePath.startsWith(resolvedDir + path.sep)
          ) {
            throw new Error(`Unsafe download filename rejected: ${dl.suggestedFilename}`);
          }
          const finalPath = candidatePath;
          if (actualPath !== finalPath) {
            if (fs.existsSync(finalPath)) fs.unlinkSync(finalPath);
            fs.renameSync(actualPath, finalPath);
          }
          dl.filePath = finalPath;
          return dl;
        }
      }
      await sleep(80);
    }

    throw new Error(`Timed out waiting for download triggered by ${targetExpr}`);
  }

  /** Exports the current Chrome page as a PDF document (`Page.printToPDF`). */
  async pdf(
    filePath: string,
    options: { landscape?: boolean; printBackground?: boolean } = {}
  ): Promise<{ filePath: string; bytes: number }> {
    const target = this.ensureActiveTarget();
    await this.ensureSessionReady(target.sessionId);
    const res = await this.requireCdp().send<{ data: string }>(
      'Page.printToPDF',
      {
        landscape: Boolean(options.landscape),
        printBackground: options.printBackground !== false,
        preferCSSPageSize: true,
      },
      target.sessionId
    );
    const absPath = path.resolve(filePath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    const buf = Buffer.from(res.data, 'base64');
    fs.writeFileSync(absPath, buf);
    return { filePath: absPath, bytes: buf.length };
  }

  /** Extracts clean reader-mode article/main text without nav/script/footer clutter. */
  async read(): Promise<{ url: string; title: string; text: string; wordCount: number }> {
    const target = this.ensureActiveTarget();
    await this.ensureSessionReady(target.sessionId);
    return extractReadableText(this.requireCdp(), target.sessionId);
  }

  /** Reads or writes clipboard content cleanly in the active browser origin. */
  async clipboard(op: 'read' | 'write', text?: string): Promise<{ text: string }> {
    const target = this.ensureActiveTarget();
    await this.ensureSessionReady(target.sessionId);
    const cdp = this.requireCdp();
    const meta = await this.getPageMeta(target.sessionId);

    try {
      const origin = new URL(meta.url).origin;
      if (origin && origin !== 'null') {
        await cdp.send('Browser.grantPermissions', {
          origin,
          permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'],
        });
      }
    } catch {
      // ignore on about:blank or non-http
    }

    if (op === 'write') {
      const value = text ?? '';
      this.clipboardBuffer = value;
      await cdp
        .send(
          'Runtime.evaluate',
          {
            expression: `(async () => {
              const txt = ${JSON.stringify(value)};
              try {
                if (navigator.clipboard && navigator.clipboard.writeText) {
                  await navigator.clipboard.writeText(txt);
                  return true;
                }
              } catch {}
              const ta = document.createElement('textarea');
              ta.value = txt;
              ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;';
              document.body.appendChild(ta);
              ta.select();
              try { document.execCommand('copy'); } catch {}
              ta.remove();
              return true;
            })()`,
            awaitPromise: true,
            returnByValue: true,
          },
          target.sessionId
        )
        .catch(() => {});
      return { text: value };
    }

    const res = await cdp
      .send<{ result?: { value?: string | null } }>(
        'Runtime.evaluate',
        {
          expression: `(async () => {
            try {
              if (navigator.clipboard && navigator.clipboard.readText) {
                return await navigator.clipboard.readText();
              }
            } catch {}
            return null;
          })()`,
          awaitPromise: true,
          returnByValue: true,
        },
        target.sessionId
      )
      .catch(() => ({ result: { value: null } }));

    return { text: res.result?.value ?? this.clipboardBuffer };
  }

  async setViewport(width: number, height: number, deviceScaleFactor = 1, mobile = false): Promise<Record<string, unknown>> {
    const target = this.ensureActiveTarget();
    await this.ensureSessionReady(target.sessionId);
    await this.requireCdp().send(
      'Emulation.setDeviceMetricsOverride',
      { width, height, deviceScaleFactor, mobile },
      target.sessionId
    );
    return { width, height, deviceScaleFactor, mobile };
  }

  async setGeo(latitude: number, longitude: number, accuracy = 25): Promise<Record<string, unknown>> {
    const target = this.ensureActiveTarget();
    await this.ensureSessionReady(target.sessionId);
    await this.requireCdp().send(
      'Emulation.setGeolocationOverride',
      { latitude, longitude, accuracy },
      target.sessionId
    );
    return { latitude, longitude, accuracy };
  }

  async setTimezone(timezoneId: string): Promise<{ timezoneId: string }> {
    const target = this.ensureActiveTarget();
    await this.ensureSessionReady(target.sessionId);
    await this.requireCdp().send('Emulation.setTimezoneOverride', { timezoneId }, target.sessionId);
    return { timezoneId };
  }

  async setMedia(colorScheme: 'dark' | 'light' | 'no-preference', reducedMotion = false): Promise<Record<string, unknown>> {
    const target = this.ensureActiveTarget();
    await this.ensureSessionReady(target.sessionId);
    const features = [
      { name: 'prefers-color-scheme', value: colorScheme },
      ...(reducedMotion ? [{ name: 'prefers-reduced-motion', value: 'reduce' }] : []),
    ];
    await this.requireCdp().send(
      'Emulation.setEmulatedMedia',
      { features },
      target.sessionId
    );
    return { colorScheme, reducedMotion };
  }

  async routeNetwork(rule: Omit<NetworkRouteRule, 'id'>): Promise<NetworkRouteRule> {
    const target = this.ensureActiveTarget();
    await this.ensureSessionReady(target.sessionId);
    const sids = Array.from(this.targets.values()).map((t) => t.sessionId);
    return this.networkInterceptor.addRoute(this.requireCdp(), sids, rule);
  }

  async unrouteNetwork(urlPatternOrId?: string): Promise<{ removed: number; remaining: number }> {
    const sids = Array.from(this.targets.values()).map((t) => t.sessionId);
    return this.networkInterceptor.removeRoute(this.requireCdp(), sids, urlPatternOrId);
  }

  async blockNetworkUrls(patterns: string[]): Promise<{ blocked: string[] }> {
    const target = this.ensureActiveTarget();
    await this.ensureSessionReady(target.sessionId);
    const sids = Array.from(this.targets.values()).map((t) => t.sessionId);
    return { blocked: await this.networkInterceptor.setBlockedUrls(this.requireCdp(), sids, patterns) };
  }

  async getNetworkResponseBody(requestId: string): Promise<{ body: string; base64Encoded: boolean }> {
    const target = this.ensureActiveTarget();
    return fetchNetworkResponseBody(this.requireCdp(), target.sessionId, requestId);
  }

  async diffSnapshot(): Promise<SnapshotDiffResult> {
    const prev = this.lastSnapshotText || this.previousSnapshotText;
    const snap = await this.snapshot();
    return computeSnapshotDiff(prev, snap.text);
  }

  async diffUrl(url1: string, url2: string): Promise<SnapshotDiffResult> {
    await this.open(url1);
    const s1 = await this.snapshot();
    await this.open(url2);
    const s2 = await this.snapshot();
    return computeSnapshotDiff(s1.text, s2.text);
  }

  async recordStart(outputPath: string, fps = 12): Promise<{ outputPath: string; framesDir: string }> {
    const target = this.ensureActiveTarget();
    await this.ensureSessionReady(target.sessionId);
    return this.recorder.start(this.requireCdp(), target.sessionId, outputPath, { fps });
  }

  async recordStop(): Promise<RecordingResult> {
    return this.recorder.stop(this.requireCdp());
  }

  setSecurityPolicy(policy: SecurityPolicy): SecurityPolicy {
    this.securityPolicy = { ...this.securityPolicy, ...policy };
    return { ...this.securityPolicy };
  }

  getSecurityPolicy(): SecurityPolicy {
    return { ...this.securityPolicy };
  }

  listPendingConfirmations(): PendingConfirmation[] {
    return Array.from(this.pendingConfirmations.values()).map((p) => p.meta);
  }

  async confirmPendingAction(id: string): Promise<Record<string, unknown>> {
    const pending = this.pendingConfirmations.get(id);
    if (!pending) {
      throw new Error(`No pending confirmation found with id "${id}".`);
    }
    this.pendingConfirmations.delete(id);
    return pending.execute();
  }

  denyPendingAction(id: string): { denied: boolean; id: string } {
    const existed = this.pendingConfirmations.delete(id);
    return { denied: existed, id };
  }

  authSave(
    name: string,
    url: string,
    username: string,
    password: string,
    passphrase?: string
  ): { saved: string; filePath: string } {
    const pass = passphrase ?? process.env.CURSOR_BROWSER_VAULT_KEY ?? '';
    const filePath = saveVaultEntry(
      { name, url, username, password, createdAt: new Date().toISOString() },
      pass
    );
    return { saved: name, filePath };
  }

  async authLogin(
    name: string,
    options: { passphrase?: string; usernameSelector?: string; passwordSelector?: string; speed?: number } = {}
  ): Promise<{ loggedIn: string; url: string }> {
    const pass = options.passphrase ?? process.env.CURSOR_BROWSER_VAULT_KEY ?? '';
    const entry = loadVaultEntry(name, pass);
    await this.open(entry.url);
    const userSel =
      options.usernameSelector ??
      'css:input[type="email"], input[name*="user" i], input[name*="email" i], input[type="text"]';
    const passSel = options.passwordSelector ?? 'css:input[type="password"]';
    await this.type(userSel, entry.username, { clear: true, speed: options.speed });
    const out = await this.type(passSel, entry.password, {
      clear: true,
      submit: true,
      speed: options.speed,
    });
    return { loggedIn: name, url: out.url };
  }

  authList(): string[] {
    return listVaultEntries();
  }

  authDelete(name: string): boolean {
    return deleteVaultEntry(name);
  }

  getConsoleLogs(clear = false): ConsoleEntry[] {
    const copy = [...this.consoleLogs];
    if (clear) this.consoleLogs = [];
    return copy;
  }

  getPageErrors(clear = false): ErrorEntry[] {
    const copy = [...this.pageErrors];
    if (clear) this.pageErrors = [];
    return copy;
  }

  getNetworkLog(clear = false, filter?: string): NetworkEntry[] {
    const filtered = filter
      ? this.networkLog.filter((n) => n.url.toLowerCase().includes(filter.toLowerCase()))
      : [...this.networkLog];
    if (clear) this.networkLog = [];
    return filtered;
  }

  /** Captures a PNG screenshot (optionally annotating `@eN` boxes while keeping the glowing cursor visible). */
  async screenshot(options: { filePath?: string; annotate?: boolean; fullPage?: boolean } = {}): Promise<{
    base64: string;
    filePath?: string;
  }> {
    const target = this.ensureActiveTarget();
    await this.ensureSessionReady(target.sessionId);
    await this.injectOrSyncOverlay(target.sessionId);
    const cdp = this.requireCdp();

    if (options.annotate) {
      const snap = await this.snapshot();
      await this.paintAnnotationBadges(target.sessionId, snap.elements.slice(0, 40));
    }

    let data: string;
    try {
      const res = await cdp.send<{ data: string }>(
        'Page.captureScreenshot',
        {
          format: 'png',
          captureBeyondViewport: Boolean(options.fullPage),
        },
        target.sessionId
      );
      data = res.data;
    } finally {
      if (options.annotate) {
        await cdp
          .send(
            'Runtime.evaluate',
            { expression: `document.getElementById('__cbh_annotations__')?.remove()` },
            target.sessionId
          )
          .catch(() => {});
      }
    }

    if (options.filePath) {
      const absPath = path.resolve(options.filePath);
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      fs.writeFileSync(absPath, Buffer.from(data, 'base64'));
      return { base64: data, filePath: absPath };
    }

    return { base64: data };
  }

  private async paintAnnotationBadges(sessionId: string, elements: SnapshotElement[]): Promise<void> {
    const cdp = this.requireCdp();
    const boxes: Array<{ ref: string; rect: Rect }> = [];
    const vp = await this.getViewportSize(sessionId);

    for (const el of elements) {
      if (el.rect) {
        if (el.rect.y + el.rect.height > 0 && el.rect.y < vp.height) {
          boxes.push({ ref: el.ref, rect: el.rect });
        }
        continue;
      }
      const elSession = el.frameSessionId ?? sessionId;
      try {
        const res = await cdp.send<{ object?: { objectId?: string } }>(
          'DOM.resolveNode',
          { backendNodeId: el.backendDOMNodeId },
          elSession
        );
        if (!res.object?.objectId) continue;
        const m = await this.measureObject(elSession, res.object.objectId, sessionId);
        if (
          m.found &&
          m.visible &&
          m.rect.y + m.rect.height > 0 &&
          m.rect.y < m.viewportHeight
        ) {
          boxes.push({ ref: el.ref, rect: m.rect });
        }
      } catch {
        // ignore stale node
      }
    }

    await cdp.send(
      'Runtime.evaluate',
      {
        expression: `(() => {
          document.getElementById('__cbh_annotations__')?.remove();
          const layer = document.createElement('div');
          layer.id = '__cbh_annotations__';
          layer.setAttribute('aria-hidden', 'true');
          layer.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483646;';
          for (const item of ${JSON.stringify(boxes)}) {
            const box = document.createElement('div');
            box.style.cssText = 'position:fixed;border:1.5px solid #0ea5e9;border-radius:4px;background:rgba(14,165,233,0.08);left:' + item.rect.x + 'px;top:' + item.rect.y + 'px;width:' + item.rect.width + 'px;height:' + item.rect.height + 'px;';
            const tag = document.createElement('span');
            tag.textContent = item.ref;
            tag.style.cssText = 'position:absolute;left:-1px;top:-16px;background:#0284c7;color:#fff;font:600 10px/1.2 monospace;padding:1px 4px;border-radius:3px;';
            box.appendChild(tag);
            layer.appendChild(box);
          }
          document.documentElement.appendChild(layer);
        })()`,
      },
      sessionId
    );
  }

  /** Evaluates JS expressions on the active page. */
  async evalExpression(expression: string): Promise<unknown> {
    const target = this.ensureActiveTarget();
    const res = await this.requireCdp().send<{
      result?: { value?: unknown; description?: string };
      exceptionDetails?: { text?: string };
    }>(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true },
      target.sessionId
    );
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.text ?? 'Evaluation error');
    }
    return res.result?.value ?? res.result?.description;
  }

  /**
   * Pauses automation for human intervention (login, 2FA/MFA, verification, manual review)
   * while displaying an interactive banner in the browser tab. Resumes automatically when the user
   * clicks "Done — Resume Agent" or when the URL / text / selector condition succeeds.
   */
  async waitForHuman(options: HumanHandoffOptions = {}): Promise<HumanHandoffResult> {
    const target = this.ensureActiveTarget();
    await this.ensureSessionReady(target.sessionId);
    const cdp = this.requireCdp();
    const startedAt = Date.now();
    const timeoutMs = Math.max(1000, Math.min(900_000, options.timeoutMs ?? 300_000));
    const promptText =
      options.prompt?.trim() || 'Complete the action in Chrome, then click "Done — Resume Agent".';
    const initialMeta = await this.getPageMeta(target.sessionId);
    const resumeOnUrlChange = options.resumeOnUrlChange !== false;

    const injectBanner = async () => {
      await cdp
        .send(
          'Runtime.evaluate',
          {
            expression: `(() => {
              const id = '__cbh_hitl_banner__';
              if (document.getElementById(id)) return;
              if (typeof window.__cbhHitlDone !== 'boolean') {
                window.__cbhHitlDone = false;
              }
              const host = document.createElement('div');
              host.id = id;
              host.setAttribute('aria-hidden', 'true');
              host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
              const shadow = host.attachShadow({ mode: 'closed' });
              const style = document.createElement('style');
              style.textContent = \`
                .bar {
                  position: fixed;
                  top: 16px;
                  left: 50%;
                  transform: translateX(-50%);
                  display: flex;
                  align-items: center;
                  gap: 14px;
                  max-width: min(720px, calc(100vw - 32px));
                  padding: 12px 16px;
                  border-radius: 999px;
                  background: rgba(15, 23, 42, 0.94);
                  color: #f8fafc;
                  border: 1.5px solid rgba(56, 189, 248, 0.72);
                  box-shadow: 0 12px 34px rgba(0, 0, 0, 0.42), 0 0 22px rgba(56, 189, 248, 0.25);
                  font: 500 13px/1.35 system-ui, -apple-system, Segoe UI, sans-serif;
                  pointer-events: none;
                }
                .dot {
                  width: 10px;
                  height: 10px;
                  border-radius: 999px;
                  background: #f59e0b;
                  box-shadow: 0 0 10px #f59e0b;
                  flex: none;
                  animation: pulse 1.2s ease-in-out infinite;
                }
                @keyframes pulse {
                  0%, 100% { opacity: 1; transform: scale(1); }
                  50% { opacity: 0.45; transform: scale(0.8); }
                }
                .msg { flex: 1; min-width: 0; }
                .tag {
                  font-size: 11px;
                  font-weight: 700;
                  text-transform: uppercase;
                  letter-spacing: 0.06em;
                  color: #fbbf24;
                  margin-right: 8px;
                }
                button {
                  pointer-events: auto;
                  cursor: pointer;
                  border: 0;
                  border-radius: 999px;
                  padding: 7px 14px;
                  background: linear-gradient(135deg, #06b6d4, #2563eb);
                  color: #ffffff;
                  font: 600 12px/1 system-ui, -apple-system, Segoe UI, sans-serif;
                  white-space: nowrap;
                  box-shadow: 0 2px 10px rgba(37, 99, 235, 0.4);
                }
                button:hover { filter: brightness(1.1); }
              \`;
              const bar = document.createElement('div');
              bar.className = 'bar';
              const dot = document.createElement('span');
              dot.className = 'dot';
              const msg = document.createElement('div');
              msg.className = 'msg';
              const tag = document.createElement('span');
              tag.className = 'tag';
              tag.textContent = 'Your turn';
              const txt = document.createElement('span');
              txt.textContent = ${JSON.stringify(promptText)};
              msg.appendChild(tag);
              msg.appendChild(txt);
              const btn = document.createElement('button');
              btn.type = 'button';
              btn.id = '__cbh_hitl_btn__';
              btn.textContent = 'Done — Resume Agent';
              btn.addEventListener('click', (e) => {
                e.stopPropagation();
                window.__cbhHitlDone = true;
                btn.textContent = 'Resuming...';
                btn.disabled = true;
              });
              bar.appendChild(dot);
              bar.appendChild(msg);
              bar.appendChild(btn);
              shadow.appendChild(style);
              shadow.appendChild(bar);
              (document.documentElement || document.body).appendChild(host);
            })()`,
          },
          target.sessionId
        )
        .catch(() => {});
    };

    const removeBanner = async () => {
      await cdp
        .send(
          'Runtime.evaluate',
          {
            expression: `(() => {
              delete window.__cbhHitlDone;
              const el = document.getElementById('__cbh_hitl_banner__');
              if (el) el.remove();
            })()`,
          },
          target.sessionId
        )
        .catch(() => {});
    };

    await this.syncOverlayState(target.sessionId, {
      mode: 'idle',
      label: 'Waiting for human...',
    });
    await injectBanner();

    try {
      const deadline = startedAt + timeoutMs;
      while (Date.now() < deadline) {
        await sleep(250);
        await injectBanner();

        const checkRes = await cdp
          .send<{
            result?: {
              value?: {
                done?: boolean;
                url?: string;
                readyState?: string;
                hasText?: boolean;
                hasSelector?: boolean;
              };
            };
          }>(
            'Runtime.evaluate',
            {
              expression: `(() => {
                const bodyText = document.body ? (document.body.innerText || '') : '';
                const wantText = ${JSON.stringify(options.waitForText ?? '')};
                const wantSel = ${JSON.stringify(options.waitForSelector ?? '')};
                return {
                  done: window.__cbhHitlDone === true,
                  url: location.href,
                  readyState: document.readyState,
                  hasText: Boolean(wantText) && bodyText.toLowerCase().includes(wantText.toLowerCase()),
                  hasSelector: Boolean(wantSel) && Boolean(document.querySelector(wantSel)),
                };
              })()`,
              returnByValue: true,
            },
            target.sessionId
          )
          .catch(() => ({ result: { value: undefined } }));

        const state = checkRes.result?.value;
        if (!state) continue;

        let resumedBy: HumanHandoffResult['resumedBy'] | null = null;
        if (state.done) {
          resumedBy = 'button';
        } else if (options.waitForText && state.hasText) {
          resumedBy = 'text';
        } else if (options.waitForSelector && state.hasSelector) {
          resumedBy = 'selector';
        } else if (
          resumeOnUrlChange &&
          state.url &&
          state.url !== initialMeta.url &&
          state.readyState === 'complete'
        ) {
          resumedBy = 'url_change';
        }

        if (resumedBy) {
          await this.waitForPageSettle(target.sessionId, 3000);
          const meta = await this.getPageMeta(target.sessionId);
          target.url = meta.url;
          target.title = meta.title;
          return {
            resumedBy,
            elapsedMs: Date.now() - startedAt,
            url: meta.url,
            title: meta.title,
          };
        }
      }

      throw new Error(
        `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for human action (${promptText}).`
      );
    } finally {
      await removeBanner();
      await this.syncOverlayState(target.sessionId, { mode: 'idle', label: '' });
    }
  }

  /** Closes the CDP socket and terminates the owned Chrome process cleanly. */
  async close(): Promise<void> {
    const proc = this.ownedBrowser ? this.chromeProcess : null;
    const exitPromise =
      proc && proc.exitCode === null
        ? new Promise<void>((resolve) => {
            proc.once('exit', () => resolve());
          })
        : Promise.resolve();

    if (this.cdp) {
      if (this.ownedBrowser && this.cdp.isOpen) {
        await this.cdp.send('Browser.close').catch(() => {});
      }
      await this.cdp.close().catch(() => {});
      this.cdp = null;
    }

    if (proc && proc.exitCode === null) {
      const exited = await Promise.race([
        exitPromise.then(() => true),
        sleep(2200).then(() => false),
      ]);

      if (!exited && proc.exitCode === null) {
        if (process.platform === 'win32' && proc.pid) {
          await new Promise<void>((resolve) => {
            const killer = spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
              stdio: 'ignore',
              windowsHide: true,
            });
            killer.once('exit', () => resolve());
            killer.once('error', () => resolve());
          });
        } else {
          try {
            proc.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
        await Promise.race([exitPromise, sleep(800)]);
      }
    }

    this.chromeProcess = null;
    this.targets.clear();
    this.iframeTargets.clear();
    this.configuredSessions.clear();
    this.configuredIframeSessions.clear();
    this.activeTargetId = null;
  }
}

/** Helper to resolve theme name/hex to "r, g, b" string for CSS custom property. */
function resolveThemeRgbString(theme: string): string {
  const [r, g, b] = resolveThemeRgb(theme);
  return `${r}, ${g}, ${b}`;
}
