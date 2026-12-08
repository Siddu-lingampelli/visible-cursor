import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { DaemonClient, type EnsureDaemonOptions } from '../daemon/client.js';
import type { SnapshotResult, TabInfo } from '../types.js';

export interface McpServerConfig {
  defaultSession?: string;
  daemonOptions?: EnsureDaemonOptions;
}

function textResult(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}

/**
 * Starts a Model Context Protocol (MCP) stdio server exposing Chrome/Chromium
 * visible-cursor human browser automation tools.
 */
export async function startMcpServer(config: McpServerConfig = {}): Promise<void> {
  const defaultSession = config.defaultSession ?? 'default';
  const clients = new Map<string, DaemonClient>();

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

  const sessionField = z.string().optional().describe('Optional isolated browser session name');
  const speedField = z
    .number()
    .min(0.25)
    .max(4)
    .optional()
    .describe('Cursor & typing speed multiplier (1.0 = natural human speed)');

  server.registerTool(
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

  server.registerTool(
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
    async ({ includeContext, session }) => {
      const snap = await getClient(session).call<SnapshotResult>(
        'snapshot',
        { includeContext: Boolean(includeContext) },
        config.daemonOptions
      );
      return textResult(snap.text);
    }
  );

  server.registerTool(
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

  server.registerTool(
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

  server.registerTool(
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

  server.registerTool(
    'browser_search',
    {
      title: 'Human Web or Page Search',
      description:
        'Locates the search bar (or opens Google/DuckDuckGo/Bing/YouTube), glides the cursor there, clicks, types the query character-by-character, and submits.',
      inputSchema: {
        query: z.string().describe('Search query text'),
        engine: z.enum(['current', 'google', 'duckduckgo', 'bing', 'youtube']).optional(),
        submit: z.boolean().optional(),
        speed: speedField,
        session: sessionField,
      },
    },
    async ({ query, engine, submit, speed, session }) => {
      const res = await getClient(session).call<{ query: string; url: string; title: string }>(
        'search',
        { query, engine: engine ?? 'current', submit: submit !== false, speed },
        config.daemonOptions
      );
      return textResult(`Searched ${JSON.stringify(res.query)} -> ${res.url} (${res.title})`);
    }
  );

  server.registerTool(
    'browser_scroll',
    {
      title: 'Human Smooth Scroll',
      description: 'Scrolls the Chrome page smoothly using incremental mouse-wheel bursts.',
      inputSchema: {
        direction: z.enum(['up', 'down', 'left', 'right']),
        amount: z.number().optional().describe('Pixels to scroll (default 520)'),
        speed: speedField,
        session: sessionField,
      },
    },
    async ({ direction, amount, speed, session }) => {
      const res = await getClient(session).call<{ direction: string; amount: number }>(
        'scroll',
        { direction, amount: amount ?? 520, speed },
        config.daemonOptions
      );
      return textResult(`Scrolled ${res.direction} by ${res.amount}px`);
    }
  );

  server.registerTool(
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

  server.registerTool(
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

  server.registerTool(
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

  server.registerTool(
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
    async ({ annotate, fullPage, filePath, session }) => {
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

  server.registerTool(
    'browser_wait',
    {
      title: 'Wait',
      description: 'Waits briefly for page content or animations to settle.',
      inputSchema: {
        ms: z.number().min(50).max(30_000).default(800),
        session: sessionField,
      },
    },
    async ({ ms, session }) => {
      await getClient(session).call('wait', { ms }, config.daemonOptions);
      return textResult(`Waited ${ms}ms`);
    }
  );

  server.registerTool(
    'browser_close',
    {
      title: 'Close Browser Session',
      description: 'Closes the Chrome window and stops the background daemon for this session.',
      inputSchema: { session: sessionField },
    },
    async ({ session }) => {
      const closed = await getClient(session).closeIfRunning();
      return textResult(closed ? 'Browser session closed.' : 'No active browser session found.');
    }
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
}
