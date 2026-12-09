import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HumanBrowserController } from '../browser/controller.js';
import type {
  InputMode,
  RecordedFlow,
  RecordedFlowStep,
  SnapshotElement,
  SnapshotResult,
} from '../types.js';
import { runAgentTask, type AgentModelConfig } from './loop.js';

export interface ReplayStepOutcome {
  index: number;
  tool: string;
  ok: boolean;
  healed: boolean;
  ms: number;
  detail: string;
  error?: string;
}

export interface ReplayOptions {
  vars?: Record<string, string>;
  heal?: boolean;
  speed?: number;
  mode?: InputMode;
  headless?: boolean;
  session?: string;
  userDataDir?: string;
  chromePath?: string;
  llm?: Partial<AgentModelConfig>;
  controller?: HumanBrowserController;
  onStep?: (outcome: ReplayStepOutcome) => void;
}

export interface ReplayResult {
  ok: boolean;
  flowPath: string;
  goal: string;
  executedSteps: number;
  healedSteps: number;
  llmCalls: number;
  totalMs: number;
  finalUrl: string;
  title: string;
  steps: ReplayStepOutcome[];
  output?: unknown;
}

const TEMPLATE_RE = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;

/** Replaces `{{var}}` placeholders inside a string using `vars`. */
export function interpolateTemplateString(
  value: string,
  vars: Record<string, string>,
  missing?: Set<string>
): string {
  return value.replace(TEMPLATE_RE, (full, key: string) => {
    if (key in vars) {
      return vars[key];
    }
    missing?.add(key);
    return full;
  });
}

function interpolateUnknown(
  value: unknown,
  vars: Record<string, string>,
  missing: Set<string>
): unknown {
  if (typeof value === 'string') {
    return interpolateTemplateString(value, vars, missing);
  }
  if (Array.isArray(value)) {
    return value.map((item) => interpolateUnknown(item, vars, missing));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = interpolateUnknown(v, vars, missing);
    }
    return out;
  }
  return value;
}

/** Returns a deep-cloned `RecordedFlow` with all `{{var}}` placeholders substituted. */
export function substituteTemplateVars(
  flow: RecordedFlow,
  vars: Record<string, string> = {}
): RecordedFlow {
  const missing = new Set<string>();
  const steps = flow.steps.map((step) => ({
    ...step,
    args: interpolateUnknown(step.args, vars, missing) as Record<string, unknown>,
    ...(step.targetHint
      ? {
          targetHint: interpolateUnknown(step.targetHint, vars, missing) as RecordedFlowStep['targetHint'],
        }
      : {}),
  }));

  if (missing.size > 0) {
    throw new Error(
      `Missing replay template variable(s): ${Array.from(missing).join(', ')}. Pass --vars key=value.`
    );
  }

  return {
    ...flow,
    steps,
  };
}

/** Persists a recorded action flow to disk as formatted JSON. */
export function saveRecordedFlow(filePath: string, flow: RecordedFlow): string {
  const abs = path.resolve(filePath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, JSON.stringify(flow, null, 2), 'utf8');
  return abs;
}

/** Loads and validates a recorded `RecordedFlow` JSON file from disk. */
export function loadRecordedFlow(filePath: string): RecordedFlow {
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs)) {
    throw new Error(`Flow file not found: ${abs}`);
  }
  const parsed = JSON.parse(fs.readFileSync(abs, 'utf8')) as Partial<RecordedFlow>;
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.steps)) {
    throw new Error(`Invalid recorded flow file (${abs}): expected { version: 1, steps: [...] }.`);
  }
  return {
    version: 1,
    goal: String(parsed.goal ?? ''),
    createdAt: String(parsed.createdAt ?? new Date().toISOString()),
    startUrl: parsed.startUrl,
    variables: parsed.variables,
    steps: parsed.steps,
  };
}

/**
 * Matches a recorded `@eN` target against live snapshot elements using its semantic `targetHint`
 * (`role` + `name`) so replays survive shifted ref numbers across sessions.
 */
export function pickReplayTarget(
  snap: SnapshotResult | null,
  targetExpr: string,
  hint?: SnapshotElement | RecordedFlowStep['targetHint']
): string {
  if (!targetExpr.startsWith('@e') || !hint?.name || !snap?.elements?.length) {
    return targetExpr;
  }

  const wantName = hint.name.trim().toLowerCase();
  const wantRole = hint.role?.trim().toLowerCase();

  const exactRoleAndName = snap.elements.find(
    (el) =>
      (!wantRole || el.role.toLowerCase() === wantRole) &&
      el.name.trim().toLowerCase() === wantName
  );
  if (exactRoleAndName) return exactRoleAndName.ref;

  const exactName = snap.elements.find((el) => el.name.trim().toLowerCase() === wantName);
  if (exactName) return exactName.ref;

  const partialRoleAndName = snap.elements.find(
    (el) =>
      (!wantRole || el.role.toLowerCase() === wantRole) &&
      el.name.trim().toLowerCase().includes(wantName)
  );
  if (partialRoleAndName) return partialRoleAndName.ref;

  return targetExpr;
}

async function resolveTargetForStep(
  ctrl: HumanBrowserController,
  targetExpr: string,
  hint?: RecordedFlowStep['targetHint']
): Promise<string> {
  if (!targetExpr.startsWith('@e') || !hint?.name) {
    return targetExpr;
  }
  const snap = await ctrl.snapshot();
  return pickReplayTarget(snap, targetExpr, hint);
}

/** Executes a single recorded flow step deterministically with zero LLM calls. */
export async function executeFlowStep(
  ctrl: HumanBrowserController,
  step: RecordedFlowStep,
  speedOverride?: number
): Promise<string> {
  const args = step.args ?? {};
  const speed = speedOverride;

  switch (step.tool) {
    case 'browser_open': {
      const res = await ctrl.open(String(args.url ?? ''));
      return `Opened ${res.url}`;
    }
    case 'browser_search': {
      const res = await ctrl.search(String(args.query ?? ''), {
        url: typeof args.url === 'string' ? args.url : undefined,
        engine:
          args.engine === 'duckduckgo' || args.engine === 'google' || args.engine === 'bing'
            ? args.engine
            : 'current',
        submit: args.submit !== false,
        speed,
      });
      return `Searched "${res.query}" -> ${res.url}`;
    }
    case 'browser_click': {
      const target = await resolveTargetForStep(ctrl, String(args.target ?? ''), step.targetHint);
      const res = await ctrl.click(target, {
        button: args.button === 'right' || args.button === 'middle' ? args.button : 'left',
        clickCount: args.click_count === 2 ? 2 : 1,
        force: Boolean(args.force),
        speed,
      });
      return `Clicked ${res.clicked} (${res.point.x}, ${res.point.y})`;
    }
    case 'browser_type': {
      const target = await resolveTargetForStep(ctrl, String(args.target ?? ''), step.targetHint);
      const res = await ctrl.type(target, String(args.text ?? ''), {
        clear: Boolean(args.clear),
        submit: Boolean(args.submit),
        speed,
      });
      return `Typed "${res.typed}" into ${res.target}`;
    }
    case 'browser_find': {
      const argsObj = args;
      const by: 'role' | 'text' | 'label' | 'placeholder' | 'testid' | 'css' =
        argsObj.by === 'role' ||
        argsObj.by === 'text' ||
        argsObj.by === 'label' ||
        argsObj.by === 'placeholder' ||
        argsObj.by === 'testid' ||
        argsObj.by === 'css'
          ? argsObj.by
          : 'text';
      const value =
        typeof argsObj.value === 'string'
          ? argsObj.value
          : typeof argsObj.name === 'string'
            ? argsObj.name
            : String(argsObj.query ?? '');
      const findAction =
        argsObj.action === 'hover' ||
        argsObj.action === 'type' ||
        argsObj.action === 'dblclick' ||
        argsObj.action === 'check' ||
        argsObj.action === 'uncheck' ||
        argsObj.action === 'text'
          ? argsObj.action
          : 'click';
      const res = await ctrl.find(
        {
          by,
          value,
          nth: typeof argsObj.nth === 'number' ? argsObj.nth : undefined,
          within:
            typeof argsObj.within === 'string'
              ? argsObj.within
              : typeof argsObj.in === 'string'
                ? argsObj.in
                : undefined,
        },
        findAction,
        {
          text: typeof argsObj.text === 'string' ? argsObj.text : undefined,
          clear: Boolean(argsObj.clear),
          submit: Boolean(argsObj.submit),
          force: Boolean(argsObj.force),
          speed,
        }
      );
      return `Find(${findAction}) -> ${String(res.label ?? res.clicked ?? value)}`;
    }
    case 'browser_select': {
      const target = await resolveTargetForStep(ctrl, String(args.target ?? ''), step.targetHint);
      const values = Array.isArray(args.values) ? args.values.map(String) : [String(args.value ?? '')];
      const res = await ctrl.select(target, values, { speed });
      return `Selected [${res.selected.join(', ')}]`;
    }
    case 'browser_check': {
      const target = await resolveTargetForStep(ctrl, String(args.target ?? ''), step.targetHint);
      const desired = typeof args.checked === 'boolean' ? args.checked : true;
      const res = await ctrl.setChecked(target, desired, { speed });
      return `${res.checked ? 'Checked' : 'Unchecked'} ${res.target}`;
    }
    case 'browser_drag': {
      const src = await resolveTargetForStep(ctrl, String(args.source ?? ''), step.targetHint);
      const res = await ctrl.drag(src, String(args.target ?? ''), { speed });
      return `Dragged (${res.from.x},${res.from.y}) -> (${res.to.x},${res.to.y})`;
    }
    case 'browser_scroll': {
      const dir =
        args.direction === 'up' || args.direction === 'left' || args.direction === 'right'
          ? args.direction
          : 'down';
      const target =
        typeof args.target === 'string'
          ? await resolveTargetForStep(ctrl, args.target, step.targetHint)
          : undefined;
      const res = await ctrl.scroll(
        dir,
        typeof args.amount === 'number' ? args.amount : 520,
        { target, speed }
      );
      return `Scrolled ${res.direction} by ${res.amount}px`;
    }
    case 'browser_press': {
      const res = await ctrl.press(String(args.key ?? 'Enter'), speed);
      return `Pressed ${res.key}`;
    }
    case 'browser_wait': {
      const res = await ctrl.waitFor({
        ms: typeof args.ms === 'number' ? args.ms : undefined,
        target: typeof args.target === 'string' ? args.target : undefined,
        text: typeof args.text === 'string' ? args.text : undefined,
        urlGlob: typeof args.url_glob === 'string' ? args.url_glob : undefined,
        idle: Boolean(args.idle),
      });
      return `Waited (${res.waited})`;
    }
    case 'browser_wait_for_human': {
      const res = await ctrl.waitForHuman({
        prompt: typeof args.prompt === 'string' ? args.prompt : undefined,
        timeoutMs: typeof args.timeout_ms === 'number' ? args.timeout_ms : undefined,
        waitForText: typeof args.wait_for_text === 'string' ? args.wait_for_text : undefined,
        waitForSelector:
          typeof args.wait_for_selector === 'string' ? args.wait_for_selector : undefined,
        resumeOnUrlChange: args.resume_on_url_change !== false,
      });
      return `Human handoff completed (${res.resumedBy})`;
    }
    case 'browser_back': {
      const res = await ctrl.back();
      return `Back -> ${res.url}`;
    }
    case 'browser_switch_tab': {
      const tabs = await ctrl.switchTab(Number(args.index ?? 0));
      const activeTab = tabs.find((t) => t.active);
      return `Switched to tab ${args.index}: ${activeTab?.url ?? ''}`;
    }
    default:
      throw new Error(`Unsupported flow step tool: ${step.tool}`);
  }
}

/**
 * Replays a recorded JSON flow with zero LLM calls, waking the LLM to self-heal only
 * if `--heal` is enabled and a deterministic step fails.
 */
export async function replayFlow(
  flowPath: string,
  options: ReplayOptions = {}
): Promise<ReplayResult> {
  const startedAt = Date.now();
  const rawFlow = loadRecordedFlow(flowPath);
  const flow = substituteTemplateVars(rawFlow, options.vars ?? {});

  const ownController = !options.controller;
  const ctrl = options.controller ?? new HumanBrowserController();
  const session = options.session ?? 'replay';
  const userDataDir =
    options.userDataDir ?? path.join(os.homedir(), '.cursor-browser-human', 'profiles', session);

  if (ownController) {
    await ctrl.start({
      session,
      userDataDir,
      chromePath: options.chromePath,
      headless: options.headless,
      mode: options.mode,
      speed: options.speed,
    });
  } else if (options.mode) {
    ctrl.setMode(options.mode);
  }

  let healedSteps = 0;
  let llmCalls = 0;
  const outcomes: ReplayStepOutcome[] = [];

  try {
    if (flow.startUrl && flow.steps[0]?.tool !== 'browser_open') {
      await ctrl.open(flow.startUrl);
    }

    for (let i = 0; i < flow.steps.length; i++) {
      const step = flow.steps[i];
      const stepStart = Date.now();

      try {
        const detail = await executeFlowStep(ctrl, step, options.speed);
        const outcome: ReplayStepOutcome = {
          index: i + 1,
          tool: step.tool,
          ok: true,
          healed: false,
          ms: Date.now() - stepStart,
          detail,
        };
        outcomes.push(outcome);
        options.onStep?.(outcome);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!options.heal) {
          const failedOutcome: ReplayStepOutcome = {
            index: i + 1,
            tool: step.tool,
            ok: false,
            healed: false,
            ms: Date.now() - stepStart,
            detail: `Failed: ${msg}`,
            error: msg,
          };
          outcomes.push(failedOutcome);
          options.onStep?.(failedOutcome);
          throw new Error(
            `Replay stopped at step ${i + 1} (${step.tool}): ${msg}. Re-run with --heal to let an LLM recover.`
          );
        }

        const healGoal = [
          `We are replaying a recorded browser flow whose original goal was: "${flow.goal || 'complete task'}".`,
          `Step ${i + 1} (${step.tool} with args ${JSON.stringify(step.args)}${
            step.targetHint ? `, targetHint=${JSON.stringify(step.targetHint)}` : ''
          }) failed with error: ${msg}.`,
          `Inspect the current page snapshot, perform the equivalent intended action for this step on the live page, and call finish_task once THIS step's intent is completed so deterministic replay can continue.`,
        ].join('\n');

        const healRes = await runAgentTask({
          goal: healGoal,
          ...options.llm,
          controller: ctrl,
          maxSteps: 6,
          speed: options.speed,
          visionMode: 'auto',
        });
        llmCalls += healRes.steps;
        healedSteps += 1;

        const outcome: ReplayStepOutcome = {
          index: i + 1,
          tool: step.tool,
          ok: true,
          healed: true,
          ms: Date.now() - stepStart,
          detail: `Self-healed (${healRes.steps} LLM step(s)): ${healRes.summary}`,
        };
        outcomes.push(outcome);
        options.onStep?.(outcome);
      }
    }

    const snap = await ctrl.snapshot();
    return {
      ok: true,
      flowPath: path.resolve(flowPath),
      goal: flow.goal,
      executedSteps: outcomes.length,
      healedSteps,
      llmCalls,
      totalMs: Date.now() - startedAt,
      finalUrl: snap.url,
      title: snap.title,
      steps: outcomes,
    };
  } finally {
    if (ownController) {
      await ctrl.close().catch(() => {});
    }
  }
}
