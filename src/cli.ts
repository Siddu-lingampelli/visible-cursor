#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { runAgentTask, type LlmProvider } from './agent/loop.js';
import { DaemonClient, listActiveSessions, type EnsureDaemonOptions } from './daemon/client.js';
import { startDemoPageServer } from './demo/page.js';
import { startMcpServer } from './mcp/server.js';
import type { SnapshotResult, TabInfo } from './types.js';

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
  click <target>                Glide cursor along human curve & click (@eN, label, css:sel, or x,y)
  dblclick <target>             Glide cursor & double-click
  rightclick <target>           Glide cursor & right-click
  hover <target>                Glide cursor & hover
  move <x> <y>                  Glide cursor smoothly to viewport coordinate (x, y)
  type <target> <text>          Glide cursor, click input, and type human-paced
    [--clear] [--submit]        Clear with Ctrl+A+Backspace first / press Enter after
  search <query>                Find search box (or open engine), click, type & submit
    [--engine google|duckduckgo|bing|youtube|current]
  scroll <up|down|left|right> [px] Smooth human wheel scroll
  press <key>                   Press key or shortcut (Enter, Tab, Control+a)
  wait <ms>                     Wait milliseconds

Automation & Integrations:
  run "<goal>"                  Autonomous AI agent loop driving Chrome with visible cursor
    [--vision] [--max-steps N] [--provider openai|anthropic|gemini|openrouter|ollama] [--model ...]
  demo                          Launch live visual demo in Chrome (works offline)
  mcp                           Start MCP stdio server for ONE / Claude / Codex / Antigravity
  sessions                      List active browser sessions
  close                         Close Chrome & stop daemon for current session

Global Options:
  --session <name>              Isolated Chrome session & profile (default: "default")
  --speed <mult>                Motion/typing speed multiplier (default: 1.0, range: 0.25-4.0)
  --cdp <port>                  Attach to existing Chrome remote-debugging port
  --auto-connect                Auto-discover running Chrome with CDP enabled
  --chrome-path <path>          Custom Chrome/Chromium executable path
  --profile <dir>               Custom Chrome user-data-dir path
  --width <px> --height <px>    Initial Chrome window dimensions (default: 1366x880)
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
    width: typeof flags.width === 'string' ? Number(flags.width) : undefined,
    height: typeof flags.height === 'string' ? Number(flags.height) : undefined,
    speed: typeof flags.speed === 'string' ? Number(flags.speed) : undefined,
  };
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
    await daemon.call('scroll', { direction: 'down', amount: 720, speed }, daemonOpts);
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
    await startMcpServer({ defaultSession: session, daemonOptions: daemonOpts });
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
    const result = await runAgentTask({
      goal,
      session,
      maxSteps: typeof flags['max-steps'] === 'string' ? Number(flags['max-steps']) : undefined,
      vision: Boolean(flags.vision),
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
    printOutput(result, asJson, `\nDone (${result.steps} steps): ${result.summary}\nFinal URL: ${result.finalUrl}`);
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
      if (!query) throw new Error('Usage: cursor-browser search <query> [--engine google|duckduckgo|bing|youtube|current]');
      const res = await daemon.call<{ query: string; url: string; title: string }>(
        'search',
        {
          query,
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
        { direction: dir, amount, speed },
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
    case 'wait': {
      const ms = Number(positionals[0] ?? 500);
      const res = await daemon.call('wait', { ms }, daemonOpts);
      printOutput(res, asJson, `Waited ${ms}ms`);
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
