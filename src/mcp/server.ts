import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { DaemonClient, type EnsureDaemonOptions } from '../daemon/client.js';
import type { CursorTheme, McpMode, SnapshotResult, TabInfo } from '../types.js';

export interface McpServerConfig {
  defaultSession?: string;
  daemonOptions?: EnsureDaemonOptions;
  /** Tool exposure mode: 'compact' (default, 5 core tools including browser_batch), 'single' (browser_exec only), or 'full' (all granular tools). */
  mcpMode?: McpMode;
  /** When true (or CURSOR_BROWSER_MCP_FULL=1), registers all individual granular browser_* tools. */
  fullTools?: boolean;
  /**
   * Allow the `eval` action through browser_exec/browser_batch. Defaults to false
   * (also enable with CBH_ALLOW_EVAL=1). `confirm`/`deny` are always blocked via MCP —
   * a prompt-injected page must never let an agent self-approve its own gated actions;
   * approve them from the CLI instead.
   */
  allowEval?: boolean;
  /** Cursor theme for the visible cursor overlay (built-in name or #rrggbb hex). */
  theme?: CursorTheme;
}

function textResult(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}

/** Tool-error result so hosts surface blocked actions as failures, not successes. */
function blockedResult(text: string) {
  return { content: [{ type: 'text' as const, text }], isError: true };
}

/** Actions that must never be reachable through MCP by default (arbitrary JS / self-approval). */
export const MCP_BLOCKED_ACTIONS = new Set(['eval', 'confirm', 'deny']);

/** True when `action` may be dispatched through browser_exec/browser_batch under `config`. */
export function isMcpActionAllowed(action: string, config: Pick<McpServerConfig, 'allowEval'> = {}): boolean {
  if (action === 'confirm' || action === 'deny') return false;
  if (action === 'eval') {
    return Boolean(config.allowEval) || process.env.CBH_ALLOW_EVAL === '1';
  }
  return true;
}

/** Error text returned when a blocked action is attempted via MCP. */
export function mcpBlockedActionMessage(action: string): string {
  if (action === 'eval') {
    return 'Blocked: the `eval` action is disabled in MCP by default (arbitrary JavaScript execution). Set CBH_ALLOW_EVAL=1 (or allowEval) to enable it for trusted local use.';
  }
  return `Blocked: the \`${action}\` action cannot be executed via MCP — destructive-action approvals must come from the human via the CLI (\`cursor-browser ${action} <id>\`), never self-approved by an agent.`;
}

/**
 * Returns the first blocked action name inside a (possibly nested) batch step list,
 * or null when every step is allowed. Used to close the `browser_exec {action:'batch'}`
 * bypass where unsafe steps hide inside params.steps.
 * Max depth limited to 50 to prevent stack overflow from malicious/bogus deeply nested batches.
 */
export function findBlockedBatchAction(
  steps: unknown,
  config: Pick<McpServerConfig, 'allowEval'> = {},
  depth = 0
): string | null {
  if (!Array.isArray(steps)) return null;
  if (depth > 50) return 'batch (nesting depth exceeded)';
  for (const step of steps) {
    if (!step || typeof step !== 'object') continue;
    const action = (step as { action?: unknown }).action;
    if (typeof action !== 'string') continue;
    if (!isMcpActionAllowed(action, config)) return action;
    if (action === 'batch') {
      // Daemon batch handler only reads args.steps, not params.steps.
      // Check args.steps only for consistency with daemon behavior.
      const nested = findBlockedBatchAction(
        (step as { args?: { steps?: unknown } }).args?.steps,
        config,
        depth + 1
      );
      if (nested) return nested;
    }
  }
  return null;
}

/** Creates and configures the MCP server instance according to `mcpMode` (`compact` | `single` | `full`). */
export function createMcpServer(config: McpServerConfig = {}): {
  server: McpServer;
  mode: McpMode;
  tools: string[];
} {
  const defaultSession = config.defaultSession ?? 'default';
  const clients = new Map<string, DaemonClient>();
  const registeredTools: string[] = [];

  const getClient = (session?: string): DaemonClient => {
    const name = (session ?? defaultSession).trim() || 'default';
    let client = clients.get(name);
    if (!client) {
      client = new DaemonClient(name);
      clients.set(name, client);
    }
    return client;
  };

  const server = new McpServer({
    name: 'cursor-browser-human',
    version: '0.1.0',
  });

  const register: typeof server.registerTool = ((...args: unknown[]) => {
    registeredTools.push(String(args[0]));
    return (server.registerTool as unknown as (...a: unknown[]) => unknown)(...args);
  }) as unknown as typeof server.registerTool;

  const sessionField = z.string().optional().describe('Optional isolated browser session name');

  // Primary universal dispatcher (present in single, compact, and full modes)
  register(
    'browser_exec',
    {
      title: 'Execute Visible-Cursor Chrome Action',
      description: [
        'Drives Chrome/Chromium with a glowing human cursor (or --mode fast CDP execution).',
        'Actions & params:',
        '  open {url} | snapshot {includeContext?} | read | get {what,target?,attr?}',
        '  search {query,url?,engine?} | click {target,force?,speed?} | dblclick {target} | rightclick {target} | hover {target}',
        '  type {target,text,clear?,submit?} | drag {source,target} | select {target,values,by?} | check/uncheck {target}',
        '  find {by:"role|text|label|placeholder|testid|css",value,findAction?,nth?,within?,text?}',
        '  scroll {direction:"up|down|left|right",amount?,target?} | press {key} | wait {ms?|target?|text?|urlGlob?|idle?}',
        '  waitForHuman {prompt?,waitForText?,waitForSelector?,resumeOnUrlChange?,timeoutMs?} | setMode {mode:"human|fast"}',
        '  upload {target,files} | download {target,savePath?} | pdf {filePath,landscape?} | clipboard {op:"read|write",text?}',
        '  screenshot {annotate?,fullPage?,filePath?} | diffSnapshot | diffUrl {url1,url2} | recordStart/recordStop',
        '  back | forward | reload | tabs | tabNew {url?} | tabSwitch/tabClose {target} | dialog {op,promptText?}',
        '  setViewport {width,height,mobile?} | setGeo {latitude,longitude} | setTimezone {timezoneId} | setMedia {colorScheme}',
        '  networkRoute/networkUnroute/networkBlock/networkBody/network | cookies | storage | stateSave/stateLoad | console | errors | close',
      ].join('\n'),
      inputSchema: {
        action: z.string().describe('Action name (e.g. open, snapshot, search, click, type, find, waitForHuman, close)'),
        params: z.record(z.unknown()).optional().describe('Action parameters object'),
        session: sessionField,
      },
    },
    async ({ action, params, session }: { action: string; params?: Record<string, unknown>; session?: string }) => {
      if (!isMcpActionAllowed(action, config)) {
        return blockedResult(mcpBlockedActionMessage(action));
      }
      // Close the batch bypass: browser_exec {action:'batch'} must not smuggle
      // eval/confirm/deny inside params.steps past the per-action check above.
      if (action === 'batch') {
        const blockedStep = findBlockedBatchAction(params?.steps, config);
        if (blockedStep) {
          return blockedResult(mcpBlockedActionMessage(blockedStep));
        }
      }
      const client = getClient(session);
      const args = params ?? {};

      if (action === 'close') {
        const closed = await client.closeIfRunning();
        return textResult(closed ? 'Browser session closed.' : 'No active browser session found.');
      }

      if (action === 'snapshot') {
        const snap = await client.call<SnapshotResult>('snapshot', args, config.daemonOptions);
        return textResult(snap.text);
      }

      if (action === 'screenshot') {
        const res = await client.call<{ base64: string; filePath?: string }>(
          'screenshot',
          args,
          config.daemonOptions
        );
        return {
          content: [
            ...(res.filePath ? [{ type: 'text' as const, text: `Saved screenshot to ${res.filePath}` }] : []),
            { type: 'image' as const, data: res.base64, mimeType: 'image/png' },
          ],
        };
      }

      const res = await client.call(action, args, config.daemonOptions);
      return textResult(JSON.stringify(res, null, 2));
    }
  );

  const mode: McpMode =
    config.fullTools || config.mcpMode === 'full' || process.env.CURSOR_BROWSER_MCP_FULL === '1'
      ? 'full'
      : config.mcpMode === 'single' || process.env.CURSOR_BROWSER_MCP_SINGLE === '1'
        ? 'single'
        : 'compact';

  if (mode === 'single') {
    return { server, mode, tools: registeredTools };
  }

  // Core compact tools (registered in both 'compact' default and 'full' modes)
  register(
    'browser_batch',
    {
      title: 'Execute Multi-Step Browser Batch',
      description:
        'Runs an ordered array of browser actions in a single daemon round-trip (e.g. open -> type -> click -> read), eliminating per-step MCP latency.',
      inputSchema: {
        steps: z
          .array(
            z.object({
              action: z.string().describe('Daemon action name'),
              args: z.record(z.unknown()).optional().describe('Optional action params'),
            })
          )
          .min(1),
        stopOnError: z.boolean().optional().describe('Abort batch immediately on first step failure (default true)'),
        session: sessionField,
      },
    },
    async ({
      steps,
      stopOnError,
      session,
    }: {
      steps: Array<{ action: string; args?: Record<string, unknown> }>;
      stopOnError?: boolean;
      session?: string;
    }) => {
      // Block unsafe steps (including nested batches) up front so no partial batch runs.
      const blockedStep = findBlockedBatchAction(steps, config);
      if (blockedStep) {
        return blockedResult(mcpBlockedActionMessage(blockedStep));
      }
      const res = await getClient(session).call(
        'batch',
        { steps, stopOnError: stopOnError !== false },
        config.daemonOptions
      );
      return textResult(JSON.stringify(res, null, 2));
    }
  );

  register(
    'browser_snapshot',
    {
      title: 'Inspect Page Interactive Elements',
      description:
        'Reads the active Chrome page accessibility tree and returns interactive targets (@e1, @e2, ...). Call before clicking unfamiliar pages.',
      inputSchema: {
        includeContext: z.boolean().optional().describe('Include headings for page structure context'),
        session: sessionField,
      },
    },
    async ({ includeContext, session }: { includeContext?: boolean; session?: string }) => {
      const snap = await getClient(session).call<SnapshotResult>(
        'snapshot',
        { includeContext: Boolean(includeContext) },
        config.daemonOptions
      );
      return textResult(snap.text);
    }
  );

  register(
    'browser_screenshot',
    {
      title: 'Capture Visible Chrome Screenshot',
      description:
        'Captures a PNG screenshot of the Chrome viewport (including the visible glowing cursor and optional @eN target annotations).',
      inputSchema: {
        annotate: z.boolean().optional(),
        fullPage: z.boolean().optional(),
        filePath: z.string().optional(),
        session: sessionField,
      },
    },
    async ({
      annotate,
      fullPage,
      filePath,
      session,
    }: {
      annotate?: boolean;
      fullPage?: boolean;
      filePath?: string;
      session?: string;
    }) => {
      const res = await getClient(session).call<{ base64: string; filePath?: string }>(
        'screenshot',
        { annotate: Boolean(annotate), fullPage: Boolean(fullPage), filePath },
        config.daemonOptions
      );
      return {
        content: [
          ...(res.filePath ? [{ type: 'text' as const, text: `Saved screenshot to ${res.filePath}` }] : []),
          { type: 'image' as const, data: res.base64, mimeType: 'image/png' },
        ],
      };
    }
  );

  register(
    'browser_close',
    {
      title: 'Close Browser Session',
      description: 'Closes the Chrome window and stops the background daemon for this session.',
      inputSchema: { session: sessionField },
    },
    async ({ session }: { session?: string }) => {
      const closed = await getClient(session).closeIfRunning();
      return textResult(closed ? 'Browser session closed.' : 'No active browser session found.');
    }
  );

  if (mode !== 'full') {
    return { server, mode, tools: registeredTools };
  }

  const speedField = z
    .number()
    .min(0.25)
    .max(4)
    .optional()
    .describe('Cursor & typing speed multiplier (1.0 = natural human speed)');

  register(
    'browser_open',
    {
      title: 'Open URL in Visible Chrome',
      description:
        'Opens a URL in a visible Chrome/Chromium window with the glowing human cursor active.',
      inputSchema: {
        url: z.string().describe('Destination URL to open'),
        session: sessionField,
      },
    },
    async ({ url, session }) => {
      const res = await getClient(session).call<{ url: string; title: string }>(
        'open',
        { url },
        config.daemonOptions
      );
      return textResult(`Opened ${res.url} (title: ${JSON.stringify(res.title)})`);
    }
  );

  register(
    'browser_click',
    {
      title: 'Human Cursor Click',
      description:
        'Visibly glides the glowing cursor along a human Bezier curve to the target element (@eN ref, visible label, CSS selector, or "x,y") and clicks.',
      inputSchema: {
        target: z.string().describe('Target @eN ref, visible button/link text, css:selector, or "x,y"'),
        button: z.enum(['left', 'right', 'middle']).optional(),
        doubleClick: z.boolean().optional(),
        speed: speedField,
        session: sessionField,
      },
    },
    async ({ target, button, doubleClick, speed, session }) => {
      const res = await getClient(session).call<{
        clicked: string;
        point: { x: number; y: number };
        url: string;
      }>(
        'click',
        {
          target,
          button: button ?? 'left',
          clickCount: doubleClick ? 2 : 1,
          speed,
        },
        config.daemonOptions
      );
      return textResult(
        `Clicked ${JSON.stringify(res.clicked)} at (${res.point.x}, ${res.point.y}). Current URL: ${res.url}`
      );
    }
  );

  register(
    'browser_hover',
    {
      title: 'Human Cursor Hover',
      description: 'Visibly moves the glowing cursor onto a target element to trigger hover menus/tooltips.',
      inputSchema: {
        target: z.string().describe('Target @eN ref, visible label, css:selector, or "x,y"'),
        speed: speedField,
        session: sessionField,
      },
    },
    async ({ target, speed, session }) => {
      const res = await getClient(session).call<{ hovered: string; point: { x: number; y: number } }>(
        'hover',
        { target, speed },
        config.daemonOptions
      );
      return textResult(`Hovered ${JSON.stringify(res.hovered)} at (${res.point.x}, ${res.point.y})`);
    }
  );

  register(
    'browser_type',
    {
      title: 'Human Click & Type',
      description:
        'Visibly glides the cursor to the input field, clicks it, optionally clears existing text via Ctrl+A + Backspace, and types character-by-character like a human.',
      inputSchema: {
        target: z.string().describe('Target input @eN ref, label/placeholder, or css:selector'),
        text: z.string().describe('Text to type'),
        clear: z.boolean().optional().describe('Clear existing field value first'),
        submit: z.boolean().optional().describe('Press Enter after typing'),
        speed: speedField,
        session: sessionField,
      },
    },
    async ({ target, text, clear, submit, speed, session }) => {
      const res = await getClient(session).call<{ target: string; url: string }>(
        'type',
        { target, text, clear: Boolean(clear), submit: Boolean(submit), speed },
        config.daemonOptions
      );
      return textResult(`Typed into ${JSON.stringify(res.target)}. Current URL: ${res.url}`);
    }
  );

  register(
    'browser_search',
    {
      title: 'Human Web or Page Search',
      description:
        'Opens an optional site URL (or search engine), locates the search bar, glides the cursor there, clicks, types the query character-by-character, and submits.',
      inputSchema: {
        query: z.string().describe('Search query text'),
        url: z.string().optional().describe('Optional base URL to open first before searching on that site'),
        engine: z.enum(['current', 'google', 'duckduckgo', 'bing', 'youtube']).optional(),
        submit: z.boolean().optional(),
        speed: speedField,
        session: sessionField,
      },
    },
    async ({ query, url, engine, submit, speed, session }) => {
      const res = await getClient(session).call<{ query: string; url: string; title: string }>(
        'search',
        { query, url, engine: engine ?? 'current', submit: submit !== false, speed },
        config.daemonOptions
      );
      return textResult(`Searched ${JSON.stringify(res.query)} -> ${res.url} (${res.title})`);
    }
  );

  register(
    'browser_scroll',
    {
      title: 'Human Smooth Scroll',
      description: 'Scrolls the Chrome page (or inner scrollable container like Google Maps feed) smoothly using mouse-wheel bursts.',
      inputSchema: {
        direction: z.enum(['up', 'down', 'left', 'right']),
        amount: z.number().optional().describe('Pixels to scroll (default 520)'),
        target: z.string().optional().describe('Optional container selector or @eN ref to scroll inside'),
        speed: speedField,
        session: sessionField,
      },
    },
    async ({ direction, amount, target, speed, session }) => {
      const res = await getClient(session).call<{ direction: string; amount: number }>(
        'scroll',
        { direction, amount: amount ?? 520, target, speed },
        config.daemonOptions
      );
      return textResult(`Scrolled ${res.direction} by ${res.amount}px`);
    }
  );

  register(
    'browser_press',
    {
      title: 'Press Key or Shortcut',
      description: 'Presses a keyboard key or shortcut (e.g. Enter, Tab, Escape, Control+a).',
      inputSchema: {
        key: z.string(),
        speed: speedField,
        session: sessionField,
      },
    },
    async ({ key, speed, session }) => {
      await getClient(session).call('press', { key, speed }, config.daemonOptions);
      return textResult(`Pressed ${key}`);
    }
  );

  register(
    'browser_back',
    {
      title: 'Navigate Back',
      description: 'Goes back one page in the active tab history.',
      inputSchema: { session: sessionField },
    },
    async ({ session }) => {
      const res = await getClient(session).call<{ url: string; title: string }>(
        'back',
        {},
        config.daemonOptions
      );
      return textResult(`Navigated back to ${res.url} (${res.title})`);
    }
  );

  register(
    'browser_tabs',
    {
      title: 'Manage Chrome Tabs',
      description: 'List tabs, open a new tab, switch tabs by index, or close a tab.',
      inputSchema: {
        action: z.enum(['list', 'new', 'switch', 'close']),
        targetOrUrl: z.string().optional().describe('URL for `new`, or tab index/targetId for `switch`/`close`'),
        session: sessionField,
      },
    },
    async ({ action, targetOrUrl, session }) => {
      const client = getClient(session);
      const mapAction =
        action === 'list'
          ? 'tabs'
          : action === 'new'
            ? 'tabNew'
            : action === 'switch'
              ? 'tabSwitch'
              : 'tabClose';
      const args =
        action === 'new'
          ? { url: targetOrUrl ?? 'about:blank' }
          : action === 'switch' || action === 'close'
            ? { target: targetOrUrl }
            : {};
      const res = await client.call<{ tabs: TabInfo[] }>(mapAction, args, config.daemonOptions);
      const formatted = res.tabs
        .map((t) => `${t.active ? '*' : ' '} [${t.index}] ${t.title || '(untitled)'} — ${t.url}`)
        .join('\n');
      return textResult(formatted);
    }
  );

  register(
    'browser_drag',
    {
      title: 'Human Cursor Drag & Drop',
      description: 'Visibly moves to source, holds left mouse button, drags along a human curve to target, and releases.',
      inputSchema: {
        source: z.string().describe('Source @eN ref, label, css:selector, or "x,y"'),
        target: z.string().describe('Destination @eN ref, label, css:selector, or "x,y"'),
        speed: speedField,
        session: sessionField,
      },
    },
    async ({ source, target, speed, session }) => {
      const res = await getClient(session).call<{ from: { x: number; y: number }; to: { x: number; y: number } }>(
        'drag',
        { source, target, speed },
        config.daemonOptions
      );
      return textResult(`Dragged from (${res.from.x}, ${res.from.y}) to (${res.to.x}, ${res.to.y})`);
    }
  );

  register(
    'browser_select',
    {
      title: 'Select Dropdown Option',
      description: 'Visibly clicks a <select> or custom ARIA combobox and selects option(s) by value or label.',
      inputSchema: {
        target: z.string().describe('Target <select> or combobox @eN ref, label, or css:selector'),
        values: z.array(z.string()).min(1).describe('Option value(s) or visible label(s) to select'),
        by: z.enum(['auto', 'value', 'label']).optional(),
        speed: speedField,
        session: sessionField,
      },
    },
    async ({ target, values, by, speed, session }) => {
      const res = await getClient(session).call<{ selected: string[]; target: string }>(
        'select',
        { target, values, by: by ?? 'auto', speed },
        config.daemonOptions
      );
      return textResult(`Selected [${res.selected.join(', ')}] on ${JSON.stringify(res.target)}`);
    }
  );

  register(
    'browser_check',
    {
      title: 'Check or Uncheck Toggle',
      description: 'Visibly checks or unchecks a checkbox, radio button, or switch.',
      inputSchema: {
        target: z.string().describe('Target checkbox/switch @eN ref, label, or css:selector'),
        checked: z.boolean().default(true).describe('Desired checked state (true = check, false = uncheck)'),
        speed: speedField,
        session: sessionField,
      },
    },
    async ({ target, checked, speed, session }) => {
      const res = await getClient(session).call<{ changed: boolean; checked: boolean; target: string }>(
        checked ? 'check' : 'uncheck',
        { target, speed },
        config.daemonOptions
      );
      return textResult(
        `${res.changed ? 'Updated' : 'Already'} ${JSON.stringify(res.target)} -> checked=${String(res.checked)}`
      );
    }
  );

  register(
    'browser_upload',
    {
      title: 'Upload Files',
      description: 'Uploads local file(s) onto a file input or upload button without blocking on OS modal dialogs.',
      inputSchema: {
        target: z.string().describe('Target <input type="file"> or upload button (@eN, label, css:selector)'),
        files: z.array(z.string()).min(1).describe('Local file path(s) to upload'),
        speed: speedField,
        session: sessionField,
      },
    },
    async ({ target, files, speed, session }) => {
      const res = await getClient(session).call<{ files: string[]; target: string }>(
        'upload',
        { target, files, speed },
        config.daemonOptions
      );
      return textResult(`Uploaded ${res.files.length} file(s) to ${JSON.stringify(res.target)}`);
    }
  );

  register(
    'browser_dialog',
    {
      title: 'Handle or Inspect JS Dialog',
      description: 'Accept, dismiss, or check pending/recent alert, confirm, or prompt dialogs.',
      inputSchema: {
        action: z.enum(['status', 'accept', 'dismiss']).default('status'),
        promptText: z.string().optional(),
        session: sessionField,
      },
    },
    async ({ action, promptText, session }) => {
      const res = await getClient(session).call('dialog', { op: action, promptText }, config.daemonOptions);
      return textResult(JSON.stringify(res, null, 2));
    }
  );

  register(
    'browser_get',
    {
      title: 'Extract Page or Element Data',
      description: 'Reads text, HTML, input value, attribute, URL, or title from the active page or a target element.',
      inputSchema: {
        what: z.enum(['text', 'html', 'value', 'attr', 'url', 'title']).default('text'),
        target: z.string().optional().describe('Optional target element (@eN, label, or css:selector)'),
        attr: z.string().optional().describe('Attribute name when what="attr"'),
        session: sessionField,
      },
    },
    async ({ what, target, attr, session }) => {
      const res = await getClient(session).call<{ value: string }>(
        'get',
        { what, target, attr },
        config.daemonOptions
      );
      return textResult(res.value);
    }
  );

  register(
    'browser_state',
    {
      title: 'Save or Load Browser Auth State',
      description: 'Saves or restores cookies and localStorage to/from a JSON file.',
      inputSchema: {
        action: z.enum(['save', 'load']),
        filePath: z.string(),
        session: sessionField,
      },
    },
    async ({ action, filePath, session }) => {
      const res = await getClient(session).call(
        action === 'save' ? 'stateSave' : 'stateLoad',
        { filePath },
        config.daemonOptions
      );
      return textResult(JSON.stringify(res));
    }
  );

  register(
    'browser_console',
    {
      title: 'Read Console Logs & Errors',
      description: 'Returns recent browser console messages and uncaught page exceptions.',
      inputSchema: {
        clear: z.boolean().optional(),
        session: sessionField,
      },
    },
    async ({ clear, session }) => {
      const client = getClient(session);
      const [logs, errs] = await Promise.all([
        client.call<{ entries: unknown[] }>('console', { clear: Boolean(clear) }, config.daemonOptions),
        client.call<{ entries: unknown[] }>('errors', { clear: Boolean(clear) }, config.daemonOptions),
      ]);
      return textResult(JSON.stringify({ console: logs.entries, errors: errs.entries }, null, 2));
    }
  );

  register(
    'browser_wait',
    {
      title: 'Wait for Time, Element, Text, URL, or Network Idle',
      description: 'Waits for milliseconds, an element to appear, visible text, a URL pattern, or network idle.',
      inputSchema: {
        ms: z.number().min(50).max(30_000).optional(),
        target: z.string().optional().describe('Wait until target element appears'),
        text: z.string().optional().describe('Wait until text appears on page'),
        urlGlob: z.string().optional().describe('Wait until URL matches pattern'),
        idle: z.boolean().optional().describe('Wait for network & DOM settle'),
        timeoutMs: z.number().optional(),
        session: sessionField,
      },
    },
    async ({ ms, target, text, urlGlob, idle, timeoutMs, session }) => {
      const res = await getClient(session).call<{ waited: string }>(
        'wait',
        { ms, target, text, urlGlob, idle, timeoutMs },
        config.daemonOptions
      );
      return textResult(`Waited: ${res.waited}`);
    }
  );

  register(
    'browser_find',
    {
      title: 'Find & Act by Semantic Locator',
      description:
        'Locates visible elements (piercing open Shadow DOM & iframes) by role, text, label, placeholder, testid, or css, optionally scoped within a parent container and selecting the nth match.',
      inputSchema: {
        by: z.enum(['role', 'text', 'label', 'placeholder', 'testid', 'css']),
        value: z.string(),
        action: z.enum(['click', 'dblclick', 'hover', 'type', 'check', 'uncheck', 'text']).default('click'),
        nth: z.number().int().optional(),
        within: z.string().optional().describe('Optional parent CSS container selector'),
        text: z.string().optional().describe('Text to type when action="type"'),
        clear: z.boolean().optional(),
        submit: z.boolean().optional(),
        force: z.boolean().optional(),
        speed: speedField,
        session: sessionField,
      },
    },
    async ({ by, value, action, nth, within, text, clear, submit, force, speed, session }) => {
      const res = await getClient(session).call(
        'find',
        { by, value, findAction: action, nth, within, text, clear, submit, force, speed },
        config.daemonOptions
      );
      return textResult(JSON.stringify(res));
    }
  );

  register(
    'browser_read',
    {
      title: 'Extract Reader-Mode Article Text',
      description: 'Extracts clean article/main readable text without navbars, scripts, or footers.',
      inputSchema: { session: sessionField },
    },
    async ({ session }) => {
      const res = await getClient(session).call<{ title: string; wordCount: number; text: string }>(
        'read',
        {},
        config.daemonOptions
      );
      return textResult(`${res.title} (${res.wordCount} words)\n\n${res.text}`);
    }
  );

  register(
    'browser_download',
    {
      title: 'Click & Wait for Download',
      description: 'Visibly clicks a download link/button and waits for the file download to complete on disk.',
      inputSchema: {
        target: z.string(),
        savePath: z.string().optional(),
        speed: speedField,
        session: sessionField,
      },
    },
    async ({ target, savePath, speed, session }) => {
      const res = await getClient(session).call(
        'download',
        { target, savePath, speed },
        config.daemonOptions
      );
      return textResult(JSON.stringify(res));
    }
  );

  register(
    'browser_pdf',
    {
      title: 'Export Page as PDF',
      description: 'Saves the current Chrome page as a PDF document.',
      inputSchema: {
        filePath: z.string(),
        landscape: z.boolean().optional(),
        session: sessionField,
      },
    },
    async ({ filePath, landscape, session }) => {
      const res = await getClient(session).call(
        'pdf',
        { filePath, landscape: Boolean(landscape) },
        config.daemonOptions
      );
      return textResult(JSON.stringify(res));
    }
  );

  register(
    'browser_clipboard',
    {
      title: 'Read or Write Clipboard',
      description: 'Reads from or writes text to the Chrome clipboard.',
      inputSchema: {
        op: z.enum(['read', 'write']),
        text: z.string().optional(),
        session: sessionField,
      },
    },
    async ({ op, text, session }) => {
      const res = await getClient(session).call<{ text: string }>(
        'clipboard',
        { op, text },
        config.daemonOptions
      );
      return textResult(res.text);
    }
  );

  register(
    'browser_set_env',
    {
      title: 'Configure Viewport, Geo, Timezone, or Media',
      description: 'Sets mobile/desktop viewport, geolocation, timezone, or dark/light color scheme.',
      inputSchema: {
        setting: z.enum(['viewport', 'geo', 'timezone', 'media']),
        width: z.number().optional(),
        height: z.number().optional(),
        mobile: z.boolean().optional(),
        latitude: z.number().optional(),
        longitude: z.number().optional(),
        timezoneId: z.string().optional(),
        colorScheme: z.enum(['dark', 'light', 'no-preference']).optional(),
        session: sessionField,
      },
    },
    async ({ setting, width, height, mobile, latitude, longitude, timezoneId, colorScheme, session }) => {
      const client = getClient(session);
      let res: unknown;
      if (setting === 'viewport') {
        res = await client.call('setViewport', { width: width ?? 1280, height: height ?? 800, mobile: Boolean(mobile) }, config.daemonOptions);
      } else if (setting === 'geo') {
        res = await client.call('setGeo', { latitude, longitude }, config.daemonOptions);
      } else if (setting === 'timezone') {
        res = await client.call('setTimezone', { timezoneId }, config.daemonOptions);
      } else {
        res = await client.call('setMedia', { colorScheme: colorScheme ?? 'dark' }, config.daemonOptions);
      }
      return textResult(JSON.stringify(res));
    }
  );

  register(
    'browser_network_route',
    {
      title: 'Intercept, Mock, or Block Network Requests',
      description: 'Adds or removes Fetch interception rules, blocks URLs, or reads response bodies.',
      inputSchema: {
        action: z.enum(['route', 'unroute', 'block', 'body', 'log']),
        urlPattern: z.string().optional(),
        abort: z.boolean().optional(),
        status: z.number().optional(),
        body: z.string().optional(),
        contentType: z.string().optional(),
        patterns: z.array(z.string()).optional(),
        requestId: z.string().optional(),
        session: sessionField,
      },
    },
    async ({ action, urlPattern, abort, status, body, contentType, patterns, requestId, session }) => {
      const client = getClient(session);
      const mapAction =
        action === 'route'
          ? 'networkRoute'
          : action === 'unroute'
            ? 'networkUnroute'
            : action === 'block'
              ? 'networkBlock'
              : action === 'body'
                ? 'networkBody'
                : 'network';
      const res = await client.call(
        mapAction,
        { urlPattern, abort, status, body, contentType, patterns, requestId },
        config.daemonOptions
      );
      return textResult(JSON.stringify(res));
    }
  );

  register(
    'browser_diff',
    {
      title: 'Diff Page Snapshots',
      description: 'Compares the latest page snapshot against the previous snapshot (or compares two URLs).',
      inputSchema: {
        url1: z.string().optional(),
        url2: z.string().optional(),
        session: sessionField,
      },
    },
    async ({ url1, url2, session }) => {
      const client = getClient(session);
      const res =
        url1 && url2
          ? await client.call<{ summary: string; diffText: string }>('diffUrl', { url1, url2 }, config.daemonOptions)
          : await client.call<{ summary: string; diffText: string }>('diffSnapshot', {}, config.daemonOptions);
      return textResult(`${res.summary}\n${res.diffText}`);
    }
  );

  register(
    'browser_record',
    {
      title: 'Start or Stop Screencast Recording',
      description: 'Records Chrome viewport frames (including the glowing cursor) to an .mp4/.webm video or folder.',
      inputSchema: {
        action: z.enum(['start', 'stop']),
        outputPath: z.string().optional(),
        fps: z.number().optional(),
        session: sessionField,
      },
    },
    async ({ action, outputPath, fps, session }) => {
      const client = getClient(session);
      const res =
        action === 'start'
          ? await client.call('recordStart', { outputPath: outputPath ?? `recording-${Date.now()}.mp4`, fps }, config.daemonOptions)
          : await client.call('recordStop', {}, config.daemonOptions);
      return textResult(JSON.stringify(res));
    }
  );

  register(
    'browser_confirm',
    {
      title: 'Confirm or Deny Gated Destructive Action',
      description: 'Approves or cancels a pending destructive action blocked by confirmation policy.',
      inputSchema: {
        action: z.enum(['list', 'confirm', 'deny']),
        id: z.string().optional(),
        session: sessionField,
      },
    },
    async ({ action, id, session }) => {
      // Listing pending approvals is safe/read-only; approving or denying is a human decision
      // and must never be self-approved by an agent via MCP.
      if (action === 'confirm' || action === 'deny') {
        return blockedResult(mcpBlockedActionMessage(action));
      }
      const client = getClient(session);
      const res = await client.call('pendingConfirms', {}, config.daemonOptions);
      return textResult(JSON.stringify(res));
    }
  );

  register(
    'browser_wait_for_human',
    {
      title: 'Pause for Human Handoff (Login / 2FA / Verification)',
      description:
        'Displays a prominent "Your turn — Done — Resume Agent" banner in Chrome and waits for the user to complete login/2FA/verification or URL change.',
      inputSchema: {
        prompt: z.string().optional().describe('Instruction shown in the Chrome banner'),
        waitForText: z.string().optional(),
        waitForSelector: z.string().optional(),
        resumeOnUrlChange: z.boolean().optional(),
        timeoutMs: z.number().optional(),
        session: sessionField,
      },
    },
    async ({
      prompt,
      waitForText,
      waitForSelector,
      resumeOnUrlChange,
      timeoutMs,
      session,
    }: {
      prompt?: string;
      waitForText?: string;
      waitForSelector?: string;
      resumeOnUrlChange?: boolean;
      timeoutMs?: number;
      session?: string;
    }) => {
      const res = await getClient(session).call(
        'waitForHuman',
        { prompt, waitForText, waitForSelector, resumeOnUrlChange, timeoutMs },
        config.daemonOptions
      );
      return textResult(JSON.stringify(res));
    }
  );

  // Theme tools (available in all modes)
  register(
    'browser_setTheme',
    {
      title: 'Set Cursor Theme',
      description:
        "Changes the visible cursor & corner-glow color live. 'one' = signature gradient (default); solid themes: tangerine-orange, coral-rose, etc. Or custom #rrggbb hex.",
      inputSchema: {
        theme: z.string().describe('Theme name (e.g. tangerine-orange) or #rrggbb hex'),
        session: sessionField,
      },
    },
    async ({ theme, session }: { theme: string; session?: string }) => {
      const res = await getClient(session).setTheme(theme as CursorTheme, config.daemonOptions);
      return textResult(`Cursor theme set to ${res.theme}`);
    }
  );

  register(
    'browser_getTheme',
    {
      title: 'Get Current Cursor Theme',
      description: 'Returns the active cursor theme name or #rrggbb hex.',
      inputSchema: { session: sessionField },
    },
    async ({ session }: { session?: string }) => {
      const res = await getClient(session).getTheme(config.daemonOptions);
      return textResult(`Current theme: ${res.theme}`);
    }
  );

  return { server, mode, tools: registeredTools };
}

/**
 * Starts a Model Context Protocol (MCP) stdio server exposing Chrome/Chromium
 * browser automation tools.
 */
export async function startMcpServer(config: McpServerConfig = {}): Promise<void> {
  const { server } = createMcpServer(config);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
