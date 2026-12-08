import assert from 'node:assert/strict';
import test from 'node:test';
import { runAgentTask } from '../agent/loop.js';
import {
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
