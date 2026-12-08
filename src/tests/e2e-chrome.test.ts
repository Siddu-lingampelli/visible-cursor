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

test('live Chrome executes cursor movement, typing, select, check, drag, upload, iframe click, dialog, state, and scrolling', async () => {
  const demo = await startDemoPageServer();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cbh-e2e-'));
  const uploadFile = path.join(tempRoot, 'sample-upload.txt');
  const stateFile = path.join(tempRoot, 'browser-state.json');
  fs.writeFileSync(uploadFile, 'hello from cursor-browser-human', 'utf8');

  const controller = new HumanBrowserController();

  try {
    await controller.start({
      session: 'e2e-direct',
      userDataDir: path.join(tempRoot, 'profile'),
      speed: 2.8,
      width: 1200,
      height: 840,
    });

    await controller.open(demo.url);

    // Verify console capture & trusted mouse/wheel/click instrumentation
    await controller.evalExpression(`(() => {
      console.log('cbh-console-ready');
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
    assert.ok(snap.elements.length >= 6);
    assert.equal(
      snap.elements.some((e) => e.name === CURSOR_HOST_ID),
      false,
      'cursor overlay host must never appear in accessibility snapshot'
    );

    const hasOverlay = await controller.evalExpression(
      `Boolean(document.getElementById(${JSON.stringify(CURSOR_HOST_ID)}) && window.__cbhCursor)`
    );
    assert.equal(hasOverlay, true);

    // 1. Type & submit search query
    const queryText = 'hello@human.dev?q=test+1';
    await controller.type('Search input', queryText, { clear: true, submit: true, speed: 3.0 });
    assert.equal(
      await controller.getInfo('text', 'css:#status'),
      `Searched for: "${queryText}"`
    );

    // 2. Native <select> dropdown
    const selRes = await controller.select('Mode Selector', ['turbo'], { speed: 3.0 });
    assert.deepEqual(selRes.selected, ['turbo']);
    assert.equal(await controller.getInfo('text', 'css:#status'), 'Selected mode: turbo');

    // 3. Checkbox check + idempotent check + uncheck
    const chk1 = await controller.setChecked('Enable visible trail', true, { speed: 3.0 });
    assert.equal(chk1.changed, true);
    assert.equal(chk1.checked, true);
    const chkSame = await controller.setChecked('Enable visible trail', true, { speed: 3.0 });
    assert.equal(chkSame.changed, false);

    // 4. File upload
    await controller.upload('css:#file-input', [uploadFile], { speed: 3.0 });
    assert.equal(
      await controller.getInfo('text', 'css:#status'),
      'Uploaded file: sample-upload.txt'
    );

    // 5. Pointer drag and drop
    await controller.drag('Drag Me', 'Drop Target', { speed: 2.8 });
    assert.equal(await controller.getInfo('text', 'css:#status'), 'Pointer drag completed!');

    // 6. Nested iframe button click (cursor resolves iframe coordinates cleanly)
    await controller.click('Iframe Action', { speed: 2.8 });
    assert.equal(await controller.getInfo('text', 'css:#status'), 'Received click from iframe!');

    // 7. JS confirm dialog auto-handling & history check
    await controller.click('Trigger Confirm', { speed: 3.0 });
    assert.equal(await controller.getInfo('text', 'css:#status'), 'Confirm result: true');
    const dialogState = await controller.handleDialog('status');
    assert.ok(dialogState.history.some((d) => d.type === 'confirm' && d.handled));

    // 8. Async wait for delayed text
    await controller.click('Load Async Badge', { speed: 3.0 });
    await controller.waitFor({ text: 'Async Badge Ready', timeoutMs: 4000 });

    // 9. Storage + Cookie + State export/import
    await controller.storage('local', 'set', 'cbh_token', 'abc123');
    await controller.cookies('set', {
      name: 'cbh_cookie',
      value: 'v1',
      url: demo.url,
    });
    const exported = await controller.saveState(stateFile);
    assert.ok(exported.cookieCount >= 1);
    assert.ok(fs.existsSync(stateFile));

    await controller.storage('local', 'clear');
    await controller.cookies('clear');
    const imported = await controller.loadState(stateFile);
    assert.equal(imported.originRestored, true);
    assert.equal(await controller.storage('local', 'get', 'cbh_token'), 'abc123');

    // 10. Offscreen bottom button via real wheel scroll + click
    await controller.click('Confirm Action', { speed: 2.8 });
    assert.equal(
      await controller.getInfo('text', 'css:#status'),
      'Bottom "Confirm Action" button clicked by human cursor!'
    );

    const logs = controller.getConsoleLogs();
    assert.ok(logs.some((l) => l.text.includes('cbh-console-ready')));

    const telemetry = (await controller.evalExpression(`window.__cbhEvents`)) as {
      moves: number;
      trustedMoves: number;
      wheels: number;
      clicks: number;
    };
    assert.ok(telemetry.trustedMoves >= 15, `expected smooth human mousemoves, got ${telemetry.trustedMoves}`);
    assert.ok(telemetry.wheels >= 3, `expected smooth human wheel ticks, got ${telemetry.wheels}`);
    assert.ok(telemetry.clicks >= 4, `expected trusted clicks, got ${telemetry.clicks}`);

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

    const status = await client.call<{ value: string }>('get', {
      what: 'text',
      target: 'css:#status',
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

test('MCP stdio server responds to initialize and tools/list with full browser_* toolset', async () => {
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

    for (const expected of [
      'browser_open',
      'browser_snapshot',
      'browser_click',
      'browser_drag',
      'browser_select',
      'browser_check',
      'browser_upload',
      'browser_dialog',
      'browser_get',
      'browser_state',
      'browser_console',
      'browser_type',
      'browser_search',
      'browser_scroll',
      'browser_wait',
      'browser_screenshot',
    ]) {
      assert.ok(names.includes(expected), `missing MCP tool ${expected}`);
    }
  } finally {
    proc.kill();
  }
});
