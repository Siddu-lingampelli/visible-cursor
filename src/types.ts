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

/** Result of inspecting the active page's accessibility tree (including iframes & shadow DOM). */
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

/** Portable browser auth/storage snapshot saved to disk (supports multi-origin localStorage). */
export interface SavedBrowserState {
  savedAt: string;
  cookies: BrowserCookie[];
  origins: Array<{
    origin: string;
    localStorage: Array<{ name: string; value: string }>;
  }>;
}

/** AES-256-GCM encrypted envelope stored on disk when vault encryption is enabled. */
export interface EncryptedVaultEnvelope {
  encrypted: true;
  algorithm: 'aes-256-gcm';
  salt: string;
  iv: string;
  tag: string;
  ciphertext: string;
}

/** Semantic locator query (`find`) supporting role, text, label, placeholder, testid, nth, and parent scope. */
export type SemanticLocatorBy = 'role' | 'text' | 'label' | 'placeholder' | 'testid' | 'css';

export interface SemanticFindQuery {
  by: SemanticLocatorBy;
  value: string;
  nth?: number;
  within?: string;
}

/** File download result captured via Chrome `Browser.setDownloadBehavior` & progress events. */
export interface DownloadResult {
  guid: string;
  suggestedFilename: string;
  filePath: string;
  url: string;
  totalBytes: number;
  state: 'inProgress' | 'completed' | 'canceled';
}

/** Network interception / mocking rule applied via CDP `Fetch.enable`. */
export interface NetworkRouteRule {
  id: string;
  urlPattern: string;
  abort?: boolean;
  status?: number;
  body?: string;
  headers?: Record<string, string>;
  contentType?: string;
}

/** Security policy for domain filtering and destructive action gating. */
export interface SecurityPolicy {
  allowedDomains?: string[];
  blockedDomains?: string[];
  confirmActions?: string[];
  guardDestructive?: boolean;
  /**
   * URL schemes allowed for navigation, e.g. ['http:', 'https:']. Defaults to http/https
   * (+ about:blank) when unset; javascript:/file:/chrome:/data: are blocked by default.
   */
  allowedSchemes?: string[];
  /** Directory that `upload` is restricted to (realpath-resolved). Unset = unrestricted. */
  uploadAllowedDir?: string;
}

/** Pending destructive action awaiting user confirmation (`confirm <id>` / `deny <id>`). */
export interface PendingConfirmation {
  id: string;
  action: string;
  target: string;
  reason: string;
  createdAt: string;
}

/** Snapshot diff output showing added, removed, and unchanged counts. */
export interface SnapshotDiffResult {
  added: string[];
  removed: string[];
  changed: boolean;
  summary: string;
  diffText: string;
}

/** Result of a screencast video/frame recording session. */
export interface RecordingResult {
  outputPath: string;
  frameCount: number;
  durationMs: number;
  encodedVideo: boolean;
  framesDir: string;
}

/** Input execution mode: 'human' renders visible curved Bezier motion + typed cadence; 'fast' dispatches instant CDP actions. */
export type InputMode = 'human' | 'fast';

/**
 * Cursor theme: `'one'` (signature gradient, default), one of 30 solid built-in
 * names, or a custom #rrggbb hex string.
 */
export type CursorTheme =
  | 'one'
  | 'apricot-peach'
  | 'cadet-teal'
  | 'chartreuse-lime'
  | 'cobalt-blue'
  | 'coral-rose'
  | 'cornflower-blue'
  | 'crimson-berry'
  | 'crisp-white'
  | 'deep-emerald'
  | 'dusty-rose'
  | 'glacial-cyan'
  | 'lemon-canary'
  | 'magenta-pink'
  | 'marigold-amber'
  | 'olive-khaki'
  | 'orchid-fuchsia'
  | 'pastel-lavender'
  | 'royal-violet'
  | 'sage-green'
  | 'sakura-blush'
  | 'sand-beige'
  | 'scarlet-red'
  | 'seafoam-ice'
  | 'seafoam-mint'
  | 'silver-ash'
  | 'sky-blue'
  | 'steel-blue'
  | 'tangerine-orange'
  | 'toasted-caramel'
  | 'turquoise-teal'
  | `#${string}`;

/** RGB tuple for theme colors. */
export interface RgbTuple {
  r: number;
  g: number;
  b: number;
}

/** Vision escalation strategy for autonomous `run`: 'auto' escalates only on sparse AX trees or failed steps. */
export type VisionMode = 'auto' | 'on' | 'off';

/** MCP tool exposure profile. */
export type McpMode = 'compact' | 'single' | 'full';

/** Single step in a deterministic recorded browser flow. */
export interface RecordedFlowStep {
  tool: string;
  args: Record<string, unknown>;
  recordedUrl?: string;
  urlBefore?: string;
  targetHint?: {
    ref?: string;
    role?: string;
    name?: string;
  };
}

/** Deterministic action sequence recorded from a successful agent run (`cbh replay`). */
export interface RecordedFlow {
  version: 1;
  goal: string;
  createdAt: string;
  startUrl?: string;
  variables?: string[];
  steps: RecordedFlowStep[];
}

/** Options for Human-in-the-Loop handoff (`wait_for_human`). */
export interface HumanHandoffOptions {
  prompt?: string;
  waitForText?: string;
  waitForSelector?: string;
  resumeOnUrlChange?: boolean;
  timeoutMs?: number;
}

export interface HumanHandoffResult {
  resumedBy: 'button' | 'url_change' | 'text' | 'selector';
  elapsedMs: number;
  url: string;
  title: string;
}

/** Single item in a multi-step `browser_batch` execution request. */
export interface BatchStep {
  action: string;
  args?: Record<string, unknown>;
  params?: Record<string, unknown>;
}

/** Persisted metadata for a running cursor-browser-human daemon session. */
export interface SessionMetadata {
  session: string;
  daemonPid: number;
  daemonPort: number;
  /** Per-daemon bearer token (64 hex chars) authenticating local CLI/MCP clients. */
  token?: string;
  cdpPort: number;
  chromePid: number | null;
  chromePath: string;
  userDataDir: string;
  ownedBrowser: boolean;
  headless?: boolean;
  mode?: InputMode;
  speed: number;
  theme?: CursorTheme;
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
