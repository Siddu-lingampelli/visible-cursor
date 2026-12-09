#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import { runAgentTask, type LlmProvider } from './agent/loop.js';
import { replayFlow } from './agent/replay.js';
import { loadJsonSchema } from './agent/schema.js';
import { DaemonClient, listActiveSessions, type EnsureDaemonOptions } from './daemon/client.js';
import { startDemoPageServer } from './demo/page.js';
import { startMcpServer } from './mcp/server.js';
import type { BatchStep, CursorTheme, InputMode, McpMode, SnapshotResult, TabInfo, VisionMode } from './types.js';

interface ParsedCli {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
}

const VALUE_FLAGS = new Set([
  'session',
  'speed',
  'cdp',
  'chrome-path',
  'profile',
  'width',
  'height',
  'engine',
  'amount',
  'button',
  'max-steps',
  'model',
  'provider',
  'base-url',
  'api-key',
  'duration',
  'by',
  'url',
  'text',
  'timeout',
  'filter',
  'attr',
  'nth',
  'within',
  'proxy',
  'proxy-bypass',
  'allowed-domains',
  'blocked-domains',
  'allowed-schemes',
  'allowed-dir',
  'confirm-actions',
  'encrypt',
  'vault-key',
  'status',
  'body',
  'content-type',
  'fps',
  'scale',
  'target',
  'mode',
  'schema',
  'save-flow',
  'vars',
  'max-observed-texts',
  'theme',
]);

export function parseCli(argv: string[]): ParsedCli {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq > 2) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
        continue;
      }
      const key = token.slice(2);
      const next = argv[i + 1];
      if (key === 'vision') {
        if (next === 'auto' || next === 'on' || next === 'off' || next === 'true' || next === 'false') {
          flags[key] = next === 'true' ? 'on' : next === 'false' ? 'off' : next;
          i++;
        } else {
          flags[key] = true;
        }
        continue;
      }
      if (VALUE_FLAGS.has(key) && next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
      continue;
    }
    if (token === '-i') {
      flags.interactive = true;
      continue;
    }
    if (token === '-a') {
      flags.all = true;
      continue;
    }
    positionals.push(token);
  }

  return {
    command: (positionals[0] ?? 'help').toLowerCase(),
    positionals: positionals.slice(1),
    flags,
  };
}

function buildHelpText(): string {
  return `cursor-browser-human (cbh) — Visible human-cursor browser automation for Chrome/Chromium

Usage:
  cursor-browser <command> [args] [options]

Navigation & Inspection:
  open <url>                    Open URL in a visible Chrome window with glowing cursor
  snapshot [-a]                 Print interactive accessibility elements (@e1, @e2, ...)
  screenshot [path] [--annotate] Capture PNG screenshot (with optional @eN labels)
  back | forward | reload       Browser history & reload
  tabs                          List open Chrome tabs
  tab new [url]                 Open a new Chrome tab
  tab switch <index>            Switch active tab
  tab close [index]             Close a tab
  eval <js>                     Evaluate read-only JS expression

Visible Human Cursor Actions:
  click <target> [--force] [--confirm] Glide cursor along human curve & click
  dblclick <target>             Glide cursor & double-click
  rightclick <target>           Glide cursor & right-click
  hover <target>                Glide cursor & hover
  find <role|text|label|placeholder|testid|css> <val> [click|hover|type|check|uncheck|text] [--nth N] [--within sel]
  drag <src> <dst>              Glide cursor, hold left button, drag to target & release
  move <x> <y>                  Glide cursor smoothly to viewport coordinate (x, y)
  type <target> <text>          Glide cursor, click input, and type human-paced
    [--clear] [--submit]        Clear with Ctrl+A+Backspace first / press Enter after
  select <target> <val...>      Click dropdown/combobox and select by value or label
    [--by auto|value|label]
  check <target> | uncheck <target> Visibly toggle checkboxes/switches when needed
  upload <target> <files...>    Upload local file(s) without OS modal blocking
  download <target> [savePath]  Visibly click download link and wait for saved file
  search <query> [--url https://site] Find search box, click, type & submit
    [--engine google|duckduckgo|bing|youtube|current]
  scroll <up|down|left|right> [px] Smooth human wheel scroll
  press <key>                   Press key or shortcut (Enter, Tab, Control+a)
  wait <ms|target>              Wait ms, element, --text <str>, --url <glob>, or --idle

Documents, Environment & Recording:
  read                          Extract clean reader-mode article/main text
  pdf <filePath> [--landscape]  Export current page as PDF
  clipboard <read|write> [text] Read or write browser clipboard
  set viewport <w> <h> [--mobile] [--scale n]
  set geo <lat> <lng> | set timezone <tz> | set media <dark|light> [--reduced-motion]
  diff snapshot | diff url <u1> <u2> Compare accessibility snapshots
  record start <out.mp4|.webm|dir> [--fps 12] | record stop

State, Network, Security & Debugging:
  get <text|html|value|attr|url|title> [target] [--attr name]
  highlight <target>            Flash glowing cyan outline around target element
  dialog <status|accept|dismiss> [promptText]
  cookies <get|set|clear> [json]
  storage <local|session> <get|set|clear> [key] [value]
  state <save|load> <file> [--encrypt passphrase] Save/restore multi-origin state
  auth save <name> <url> <user> <pass> | auth login <name> | auth list | auth delete <name>
  confirm <id> | deny <id>      Approve or cancel a gated destructive action
  console [--clear] | errors [--clear]
  network [log|route|unroute|block|body] ...

Automation & Integrations:
  run "<goal>"                  Autonomous AI agent loop driving Chrome
    [--vision [auto|on|off]] [--schema <json|file>] [--save-flow <flow.json>]
    [--allow-partial-schema] Accept honest partial results (relax minItems/minLength/minimum only;
      never fabricate entries to satisfy a schema — shape errors still fail)
    [--no-verify-grounding] Disable the runtime grounding verifier (default: on with --schema;
      unvisited URLs/unobserved items are retried, then flagged as groundingWarnings)
    [--max-observed-texts N] Cap unique observed texts for grounding (default: 400)
    [--max-steps N] [--provider openai|anthropic|gemini|openrouter|ollama] [--model ...]
  replay <flow.json>            Zero-LLM deterministic replay of a saved flow
    [--vars k=v,...] [--heal] [--mode human|fast] [--headless]
  batch <steps-json|file>       Execute multiple browser actions in a single round-trip
  wait-human [prompt]           Pause with a Chrome Resume banner for login/2FA/verification
  mode <human|fast>             Switch active session between visible human motion and fast CDP
  demo                          Launch live visual demo in Chrome (works offline)
  mcp                           Start MCP stdio server (compact 5-tool mode by default)
    [--mcp-compact | --mcp-single | --full-tools]
  sessions                      List active browser sessions
  close                         Close Chrome & stop daemon for current session

Theme & Appearance:
  themes                        List all 30 built-in cursor themes with hex codes
  set-theme <name|#hex>         Change cursor & corner-glow color live (e.g. tangerine-orange, #ff6600)
  get-theme                     Show current cursor theme

Global Options:
  --session <name>              Isolated Chrome session & profile (default: "default")
  --headless                    Launch Chrome with --headless=new (for CI/background runs)
  --mode <human|fast>           Input mode: human (Bezier cursor, default) or fast (instant CDP)
  --speed <mult>                Motion/typing speed multiplier (default: 1.0, range: 0.25-4.0)
  --cdp <port>                  Attach to existing Chrome remote-debugging port
  --auto-connect                Auto-discover running Chrome with CDP enabled
  --no-auto-dialog              Keep JS alert/confirm/prompt dialogs open until 'dialog' command
  --proxy <url>                 Launch Chrome behind HTTP/SOCKS proxy server
  --allowed-domains <csv>       Restrict navigation to matching domains (supports *.domain)
  --blocked-domains <csv>       Block navigation to matching domains
  --allowed-schemes <csv>       Allowed URL schemes (default: http,https — javascript:/file:/chrome:/data: blocked;
                                add e.g. data,file to permit them)
  --allowed-dir <dir>           Restrict upload to files inside this directory (realpath-checked)
  --guard-destructive           Require 'confirm <id>' before destructive clicks (Delete, Pay, etc.)
  --confirm-actions <csv>       Custom destructive action keywords requiring confirmation
  --chrome-path <path>          Custom Chrome/Chromium executable path
  --profile <dir>               Custom Chrome user-data-dir path
  --width <px> --height <px>    Initial Chrome window dimensions (default: 1366x880)
  --theme <name|#hex>           Cursor theme: 'one' gradient (default), 30 solid built-ins, or custom #rrggbb
  --json                        Output JSON
`;
}

function getDaemonOptions(flags: Record<string, string | boolean>): EnsureDaemonOptions {
  return {
    session: typeof flags.session === 'string' ? flags.session : undefined,
    chromePath: typeof flags['chrome-path'] === 'string' ? flags['chrome-path'] : undefined,
    profile: typeof flags.profile === 'string' ? flags.profile : undefined,
    cdpPort: typeof flags.cdp === 'string' ? Number(flags.cdp) : undefined,
    autoConnect: Boolean(flags['auto-connect']),
    noAutoDialog: Boolean(flags['no-auto-dialog']),
    proxy: typeof flags.proxy === 'string' ? flags.proxy : undefined,
    proxyBypass: typeof flags['proxy-bypass'] === 'string' ? flags['proxy-bypass'] : undefined,
    allowedDomains: typeof flags['allowed-domains'] === 'string' ? flags['allowed-domains'] : undefined,
    blockedDomains: typeof flags['blocked-domains'] === 'string' ? flags['blocked-domains'] : undefined,
    guardDestructive: Boolean(flags['guard-destructive']),
    confirmActions: typeof flags['confirm-actions'] === 'string' ? flags['confirm-actions'] : undefined,
    allowedSchemes: typeof flags['allowed-schemes'] === 'string' ? flags['allowed-schemes'] : undefined,
    allowedDir: typeof flags['allowed-dir'] === 'string' ? flags['allowed-dir'] : undefined,
    width: typeof flags.width === 'string' ? Number(flags.width) : undefined,
    height: typeof flags.height === 'string' ? Number(flags.height) : undefined,
    speed: typeof flags.speed === 'string' ? Number(flags.speed) : undefined,
    headless: Boolean(flags.headless),
    mode: flags.mode === 'fast' ? 'fast' : flags.mode === 'human' ? 'human' : undefined,
    theme: typeof flags.theme === 'string' ? (flags.theme as CursorTheme) : undefined,
  };
}

function parseTemplateVars(raw: string | boolean | undefined): Record<string, string> {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(obj)) out[k] = String(v);
    return out;
  }
  const out: Record<string, string> = {};
  for (const part of trimmed.split(',')) {
    const eq = part.indexOf('=');
    if (eq > 0) {
      out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
    }
  }
  return out;
}

function printOutput(data: unknown, asJson: boolean, humanText?: string): void {
  if (asJson) {
    console.log(JSON.stringify(data, null, 2));
  } else if (humanText !== undefined) {
    console.log(humanText);
  } else {
    console.log(JSON.stringify(data, null, 2));
  }
}

async function runDemo(daemon: DaemonClient, daemonOpts: EnsureDaemonOptions, speed?: number): Promise<void> {
  const demo = await startDemoPageServer();
  console.log(`Starting live Chrome visible-cursor demo at ${demo.url}`);
  try {
    await daemon.call('open', { url: demo.url }, daemonOpts);
    await daemon.call('wait', { ms: 400 }, daemonOpts);
    await daemon.call('type', { target: 'Search input', text: 'visible human cursor in chrome', submit: true, speed }, daemonOpts);
    await daemon.call('wait', { ms: 600 }, daemonOpts);
    await daemon.call('scroll', { direction: 'down', amount: 1600, speed }, daemonOpts);
    await daemon.call('wait', { ms: 350 }, daemonOpts);
    await daemon.call('click', { target: 'Confirm Action', speed }, daemonOpts);
    await daemon.call('wait', { ms: 900 }, daemonOpts);
    console.log('Demo complete! Chrome remains open (run `cursor-browser close` when finished).');
  } finally {
    await demo.close();
  }
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const parsed = parseCli(argv);
  const { command, positionals, flags } = parsed;
  const asJson = Boolean(flags.json);

  if (command === 'help' || command === '--help' || command === '-h' || flags.help) {
    console.log(buildHelpText());
    return;
  }

  const session = typeof flags.session === 'string' ? flags.session : 'default';
  const speed = typeof flags.speed === 'string' ? Number(flags.speed) : undefined;
  const daemonOpts = getDaemonOptions(flags);
  const daemon = new DaemonClient(session);

  if (command === 'mcp') {
    const mcpMode: McpMode = flags['full-tools']
      ? 'full'
      : flags['mcp-single']
        ? 'single'
        : 'compact';
    await startMcpServer({
      defaultSession: session,
      daemonOptions: daemonOpts,
      mcpMode,
      fullTools: Boolean(flags['full-tools']),
    });
    return;
  }

  if (command === 'sessions') {
    const sessions = await listActiveSessions();
    printOutput(
      sessions,
      asJson,
      sessions.length === 0
        ? 'No active sessions.'
        : sessions
            .map((s) => `${s.session} (cdp=${s.cdpPort}, daemonPort=${s.daemonPort}, pid=${s.chromePid ?? 'attached'})`)
            .join('\n')
    );
    return;
  }

  if (command === 'close') {
    const closed = await daemon.closeIfRunning();
    printOutput({ closed, session }, asJson, closed ? `Closed session "${session}".` : `Session "${session}" is not running.`);
    return;
  }

  if (command === 'demo') {
    await runDemo(daemon, daemonOpts, speed);
    return;
  }

  if (command === 'run') {
    const goal = positionals.join(' ').trim();
    if (!goal) {
      throw new Error('Usage: cursor-browser run "<goal>"');
    }
    const visionMode: VisionMode | undefined =
      flags.vision === 'auto' || flags.vision === 'on' || flags.vision === 'off'
        ? flags.vision
        : flags.vision === true
          ? 'on'
          : undefined;
    const schema =
      typeof flags.schema === 'string' ? loadJsonSchema(flags.schema) : undefined;
    const saveFlowPath =
      typeof flags['save-flow'] === 'string' ? flags['save-flow'] : undefined;

    const result = await runAgentTask({
      goal,
      session,
      maxSteps: typeof flags['max-steps'] === 'string' ? Number(flags['max-steps']) : undefined,
      visionMode,
      schema,
      allowPartialSchema: Boolean(flags['allow-partial-schema']),
      verifyGrounding: Boolean(flags['no-verify-grounding']) ? false : undefined,
      maxObservedTexts: typeof flags['max-observed-texts'] === 'string' ? Number(flags['max-observed-texts']) : undefined,
      saveFlowPath,
      provider: typeof flags.provider === 'string' ? (flags.provider as LlmProvider) : undefined,
      model: typeof flags.model === 'string' ? flags.model : undefined,
      baseUrl: typeof flags['base-url'] === 'string' ? flags['base-url'] : undefined,
      apiKey: typeof flags['api-key'] === 'string' ? flags['api-key'] : undefined,
      speed,
      daemonOptions: daemonOpts,
      onStep: (s) => {
        if (!asJson) {
          console.log(`[step ${s.step}] ${s.tool} -> ${s.result}`);
        }
      },
    });
    const textOut = [
      `\nDone (${result.steps} steps): ${result.summary}`,
      result.partial ? `⚠️ Partial result accepted (--allow-partial-schema): collection-size minimums relaxed. Remaining: ${(result.validationErrors ?? []).join('; ')}` : '',
      result.groundingWarnings?.length ? `⚠️ Grounding check flagged unverified entries: ${result.groundingWarnings.join('; ')}` : '',
      result.data !== undefined ? `Structured Data:\n${JSON.stringify(result.data, null, 2)}` : '',
      result.flowPath ? `Saved Replay Flow: ${result.flowPath}` : '',
      `Final URL: ${result.finalUrl}`,
    ]
      .filter(Boolean)
      .join('\n');
    printOutput(result, asJson, textOut);
    return;
  }

  if (command === 'replay') {
    const flowPath = positionals[0];
    if (!flowPath) {
      throw new Error('Usage: cursor-browser replay <flow.json> [--vars k=v,...] [--heal]');
    }
    const vars = parseTemplateVars(flags.vars);
    const mode: InputMode | undefined =
      flags.mode === 'fast' ? 'fast' : flags.mode === 'human' ? 'human' : undefined;
    const result = await replayFlow(flowPath, {
      vars,
      heal: Boolean(flags.heal),
      speed,
      mode,
      headless: Boolean(flags.headless),
      session,
      userDataDir: typeof flags.profile === 'string' ? flags.profile : undefined,
      chromePath: typeof flags['chrome-path'] === 'string' ? flags['chrome-path'] : undefined,
      llm: {
        provider: typeof flags.provider === 'string' ? (flags.provider as LlmProvider) : undefined,
        model: typeof flags.model === 'string' ? flags.model : undefined,
        baseUrl: typeof flags['base-url'] === 'string' ? flags['base-url'] : undefined,
        apiKey: typeof flags['api-key'] === 'string' ? flags['api-key'] : undefined,
      },
      onStep: (s) => {
        if (!asJson) {
          console.log(`[replay ${s.index}${s.healed ? ' HEALED' : ''}] ${s.tool} -> ${s.detail}`);
        }
      },
    });
    printOutput(
      result,
      asJson,
      `\nReplay complete (${result.executedSteps} steps, healed=${result.healedSteps}, llmCalls=${result.llmCalls}, ${result.totalMs}ms)\nFinal URL: ${result.finalUrl}`
    );
    return;
  }

  if (command === 'batch') {
    const spec = positionals.join(' ').trim();
    if (!spec) throw new Error('Usage: cursor-browser batch <steps-json|file.json>');
    const raw = spec.startsWith('[')
      ? spec
      : fs.readFileSync(path.resolve(spec), 'utf8');
    const steps = JSON.parse(raw) as BatchStep[];
    const res = await daemon.call('batch', { steps, stopOnError: true }, daemonOpts);
    printOutput(res, asJson);
    return;
  }

  if (command === 'wait-human' || command === 'wait_for_human') {
    const prompt = positionals.join(' ').trim() || undefined;
    const res = await daemon.call<{
      resumedBy: string;
      elapsedMs: number;
      url: string;
      title: string;
    }>(
      'waitForHuman',
      {
        prompt,
        waitForText: typeof flags.text === 'string' ? flags.text : undefined,
        waitForSelector: typeof flags.target === 'string' ? flags.target : undefined,
        resumeOnUrlChange: !Boolean(flags['no-url-change']),
        timeoutMs: typeof flags.timeout === 'string' ? Number(flags.timeout) : undefined,
      },
      daemonOpts
    );
    printOutput(res, asJson, `Resumed by ${res.resumedBy} (${res.elapsedMs}ms) -> ${res.url}`);
    return;
  }

  if (command === 'mode') {
    const nextMode: InputMode = positionals[0] === 'fast' ? 'fast' : 'human';
    const res = await daemon.call<{ mode: InputMode; headless: boolean }>(
      'setMode',
      { mode: nextMode },
      daemonOpts
    );
    printOutput(res, asJson, `Mode set to ${res.mode} (headless=${String(res.headless)})`);
    return;
  }

  if (command === 'themes') {
    const { CURSOR_THEMES, DEFAULT_THEME } = await import('./cursor/overlay.js');
    const lines = Object.entries(CURSOR_THEMES).map(([name, [r, g, b]]) => {
      const hex = '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('');
      const star = name === DEFAULT_THEME ? ' (default - signature gradient)' : '';
      const extra = name === 'one' ? '  #7990f9 -> #8981f6 -> #f18798 gradient' : '';
      return `  ${name.padEnd(22)} ${hex}${star}${extra}`;
    });
    printOutput(
      { themes: Object.keys(CURSOR_THEMES), default: DEFAULT_THEME },
      asJson,
      `Available cursor themes (one gradient + 30 solid + custom #rrggbb):\n${lines.join('\n')}`
    );
    return;
  }

  if (command === 'set-theme') {
    const theme = positionals[0];
    if (!theme) throw new Error('Usage: cursor-browser set-theme <name|#hex>');
    const res = await daemon.setTheme(theme as CursorTheme, daemonOpts);
    printOutput(res, asJson, `Theme set to ${res.theme}`);
    return;
  }

  if (command === 'get-theme') {
    const res = await daemon.getTheme(daemonOpts);
    printOutput(res, asJson, `Current theme: ${res.theme}`);
    return;
  }

  switch (command) {
    case 'open':
    case 'goto': {
      const url = positionals[0];
      if (!url) throw new Error('Usage: cursor-browser open <url>');
      const res = await daemon.call<{ url: string; title: string }>('open', { url }, daemonOpts);
      printOutput(res, asJson, `${res.url} (${res.title})`);
      break;
    }
    case 'snapshot': {
      const res = await daemon.call<SnapshotResult>(
        'snapshot',
        { includeContext: Boolean(flags.all) },
        daemonOpts
      );
      printOutput(res, asJson, res.text);
      break;
    }
    case 'click': {
      const target = positionals[0];
      if (!target) throw new Error('Usage: cursor-browser click <target>');
      const res = await daemon.call<{ clicked: string; point: { x: number; y: number }; url: string }>(
        'click',
        {
          target,
          button: typeof flags.button === 'string' ? flags.button : 'left',
          force: Boolean(flags.force),
          confirmed: Boolean(flags.confirm),
          speed,
        },
        daemonOpts
      );
      printOutput(res, asJson, `Clicked ${res.clicked} at (${res.point.x}, ${res.point.y}) -> ${res.url}`);
      break;
    }
    case 'dblclick': {
      const target = positionals[0];
      if (!target) throw new Error('Usage: cursor-browser dblclick <target>');
      const res = await daemon.call<{ clicked: string; point: { x: number; y: number }; url: string }>(
        'dblclick',
        { target, speed },
        daemonOpts
      );
      printOutput(res, asJson, `Double-clicked ${res.clicked} at (${res.point.x}, ${res.point.y})`);
      break;
    }
    case 'rightclick': {
      const target = positionals[0];
      if (!target) throw new Error('Usage: cursor-browser rightclick <target>');
      const res = await daemon.call<{ clicked: string; point: { x: number; y: number } }>(
        'rightclick',
        { target, speed },
        daemonOpts
      );
      printOutput(res, asJson, `Right-clicked ${res.clicked} at (${res.point.x}, ${res.point.y})`);
      break;
    }
    case 'hover': {
      const target = positionals[0];
      if (!target) throw new Error('Usage: cursor-browser hover <target>');
      const res = await daemon.call<{ hovered: string; point: { x: number; y: number } }>(
        'hover',
        { target, speed },
        daemonOpts
      );
      printOutput(res, asJson, `Hovered ${res.hovered} at (${res.point.x}, ${res.point.y})`);
      break;
    }
    case 'drag': {
      const source = positionals[0];
      const target = positionals[1];
      if (!source || !target) throw new Error('Usage: cursor-browser drag <source> <target>');
      const res = await daemon.call<{ from: { x: number; y: number }; to: { x: number; y: number } }>(
        'drag',
        { source, target, speed },
        daemonOpts
      );
      printOutput(res, asJson, `Dragged (${res.from.x}, ${res.from.y}) -> (${res.to.x}, ${res.to.y})`);
      break;
    }
    case 'select': {
      const target = positionals[0];
      const values = positionals.slice(1);
      if (!target || values.length === 0) {
        throw new Error('Usage: cursor-browser select <target> <value...> [--by auto|value|label]');
      }
      const res = await daemon.call<{ selected: string[]; target: string }>(
        'select',
        { target, values, by: typeof flags.by === 'string' ? flags.by : 'auto', speed },
        daemonOpts
      );
      printOutput(res, asJson, `Selected [${res.selected.join(', ')}] on ${res.target}`);
      break;
    }
    case 'check':
    case 'uncheck': {
      const target = positionals[0];
      if (!target) throw new Error(`Usage: cursor-browser ${command} <target>`);
      const res = await daemon.call<{ changed: boolean; checked: boolean; target: string }>(
        command,
        { target, speed },
        daemonOpts
      );
      printOutput(res, asJson, `${res.target}: checked=${String(res.checked)}`);
      break;
    }
    case 'upload': {
      const target = positionals[0];
      const files = positionals.slice(1);
      if (!target || files.length === 0) {
        throw new Error('Usage: cursor-browser upload <target> <file...>');
      }
      const res = await daemon.call<{ files: string[]; target: string }>(
        'upload',
        { target, files, speed },
        daemonOpts
      );
      printOutput(res, asJson, `Uploaded ${res.files.length} file(s) to ${res.target}`);
      break;
    }
    case 'dialog': {
      const op = (positionals[0] ?? 'status').toLowerCase();
      const promptText = positionals.slice(1).join(' ') || undefined;
      const res = await daemon.call('dialog', { op, promptText }, daemonOpts);
      printOutput(res, asJson);
      break;
    }
    case 'move': {
      const x = Number(positionals[0]);
      const y = Number(positionals[1]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        throw new Error('Usage: cursor-browser move <x> <y>');
      }
      const res = await daemon.call<{ point: { x: number; y: number } }>(
        'move',
        {
          x,
          y,
          speed,
          durationMs: typeof flags.duration === 'string' ? Number(flags.duration) : undefined,
        },
        daemonOpts
      );
      printOutput(res, asJson, `Moved cursor to (${res.point.x}, ${res.point.y})`);
      break;
    }
    case 'type': {
      const target = positionals[0];
      const text = positionals.slice(1).join(' ');
      if (!target || !text) throw new Error('Usage: cursor-browser type <target> <text> [--clear] [--submit]');
      const res = await daemon.call<{ target: string; url: string }>(
        'type',
        {
          target,
          text,
          clear: Boolean(flags.clear),
          submit: Boolean(flags.submit),
          speed,
        },
        daemonOpts
      );
      printOutput(res, asJson, `Typed into ${res.target} -> ${res.url}`);
      break;
    }
    case 'search': {
      const query = positionals.join(' ');
      if (!query) throw new Error('Usage: cursor-browser search <query> [--url https://site] [--engine google|duckduckgo|bing|youtube|current]');
      const res = await daemon.call<{ query: string; url: string; title: string }>(
        'search',
        {
          query,
          url: typeof flags.url === 'string' ? flags.url : undefined,
          engine: typeof flags.engine === 'string' ? flags.engine : 'current',
          submit: !flags['no-submit'],
          speed,
        },
        daemonOpts
      );
      printOutput(res, asJson, `Searched "${res.query}" -> ${res.url} (${res.title})`);
      break;
    }
    case 'scroll': {
      const dir = (positionals[0] ?? 'down').toLowerCase();
      const amount = positionals[1] ? Number(positionals[1]) : 520;
      const res = await daemon.call<{ direction: string; amount: number }>(
        'scroll',
        {
          direction: dir,
          amount,
          target: typeof flags.target === 'string' ? flags.target : undefined,
          speed,
        },
        daemonOpts
      );
      printOutput(res, asJson, `Scrolled ${res.direction} by ${res.amount}px`);
      break;
    }
    case 'press': {
      const key = positionals[0];
      if (!key) throw new Error('Usage: cursor-browser press <key>');
      const res = await daemon.call('press', { key, speed }, daemonOpts);
      printOutput(res, asJson, `Pressed ${key}`);
      break;
    }
    case 'back':
    case 'forward':
    case 'reload': {
      const res = await daemon.call<{ url: string; title: string }>(command, {}, daemonOpts);
      printOutput(res, asJson, `${res.url} (${res.title})`);
      break;
    }
    case 'tabs': {
      const res = await daemon.call<{ tabs: TabInfo[] }>('tabs', {}, daemonOpts);
      const formatted = res.tabs
        .map((t) => `${t.active ? '*' : ' '} [${t.index}] ${t.title || '(untitled)'} — ${t.url}`)
        .join('\n');
      printOutput(res, asJson, formatted);
      break;
    }
    case 'tab': {
      const sub = (positionals[0] ?? 'list').toLowerCase();
      const arg = positionals[1];
      const action =
        sub === 'new' ? 'tabNew' : sub === 'switch' ? 'tabSwitch' : sub === 'close' ? 'tabClose' : 'tabs';
      const args =
        sub === 'new' ? { url: arg ?? 'about:blank' } : sub === 'switch' || sub === 'close' ? { target: arg } : {};
      const res = await daemon.call<{ tabs: TabInfo[] }>(action, args, daemonOpts);
      const formatted = res.tabs
        .map((t) => `${t.active ? '*' : ' '} [${t.index}] ${t.title || '(untitled)'} — ${t.url}`)
        .join('\n');
      printOutput(res, asJson, formatted);
      break;
    }
    case 'screenshot': {
      const filePath = positionals[0] ?? `screenshot-${Date.now()}.png`;
      const res = await daemon.call<{ base64: string; filePath?: string }>(
        'screenshot',
        {
          filePath,
          annotate: Boolean(flags.annotate),
          fullPage: Boolean(flags.full),
        },
        daemonOpts
      );
      printOutput(
        { filePath: res.filePath, bytes: Math.floor((res.base64.length * 3) / 4) },
        asJson,
        `Saved screenshot to ${res.filePath}`
      );
      break;
    }
    case 'eval': {
      const expression = positionals.join(' ');
      if (!expression) throw new Error('Usage: cursor-browser eval <js>');
      const res = await daemon.call<{ value: unknown }>('eval', { expression }, daemonOpts);
      printOutput(res, asJson, typeof res.value === 'string' ? res.value : JSON.stringify(res.value, null, 2));
      break;
    }
    case 'get': {
      const what = (positionals[0] ?? 'text').toLowerCase();
      const target = positionals[1];
      const res = await daemon.call<{ value: string }>(
        'get',
        { what, target, attr: typeof flags.attr === 'string' ? flags.attr : undefined },
        daemonOpts
      );
      printOutput(res, asJson, res.value);
      break;
    }
    case 'highlight': {
      const target = positionals[0];
      if (!target) throw new Error('Usage: cursor-browser highlight <target>');
      const res = await daemon.call('highlight', { target }, daemonOpts);
      printOutput(res, asJson, `Highlighted ${target}`);
      break;
    }
    case 'cookies': {
      const op = (positionals[0] ?? 'get').toLowerCase();
      const cookie = positionals[1] ? (JSON.parse(positionals.slice(1).join(' ')) as Record<string, unknown>) : undefined;
      const res = await daemon.call('cookies', { op, cookie }, daemonOpts);
      printOutput(res, asJson);
      break;
    }
    case 'storage': {
      const kind = (positionals[0] ?? 'local').toLowerCase();
      const op = (positionals[1] ?? 'get').toLowerCase();
      const key = positionals[2];
      const value = positionals[3];
      const res = await daemon.call('storage', { kind, op, key, value }, daemonOpts);
      printOutput(res, asJson);
      break;
    }
    case 'state': {
      const op = (positionals[0] ?? '').toLowerCase();
      const filePath = positionals[1];
      if ((op !== 'save' && op !== 'load') || !filePath) {
        throw new Error('Usage: cursor-browser state <save|load> <file> [--encrypt passphrase]');
      }
      const passphrase =
        typeof flags.encrypt === 'string'
          ? flags.encrypt
          : typeof flags['vault-key'] === 'string'
            ? flags['vault-key']
            : undefined;
      const res = await daemon.call(
        op === 'save' ? 'stateSave' : 'stateLoad',
        { filePath, passphrase },
        daemonOpts
      );
      printOutput(res, asJson);
      break;
    }
    case 'find': {
      const by = (positionals[0] ?? '').toLowerCase();
      const value = positionals[1];
      const findAction = (positionals[2] ?? 'click').toLowerCase();
      if (!by || !value) {
        throw new Error('Usage: cursor-browser find <role|text|label|placeholder|testid|css> <value> [click|hover|type|check|uncheck|text] [--nth N] [--within sel]');
      }
      const res = await daemon.call(
        'find',
        {
          by,
          value,
          findAction,
          nth: typeof flags.nth === 'string' ? Number(flags.nth) : undefined,
          within: typeof flags.within === 'string' ? flags.within : undefined,
          text: typeof flags.text === 'string' ? flags.text : positionals.slice(3).join(' ') || undefined,
          clear: Boolean(flags.clear),
          submit: Boolean(flags.submit),
          force: Boolean(flags.force),
          speed,
        },
        daemonOpts
      );
      printOutput(res, asJson);
      break;
    }
    case 'download': {
      const target = positionals[0];
      const savePath = positionals[1];
      if (!target) throw new Error('Usage: cursor-browser download <target> [savePath]');
      const res = await daemon.call<{ filePath: string; totalBytes: number }>(
        'download',
        {
          target,
          savePath,
          timeoutMs: typeof flags.timeout === 'string' ? Number(flags.timeout) : undefined,
          speed,
        },
        daemonOpts
      );
      printOutput(res, asJson, `Downloaded to ${res.filePath} (${res.totalBytes} bytes)`);
      break;
    }
    case 'pdf': {
      const filePath = positionals[0] ?? `page-${Date.now()}.pdf`;
      const res = await daemon.call<{ filePath: string; bytes: number }>(
        'pdf',
        { filePath, landscape: Boolean(flags.landscape) },
        daemonOpts
      );
      printOutput(res, asJson, `Saved PDF to ${res.filePath} (${res.bytes} bytes)`);
      break;
    }
    case 'read': {
      const res = await daemon.call<{ url: string; title: string; text: string; wordCount: number }>(
        'read',
        {},
        daemonOpts
      );
      printOutput(res, asJson, `${res.title} (${res.wordCount} words)\n\n${res.text}`);
      break;
    }
    case 'clipboard': {
      const op = (positionals[0] ?? 'read').toLowerCase();
      const text = positionals.slice(1).join(' ');
      const res = await daemon.call<{ text: string }>('clipboard', { op, text }, daemonOpts);
      printOutput(res, asJson, res.text);
      break;
    }
    case 'set': {
      const setting = (positionals[0] ?? '').toLowerCase();
      if (setting === 'viewport') {
        const w = Number(positionals[1]);
        const h = Number(positionals[2]);
        if (!Number.isFinite(w) || !Number.isFinite(h)) {
          throw new Error('Usage: cursor-browser set viewport <width> <height> [--mobile] [--scale n]');
        }
        const res = await daemon.call(
          'setViewport',
          {
            width: w,
            height: h,
            mobile: Boolean(flags.mobile),
            scale: typeof flags.scale === 'string' ? Number(flags.scale) : 1,
          },
          daemonOpts
        );
        printOutput(res, asJson);
      } else if (setting === 'geo') {
        const res = await daemon.call(
          'setGeo',
          { latitude: Number(positionals[1]), longitude: Number(positionals[2]) },
          daemonOpts
        );
        printOutput(res, asJson);
      } else if (setting === 'timezone') {
        const res = await daemon.call('setTimezone', { timezoneId: positionals[1] }, daemonOpts);
        printOutput(res, asJson);
      } else if (setting === 'media') {
        const res = await daemon.call(
          'setMedia',
          {
            colorScheme: positionals[1] ?? 'dark',
            reducedMotion: Boolean(flags['reduced-motion']),
          },
          daemonOpts
        );
        printOutput(res, asJson);
      } else {
        throw new Error('Usage: cursor-browser set <viewport|geo|timezone|media> ...');
      }
      break;
    }
    case 'diff': {
      const mode = (positionals[0] ?? 'snapshot').toLowerCase();
      if (mode === 'url') {
        const u1 = positionals[1];
        const u2 = positionals[2];
        if (!u1 || !u2) throw new Error('Usage: cursor-browser diff url <url1> <url2>');
        const res = await daemon.call<{ summary: string; diffText: string }>(
          'diffUrl',
          { url1: u1, url2: u2 },
          daemonOpts
        );
        printOutput(res, asJson, `${res.summary}\n${res.diffText}`);
      } else {
        const res = await daemon.call<{ summary: string; diffText: string }>(
          'diffSnapshot',
          {},
          daemonOpts
        );
        printOutput(res, asJson, `${res.summary}\n${res.diffText}`);
      }
      break;
    }
    case 'record': {
      const sub = (positionals[0] ?? '').toLowerCase();
      if (sub === 'start') {
        const outputPath = positionals[1] ?? `recording-${Date.now()}.mp4`;
        const res = await daemon.call(
          'recordStart',
          { outputPath, fps: typeof flags.fps === 'string' ? Number(flags.fps) : 12 },
          daemonOpts
        );
        printOutput(res, asJson);
      } else if (sub === 'stop') {
        const res = await daemon.call('recordStop', {}, daemonOpts);
        printOutput(res, asJson);
      } else {
        throw new Error('Usage: cursor-browser record <start <outPath>|stop>');
      }
      break;
    }
    case 'confirm': {
      const id = positionals[0];
      if (!id) throw new Error('Usage: cursor-browser confirm <id>');
      const res = await daemon.call('confirm', { id }, daemonOpts);
      printOutput(res, asJson);
      break;
    }
    case 'deny': {
      const id = positionals[0];
      if (!id) throw new Error('Usage: cursor-browser deny <id>');
      const res = await daemon.call('deny', { id }, daemonOpts);
      printOutput(res, asJson);
      break;
    }
    case 'auth': {
      const sub = (positionals[0] ?? 'list').toLowerCase();
      const passphrase =
        typeof flags['vault-key'] === 'string'
          ? flags['vault-key']
          : typeof flags.encrypt === 'string'
            ? flags.encrypt
            : undefined;
      if (sub === 'save') {
        const [, name, url, username, password] = positionals;
        if (!name || !url || !username || !password) {
          throw new Error('Usage: cursor-browser auth save <name> <url> <username> <password> --vault-key <key>');
        }
        const res = await daemon.call('authSave', { name, url, username, password, passphrase }, daemonOpts);
        printOutput(res, asJson);
      } else if (sub === 'login') {
        const name = positionals[1];
        if (!name) throw new Error('Usage: cursor-browser auth login <name> --vault-key <key>');
        const res = await daemon.call('authLogin', { name, passphrase, speed }, daemonOpts);
        printOutput(res, asJson);
      } else if (sub === 'delete') {
        const res = await daemon.call('authDelete', { name: positionals[1] }, daemonOpts);
        printOutput(res, asJson);
      } else {
        const res = await daemon.call('authList', {}, daemonOpts);
        printOutput(res, asJson);
      }
      break;
    }
    case 'console':
    case 'errors': {
      const res = await daemon.call(
        command,
        {
          clear: Boolean(flags.clear),
        },
        daemonOpts
      );
      printOutput(res, asJson);
      break;
    }
    case 'network': {
      const sub = (positionals[0] ?? 'log').toLowerCase();
      if (sub === 'route') {
        const urlPattern = positionals[1] ?? '*';
        const res = await daemon.call(
          'networkRoute',
          {
            urlPattern,
            abort: Boolean(flags.abort),
            status: typeof flags.status === 'string' ? Number(flags.status) : undefined,
            body: typeof flags.body === 'string' ? flags.body : undefined,
            contentType: typeof flags['content-type'] === 'string' ? flags['content-type'] : undefined,
          },
          daemonOpts
        );
        printOutput(res, asJson);
      } else if (sub === 'unroute') {
        const res = await daemon.call('networkUnroute', { urlPattern: positionals[1] }, daemonOpts);
        printOutput(res, asJson);
      } else if (sub === 'block') {
        const patterns = positionals.slice(1);
        const res = await daemon.call('networkBlock', { patterns }, daemonOpts);
        printOutput(res, asJson);
      } else if (sub === 'body') {
        const requestId = positionals[1];
        if (!requestId) throw new Error('Usage: cursor-browser network body <requestId>');
        const res = await daemon.call('networkBody', { requestId }, daemonOpts);
        printOutput(res, asJson);
      } else {
        const res = await daemon.call(
          'network',
          {
            clear: Boolean(flags.clear),
            filter: typeof flags.filter === 'string' ? flags.filter : undefined,
          },
          daemonOpts
        );
        printOutput(res, asJson);
      }
      break;
    }
    case 'wait': {
      const first = positionals[0];
      const isNumeric = first !== undefined && /^\d+$/.test(first);
      const res = await daemon.call<{ waited: string }>(
        'wait',
        {
          ms: isNumeric ? Number(first) : undefined,
          target: !isNumeric ? first : undefined,
          text: typeof flags.text === 'string' ? flags.text : undefined,
          urlGlob: typeof flags.url === 'string' ? flags.url : undefined,
          idle: Boolean(flags.idle),
          timeoutMs: typeof flags.timeout === 'string' ? Number(flags.timeout) : undefined,
        },
        daemonOpts
      );
      printOutput(res, asJson, `Waited: ${res.waited}`);
      break;
    }
    default:
      throw new Error(`Unknown command "${command}". Run with --help to see available commands.`);
  }
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
  main().catch((err) => {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
