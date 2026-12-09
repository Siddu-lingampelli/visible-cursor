import fs from 'node:fs';
import path from 'node:path';
import { HumanBrowserController } from '../browser/controller.js';
import { DaemonClient, type EnsureDaemonOptions } from '../daemon/client.js';
import { dispatchControllerAction } from '../daemon/server.js';
import type {
  RecordedFlow,
  RecordedFlowStep,
  SnapshotElement,
  SnapshotResult,
  VisionMode,
} from '../types.js';
import { saveRecordedFlow } from './replay.js';
import { isCollectionSizeOnlyViolation, parseStructuredOutput, validateJsonSchema, verifyGroundedOutput } from './schema.js';

export type LlmProvider = 'openai' | 'anthropic' | 'gemini' | 'openrouter' | 'ollama';

export interface AgentRunOptions {
  goal: string;
  session?: string;
  maxSteps?: number;
  vision?: boolean | VisionMode;
  visionMode?: VisionMode;
  schema?: Record<string, unknown>;
  /**
   * When the schema cannot be satisfied from genuinely observed page content, relax ONLY
   * collection-size constraints (minItems/minLength/minimum) instead of forcing the model
   * to fabricate entries. Defaults to false (strict) — enable for limited-view sites
   * (e.g. signed-out Google Maps). Retries still validate against strict shape (types,
   * required properties, enum) but collection-size minimums are dropped on the final
   * accepted output, and the result is flagged via AgentRunResult.partial.
   */
  allowPartialSchema?: boolean;
  /**
   * Runtime grounding verifier: reject finish attempts whose URLs/entities were never
   * visited/observed during the run. Defaults to true whenever `schema` is provided.
   * Set false (or pass --no-verify-grounding) to disable.
   */
  verifyGrounding?: boolean;
  /**
   * Maximum unique observed texts to retain for grounding verification (default: 400).
   * Increase for long-running sessions on content-heavy sites.
   */
  maxObservedTexts?: number;
  saveFlowPath?: string;
  controller?: HumanBrowserController;
  provider?: LlmProvider;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  speed?: number;
  daemonOptions?: EnsureDaemonOptions;
  onStep?: (info: { step: number; tool: string; args: Record<string, unknown>; result: string }) => void;
}

export type AgentModelConfig = Pick<AgentRunOptions, 'provider' | 'model' | 'baseUrl' | 'apiKey'>;

export interface AgentRunResult {
  summary: string;
  data?: unknown;
  steps: number;
  finalUrl: string;
  flowPath?: string;
  /** True when schema collection-size minimums were relaxed to accept a partial result (allowPartialSchema). */
  partial?: boolean;
  /** Schema validation errors remaining on an accepted partial result (empty when fully valid). */
  validationErrors?: string[];
  /** Grounding issues on an accepted result whose data was still unverified after grounding retries (never silently hidden). */
  groundingWarnings?: string[];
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
    name: 'browser_wait_for_human',
    description:
      'Pause automation for human login, 2FA/MFA, CAPTCHA, or manual verification, displaying a visible "Your turn — Done — Resume Agent" banner in Chrome until completed.',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Instruction displayed to the human in Chrome.' },
        wait_for_text: { type: 'string', description: 'Optional page text that signals completion.' },
        wait_for_selector: { type: 'string', description: 'Optional CSS selector that signals completion.' },
        resume_on_url_change: { type: 'boolean', description: 'Auto-resume once the URL changes and finishes loading (default true).' },
        timeout_ms: { type: 'number' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'finish_task',
    description:
      'Call once the user goal is completed with a concise verified summary (and data_json if an output schema is requested).',
    parameters: {
      type: 'object',
      properties: {
        summary: { type: 'string' },
        data_json: {
          type: 'string',
          description: 'Optional JSON-encoded structured output matching the requested output schema.',
        },
      },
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
- When asked to collect N items (e.g. top 10 clinics with contact info), open each item (or scroll the list), call browser_read to gather its details, keep track of what you collected, and only call finish_task once you have gathered all requested items or reached the end of results.
- GROUNDING (overrides any schema-size pressure): NEVER fabricate, guess, or pad entries to satisfy a schema's minItems / minLength / minimum. If the live page cannot supply enough genuinely observed items — e.g. a signed-out "limited view" that caps scrolling/results — return ONLY the items you actually observed via browser_read/snapshot, keep every field exactly as seen, preserve the schema's shape (types, required properties, enums), and clearly state in the finish summary that the site limited the results and fewer items were available. Inventing data to pass minItems is a failure, not a completion.`;

/** Extra grounding line appended only when partial-schema relaxation is enabled. */
const PARTIAL_SCHEMA_PROMPT_LINE =
  ' A schema validation retry may relax collection-size minimums (minItems/minLength/minimum) to accept an honest partial result — still return only genuinely observed items, never padded ones.';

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
  messages: Array<{ role: 'user' | 'assistant'; content: unknown }>,
  systemPrompt: string = SYSTEM_PROMPT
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
      system: systemPrompt,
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

/** Resolves effective VisionMode from explicit `visionMode` or legacy `vision` boolean/string. */
export function resolveVisionMode(options: Pick<AgentRunOptions, 'vision' | 'visionMode'>): VisionMode {
  if (options.visionMode === 'on' || options.visionMode === 'off' || options.visionMode === 'auto') {
    return options.visionMode;
  }
  if (options.vision === 'on' || options.vision === 'off' || options.vision === 'auto') {
    return options.vision;
  }
  if (options.vision === true) return 'on';
  if (options.vision === false) return 'off';
  return 'auto';
}

function findElementHint(
  elements: SnapshotElement[],
  targetExpr: unknown
): RecordedFlowStep['targetHint'] | undefined {
  if (typeof targetExpr !== 'string' || !targetExpr.startsWith('@e')) return undefined;
  const hit = elements.find((el) => el.ref === targetExpr);
  if (!hit) return undefined;
  return { ref: hit.ref, role: hit.role, name: hit.name };
}

const MUTATING_RECORDABLE_TOOLS = new Set([
  'browser_open',
  'browser_click',
  'browser_type',
  'browser_search',
  'browser_scroll',
  'browser_press',
  'browser_drag',
  'browser_select',
  'browser_check',
  'browser_find',
  'browser_wait',
  'browser_wait_for_human',
  'browser_back',
  'browser_tab',
]);

/** Runs an autonomous LLM loop that drives Chrome visibly step-by-step via the human cursor engine. */
export async function runAgentTask(
  options: AgentRunOptions,
  customTransport?: AgentTransport,
  customDecider?: (
    messages: unknown[],
    meta?: { visionAttached: boolean; screenshotBase64?: string }
  ) => Promise<AgentTurnDecision>
): Promise<AgentRunResult> {
  const maxSteps = options.maxSteps ?? 35;
  const daemon =
    customTransport || options.controller
      ? null
      : new DaemonClient(options.session ?? 'default');

  const transport: AgentTransport =
    customTransport ??
    (options.controller
      ? {
          callAction: <T = Record<string, unknown>>(action: string, args?: Record<string, unknown>) =>
            dispatchControllerAction(options.controller!, action, args) as Promise<T>,
        }
      : {
          callAction: (action, args) => daemon!.call(action, args, options.daemonOptions),
        });

  const providerCfg = customDecider ? null : resolveProviderConfig(options);

  const schemaPromptSuffix = options.schema
    ? `\n\nSTRUCTURED OUTPUT REQUIREMENT:\nBefore finishing, you MUST validate and return JSON matching this JSON Schema in finish_task.data_json (as a valid JSON string) or as raw JSON in summary:\n${JSON.stringify(options.schema, null, 2)}\nANTI-HALLUCINATION: Include ONLY entries you genuinely observed on the page (browser_read/snapshot). NEVER invent, guess, or pad items to reach minItems/minLength/minimum. If the site limits results (e.g. signed-out limited view), return fewer items with the schema's shape intact and say so in the summary — partial-but-honest beats fabricated-but-valid.`
    : '';

  // The "retry may relax collection-size minimums" line is only truthful (and only included)
  // when --allow-partial-schema is on; the default strict mode must not promise relaxation.
  const effectiveSystemPrompt = `${SYSTEM_PROMPT}${options.allowPartialSchema ? PARTIAL_SCHEMA_PROMPT_LINE : ''}`;

  const openAiHistory: Array<Record<string, unknown>> = [
    { role: 'system', content: `${effectiveSystemPrompt}${schemaPromptSuffix}` },
  ];
  const anthropicHistory: Array<{ role: 'user' | 'assistant'; content: unknown }> = [];

  let finalUrl = '';
  let stepsExecuted = 0;
  const visionMode = resolveVisionMode(options);
  let visionDisabled = visionMode === 'off';
  let lastStepFailed = false;
  let startUrlCaptured: string | undefined;
  const recordedSteps: RecordedFlowStep[] = [];
  // Schema-pressure guardrails: count retries that fail ONLY on collection-size minimums.
  // When allowPartialSchema is on, the second such retry accepts the honest partial result
  // (shape still enforced) instead of trapping the model into fabricating entries.
  let collectionSizeRetryCount = 0;

  // Runtime grounding evidence: every URL actually landed on + every text actually observed.
  // Structured outputs are verified against this so fabricated URLs/items cannot slip through.
  const observedUrls = new Set<string>();
  // Deduped + capped: grounding only needs membership tests, and snapshots repeat heavily.
  // Configurable via --max-observed-texts (default 400).
  const MAX_OBSERVED_TEXTS = options.maxObservedTexts ?? 400;
  const observedTextSet = new Set<string>();
  let groundingRetryCount = 0;
  const groundingEnabled = options.verifyGrounding !== false && Boolean(options.schema);
  const noteObservedUrl = (url?: string): void => {
    if (url) observedUrls.add(url);
  };
  const noteObservedTexts = (...texts: Array<string | undefined>): void => {
    for (const t of texts) {
      if (typeof t !== 'string' || !t) continue;
      if (observedTextSet.has(t)) continue;
      if (observedTextSet.size >= MAX_OBSERVED_TEXTS) continue;
      observedTextSet.add(t);
    }
  };
  const getObservedTexts = (): string[] => [...observedTextSet];
  // Rejection notes for custom deciders (who have no history channel): queued and
  // prepended to the next observation so the decider actually sees why it was refused.
  // Use an array to preserve multiple retry contexts (e.g., schema + grounding both fail).
  const pendingDeciderNotes: string[] = [];
  const queueDeciderRetryNote = (note: string): void => {
    if (customDecider) pendingDeciderNotes.push(note);
  };
  /** Runs the grounding verifier over an accepted payload; returns issues to surface, if any. */
  const checkGrounding = (parsed: unknown): string[] => {
    if (!groundingEnabled || parsed === undefined) return [];
    return verifyGroundedOutput(parsed, { visitedUrls: observedUrls, observedTexts: getObservedTexts() }).issues;
  };
  const groundingRetryNote = (issues: string[]): string =>
    `Grounding check failed — these entries were never observed on any visited page or browser_read output: ${issues.join('; ')}. Either navigate to and browser_read them, or remove them from data_json.`;

  const persistFlowIfRequested = (): string | undefined => {
    if (!options.saveFlowPath || recordedSteps.length === 0) return undefined;
    const flow: RecordedFlow = {
      version: 1,
      goal: options.goal,
      createdAt: new Date().toISOString(),
      startUrl: startUrlCaptured,
      steps: recordedSteps,
    };
    return saveRecordedFlow(options.saveFlowPath, flow);
  };

  for (let step = 1; step <= maxSteps; step++) {
    const snap = await transport.callAction<SnapshotResult>('snapshot', { includeContext: true });
    finalUrl = snap.url;
    noteObservedUrl(snap.url);
    noteObservedTexts(snap.title, snap.text, ...(snap.elements ?? []).map((el) => el.name));
    if (step === 1 && snap.url && snap.url !== 'about:blank') {
      startUrlCaptured = snap.url;
    }

    const isSparsePage = snap.elements.length < 4 && snap.url !== '' && snap.url !== 'about:blank';
    const shouldAttachVision =
      !visionDisabled &&
      (visionMode === 'on' || (visionMode === 'auto' && (isSparsePage || lastStepFailed)));

    let screenshotBase64: string | undefined;
    if (shouldAttachVision) {
      const shot = await transport.callAction<{ base64: string }>('screenshot', { annotate: true });
      screenshotBase64 = shot.base64;
    }

    const observationText = `Goal: ${options.goal}\nStep ${step}/${maxSteps}\nCurrent browser state:\n${snap.text}`;
    const compactLabel = `[Earlier step ${step} state: ${snap.url} (${snap.title})]`;

    const invokeModelWithVisionFallback = async (): Promise<AgentTurnDecision> => {
      if (customDecider) {
        // Surface any queued schema/grounding rejection so programmatic deciders are
        // told why their previous finish attempt was refused (they have no history).
        const messages: unknown[] = pendingDeciderNotes.length > 0
          ? [`Previous attempt(s) rejected: ${pendingDeciderNotes.join('; ')}`, observationText]
          : [observationText];
        pendingDeciderNotes.length = 0;
        return await customDecider(messages, {
          visionAttached: Boolean(screenshotBase64),
          screenshotBase64,
        });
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
          const dec = await callAnthropic(providerCfg!, anthropicHistory, effectiveSystemPrompt);
          const assistantBlocks: Array<Record<string, unknown>> = [];
          if (dec.text) assistantBlocks.push({ type: 'text', text: dec.text });
          for (const tc of dec.toolCalls) {
            assistantBlocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.args });
          }
          anthropicHistory.push({ role: 'assistant', content: assistantBlocks });
          return dec;
        } catch (err) {
          if (!visionDisabled && /image|vision|multimodal/i.test(String(err))) {
            visionDisabled = true;
            anthropicHistory.pop();
            anthropicHistory.push({ role: 'user', content: [{ type: 'text', text: observationText }] });
            const dec = await callAnthropic(providerCfg!, anthropicHistory, effectiveSystemPrompt);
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
        if (!visionDisabled && /image|vision|multimodal/i.test(String(err))) {
          visionDisabled = true;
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
      if (options.schema) {
        const parsed = parseStructuredOutput(undefined, decision.text);
        const validation = parsed === undefined
          ? { valid: false, errors: ['Expected JSON output matching the requested schema.'] }
          : validateJsonSchema(parsed, options.schema);
        if (!validation.valid && step < maxSteps) {
          // Schema-pressure guardrail: if the ONLY violations are collection-size minimums
          // and partial results are allowed, accept the honest partial after one retry
          // instead of pressuring the model to fabricate entries it never observed.
          if (options.allowPartialSchema && parsed !== undefined && isCollectionSizeOnlyViolation(validation.errors)) {
            collectionSizeRetryCount++;
            if (collectionSizeRetryCount >= 2) {
              const groundingIssues = checkGrounding(parsed);
              const flowPath = persistFlowIfRequested();
              return {
                summary: decision.text ?? 'Completed without additional actions.',
                data: parsed,
                steps: stepsExecuted,
                finalUrl,
                flowPath,
                partial: true,
                validationErrors: validation.errors,
                ...(groundingIssues.length > 0 ? { groundingWarnings: groundingIssues } : {}),
              };
            }
          }
          lastStepFailed = true;
          const retryNote = `Schema validation failed: ${validation.errors.join('; ')}. Please call finish_task with valid JSON in data_json. NEVER fabricate entries to satisfy minItems/minLength — if the site limited results, return only genuinely observed items and state that in the summary.`;
          if (providerCfg?.provider === 'anthropic') {
            anthropicHistory.push({ role: 'user', content: retryNote });
          } else if (!customDecider) {
            openAiHistory.push({ role: 'user', content: retryNote });
          } else {
            queueDeciderRetryNote(retryNote);
          }
          continue;
        }

        // Schema accepted (valid, or at step === maxSteps): now ground it against visited pages.
        // Ungrounded data gets up to 2 retries with an explicit note; afterwards it is returned
        // with groundingWarnings instead of being silently hidden.
        const groundingIssues = checkGrounding(parsed);
        if (groundingIssues.length > 0 && step < maxSteps && groundingRetryCount < 2) {
          groundingRetryCount++;
          lastStepFailed = true;
          const retryNote = groundingRetryNote(groundingIssues);
          if (providerCfg?.provider === 'anthropic') {
            anthropicHistory.push({ role: 'user', content: retryNote });
          } else if (!customDecider) {
            openAiHistory.push({ role: 'user', content: retryNote });
          } else {
            queueDeciderRetryNote(retryNote);
          }
          continue;
        }

        const flowPath = persistFlowIfRequested();
        return {
          summary: decision.text ?? 'Completed without additional actions.',
          data: parsed,
          steps: stepsExecuted,
          finalUrl,
          flowPath,
          // Only flag `partial` for genuinely relaxed collection-size minimums (shape errors
          // and unparseable JSON are never "partial"); still surface the errors for diagnosis.
          ...(!validation.valid && parsed !== undefined && isCollectionSizeOnlyViolation(validation.errors)
            ? { partial: Boolean(options.allowPartialSchema), validationErrors: validation.errors }
            : !validation.valid
              ? { validationErrors: validation.errors }
              : {}),
          ...(groundingIssues.length > 0 ? { groundingWarnings: groundingIssues } : {}),
        };
      }
      const flowPath = persistFlowIfRequested();
      return {
        summary: decision.text ?? 'Completed without additional actions.',
        steps: stepsExecuted,
        finalUrl,
        flowPath,
      };
    }

    const anthropicResults: Array<Record<string, unknown>> = [];
    let turnHadError = false;

    for (const tc of decision.toolCalls) {
      if (tc.name === 'finish_task') {
        const summary = String(tc.args.summary ?? 'Task completed.');
        if (options.schema) {
          const parsed = parseStructuredOutput(
            tc.args.data !== undefined ? tc.args.data : tc.args.data_json,
            summary
          );
          const validation = parsed === undefined
            ? { valid: false, errors: ['Expected valid JSON in data_json or summary matching the requested schema.'] }
            : validateJsonSchema(parsed, options.schema);

          // Schema-pressure guardrail (finish_task path): when the ONLY violations are
          // collection-size minimums and partial results are allowed, accept after retries
          // are exhausted instead of forcing fabrication. Shape errors still retry/throw.
          if (!validation.valid && options.allowPartialSchema && parsed !== undefined && isCollectionSizeOnlyViolation(validation.errors)) {
            collectionSizeRetryCount++;
            if (collectionSizeRetryCount >= 2 || step >= maxSteps) {
              // Partial-schema acceptance still goes through grounding; on failure at this
              // point (retries exhausted or final step) return with groundingWarnings.
              const partialGroundingIssues = checkGrounding(parsed);
              if (partialGroundingIssues.length > 0 && step < maxSteps && groundingRetryCount < 2) {
                groundingRetryCount++;
                turnHadError = true;
                const gMsg = groundingRetryNote(partialGroundingIssues);
                if (providerCfg?.provider === 'anthropic') {
                  anthropicResults.push({ type: 'tool_result', tool_use_id: tc.id, content: gMsg });
                } else if (!customDecider) {
                  openAiHistory.push({ role: 'tool', tool_call_id: tc.id, content: gMsg });
                } else {
                  queueDeciderRetryNote(gMsg);
                }
                continue;
              }
              const flowPath = persistFlowIfRequested();
              return {
                summary, data: parsed, steps: stepsExecuted, finalUrl, flowPath,
                partial: true, validationErrors: validation.errors,
                ...(partialGroundingIssues.length > 0 ? { groundingWarnings: partialGroundingIssues } : {}),
              };
            }
          }

          if (!validation.valid) {
            const errMsg = `Schema validation failed: ${validation.errors.join('; ')}. Call finish_task again with corrected data_json. NEVER fabricate entries to satisfy minItems — return only observed items and note any site limitation in the summary.`;
            turnHadError = true;
            if (step < maxSteps) {
              if (providerCfg?.provider === 'anthropic') {
                anthropicResults.push({
                  type: 'tool_result',
                  tool_use_id: tc.id,
                  content: errMsg,
                });
              } else if (!customDecider) {
                openAiHistory.push({
                  role: 'tool',
                  tool_call_id: tc.id,
                  content: errMsg,
                });
              } else {
                queueDeciderRetryNote(errMsg);
              }
              continue;
            }
            throw new Error(errMsg);
          }

          // Grounding verifier: reject fabricated URLs/items with a retry note (up to 2);
          // afterwards (or at maxSteps) return the data with groundingWarnings — never hide it.
          const groundingIssues = checkGrounding(parsed);
          if (groundingIssues.length > 0 && step < maxSteps && groundingRetryCount < 2) {
            groundingRetryCount++;
            turnHadError = true;
            const gMsg = groundingRetryNote(groundingIssues);
            if (providerCfg?.provider === 'anthropic') {
              anthropicResults.push({ type: 'tool_result', tool_use_id: tc.id, content: gMsg });
            } else if (!customDecider) {
              openAiHistory.push({ role: 'tool', tool_call_id: tc.id, content: gMsg });
            } else {
              queueDeciderRetryNote(gMsg);
            }
            continue;
          }

          const flowPath = persistFlowIfRequested();
          return {
            summary, data: parsed, steps: stepsExecuted, finalUrl, flowPath,
            ...(groundingIssues.length > 0 ? { groundingWarnings: groundingIssues } : {}),
          };
        }

        const flowPath = persistFlowIfRequested();
        return { summary, steps: stepsExecuted, finalUrl, flowPath };
      }

      stepsExecuted++;
      const speedArg = options.speed ? { speed: options.speed } : {};
      let resultText = '';
      let stepOk = true;

      try {
        switch (tc.name) {
          case 'browser_open': {
            const res = await transport.callAction<{ url: string; title: string }>('open', {
              url: tc.args.url,
            });
            finalUrl = res.url;
            noteObservedUrl(res.url);
            resultText = `Opened ${res.url} (${res.title})`;
            break;
          }
          case 'browser_click': {
            const res = await transport.callAction<{ clicked: string; url: string }>('click', {
              target: tc.args.target,
              ...speedArg,
            });
            finalUrl = res.url;
            noteObservedUrl(res.url);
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
            noteObservedUrl(res.url);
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
            noteObservedUrl(res.url);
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
            noteObservedTexts(String(res.value ?? ''));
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
            noteObservedTexts(JSON.stringify(res));
            resultText = JSON.stringify(res);
            break;
          }
          case 'browser_read': {
            const res = await transport.callAction<{ url?: string; title: string; wordCount: number; text: string }>(
              'read',
              {}
            );
            noteObservedUrl(res.url);
            noteObservedTexts(res.title, res.text);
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
            noteObservedTexts(res.summary, res.diffText);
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
            noteObservedUrl(res.url);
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
          case 'browser_wait_for_human': {
            const res = await transport.callAction<{
              resumedBy: string;
              elapsedMs: number;
              url: string;
            }>('waitForHuman', {
              prompt: tc.args.prompt,
              waitForText: tc.args.wait_for_text,
              waitForSelector: tc.args.wait_for_selector,
              resumeOnUrlChange: tc.args.resume_on_url_change !== false,
              timeoutMs: tc.args.timeout_ms,
            });
            finalUrl = res.url;
            noteObservedUrl(res.url);
            resultText = `Human completed handoff (${res.resumedBy}) after ${Math.round(res.elapsedMs / 1000)}s -> ${res.url}`;
            break;
          }
          default:
            resultText = `Unsupported tool: ${tc.name}`;
            stepOk = false;
        }
      } catch (err) {
        stepOk = false;
        turnHadError = true;
        resultText = `Error: ${err instanceof Error ? err.message : String(err)}`;
      }

      if (stepOk && MUTATING_RECORDABLE_TOOLS.has(tc.name)) {
        const mappedTool =
          tc.name === 'browser_tab' && tc.args.action === 'switch'
            ? 'browser_switch_tab'
            : tc.name;
        const mappedArgs =
          mappedTool === 'browser_switch_tab'
            ? { index: Number(tc.args.targetOrUrl ?? 0) }
            : { ...tc.args };
        if (tc.name !== 'browser_tab' || tc.args.action === 'switch') {
          const hint =
            findElementHint(snap.elements, tc.args.target) ??
            findElementHint(snap.elements, tc.args.source);
          recordedSteps.push({
            tool: mappedTool,
            args: mappedArgs,
            ...(hint ? { targetHint: hint } : {}),
            recordedUrl: snap.url,
          });
        }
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

    lastStepFailed = turnHadError;

    if (providerCfg?.provider === 'anthropic' && anthropicResults.length > 0) {
      anthropicHistory.push({ role: 'user', content: anthropicResults });
    }
  }

  const flowPath = persistFlowIfRequested();
  return {
    summary: `Reached max steps (${maxSteps}) at ${finalUrl}`,
    steps: stepsExecuted,
    finalUrl,
    flowPath,
  };
}
