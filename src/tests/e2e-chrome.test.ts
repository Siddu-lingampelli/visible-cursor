import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { HumanBrowserController } from '../browser/controller.js';
import { CURSOR_HOST_ID } from '../cursor/overlay.js';
import { DaemonClient } from '../daemon/client.js';
import { startDemoPageServer } from '../demo/page.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(testDir, '..');

test('live Chrome executes visible human cursor movement, typing, scrolling, and clicking', async () => {
  const demo = await startDemoPageServer();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cbh-e2e-'));
  const controller = new HumanBrowserController();

  try {
    await controller.start({
      session: 'e2e-direct',
      userDataDir: path.join(tempRoot, 'profile'),
      speed: 2.5,
      width: 1200,
      height: 820,
    });

    await controller.open(demo.url);

    // Instrument page to verify real trusted mousemove, wheel, and click events arrive
    await controller.evalExpression(`(() => {
      window.__cbhEvents = { moves: 0, trustedMoves: 0, wheels: 0, clicks: 0 };
      window.addEventListener('mousemove', (e) => {
        window.__cbhEvents.moves++;
        if (e.isTrusted) window.__cbhEvents.trustedMoves++;
      }, true);
      window.addEventListener('wheel', (e) => {
        if (e.isTrusted) window.__cbhEvents.wheels++;
      }, true);
      window.addEventListener('click', (e) => {
        if (e.isTrusted) window.__cbhEvents.clicks++;
      }, true);
    })()`);

    const snap = await controller.snapshot();
    assert.ok(snap.elements.length >= 3);
    assert.equal(
      snap.elements.some((e) => e.name === CURSOR_HOST_ID),
      false,
      'cursor overlay host must never appear in accessibility snapshot'
    );

    // Verify overlay host and API are mounted inside Chrome
    const hasOverlay = await controller.evalExpression(
      `Boolean(document.getElementById(${JSON.stringify(CURSOR_HOST_ID)}) && window.__cbhCursor)`
    );
    assert.equal(hasOverlay, true);

    // Type query with special characters character-by-character and submit
    const queryText = 'hello@human.dev?q=test+1';
    await controller.type('Search input', queryText, { clear: true, submit: true, speed: 2.8 });

    const statusAfterSearch = await controller.evalExpression(
      `document.getElementById('status').textContent`
    );
    assert.equal(statusAfterSearch, `Searched for: "${queryText}"`);

    // Click offscreen button at bottom — must scroll via real mouseWheel + move cursor + click
    await controller.click('Confirm Action', { speed: 2.5 });

    const statusAfterConfirm = await controller.evalExpression(
      `document.getElementById('status').textContent`
    );
    assert.equal(statusAfterConfirm, 'Bottom "Confirm Action" button clicked by human cursor!');

    const telemetry = (await controller.evalExpression(`window.__cbhEvents`)) as {
      moves: number;
      trustedMoves: number;
      wheels: number;
      clicks: number;
    };
    assert.ok(telemetry.trustedMoves >= 10, `expected smooth human mousemoves, got ${telemetry.trustedMoves}`);
    assert.ok(telemetry.wheels >= 3, `expected smooth human wheel ticks, got ${telemetry.wheels}`);
    assert.ok(telemetry.clicks >= 2, `expected trusted clicks, got ${telemetry.clicks}`);

    const shotPath = path.join(tempRoot, 'cursor-verify.png');
    const shot = await controller.screenshot({ filePath: shotPath, annotate: true });
    assert.ok(fs.existsSync(shotPath));
    const buf = fs.readFileSync(shotPath);
    assert.ok(buf.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])));
    assert.ok(shot.base64.length > 5000);
  } finally {
    await controller.close();
    await demo.close();
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
});

test('background daemon client starts Chrome, performs actions, and closes cleanly', async () => {
  const demo = await startDemoPageServer();
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cbh-daemon-'));
  const prevHome = process.env.CURSOR_BROWSER_HOME;
  process.env.CURSOR_BROWSER_HOME = tempHome;

  const client = new DaemonClient('daemon-test');
  try {
    const opened = await client.call<{ url: string; title: string }>(
      'open',
      { url: demo.url },
      { speed: 2.8 }
    );
    assert.equal(opened.url, demo.url);

    const searched = await client.call<{ query: string; url: string }>(
      'search',
      { query: 'daemon cursor test', speed: 2.8 }
    );
    assert.equal(searched.query, 'daemon cursor test');

    const status = await client.call<{ value: string }>('eval', {
      expression: `document.getElementById('status').textContent`,
    });
    assert.equal(status.value, 'Searched for: "daemon cursor test"');

    const closed = await client.closeIfRunning();
    assert.equal(closed, true);
  } finally {
    await client.closeIfRunning().catch(() => {});
    await demo.close();
    if (prevHome === undefined) {
      delete process.env.CURSOR_BROWSER_HOME;
    } else {
      process.env.CURSOR_BROWSER_HOME = prevHome;
    }
    fs.rmSync(tempHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
});

test('MCP stdio server responds to initialize and tools/list with browser_* tools', async () => {
  const cliPath = path.join(distDir, 'cli.js');
  const proc = spawn(process.execPath, [cliPath, 'mcp'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const responses: Array<Record<string, unknown>> = [];
  let buffer = '';

  proc.stdout.on('data', (chunk) => {
    buffer += String(chunk);
    let idx: number;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      try {
        responses.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // ignore
      }
    }
  });

  const sendMsg = (msg: Record<string, unknown>) => {
    proc.stdin.write(`${JSON.stringify(msg)}\n`);
  };

  try {
    sendMsg({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' },
      },
    });

    const waitForId = async (id: number) => {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const found = responses.find((r) => r.id === id);
        if (found) return found;
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error(`Timed out waiting for MCP response id=${id}`);
    };

    const initResp = await waitForId(1);
    assert.ok(initResp.result);

    sendMsg({ jsonrpc: '2.0', method: 'notifications/initialized' });
    sendMsg({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });

    const listResp = await waitForId(2);
    const tools = (listResp.result as { tools?: Array<{ name: string }> })?.tools ?? [];
    const names = tools.map((t) => t.name);

    assert.ok(names.includes('browser_open'));
    assert.ok(names.includes('browser_click'));
    assert.ok(names.includes('browser_type'));
    assert.ok(names.includes('browser_search'));
    assert.ok(names.includes('browser_screenshot'));
  } finally {
    proc.kill();
  }
});
