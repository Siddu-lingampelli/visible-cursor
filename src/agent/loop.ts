import fs from 'node:fs';
import path from 'node:path';
import { DaemonClient, type EnsureDaemonOptions } from '../daemon/client.js';
import type { SnapshotResult } from '../types.js';

export type LlmProvider = 'openai' | 'anthropic' | 'gemini' | 'openrouter' | 'ollama';

export interface AgentRunOptions {
  goal: string;
  session?: string;
  maxSteps?: number;
  vision?: boolean;
  provider?: LlmProvider;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  speed?: number;
  daemonOptions?: EnsureDaemonOptions;
  onStep?: (info: { step: number; tool: string; args: Record<string, unknown>; result: string }) => void;
}

export interface AgentToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface AgentTurnDecision {
  text?: string;
  toolCalls: AgentToolCall[];
}

export interface AgentTransport {
  callAction<T = Record<string, unknown>>(action: string, args?: Record<string, unknown>): Promise<T>;
}

interface ProviderConfig {
  provider: LlmProvider;
  apiKey: string;
  baseUrl: string;
  model: string;
}

/** Loads non-empty `.env` key-values into `process.env` so project `.env` can override stale OS env vars. */
export function loadDotEnv(cwd = process.cwd()): void {
  const envPath = path.join(cwd, '.env');
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (val !== '') {
      process.env[key] = val;
    }
  }
}

/** Resolves LLM provider settings from explicit options or environment variables. */
export function resolveProviderConfig(options: Partial<AgentRunOptions> = {}): ProviderConfig {
  loadDotEnv();
  const explicitModel = options.model ?? process.env.CURSOR_BROWSER_MODEL;

  if (options.provider === 'anthropic' || (!options.provider && !process.env.OPENAI_API_KEY && process.env.ANTHROPIC_API_KEY)) {
    const apiKey = options.apiKey ?? process.env.ANTHROPIC_API_KEY ?? '';
    if (!apiKey) throw new Error('ANTHROPIC_API_KEY is required for Anthropic provider.');
    return {
      provider: 'anthropic',
      apiKey,
      baseUrl: (options.baseUrl ?? process.env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com').replace(/\/+$/, ''),
      model: explicitModel ?? 'claude-sonnet-4-20250514',
    };
  }

  if (options.provider === 'gemini' || (!options.provider && !process.env.OPENAI_API_KEY && !process.env.OPENROUTER_API_KEY && process.env.GEMINI_API_KEY)) {
    const apiKey = options.apiKey ?? process.env.GEMINI_API_KEY ?? '';
    if (!apiKey) throw new Error('GEMINI_API_KEY is required for Gemini provider.');
    return {
      provider: 'gemini',
      apiKey,
      baseUrl: (options.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta/openai').replace(/\/+$/, ''),
      model: explicitModel ?? 'gemini-3.5-flash-lite',
    };
  }

  if (options.provider === 'openrouter' || (!options.provider && !process.env.OPENAI_API_KEY && process.env.OPENROUTER_API_KEY)) {
    const apiKey = options.apiKey ?? process.env.OPENROUTER_API_KEY ?? '';
    if (!apiKey) throw new Error('OPENROUTER_API_KEY is required for OpenRouter provider.');
    return {
      provider: 'openrouter',
      apiKey,
      baseUrl: (options.baseUrl ?? 'https://openrouter.ai/api/v1').replace(/\/+$/, ''),
      model: explicitModel ?? 'openai/gpt-4o-mini',
    };
  }

  if (options.provider === 'ollama' || (!options.provider && !process.env.OPENAI_API_KEY && process.env.OLLAMA_HOST)) {
    let host = (options.baseUrl ?? process.env.OLLAMA_HOST ?? 'http://127.0.0.1:11434').trim();
    if (!/^https?:\/\//i.test(host)) {
      host = `http://${host}`;
    }
    host = host.replace('://0.0.0.0', '://127.0.0.1').replace(/\/+$/, '');
    return {
      provider: 'ollama',
      apiKey: options.apiKey ?? 'ollama',
      baseUrl: `${host}/v1`,
      model: explicitModel ?? 'qwen2.5:14b',
    };
  }

  const openaiKey = options.apiKey ?? process.env.OPENAI_API_KEY ?? '';
  const baseUrl = (options.baseUrl ?? process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1').replace(/\/+$/, '');
  if (!openaiKey && !options.baseUrl && !process.env.OPENAI_BASE_URL) {
    throw new Error(
      'No LLM API key found for autonomous mode. Set OPENAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY, OPENROUTER_API_KEY, or OLLAMA_HOST (or use CLI/MCP commands directly without an API key).'
    );
  }

  return {
    provider: 'openai',
    apiKey: openaiKey || 'local',
    baseUrl,
    model: explicitModel ?? 'gpt-4o-mini',
  };
}

const TOOL_DEFINITIONS = [
  {
    name: 'browser_open',
    description: 'Navigate Chrome to a URL.',
    parameters: {
      type: 'object',
      properties: { url: { type: 'string' } },
      required: ['url'],
    },
  },
  {
    name: 'browser_click',
    description: 'Visibly glide the glowing cursor and click an element (@eN ref, visible label, or css:selector).',
    parameters: {
      type: 'object',
      properties: { target: { type: 'string' } },
      required: ['target'],
    },
  },
  {
    name: 'browser_type',
    description: 'Visibly move the cursor to an input, click it, and type text human-style.',
    parameters: {
      type: 'object',
      properties: {
        target: { type: 'string' },
        text: { type: 'string' },
        clear: { type: 'boolean' },
        submit: { type: 'boolean' },
      },
      required: ['target', 'text'],
    },
  },
  {
    name: 'browser_search',
    description:
      'Opens an optional site URL (or engine) if given, locates the search bar on the page, visibly glides the cursor to it, clicks, types the query text, and submits.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Plain text search query (never a URL)' },
        url: {
          type: 'string',
          description: 'Optional base site URL to open before searching (e.g. "https://www.amazon.in")',
        },
        engine: { type: 'string', enum: ['current', 'google', 'duckduckgo', 'bing', 'youtube'] },
      },
      required: ['query'],
    },
  },
  {
    name: 'browser_scroll',
    description:
      'Smoothly scroll the page or an inner scrollable list/panel (automatically detects scrollable feeds on Google Maps / SPAs, or pass optional target selector).',
    parameters: {
      type: 'object',
      properties: {
        direction: { type: 'string', enum: ['up', 'down'] },
        amount: { type: 'number' },
        target: { type: 'string', description: 'Optional container selector or @eN ref to scroll inside' },
      },
      required: ['direction'],
    },
  },
  {
    name: 'browser_press',
    description: 'Press a keyboard key such as Enter, Tab, or Escape.',
    parameters: {
      type: 'object',
      properties: { key: { type: 'string' } },
      required: ['key'],
    },
  },
  {
    name: 'browser_drag',
    description: 'Visibly drag from source element to destination element.',
    parameters: {
      type: 'object',
      properties: {
        source: { type: 'string' },
        target: { type: 'string' },
      },
      required: ['source', 'target'],
    },
  },
  {
    name: 'browser_select',
    description: 'Visibly select dropdown option(s) on a <select> or custom combobox.',
    parameters: {
      type: 'object',
      properties: {
        target: { type: 'string' },
        values: { type: 'array', items: { type: 'string' } },
      },
      required: ['target', 'values'],
    },
  },
  {
    name: 'browser_check',
    description: 'Visibly check or uncheck a checkbox, switch, or radio control.',
    parameters: {
      type: 'object',
      properties: {
        target: { type: 'string' },
        checked: { type: 'boolean' },
      },
      required: ['target', 'checked'],
    },
  },
  {
    name: 'browser_upload',
    description: 'Upload local file(s) onto a file input or upload button.',
    parameters: {
      type: 'object',
      properties: {
        target: { type: 'string' },
        files: { type: 'array', items: { type: 'string' } },
      },
      required: ['target', 'files'],
    },
  },
  {
    name: 'browser_get',
    description: 'Extract text, HTML, input value, or attribute from an element or page.',
    parameters: {
      type: 'object',
      properties: {
        what: { type: 'string', enum: ['text', 'html', 'value', 'attr', 'url', 'title'] },
        target: { type: 'string' },
        attr: { type: 'string' },
      },
      required: ['what'],
    },
  },
  {
    name: 'browser_find',
    description:
      'Find element(s) by semantic locator (role, text, label, placeholder, testid, css) with optional nth index and parent container selector, then act visibly.',
    parameters: {
      type: 'object',
      properties: {
        by: { type: 'string', enum: ['role', 'text', 'label', 'placeholder', 'testid', 'css'] },
        value: { type: 'string' },
        action: { type: 'string', enum: ['click', 'hover', 'type', 'check', 'uncheck', 'text'] },
        nth: { type: 'number' },
        within: { type: 'string' },
        text: { type: 'string' },
      },
      required: ['by', 'value'],
    },
  },
  {
    name: 'browser_read',
    description: 'Extract clean reader-mode article/main text from the active page.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'browser_download',
    description: 'Visibly click a download link/button and wait for the saved file.',
    parameters: {
      type: 'object',
      properties: {
        target: { type: 'string' },
        savePath: { type: 'string' },
      },
      required: ['target'],
    },
  },
  {
    name: 'browser_diff',
    description: 'Check what changed on the page since the previous snapshot.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'browser_tab',
    description: 'List, open, switch, or close Chrome tabs.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'new', 'switch', 'close'] },
        targetOrUrl: { type: 'string' },
      },
      required: ['action'],
    },
  },
  {
    name: 'browser_back',
    description: 'Go back one page in history.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'browser_wait',
    description: 'Wait for milliseconds, an element to appear, visible text, URL match, or network idle.',
    parameters: {
      type: 'object',
      properties: {
        ms: { type: 'number' },
        target: { type: 'string' },
        text: { type: 'string' },
        urlGlob: { type: 'string' },
        idle: { type: 'boolean' },
      },
    },
  },
  {
    name: 'finish_task',
    description: 'Call once the user goal is completed with a concise verified summary.',
    parameters: {
      type: 'object',
      properties: { summary: { type: 'string' } },
      required: ['summary'],
    },
  },
];

const SYSTEM_PROMPT = `You are controlling a visible Chrome/Chromium browser with a glowing human-like cursor.
Every click, type, search, and scroll moves the visible cursor and interacts like a real person on screen.

Rules:
- NEVER invent, guess, or navigate directly to made-up sub-URLs (such as "https://amazon.in/mech"). Always interact with the real page using the visible cursor!
- To open a site and search inside its search bar (like Amazon, Google Maps, YouTube, Wikipedia), call browser_search with both "url" (e.g. "https://www.google.com/maps" or "https://www.amazon.in") and plain keywords in "query". Do NOT pass a URL into "query".
- Snapshot elements (@e1, @e2, ...) show clickable/input controls only. Whenever you open an item/place/article and need non-clickable details (such as phone numbers, ratings, addresses, hours, or prices), call browser_read right away — do NOT click unrelated UI buttons like "Collapse side panel".
- For list+detail apps (like Google Maps), browser_scroll automatically scrolls the active results feed so you can inspect more items (or pass target: "css:[role='feed']").
- When asked to collect N items (e.g. top 10 clinics with contact info), open each item (or scroll the list), call browser_read to gather its details, keep track of what you collected, and only call finish_task once you have gathered all requested items or reached the end of results.`;

async function fetchLlmWithRetry(
  url: string,
  init: RequestInit,
  maxAttempts = 3
): Promise<Response> {
  let lastRes: Response | null = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(45_000),
    });
    if (res.ok || (res.status !== 429 && res.status !== 502 && res.status !== 503 && res.status !== 504)) {
      return res;
    }
    lastRes = res;
    if (attempt < maxAttempts) {
      await new Promise((r) => setTimeout(r, 900 * attempt + Math.round(Math.random() * 400)));
    }
  }
  return lastRes!;
}

async function callOpenAiCompatible(
  cfg: ProviderConfig,
  messages: Array<Record<string, unknown>>
): Promise<AgentTurnDecision> {
  const res = await fetchLlmWithRetry(`${cfg.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.apiKey}`,
    },
    body: JSON.stringify({
      model: cfg.model,
      messages,
      tools: TOOL_DEFINITIONS.map((t) => ({ type: 'function', function: t })),
      tool_choice: 'auto',
    }),
  });

  if (!res.ok) {
    throw new Error(`LLM request failed (${res.status}): ${await res.text()}`);
  }

  const json = (await res.json()) as {
    choices?: Array<{
      message?: {
        content?: string | null;
        tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
      };
    }>;
  };

  const msg = json.choices?.[0]?.message;
  const toolCalls: AgentToolCall[] = (msg?.tool_calls ?? []).map((tc) => {
    let args: Record<string, unknown> = {};
    try {
      args = JSON.parse(tc.function.arguments || '{}') as Record<string, unknown>;
    } catch {
      args = {};
    }
    return { id: tc.id, name: tc.function.name, args };
  });

  return { text: msg?.content ?? undefined, toolCalls };
}

async function callAnthropic(
  cfg: ProviderConfig,
  messages: Array<{ role: 'user' | 'assistant'; content: unknown }>
): Promise<AgentTurnDecision> {
  const res = await fetchLlmWithRetry(`${cfg.baseUrl}/v1/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': cfg.apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: cfg.model,
      max_tokens: 1024,
      system: SYSTEM_PROMPT,
      messages,
      tools: TOOL_DEFINITIONS.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      })),
    }),
  });

  if (!res.ok) {
    throw new Error(`Anthropic request failed (${res.status}): ${await res.text()}`);
  }

  const json = (await res.json()) as {
    content?: Array<
      | { type: 'text'; text: string }
      | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
    >;
  };

  const blocks = json.content ?? [];
  const text = blocks
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
    .trim();

  const toolCalls: AgentToolCall[] = blocks
    .filter((b): b is { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> } => b.type === 'tool_use')
    .map((b) => ({ id: b.id, name: b.name, args: b.input ?? {} }));

  return { text: text || undefined, toolCalls };
}

/** Runs an autonomous LLM loop that drives Chrome visibly step-by-step via the human cursor engine. */
export async function runAgentTask(
  options: AgentRunOptions,
  customTransport?: AgentTransport,
  customDecider?: (messages: unknown[]) => Promise<AgentTurnDecision>
): Promise<{ summary: string; steps: number; finalUrl: string }> {
  const maxSteps = options.maxSteps ?? 35;
  const daemon = customTransport
    ? null
    : new DaemonClient(options.session ?? 'default');

  const transport: AgentTransport = customTransport ?? {
    callAction: (action, args) => daemon!.call(action, args, options.daemonOptions),
  };

  const providerCfg = customDecider ? null : resolveProviderConfig(options);

  const openAiHistory: Array<Record<string, unknown>> = [
    { role: 'system', content: SYSTEM_PROMPT },
  ];
  const anthropicHistory: Array<{ role: 'user' | 'assistant'; content: unknown }> = [];

  let finalUrl = '';
  let stepsExecuted = 0;
  let useVision = Boolean(options.vision);

  for (let step = 1; step <= maxSteps; step++) {
    const snap = await transport.callAction<SnapshotResult>('snapshot', { includeContext: true });
    finalUrl = snap.url;

    let screenshotBase64: string | undefined;
    if (useVision) {
      const shot = await transport.callAction<{ base64: string }>('screenshot', { annotate: true });
      screenshotBase64 = shot.base64;
    }

    const observationText = `Goal: ${options.goal}\nStep ${step}/${maxSteps}\nCurrent browser state:\n${snap.text}`;
    const compactLabel = `[Earlier step ${step} state: ${snap.url} (${snap.title})]`;

    const invokeModelWithVisionFallback = async (): Promise<AgentTurnDecision> => {
      if (customDecider) {
        return await customDecider([observationText]);
      }
      if (providerCfg!.provider === 'anthropic') {
        for (const msg of anthropicHistory) {
          if (msg.role === 'user' && Array.isArray(msg.content)) {
            const first = msg.content[0] as { type?: string; text?: string } | undefined;
            if (first?.type === 'text' && first.text?.startsWith('Goal:')) {
              msg.content = [{ type: 'text', text: first.text.split('\n')[1] + ' (snapshot compacted)' }];
            }
          }
        }
        const content: Array<Record<string, unknown>> = [{ type: 'text', text: observationText }];
        if (screenshotBase64) {
          content.push({
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: screenshotBase64 },
          });
        }
        anthropicHistory.push({ role: 'user', content });
        try {
          const dec = await callAnthropic(providerCfg!, anthropicHistory);
          const assistantBlocks: Array<Record<string, unknown>> = [];
          if (dec.text) assistantBlocks.push({ type: 'text', text: dec.text });
          for (const tc of dec.toolCalls) {
            assistantBlocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.args });
          }
          anthropicHistory.push({ role: 'assistant', content: assistantBlocks });
          return dec;
        } catch (err) {
          if (useVision && /image|vision|multimodal/i.test(String(err))) {
            useVision = false;
            anthropicHistory.pop();
            anthropicHistory.push({ role: 'user', content: [{ type: 'text', text: observationText }] });
            const dec = await callAnthropic(providerCfg!, anthropicHistory);
            const assistantBlocks: Array<Record<string, unknown>> = [];
            if (dec.text) assistantBlocks.push({ type: 'text', text: dec.text });
            for (const tc of dec.toolCalls) {
              assistantBlocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.args });
            }
            anthropicHistory.push({ role: 'assistant', content: assistantBlocks });
            return dec;
          }
          throw err;
        }
      }

      for (const msg of openAiHistory) {
        if (msg.role === 'user' && msg._compactLabel) {
          msg.content = msg._compactLabel;
          delete msg._compactLabel;
        }
      }
      const userContent: unknown = screenshotBase64
        ? [
            { type: 'text', text: observationText },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${screenshotBase64}` } },
          ]
        : observationText;
      openAiHistory.push({ role: 'user', content: userContent, _compactLabel: compactLabel });
      let dec: AgentTurnDecision;
      try {
        dec = await callOpenAiCompatible(
          providerCfg!,
          openAiHistory.map(({ _compactLabel: _c, ...rest }) => rest)
        );
      } catch (err) {
        if (useVision && /image|vision|multimodal/i.test(String(err))) {
          useVision = false;
          openAiHistory[openAiHistory.length - 1] = {
            role: 'user',
            content: observationText,
            _compactLabel: compactLabel,
          };
          dec = await callOpenAiCompatible(
            providerCfg!,
            openAiHistory.map(({ _compactLabel: _c, ...rest }) => rest)
          );
        } else {
          throw err;
        }
      }
      openAiHistory.push({
        role: 'assistant',
        content: dec.text ?? null,
        ...(dec.toolCalls.length > 0
          ? {
              tool_calls: dec.toolCalls.map((tc) => ({
                id: tc.id,
                type: 'function',
                function: { name: tc.name, arguments: JSON.stringify(tc.args) },
              })),
            }
          : {}),
      });
      return dec;
    };

    const decision = await invokeModelWithVisionFallback();

    if (decision.toolCalls.length === 0) {
      return {
        summary: decision.text ?? 'Completed without additional actions.',
        steps: stepsExecuted,
        finalUrl,
      };
    }

    const anthropicResults: Array<Record<string, unknown>> = [];

    for (const tc of decision.toolCalls) {
      if (tc.name === 'finish_task') {
        const summary = String(tc.args.summary ?? 'Task completed.');
        return { summary, steps: stepsExecuted, finalUrl };
      }

      stepsExecuted++;
      const speedArg = options.speed ? { speed: options.speed } : {};
      let resultText = '';

      try {
        switch (tc.name) {
          case 'browser_open': {
            const res = await transport.callAction<{ url: string; title: string }>('open', {
              url: tc.args.url,
            });
            finalUrl = res.url;
            resultText = `Opened ${res.url} (${res.title})`;
            break;
          }
          case 'browser_click': {
            const res = await transport.callAction<{ clicked: string; url: string }>('click', {
              target: tc.args.target,
              ...speedArg,
            });
            finalUrl = res.url;
            resultText = `Clicked ${res.clicked} -> ${res.url}`;
            break;
          }
          case 'browser_type': {
            const res = await transport.callAction<{ target: string; url: string }>('type', {
              target: tc.args.target,
              text: tc.args.text,
              clear: Boolean(tc.args.clear),
              submit: Boolean(tc.args.submit),
              ...speedArg,
            });
            finalUrl = res.url;
            resultText = `Typed into ${res.target} -> ${res.url}`;
            break;
          }
          case 'browser_search': {
            const res = await transport.callAction<{ query: string; url: string; title: string }>(
              'search',
              {
                query: tc.args.query,
                engine: tc.args.engine ?? 'current',
                ...(tc.args.url ? { url: tc.args.url } : {}),
                ...speedArg,
              }
            );
            finalUrl = res.url;
            resultText = `Searched "${res.query}" -> ${res.url} (${res.title})`;
            break;
          }
          case 'browser_scroll': {
            const res = await transport.callAction<{ direction: string; amount: number }>('scroll', {
              direction: tc.args.direction ?? 'down',
              amount: tc.args.amount ?? 520,
              ...(tc.args.target ? { target: tc.args.target } : {}),
              ...speedArg,
            });
            resultText = `Scrolled ${res.direction} by ${res.amount}px`;
            break;
          }
          case 'browser_press': {
            await transport.callAction('press', { key: tc.args.key, ...speedArg });
            resultText = `Pressed ${String(tc.args.key)}`;
            break;
          }
          case 'browser_drag': {
            const res = await transport.callAction<{ from: { x: number; y: number }; to: { x: number; y: number } }>(
              'drag',
              { source: tc.args.source, target: tc.args.target, ...speedArg }
            );
            resultText = `Dragged (${res.from.x},${res.from.y}) -> (${res.to.x},${res.to.y})`;
            break;
          }
          case 'browser_select': {
            const values = Array.isArray(tc.args.values) ? tc.args.values : [String(tc.args.value ?? '')];
            const res = await transport.callAction<{ selected: string[]; target: string }>('select', {
              target: tc.args.target,
              values,
              ...speedArg,
            });
            resultText = `Selected [${res.selected.join(', ')}] on ${res.target}`;
            break;
          }
          case 'browser_check': {
            const desired = tc.args.checked !== false;
            const res = await transport.callAction<{ checked: boolean; target: string }>(
              desired ? 'check' : 'uncheck',
              { target: tc.args.target, ...speedArg }
            );
            resultText = `${res.target} checked=${String(res.checked)}`;
            break;
          }
          case 'browser_upload': {
            const files = Array.isArray(tc.args.files) ? tc.args.files : [String(tc.args.file ?? '')];
            const res = await transport.callAction<{ files: string[]; target: string }>('upload', {
              target: tc.args.target,
              files,
              ...speedArg,
            });
            resultText = `Uploaded ${res.files.length} file(s) to ${res.target}`;
            break;
          }
          case 'browser_get': {
            const res = await transport.callAction<{ value: string }>('get', {
              what: tc.args.what ?? 'text',
              target: tc.args.target,
              attr: tc.args.attr,
            });
            resultText = String(res.value ?? '').slice(0, 4000);
            break;
          }
          case 'browser_find': {
            const res = await transport.callAction('find', {
              by: tc.args.by ?? 'text',
              value: tc.args.value,
              findAction: tc.args.action ?? 'click',
              nth: tc.args.nth,
              within: tc.args.within,
              text: tc.args.text,
              ...speedArg,
            });
            resultText = JSON.stringify(res);
            break;
          }
          case 'browser_read': {
            const res = await transport.callAction<{ title: string; wordCount: number; text: string }>(
              'read',
              {}
            );
            resultText = `${res.title} (${res.wordCount} words)\n${res.text.slice(0, 4000)}`;
            break;
          }
          case 'browser_download': {
            const res = await transport.callAction('download', {
              target: tc.args.target,
              savePath: tc.args.savePath,
              ...speedArg,
            });
            resultText = JSON.stringify(res);
            break;
          }
          case 'browser_diff': {
            const res = await transport.callAction<{ summary: string; diffText: string }>(
              'diffSnapshot',
              {}
            );
            resultText = `${res.summary}\n${res.diffText.slice(0, 2000)}`;
            break;
          }
          case 'browser_tab': {
            const act = String(tc.args.action ?? 'list');
            const mapAction =
              act === 'new' ? 'tabNew' : act === 'switch' ? 'tabSwitch' : act === 'close' ? 'tabClose' : 'tabs';
            const tabArgs =
              act === 'new'
                ? { url: tc.args.targetOrUrl ?? 'about:blank' }
                : act === 'switch' || act === 'close'
                  ? { target: tc.args.targetOrUrl }
                  : {};
            const res = await transport.callAction<{ tabs: Array<{ index: number; url: string; active: boolean }> }>(
              mapAction,
              tabArgs
            );
            resultText = res.tabs
              .map((t) => `${t.active ? '*' : ' '} [${t.index}] ${t.url}`)
              .join('\n');
            break;
          }
          case 'browser_back': {
            const res = await transport.callAction<{ url: string }>('back', {});
            finalUrl = res.url;
            resultText = `Navigated back to ${res.url}`;
            break;
          }
          case 'browser_wait': {
            const res = await transport.callAction<{ waited: string }>('wait', {
              ms: tc.args.ms,
              target: tc.args.target,
              text: tc.args.text,
              urlGlob: tc.args.urlGlob,
              idle: tc.args.idle,
            });
            resultText = `Waited: ${res.waited}`;
            break;
          }
          default:
            resultText = `Unsupported tool: ${tc.name}`;
        }
      } catch (err) {
        resultText = `Error: ${err instanceof Error ? err.message : String(err)}`;
      }

      options.onStep?.({ step, tool: tc.name, args: tc.args, result: resultText });

      if (providerCfg?.provider === 'anthropic') {
        anthropicResults.push({
          type: 'tool_result',
          tool_use_id: tc.id,
          content: resultText,
        });
      } else if (!customDecider) {
        openAiHistory.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: resultText,
        });
      }
    }

    if (providerCfg?.provider === 'anthropic' && anthropicResults.length > 0) {
      anthropicHistory.push({ role: 'user', content: anthropicResults });
    }
  }

  return {
    summary: `Reached max steps (${maxSteps}) at ${finalUrl}`,
    steps: stepsExecuted,
    finalUrl,
  };
}
