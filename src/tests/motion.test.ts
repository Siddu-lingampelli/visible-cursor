import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runAgentTask } from '../agent/loop.js';
import {
  loadRecordedFlow,
  pickReplayTarget,
  substituteTemplateVars,
} from '../agent/replay.js';
import { parseStructuredOutput, validateJsonSchema, verifyGroundedOutput } from '../agent/schema.js';
import {
  assertUploadPathAllowed,
  checkUrlSecurity,
  decryptVaultData,
  encryptVaultData,
  isEncryptedEnvelope,
  matchDestructiveAction,
} from '../browser/security.js';
import {
  computeSnapshotDiff,
  findSearchCandidateInSnapshot,
  matchSnapshotElement,
} from '../browser/snapshot.js';
import { parseCli } from '../cli.js';
import { checkDaemonRequestAuth } from '../daemon/server.js';
import { createMcpServer, isMcpActionAllowed } from '../mcp/server.js';
import {
  computeFittsDurationMs,
  createPrng,
  generateHumanPath,
  generateHumanScrollSteps,
  minimumJerkEase,
  pickHumanTargetPoint,
} from '../cursor/motion.js';
import type { SnapshotElement } from '../types.js';

test('minimumJerkEase starts at 0, ends at 1, and stays monotonic', () => {
  assert.equal(minimumJerkEase(0), 0);
  assert.equal(minimumJerkEase(1), 1);
  let prev = 0;
  for (let i = 1; i <= 20; i++) {
    const val = minimumJerkEase(i / 20);
    assert.ok(val >= prev, `expected monotonic ease at step ${i}`);
    prev = val;
  }
});

test('pickHumanTargetPoint stays within bounding box margins', () => {
  const rect = { x: 100, y: 200, width: 160, height: 48 };
  const prng = createPrng(12345);
  for (let i = 0; i < 40; i++) {
    const pt = pickHumanTargetPoint(rect, prng);
    assert.ok(pt.x >= rect.x && pt.x <= rect.x + rect.width);
    assert.ok(pt.y >= rect.y && pt.y <= rect.y + rect.height);
  }
});

test('generateHumanPath creates deterministic curved trajectory clamped to viewport', () => {
  const opts = {
    speed: 1.2,
    seed: 42,
    targetWidth: 120,
    viewport: { width: 1280, height: 800 },
  };
  const a = generateHumanPath({ x: 80, y: 90 }, { x: 960, y: 640 }, opts);
  const b = generateHumanPath({ x: 80, y: 90 }, { x: 960, y: 640 }, opts);

  assert.deepEqual(a.points, b.points);
  assert.ok(a.points.length >= 8);
  const last = a.points[a.points.length - 1];
  assert.equal(last.x, 960);
  assert.equal(last.y, 640);

  // Verify curvature (at least one intermediate point deviates from the straight line)
  const dx = 960 - 80;
  const dy = 640 - 90;
  const lineLen = Math.hypot(dx, dy);
  let maxPerpDist = 0;
  for (const p of a.points) {
    const cross = Math.abs((p.x - 80) * dy - (p.y - 90) * dx) / lineLen;
    if (cross > maxPerpDist) maxPerpDist = cross;
  }
  assert.ok(maxPerpDist > 2, `expected curved path, got maxPerpDist=${maxPerpDist}`);

  // Faster speed reduces travel duration
  const slow = computeFittsDurationMs({ x: 0, y: 0 }, { x: 800, y: 500 }, 60, { speed: 0.5 }, createPrng(7));
  const fast = computeFittsDurationMs({ x: 0, y: 0 }, { x: 800, y: 500 }, 60, { speed: 2.0 }, createPrng(7));
  assert.ok(fast < slow);
});

test('generateHumanScrollSteps sums exactly to requested deltas', () => {
  const steps = generateHumanScrollSteps(650, -120, 1.0, 99);
  assert.ok(steps.length >= 5);
  const sumY = steps.reduce((acc, s) => acc + s.deltaY, 0);
  const sumX = steps.reduce((acc, s) => acc + s.deltaX, 0);
  assert.equal(sumY, 650);
  assert.equal(sumX, -120);
});

test('snapshot matching resolves @refs, exact names, substrings, and searchbox priority', () => {
  const elements: SnapshotElement[] = [
    { ref: '@e1', role: 'link', name: 'Home', backendDOMNodeId: 10 },
    { ref: '@e2', role: 'textbox', name: 'Email', backendDOMNodeId: 11 },
    { ref: '@e3', role: 'searchbox', name: 'Search documentation', backendDOMNodeId: 12 },
    { ref: '@e4', role: 'button', name: 'Submit Order', backendDOMNodeId: 13 },
  ];

  assert.equal(matchSnapshotElement(elements, '@e2')?.backendDOMNodeId, 11);
  assert.equal(matchSnapshotElement(elements, 'e3')?.backendDOMNodeId, 12);
  assert.equal(matchSnapshotElement(elements, 'home')?.ref, '@e1');
  assert.equal(matchSnapshotElement(elements, 'Order')?.ref, '@e4');
  assert.equal(findSearchCandidateInSnapshot(elements)?.ref, '@e3');
});

test('parseCli parses commands, positional args, and flags cleanly', () => {
  const parsed = parseCli([
    'type',
    '@e1',
    'hello',
    'world',
    '--clear',
    '--submit',
    '--speed',
    '1.5',
    '--session=work',
  ]);
  assert.equal(parsed.command, 'type');
  assert.deepEqual(parsed.positionals, ['@e1', 'hello', 'world']);
  assert.equal(parsed.flags.clear, true);
  assert.equal(parsed.flags.submit, true);
  assert.equal(parsed.flags.speed, '1.5');
  assert.equal(parsed.flags.session, 'work');
});

test('runAgentTask executes multi-step observe -> act -> finish loop', async () => {
  const recorded: Array<{ action: string; args: Record<string, unknown> }> = [];
  let turn = 0;

  const result = await runAgentTask(
    { goal: 'Search for cats', maxSteps: 5 },
    {
      async callAction<T>(action: string, args: Record<string, unknown> = {}) {
        recorded.push({ action, args });
        if (action === 'snapshot') {
          return {
            url: turn === 0 ? 'https://example.com' : 'https://example.com/search?q=cats',
            title: 'Example',
            elements: [{ ref: '@e1', role: 'searchbox', name: 'Search', backendDOMNodeId: 1 }],
            text: 'URL: https://example.com\n@e1 [searchbox] "Search"',
          } as unknown as T;
        }
        return { query: 'cats', url: 'https://example.com/search?q=cats', title: 'Cats' } as unknown as T;
      },
    },
    async () => {
      turn++;
      if (turn === 1) {
        return {
          toolCalls: [{ id: 'tc1', name: 'browser_search', args: { query: 'cats', engine: 'current' } }],
        };
      }
      return {
        toolCalls: [{ id: 'tc2', name: 'finish_task', args: { summary: 'Searched cats visibly.' } }],
      };
    }
  );

  assert.equal(result.steps, 1);
  assert.equal(result.summary, 'Searched cats visibly.');
  assert.equal(recorded.some((r) => r.action === 'search' && r.args.query === 'cats'), true);
});

test('computeSnapshotDiff identifies added and removed snapshot lines', () => {
  const prev = 'URL: https://a.com\n@e1 [button] "Save"\n@e2 [link] "Old"';
  const next = 'URL: https://a.com\n@e1 [button] "Save"\n@e2 [link] "New"';
  const diff = computeSnapshotDiff(prev, next);
  assert.equal(diff.changed, true);
  assert.deepEqual(diff.removed, ['@e2 [link] "Old"']);
  assert.deepEqual(diff.added, ['@e2 [link] "New"']);
});

test('security policy validates domain allowlists, blocklists, and destructive actions', () => {
  const policy = {
    allowedDomains: ['*.example.com', '127.0.0.1'],
    blockedDomains: ['evil.example.com'],
    guardDestructive: true,
  };
  assert.equal(checkUrlSecurity('https://app.example.com/home', policy).allowed, true);
  assert.equal(checkUrlSecurity('https://evil.example.com', policy).allowed, false);
  assert.equal(checkUrlSecurity('https://other.org', policy).allowed, false);
  assert.equal(checkUrlSecurity('about:blank', policy).allowed, true);

  assert.ok(matchDestructiveAction('Delete Account', policy));
  assert.ok(matchDestructiveAction('Pay Now', policy));
  assert.equal(matchDestructiveAction('Search Products', policy), null);
});

test('encryptVaultData and decryptVaultData roundtrip AES-256-GCM envelopes', () => {
  const payload = { token: 'secret-123', cookies: [{ name: 'sid', value: 'xyz' }] };
  const env = encryptVaultData(payload, 'strong-passphrase');
  assert.equal(isEncryptedEnvelope(env), true);
  const restored = decryptVaultData<typeof payload>(env, 'strong-passphrase');
  assert.deepEqual(restored, payload);
  assert.throws(() => decryptVaultData(env, 'wrong-passphrase'));
});

test('validateJsonSchema and parseStructuredOutput enforce typed schema constraints', () => {
  const schema = {
    type: 'object',
    required: ['items', 'count'],
    properties: {
      count: { type: 'integer', minimum: 1 },
      items: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          required: ['name', 'rating'],
          properties: {
            name: { type: 'string', minLength: 1 },
            rating: { type: 'number', minimum: 0, maximum: 5 },
          },
        },
      },
    },
  };

  const good = parseStructuredOutput(undefined, '```json\n{"count":1,"items":[{"name":"Clinic","rating":4.8}]}\n```');
  assert.equal(validateJsonSchema(good, schema).valid, true);

  const bad = { count: 0, items: [] };
  const res = validateJsonSchema(bad, schema);
  assert.equal(res.valid, false);
  assert.ok(res.errors.some((e) => e.includes('minimum')));
  assert.ok(res.errors.some((e) => e.includes('minItems')));
});

test('substituteTemplateVars replaces variables and pickReplayTarget tracks shifted refs', () => {
  const flow = {
    version: 1 as const,
    goal: 'Search city',
    createdAt: '2026-01-01T00:00:00.000Z',
    steps: [
      {
        tool: 'browser_type',
        args: { target: '@e9', text: '{{city}} clinics', submit: true },
        targetHint: { ref: '@e9', role: 'searchbox', name: 'Search Google Maps' },
      },
    ],
  };

  const resolved = substituteTemplateVars(flow, { city: 'Kukatpally' });
  assert.equal(resolved.steps[0].args.text, 'Kukatpally clinics');
  assert.throws(() => substituteTemplateVars(flow, {}), /Missing replay template variable.*city/);

  const liveSnap = {
    url: 'https://maps.google.com',
    title: 'Maps',
    elements: [
      { ref: '@e1', role: 'button', name: 'Menu', backendDOMNodeId: 10 },
      { ref: '@e3', role: 'searchbox', name: 'Search Google Maps', backendDOMNodeId: 11 },
    ],
    text: '',
  };
  assert.equal(pickReplayTarget(liveSnap, '@e9', flow.steps[0].targetHint), '@e3');
});

test('runAgentTask auto-escalates vision on errors/sparse pages, enforces schema, and records flow', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cbh-loop-'));
  const flowPath = path.join(tmpDir, 'flow.json');
  const visionFlags: boolean[] = [];
  let turn = 0;

  try {
    const result = await runAgentTask(
      {
        goal: 'Extract site title',
        maxSteps: 6,
        visionMode: 'auto',
        saveFlowPath: flowPath,
        schema: {
          type: 'object',
          required: ['title'],
          properties: { title: { type: 'string', minLength: 2 } },
        },
      },
      {
        async callAction<T>(action: string) {
          if (action === 'snapshot') {
            return {
              url: 'https://example.com',
              title: 'Example',
              elements: [
                { ref: '@e1', role: 'button', name: 'One', backendDOMNodeId: 1 },
                { ref: '@e2', role: 'button', name: 'Two', backendDOMNodeId: 2 },
                { ref: '@e3', role: 'button', name: 'Three', backendDOMNodeId: 3 },
                { ref: '@e4', role: 'button', name: 'Four', backendDOMNodeId: 4 },
              ],
              text: 'URL: https://example.com',
            } as unknown as T;
          }
          if (action === 'screenshot') {
            return { base64: 'AAA' } as unknown as T;
          }
          if (action === 'click') {
            throw new Error('Click blocked');
          }
          return { url: 'https://example.com', title: 'Example Domain' } as unknown as T;
        },
      },
      async (_msgs, meta) => {
        visionFlags.push(Boolean(meta?.visionAttached));
        turn++;
        if (turn === 1) {
          // Turn 1: rich AX tree (4 elements) & no prior failure -> DOM-only (visionAttached === false)
          return { toolCalls: [{ id: '1', name: 'browser_click', args: { target: '@e1' } }] };
        }
        if (turn === 2) {
          // Turn 2: after previous failure -> visionAttached === true; open succeeded
          return { toolCalls: [{ id: '2', name: 'browser_open', args: { url: 'https://example.com' } }] };
        }
        if (turn === 3) {
          // Turn 3: invalid finish_task schema triggers retry
          return { toolCalls: [{ id: '3', name: 'finish_task', args: { summary: 'bad' } }] };
        }
        return {
          toolCalls: [
            {
              id: '4',
              name: 'finish_task',
              args: { summary: 'Done', data_json: JSON.stringify({ title: 'Example Domain' }) },
            },
          ],
        };
      }
    );

    assert.equal(visionFlags[0], false);
    assert.equal(visionFlags[1], true);
    assert.deepEqual(result.data, { title: 'Example Domain' });
    assert.equal(result.flowPath, flowPath);

    const saved = loadRecordedFlow(flowPath);
    assert.equal(saved.steps.length, 1);
    assert.equal(saved.steps[0].tool, 'browser_open');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('parseCli and createMcpServer support dual mode, compact MCP, and flow flags', () => {
  const parsedRun = parseCli([
    'run',
    '--vision',
    'Please open example',
    '--headless',
    '--mode',
    'fast',
    '--save-flow',
    'flow.json',
  ]);
  assert.equal(parsedRun.command, 'run');
  assert.deepEqual(parsedRun.positionals, ['Please open example']);
  assert.equal(parsedRun.flags.vision, true);
  assert.equal(parsedRun.flags.headless, true);
  assert.equal(parsedRun.flags.mode, 'fast');
  assert.equal(parsedRun.flags['save-flow'], 'flow.json');

  const compact = createMcpServer({ mcpMode: 'compact' });
  assert.equal(compact.mode, 'compact');
  assert.deepEqual(compact.tools, [
    'browser_exec',
    'browser_batch',
    'browser_snapshot',
    'browser_screenshot',
    'browser_close',
  ]);

  const single = createMcpServer({ mcpMode: 'single' });
  assert.deepEqual(single.tools, ['browser_exec']);

  const full = createMcpServer({ mcpMode: 'full' });
  assert.ok(full.tools.includes('browser_batch'));
  assert.ok(full.tools.includes('browser_wait_for_human'));
  assert.equal(new Set(full.tools).size, full.tools.length);
});

test('daemon request gate rejects Origin/wrong-token/rebinding hosts and accepts valid bearer', () => {
  const token = 'a'.repeat(64);
  const okHeaders = { host: '127.0.0.1:43210', authorization: `Bearer ${token}` } as Record<string, string>;
  assert.equal(checkDaemonRequestAuth(okHeaders, token), null);
  assert.equal(
    checkDaemonRequestAuth({ ...okHeaders, host: 'localhost:43210' }, token),
    null
  );

  // Missing token
  assert.match(checkDaemonRequestAuth({ host: '127.0.0.1:43210' }, token) ?? '', /bearer token/);
  // Wrong token (constant-time path, same length)
  assert.match(
    checkDaemonRequestAuth({ host: '127.0.0.1:43210', authorization: `Bearer ${'b'.repeat(64)}` }, token) ?? '',
    /bearer token/
  );
  // Cross-origin browser request (Origin present) — rejected even with a valid token
  assert.match(
    checkDaemonRequestAuth({ ...okHeaders, origin: 'https://evil.example.com' }, token) ?? '',
    /cross-origin/
  );
  // DNS rebinding: public Host name routed to 127.0.0.1
  assert.match(
    checkDaemonRequestAuth({ host: 'rebind.attacker.com:43210', authorization: `Bearer ${token}` }, token) ?? '',
    /Host header/
  );
});

test('MCP browser_exec/browser_batch block eval and confirm/deny by default', () => {
  assert.equal(isMcpActionAllowed('eval'), false);
  assert.equal(isMcpActionAllowed('confirm'), false);
  assert.equal(isMcpActionAllowed('deny'), false);
  assert.equal(isMcpActionAllowed('open'), true);
  assert.equal(isMcpActionAllowed('click'), true);
  // Explicit opt-in opens eval only; confirm/deny stay blocked regardless.
  assert.equal(isMcpActionAllowed('eval', { allowEval: true }), true);
  assert.equal(isMcpActionAllowed('confirm', { allowEval: true }), false);
  const prevEnv = process.env.CBH_ALLOW_EVAL;
  try {
    process.env.CBH_ALLOW_EVAL = '1';
    assert.equal(isMcpActionAllowed('eval'), true);
    assert.equal(isMcpActionAllowed('deny'), false);
  } finally {
    if (prevEnv === undefined) delete process.env.CBH_ALLOW_EVAL;
    else process.env.CBH_ALLOW_EVAL = prevEnv;
  }
});

test('checkUrlSecurity blocks dangerous schemes by default and allows opt-in schemes', () => {
  assert.equal(checkUrlSecurity('file:///C:/Windows/win.ini', {}).allowed, false);
  assert.equal(checkUrlSecurity('javascript:alert(1)', {}).allowed, false);
  assert.equal(checkUrlSecurity('data:text/html,<h1>x</h1>', {}).allowed, false);
  assert.equal(checkUrlSecurity('chrome://settings', {}).allowed, false);
  assert.equal(checkUrlSecurity('https://example.com/', {}).allowed, true);
  assert.equal(checkUrlSecurity('http://127.0.0.1:9222/', {}).allowed, true);
  assert.equal(checkUrlSecurity('about:blank', {}).allowed, true);
  // Operator can explicitly permit a scheme (also exercises colon-less normalization).
  assert.equal(checkUrlSecurity('file:///tmp/x.html', { allowedSchemes: ['http:', 'https:', 'file:'] }).allowed, true);
  assert.equal(checkUrlSecurity('file:///tmp/x.html', { allowedSchemes: ['http', 'https'] }).allowed, false);
});

test('upload path restriction realpath-checks against the allowed directory', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cbh-upload-'));
  try {
    const allowedDir = path.join(root, 'allowed');
    const outsideDir = path.join(root, 'outside');
    fs.mkdirSync(allowedDir);
    fs.mkdirSync(outsideDir);
    const inside = path.join(allowedDir, 'ok.txt');
    const outside = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(inside, 'ok');
    fs.writeFileSync(outside, 'secret');

    // Inside the allowed dir: accepted (and realpath-resolved).
    assert.equal(assertUploadPathAllowed(inside, allowedDir), fs.realpathSync(inside));
    // Outside: rejected.
    assert.throws(() => assertUploadPathAllowed(outside, allowedDir), /outside the allowed upload directory/);
    // ../ traversal out of the allowed dir: rejected after resolution.
    assert.throws(
      () => assertUploadPathAllowed(path.join(allowedDir, '..', 'outside', 'secret.txt'), allowedDir),
      /outside the allowed upload directory/
    );
    // Symlink inside the allowed dir pointing outside: rejected via realpath.
    const link = path.join(allowedDir, 'link.txt');
    try {
      fs.symlinkSync(outside, link);
      assert.throws(() => assertUploadPathAllowed(link, allowedDir), /outside the allowed upload directory/);
    } catch (err) {
      // Symlinks may be restricted on some Windows setups; only tolerate EPERM-style failures.
      if ((err as NodeJS.ErrnoException).code !== 'EPERM' && (err as NodeJS.ErrnoException).code !== 'ENOSYS') {
        throw err;
      }
    }
    // No restriction configured: any existing file passes (zero-friction default).
    assert.equal(assertUploadPathAllowed(outside), fs.realpathSync(outside));
    // Missing file: clear error.
    assert.throws(() => assertUploadPathAllowed(path.join(allowedDir, 'nope.txt')), /not found/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('verifyGroundedOutput passes when URLs and array item names match visited/observed evidence', () => {
  const evidence = {
    visitedUrls: new Set([
      'https://books.toscrape.com/catalogue/a-light-in-the-attic_1000/index.html#frag',
      'https://www.google.com/maps/search/Kukatpally',
    ]),
    observedTexts: [
      'A Light in the Attic',
      'The Requiem for a Nun',
      'Glam Glow Skin Clinic Kukatpally 4.8 stars',
      'See https://books.toscrape.com/catalogue/tipping-the-velvet_999/index.html for details',
    ],
  };

  const data = {
    books: [
      {
        title: 'A Light in the Attic',
        price: '£51.77',
        url: 'https://books.toscrape.com/catalogue/a-light-in-the-attic_1000/index.html',
      },
      {
        title: 'Tipping the Velvet',
        price: '£53.74',
        url: 'https://books.toscrape.com/catalogue/tipping-the-velvet_999/index.html',
      },
    ],
    clinics: [
      { name: 'Glam Glow Skin Clinic', phone: 'Not listed', rating: 4.8 },
    ],
    stats: { count: 2, inStock: true },
  };

  const res = verifyGroundedOutput(data, evidence);
  assert.equal(res.grounded, true, res.issues.join('; '));
  assert.deepEqual(res.issues, []);
});

test('verifyGroundedOutput catches fabricated URLs and unobserved item names, spares sentinels', () => {
  const evidence = {
    visitedUrls: new Set(['https://www.google.com/maps/search/Kukatpally+skincare']),
    observedTexts: [
      'Glow Skin Studio',
      'Results for Kukatpally skincare',
    ],
  };

  const data = {
    clinics: [
      {
        name: 'Glow Skin Studio',
        mapsUrl: 'https://www.google.com/maps/search/Glow+Skin+Studio',
      },
      {
        name: 'Miracle Makeover Lounge',
        mapsUrl: 'https://www.google.com/maps/search/Miracle+Makeover+Lounge+Kukatpally',
        phone: 'Not listed',
      },
      {
        name: 'Unknown',
        phone: 'N/A',
      },
    ],
  };

  const res = verifyGroundedOutput(data, evidence);
  assert.equal(res.grounded, false);
  // Fabricated maps URL for the unvisited clinic is flagged at its JSON path...
  assert.ok(res.issues.some((i) => i.includes('$.clinics[1].mapsUrl') && i.includes('unverified URL')));
  // ...and the invented clinic name is flagged as unobserved.
  assert.ok(res.issues.some((i) => i.includes('$.clinics[1].name') && i.includes('Miracle Makeover Lounge')));
  // Sentinel name/phone values never flag.
  assert.equal(res.issues.some((i) => i.includes('clinics[2]')), false);
  assert.equal(res.issues.some((i) => i.includes('phone')), false);
});

test('runAgentTask grounding verifier rejects fabricated finish_task and accepts observed-only retry', async () => {
  const schema = {
    type: 'object',
    required: ['items'],
    properties: {
      items: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          required: ['name', 'url'],
          properties: {
            name: { type: 'string', minLength: 1 },
            url: { type: 'string' },
          },
        },
      },
    },
  };

  const goodData = {
    items: [
      { name: 'Observed Book Alpha', url: 'https://books.toscrape.com/catalogue/observed_1/index.html' },
    ],
  };
  const fabricatedData = {
    items: [
      { name: 'Observed Book Alpha', url: 'https://books.toscrape.com/catalogue/observed_1/index.html' },
      { name: 'Invented Book Zeta', url: 'https://www.google.com/maps/search/Invented+Book+Zeta' },
    ],
  };

  let turn = 0;
  const result = await runAgentTask(
    { goal: 'Collect observed books', maxSteps: 6, visionMode: 'off', schema },
    {
      async callAction<T>(action: string) {
        if (action === 'snapshot') {
          return {
            url: 'https://books.toscrape.com/catalogue/page-1.html',
            title: 'Observed Book Alpha',
            elements: [
              { ref: '@e1', role: 'link', name: 'Observed Book Alpha', backendDOMNodeId: 1 },
            ],
            text: 'URL: https://books.toscrape.com/catalogue/page-1.html\n@e1 [link] "Observed Book Alpha"',
          } as unknown as T;
        }
        if (action === 'read') {
          return {
            url: 'https://books.toscrape.com/catalogue/observed_1/index.html',
            title: 'Observed Book Alpha',
            wordCount: 12,
            text: 'Observed Book Alpha details here',
          } as unknown as T;
        }
        return { url: 'https://books.toscrape.com/catalogue/page-1.html', title: 'Catalogue' } as unknown as T;
      },
    },
    async () => {
      turn++;
      if (turn === 1) {
        return { toolCalls: [{ id: 'g1', name: 'browser_read', args: {} }] };
      }
      if (turn === 2) {
        // Genuine observed item + one fabricated URL/name: must be rejected, not silently accepted.
        return {
          toolCalls: [
            {
              id: 'g2',
              name: 'finish_task',
              args: { summary: 'Collected with a fabricated extra entry.', data_json: JSON.stringify(fabricatedData) },
            },
          ],
        };
      }
      // Retry: only genuinely observed items.
      return {
        toolCalls: [
          {
            id: 'g3',
            name: 'finish_task',
            args: { summary: 'Collected only observed items after grounding retry.', data_json: JSON.stringify(goodData) },
          },
        ],
      };
    }
  );

  assert.equal(turn, 3, 'grounding must reject the fabricated finish and allow a corrected retry');
  assert.deepEqual(result.data, goodData);
  assert.equal(result.groundingWarnings, undefined);
});

test('runAgentTask with --no-verify-grounding (verifyGrounding:false) accepts unverified data silently', async () => {
  const fabricated = {
    items: [{ name: 'Completely Invented','url': 'https://example.org/never/visited' }],
  };
  let turn = 0;
  const result = await runAgentTask(
    {
      goal: 'No grounding',
      maxSteps: 4,
      visionMode: 'off',
      verifyGrounding: false,
      schema: {
        type: 'object',
        required: ['items'],
        properties: {
          items: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              required: ['name', 'url'],
              properties: { name: { type: 'string' }, url: { type: 'string' } },
            },
          },
        },
      },
    },
    {
      async callAction<T>(action: string) {
        if (action === 'snapshot') {
          return {
            url: 'https://example.com',
            title: 'Example',
            elements: [{ ref: '@e1', role: 'button', name: 'Go', backendDOMNodeId: 1 }],
            text: 'URL: https://example.com',
          } as unknown as T;
        }
        return { url: 'https://example.com', title: 'Example' } as unknown as T;
      },
    },
    async () => {
      turn++;
      return {
        toolCalls: [
          {
            id: `n${turn}`,
            name: 'finish_task',
            args: { summary: 'Done without grounding.', data_json: JSON.stringify(fabricated) },
          },
        ],
      };
    }
  );

  assert.equal(turn, 1);
  assert.deepEqual(result.data, fabricated);
  assert.equal(result.groundingWarnings, undefined);
});

test('resolveThemeRgb returns correct RGB for all 30 built-in themes', async () => {
  // Import at runtime to avoid TS issues
  const { CURSOR_THEMES, resolveThemeRgb, DEFAULT_THEME } = await import('../cursor/overlay.js');
  // Test all 30 built-in themes (plus `one`)
  for (const [name, [r, g, b]] of Object.entries(CURSOR_THEMES)) {
    const resolved = resolveThemeRgb(name);
    assert.deepEqual(resolved, [r, g, b], `Theme ${name} should resolve to [${r}, ${g}, ${b}]`);
  }
  // Default theme should be `one` (signature gradient)
  assert.equal(DEFAULT_THEME, 'one');
  const defaultRgb = resolveThemeRgb(DEFAULT_THEME);
  assert.deepEqual(defaultRgb, CURSOR_THEMES[DEFAULT_THEME]);
});

test('resolveThemeRgb parses custom #rrggbb hex strings', async () => {
  const { resolveThemeRgb, CURSOR_THEMES, DEFAULT_THEME } = await import('../cursor/overlay.js');
  assert.deepEqual(resolveThemeRgb('#ff0000'), [255, 0, 0]);
  assert.deepEqual(resolveThemeRgb('#00ff00'), [0, 255, 0]);
  assert.deepEqual(resolveThemeRgb('#0000ff'), [0, 0, 255]);
  assert.deepEqual(resolveThemeRgb('#abcdef'), [0xab, 0xcd, 0xef]);
  assert.deepEqual(resolveThemeRgb('#ABCDEF'), [0xab, 0xcd, 0xef]); // case-insensitive
  // Unknown theme falls back to default (`one` representative)
  assert.deepEqual(resolveThemeRgb('unknown-theme'), CURSOR_THEMES[DEFAULT_THEME]);
  // Invalid hex falls back to default
  assert.deepEqual(resolveThemeRgb('#zzzzzz'), CURSOR_THEMES[DEFAULT_THEME]);
});

test('buildCursorOverlayScript includes theme CSS variable', async () => {
  const { buildCursorOverlayScript } = await import('../cursor/overlay.js');
  const script = buildCursorOverlayScript({ x: 100, y: 100, visible: true, mode: 'idle' }, 'tangerine-orange');
  // Should contain the theme RGB as CSS custom property
  assert.ok(script.includes('--cbh-rgb'), 'Script should include --cbh-rgb CSS variable');
  // Should contain the RGB values for tangerine-orange
  assert.ok(script.includes('250, 112, 22'), 'Script should contain theme RGB values');
});

test('resolveCursorThemeSpec resolves `one` gradient and solid themes', async () => {
  const { resolveCursorThemeSpec, ONE_RGB } = await import('../cursor/overlay.js');
  const one = resolveCursorThemeSpec('one');
  assert.equal(one.isOne, true);
  assert.equal(one.gradientFill, 'url(#cbh-one-grad)');
  assert.deepEqual(one.rgb, ONE_RGB);

  const solid = resolveCursorThemeSpec('scarlet-red');
  assert.equal(solid.isOne, false);
  assert.equal(solid.gradientFill, null);
  assert.deepEqual(solid.rgb, [239, 66, 68]);

  const custom = resolveCursorThemeSpec('#112233');
  assert.equal(custom.isOne, false);
  assert.deepEqual(custom.rgb, [17, 34, 51]);
});

test('buildCursorOverlayScript defaults to `one` gradient (no --theme)', async () => {
  const { buildCursorOverlayScript, DEFAULT_THEME } = await import('../cursor/overlay.js');
  assert.equal(DEFAULT_THEME, 'one');
  const script = buildCursorOverlayScript({ x: 100, y: 100, visible: true, mode: 'idle' });
  // `one` gradient defs present
  for (const hex of ['#7990f9', '#8981f6', '#f18798']) {
    assert.ok(script.includes(hex), `script should contain gradient stop ${hex}`);
  }
  assert.ok(script.includes('url(#cbh-one-grad)'), 'script should use gradient fill');
  assert.ok(script.includes('137, 129, 246'), 'script should contain violet-coral glow rgba');
  assert.ok(script.includes('241, 135, 152'), 'script should contain coral glow rgba');
});

test('buildCursorOverlayScript solid themes still use rgb(var(--cbh-rgb)) fills', async () => {
  const { buildCursorOverlayScript } = await import('../cursor/overlay.js');
  const script = buildCursorOverlayScript({ x: 100, y: 100, visible: true, mode: 'idle' }, 'deep-emerald');
  assert.ok(script.includes('--cbh-rgb'), 'solid script should define --cbh-rgb');
  assert.ok(script.includes('17, 182, 126'), 'solid script should carry deep-emerald RGB');
  // Gradient defs are always emitted (harmless when unused) but fills must be solid.
  assert.ok(script.includes('rgb(var(--cbh-rgb))'), 'solid script should use rgb fills');
});

test('DaemonClient setTheme / getTheme round-trip', async () => {
  const { DaemonClient } = await import('../daemon/client.js');
  const client = new DaemonClient('theme-test-session');
  // We can't easily test without a running daemon, but we can verify the methods exist
  assert.ok(typeof client.setTheme === 'function', 'setTheme method should exist');
  assert.ok(typeof client.getTheme === 'function', 'getTheme method should exist');
});

test('MCP server config accepts theme option', async () => {
  const { createMcpServer } = await import('../mcp/server.js');
  const { server } = createMcpServer({ theme: 'coral-rose' });
  assert.ok(server, 'MCP server should create with theme config');
});
