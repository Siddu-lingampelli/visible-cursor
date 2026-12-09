import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runAgentTask } from '../agent/loop.js';
import { replayFlow, saveRecordedFlow } from '../agent/replay.js';
import { HumanBrowserController } from '../browser/controller.js';
import { CURSOR_HOST_ID } from '../cursor/overlay.js';
import { DaemonClient } from '../daemon/client.js';
import { dispatchControllerAction } from '../daemon/server.js';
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

test('MCP stdio server defaults to lean browser_exec and supports --full-tools', async () => {
  const cliPath = path.join(distDir, 'cli.js');
  const inspectTools = async (extraArgs: string[]): Promise<string[]> => {
    const proc = spawn(process.execPath, [cliPath, 'mcp', ...extraArgs], {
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
        } catch {}
      }
    });
    const sendMsg = (msg: Record<string, unknown>) => proc.stdin.write(`${JSON.stringify(msg)}\n`);
    const waitForId = async (id: number) => {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const found = responses.find((r) => r.id === id);
        if (found) return found;
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error(`Timed out waiting for MCP response id=${id}`);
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
      const initResp = await waitForId(1);
      assert.ok(initResp.result);
      sendMsg({ jsonrpc: '2.0', method: 'notifications/initialized' });
      sendMsg({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
      const listResp = await waitForId(2);
      const tools = (listResp.result as { tools?: Array<{ name: string }> })?.tools ?? [];
      return tools.map((t) => t.name);
    } finally {
      proc.kill();
    }
  };

  // Default compact mode: 5 core tools (browser_exec, browser_batch, browser_snapshot, browser_screenshot, browser_close)
  const compactTools = await inspectTools([]);
  assert.deepEqual(compactTools, [
    'browser_exec',
    'browser_batch',
    'browser_snapshot',
    'browser_screenshot',
    'browser_close',
  ]);

  // --mcp-single mode: single browser_exec tool
  const singleTools = await inspectTools(['--mcp-single']);
  assert.deepEqual(singleTools, ['browser_exec']);

  // --full-tools mode: exposes browser_exec, browser_batch, browser_wait_for_human plus granular tools
  const fullTools = await inspectTools(['--full-tools']);
  for (const expected of [
    'browser_exec',
    'browser_batch',
    'browser_wait_for_human',
    'browser_open',
    'browser_snapshot',
    'browser_click',
    'browser_find',
    'browser_read',
    'browser_download',
    'browser_pdf',
    'browser_clipboard',
    'browser_set_env',
    'browser_network_route',
    'browser_diff',
    'browser_record',
    'browser_confirm',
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
    assert.ok(fullTools.includes(expected), `missing MCP tool ${expected}`);
  }
});

test('MCP browser_exec/browser_batch reject eval and confirm over real stdio; daemon rejects unauthenticated requests', async () => {
  const cliPath = path.join(distDir, 'cli.js');
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cbh-mcp-sec-'));
  const prevHome = process.env.CURSOR_BROWSER_HOME;
  process.env.CURSOR_BROWSER_HOME = tempHome;

  // Start a real daemon session so raw HTTP can be probed against its port/token.
  const { DaemonClient } = await import('../daemon/client.js');
  const client = new DaemonClient('mcp-sec-test');
  let meta: Awaited<ReturnType<DaemonClient['ensureStarted']>> | undefined;
  const proc = spawn(process.execPath, [cliPath, 'mcp'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, CURSOR_BROWSER_HOME: tempHome },
  });
  try {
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
        } catch {}
      }
    });
    const sendMsg = (msg: Record<string, unknown>) => proc.stdin.write(`${JSON.stringify(msg)}\n`);
    const waitForId = async (id: number) => {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const found = responses.find((r) => r.id === id);
        if (found) return found;
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error(`Timed out waiting for MCP response id=${id}`);
    };
    const callTool = async (id: number, name: string, args: Record<string, unknown>) => {
      sendMsg({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name, arguments: args },
      });
      const resp = await waitForId(id);
      const content = (resp.result as { content?: Array<{ text?: string }> })?.content ?? [];
      return content.map((c) => c.text ?? '').join('\n');
    };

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
    assert.ok((await waitForId(1)).result);
    sendMsg({ jsonrpc: '2.0', method: 'notifications/initialized' });

    // browser_exec: eval + confirm + deny are refused before any daemon round-trip.
    const evalText = await callTool(2, 'browser_exec', {
      action: 'eval',
      params: { expression: '1+1' },
      session: 'mcp-sec-test',
    });
    assert.match(evalText, /Blocked.*eval/);

    const confirmText = await callTool(3, 'browser_exec', {
      action: 'confirm',
      params: { id: 'conf-1' },
      session: 'mcp-sec-test',
    });
    assert.match(confirmText, /Blocked.*confirm/);

    // browser_batch: a blocked step refuses the whole batch up front.
    const batchText = await callTool(4, 'browser_batch', {
      steps: [
        { action: 'open', args: { url: 'about:blank' } },
        { action: 'deny', args: { id: 'conf-1' } },
      ],
      session: 'mcp-sec-test',
    });
    assert.match(batchText, /Blocked.*deny/);

    // Daemon HTTP gate: no token -> 403; wrong token -> 403; Origin header -> 403; valid token -> 200.
    meta = await client.ensureStarted({ session: 'mcp-sec-test' });
    assert.ok(meta.token && /^[0-9a-f]{64}$/.test(meta.token), 'daemon must issue a 64-hex token');

    const health = async (headers: Record<string, string>) =>
      fetch(`http://127.0.0.1:${meta!.daemonPort}/health`, { headers });

    assert.equal((await health({})).status, 403);
    assert.equal((await health({ Authorization: `Bearer ${'0'.repeat(64)}` })).status, 403);
    assert.equal(
      (await health({ Authorization: `Bearer ${meta.token}`, Origin: 'https://evil.example.com' })).status,
      403
    );
    assert.equal((await health({ Authorization: `Bearer ${meta.token}` })).status, 200);
  } finally {
    proc.kill();
    await client.closeIfRunning().catch(() => {});
    if (prevHome === undefined) {
      delete process.env.CURSOR_BROWSER_HOME;
    } else {
      process.env.CURSOR_BROWSER_HOME = prevHome;
    }
    fs.rmSync(tempHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
});

test('live Chrome verifies Shadow DOM, occlusion hit-test, semantic nth/within find, downloads, PDF, reader, clipboard, network mock, emulation, diff, recording, and security guardrails', async () => {
  const demo = await startDemoPageServer();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cbh-adv-'));
  const prevHome = process.env.CURSOR_BROWSER_HOME;
  process.env.CURSOR_BROWSER_HOME = tempRoot;

  const controller = new HumanBrowserController();
  try {
    await controller.start({
      session: 'e2e-advanced',
      userDataDir: path.join(tempRoot, 'profile'),
      speed: 3.0,
      width: 1200,
      height: 820,
      securityPolicy: {
        allowedDomains: ['127.0.0.1'],
        guardDestructive: true,
      },
    });

    // Domain guardrail blocks unauthorized external domain
    await assert.rejects(() => controller.open('https://example.org'), /allowedDomains/);

    const advUrl = `${demo.url}advanced`;
    await controller.open(advUrl);
    await controller.snapshot();

    // 1. Reader mode text extraction
    const reader = await controller.read();
    assert.ok(reader.text.includes('Reader Mode Article Title'));
    assert.ok(reader.wordCount >= 10);

    // 2. Shadow DOM piercing (both via snapshot/click and CSS fallback)
    await controller.click('Shadow Click Me', { speed: 3.0 });
    assert.equal(await controller.getInfo('text', 'css:#adv-status'), 'shadow-clicked');

    // 3. Semantic find with nth and parent container scope (`within`)
    const find2 = await controller.find({ by: 'role', value: 'button:Edit', nth: 1 }, 'click', { speed: 3.0 });
    assert.equal(find2.totalMatches, 2);
    assert.equal(find2.matchedIndex, 1);
    assert.equal(await controller.getInfo('text', 'css:#adv-status'), 'edited-row-2');

    await controller.find({ by: 'role', value: 'button:Edit', within: '#row-1' }, 'click', { speed: 3.0 });
    assert.equal(await controller.getInfo('text', 'css:#adv-status'), 'edited-row-1');

    // 4. Click occlusion detection: #occluded-btn is covered by #cookie-overlay (or one of its child elements)
    await assert.rejects(
      () => controller.click('css:#occluded-btn', { speed: 3.0 }),
      /occluded by <.*(cookie-overlay|dismiss-cookie|Cookie Banner|Accept Cookies)/
    );
    await controller.click('Accept Cookies', { speed: 3.0 });
    assert.equal(await controller.getInfo('text', 'css:#adv-status'), 'cookie-dismissed');
    await controller.click('css:#occluded-btn', { speed: 3.0 });
    assert.equal(await controller.getInfo('text', 'css:#adv-status'), 'occluded-btn-clicked');

    // 4b. Occlusion check rejects target with pointer-events:none instead of false-passing via ancestor hit.contains(this)
    await assert.rejects(
      () => controller.click('css:#pe-none-btn', { speed: 3.0 }),
      /pointer-events:none|occluded/
    );

    // 5. Destructive action gating + confirmPendingAction
    await assert.rejects(
      () => controller.click('Delete Account', { speed: 3.0 }),
      /Confirmation required \(conf-1\)/
    );
    await controller.confirmPendingAction('conf-1');
    assert.equal(await controller.getInfo('text', 'css:#adv-status'), 'deleted-account');

    // 6. Snapshot diff detects DOM change after clicking
    const diff = await controller.diffSnapshot();
    assert.equal(diff.changed, true);

    // 7. Network interception / stubbing via Fetch.enable
    await controller.routeNetwork({
      urlPattern: '**/api/hello',
      status: 200,
      body: JSON.stringify({ mocked: true, via: 'cbh' }),
    });
    await controller.click('Fetch Mock API', { speed: 3.0 });
    await controller.waitFor({ text: 'api:{"mocked":true,"via":"cbh"}', timeoutMs: 3000 });
    await controller.unrouteNetwork();

    // 8. File download tracking & directory-traversal sanitization
    const dlPath = path.join(tempRoot, 'downloaded-report.txt');
    const dl = await controller.download('Download Report', dlPath, { speed: 3.0 });
    assert.equal(dl.state, 'completed');
    assert.equal(fs.readFileSync(dl.filePath, 'utf8'), 'cursor-browser-human downloaded report payload');

    const dlSafeDir = path.join(tempRoot, 'safe-dl');
    const dlTrav = await controller.download('Download Traversal', dlSafeDir, { speed: 3.0 });
    assert.equal(dlTrav.state, 'completed');
    assert.equal(path.dirname(path.resolve(dlTrav.filePath)), path.resolve(dlSafeDir));
    assert.ok(path.basename(dlTrav.filePath).endsWith('escaped-evil.txt'));

    // 9. PDF export & Clipboard
    const pdfPath = path.join(tempRoot, 'page.pdf');
    const pdfRes = await controller.pdf(pdfPath);
    assert.ok(pdfRes.bytes > 1000);
    assert.equal(fs.readFileSync(pdfPath).subarray(0, 5).toString('utf8'), '%PDF-');

    await controller.clipboard('write', 'cbh-clipboard-ok');
    const clip = await controller.clipboard('read');
    assert.equal(clip.text, 'cbh-clipboard-ok');

    // 10. Environment emulation (mobile viewport + dark mode + timezone + geo)
    await controller.setViewport(390, 844, 2, true);
    await controller.setMedia('dark', true);
    await controller.setTimezone('Asia/Tokyo');
    await controller.setGeo(35.6762, 139.6503);
    assert.equal(await controller.evalExpression('window.innerWidth'), 390);
    assert.equal(
      await controller.evalExpression(`window.matchMedia('(prefers-color-scheme: dark)').matches`),
      true
    );

    // 11. Screencast GIF recording + encrypted state + vault entry
    const gifPath = path.join(tempRoot, 'walkthrough.gif');
    await controller.recordStart(gifPath, 10);
    await controller.moveCursorTo(180, 220, { speed: 3.0 });
    const rec = await controller.recordStop();
    assert.ok(rec.frameCount >= 1);
    assert.equal(rec.encodedVideo, true);
    assert.equal(fs.readFileSync(gifPath).subarray(0, 6).toString('utf8'), 'GIF89a');

    const encStatePath = path.join(tempRoot, 'enc-state.json');
    await controller.storage('local', 'set', 'vault_k', 'v99');
    const savedState = await controller.saveState(encStatePath, 'vault-pass');
    assert.equal(savedState.encrypted, true);
    await controller.storage('local', 'clear');
    const loadedState = await controller.loadState(encStatePath, 'vault-pass');
    assert.equal(loadedState.originRestored, true);
    assert.equal(await controller.storage('local', 'get', 'vault_k'), 'v99');

    controller.authSave('demo-login', advUrl, 'alice', 's3cr3t', 'vault-pass');
    assert.ok(controller.authList().includes('demo-login'));
    assert.equal(controller.authDelete('demo-login'), true);
  } finally {
    await controller.close();
    await demo.close();
    if (prevHome === undefined) {
      delete process.env.CURSOR_BROWSER_HOME;
    } else {
      process.env.CURSOR_BROWSER_HOME = prevHome;
    }
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
});

test('live Chrome headless + fast mode runs browser_batch, waitForHuman handoff, and zero-LLM replayFlow', async () => {
  const demo = await startDemoPageServer();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cbh-v4-'));
  const controller = new HumanBrowserController();

  try {
    await controller.start({
      session: 'e2e-v4',
      userDataDir: path.join(tempRoot, 'profile'),
      headless: true,
      mode: 'fast',
      width: 1200,
      height: 800,
    });
    assert.deepEqual(controller.getMode(), { mode: 'fast', headless: true });

    // 1. Multi-step browser_batch in headless + fast mode
    const batchRes = await dispatchControllerAction(controller, 'batch', {
      steps: [
        { action: 'open', args: { url: demo.url } },
        { action: 'type', args: { target: 'Search input', text: 'fast batch query', clear: true } },
        { action: 'click', args: { target: 'Confirm Action' } },
      ],
    });
    assert.equal(batchRes.executed, 3);
    const inputVal = await controller.getInfo('value', 'Search input');
    assert.equal(inputVal, 'fast batch query');

    // 2. Human-in-the-Loop (HITL) waitForHuman injects banner and auto-resumes on expected text
    const timer = setTimeout(() => {
      void controller.evalExpression(`(() => {
        const banner = document.getElementById('__cbh_hitl_banner__');
        window.__cbhSawBanner = Boolean(banner);
        const s = document.getElementById('status');
        if (s) s.textContent = 'hitl-complete';
      })()`);
    }, 350);

    const handoff = await controller.waitForHuman({
      prompt: 'Complete verification to resume',
      waitForText: 'hitl-complete',
      timeoutMs: 5000,
    });
    clearTimeout(timer);
    assert.equal(handoff.resumedBy, 'text');
    assert.equal(await controller.evalExpression('window.__cbhSawBanner'), true);
    assert.equal(await controller.evalExpression(`Boolean(document.getElementById('__cbh_hitl_banner__'))`), false);

    // 3. Record structured flow from agent run & replay deterministically with zero LLM calls and {{vars}}
    const recordedFlowPath = path.join(tempRoot, 'search-flow.json');
    let agentTurn = 0;
    const runRes = await runAgentTask(
      {
        goal: 'Fill demo search input',
        controller,
        maxSteps: 4,
        visionMode: 'auto',
        saveFlowPath: recordedFlowPath,
      },
      undefined,
      async () => {
        agentTurn++;
        if (agentTurn === 1) {
          return {
            toolCalls: [
              {
                id: 'r1',
                name: 'browser_type',
                args: { target: 'Search input', text: 'recorded query', clear: true },
              },
            ],
          };
        }
        return {
          toolCalls: [{ id: 'r2', name: 'finish_task', args: { summary: 'Typed recorded query.' } }],
        };
      }
    );
    assert.equal(runRes.flowPath, recordedFlowPath);

    // Parameterize flow with {{searchText}} and replay without any LLM
    const templateFlow = JSON.parse(fs.readFileSync(recordedFlowPath, 'utf8'));
    templateFlow.steps[0].args.text = '{{searchText}}';
    saveRecordedFlow(recordedFlowPath, templateFlow);

    const replayRes = await replayFlow(recordedFlowPath, {
      controller,
      mode: 'fast',
      vars: { searchText: 'zero-llm replay success' },
    });
    assert.equal(replayRes.ok, true);
    assert.equal(replayRes.llmCalls, 0);
    assert.equal(replayRes.healedSteps, 0);
    assert.equal(await controller.getInfo('value', 'Search input'), 'zero-llm replay success');
  } finally {
    await controller.close();
    await demo.close();
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
});
