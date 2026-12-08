/** 2D coordinate in CSS viewport pixels. */
export interface Point {
  x: number;
  y: number;
}

/** Element bounding box in CSS viewport pixels. */
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Interactive element entry returned by the accessibility snapshot. */
export interface SnapshotElement {
  ref: string;
  role: string;
  name: string;
  value?: string;
  description?: string;
  backendDOMNodeId: number;
  domRefKey?: string;
  rect?: Rect;
  frameSessionId?: string;
  frameIndex?: number;
  focused?: boolean;
  checked?: boolean | 'mixed';
  disabled?: boolean;
}

/** Result of inspecting the active page's accessibility tree (including iframes). */
export interface SnapshotResult {
  url: string;
  title: string;
  elements: SnapshotElement[];
  text: string;
}

/** Visual state of the injected glowing cursor overlay. */
export type CursorMode = 'idle' | 'moving' | 'clicking' | 'typing' | 'scrolling' | 'dragging';

export interface CursorState {
  x: number;
  y: number;
  visible: boolean;
  mode: CursorMode;
  label?: string;
}

/** Tab metadata tracked across Chrome targets. */
export interface TabInfo {
  index: number;
  targetId: string;
  sessionId: string;
  url: string;
  title: string;
  active: boolean;
}

/** JavaScript dialog metadata captured from Chrome `Page.javascriptDialogOpening`. */
export interface DialogInfo {
  type: 'alert' | 'confirm' | 'prompt' | 'beforeunload';
  message: string;
  url: string;
  defaultPrompt?: string;
  handled: boolean;
  action?: 'accept' | 'dismiss';
  timestamp: string;
}

/** Console log entry captured from `Runtime.consoleAPICalled`. */
export interface ConsoleEntry {
  level: string;
  text: string;
  timestamp: string;
}

/** Page runtime exception entry captured from `Runtime.exceptionThrown`. */
export interface ErrorEntry {
  message: string;
  url?: string;
  line?: number;
  column?: number;
  timestamp: string;
}

/** Network response summary captured from `Network.responseReceived`. */
export interface NetworkEntry {
  requestId: string;
  url: string;
  method?: string;
  status: number;
  type: string;
  timestamp: string;
}

/** Cookie descriptor used by CDP cookie management and state export/import. */
export interface BrowserCookie {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  url?: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
}

/** Portable browser auth/storage snapshot saved to disk. */
export interface SavedBrowserState {
  savedAt: string;
  cookies: BrowserCookie[];
  origins: Array<{
    origin: string;
    localStorage: Array<{ name: string; value: string }>;
  }>;
}

/** Persisted metadata for a running cursor-browser-human daemon session. */
export interface SessionMetadata {
  session: string;
  daemonPid: number;
  daemonPort: number;
  cdpPort: number;
  chromePid: number | null;
  chromePath: string;
  userDataDir: string;
  ownedBrowser: boolean;
  speed: number;
  createdAt: string;
}

/** Options controlling human-like cursor trajectories and timing. */
export interface MotionOptions {
  /** Speed multiplier: 1.0 is natural human speed, >1 is faster, <1 is slower. */
  speed?: number;
  /** Override movement duration in milliseconds. */
  durationMs?: number;
  /** Target width in CSS pixels for Fitts's Law duration scaling. */
  targetWidth?: number;
  /** Deterministic PRNG seed when reproducible trajectories are needed. */
  seed?: number;
  /** Optional status label briefly displayed next to the glowing cursor. */
  label?: string;
}

/** Standard response returned by the daemon HTTP API. */
export interface DaemonResponse<T = Record<string, unknown>> {
  ok: boolean;
  data?: T;
  error?: string;
}
