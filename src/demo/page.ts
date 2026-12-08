import http from 'node:http';

const IFRAME_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <style>
    body {
      margin: 0;
      padding: 14px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: #0f172a;
      color: #e2e8f0;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    button {
      background: #0ea5e9;
      color: #082f49;
      border: 0;
      border-radius: 8px;
      padding: 8px 14px;
      font-weight: 600;
      cursor: pointer;
    }
  </style>
</head>
<body>
  <span id="frame-status">Embedded iframe ready</span>
  <button id="frame-btn" type="button">Iframe Action</button>
  <script>
    document.getElementById('frame-btn').addEventListener('click', () => {
      document.getElementById('frame-status').textContent = 'Iframe button clicked!';
      window.parent.postMessage({ type: 'iframe-clicked' }, '*');
    });
  </script>
</body>
</html>`;

const DEMO_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>cursor-browser-human — Live Demo Playground</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0b1120;
      --card: #111a2e;
      --border: #243352;
      --accent: #38bdf8;
      --text: #e2e8f0;
      --muted: #94a3b8;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: radial-gradient(circle at top, #132242 0%, var(--bg) 60%);
      color: var(--text);
      min-height: 1900px;
      padding: 36px 24px 120px;
    }
    .wrap { max-width: 860px; margin: 0 auto; }
    h1 { margin: 0 0 8px; font-size: 28px; letter-spacing: -0.02em; }
    p.sub { margin: 0 0 24px; color: var(--muted); }
    .search-box {
      display: flex;
      gap: 10px;
      background: var(--card);
      border: 1px solid var(--border);
      padding: 12px;
      border-radius: 14px;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.35);
    }
    input[type="search"], select {
      background: #091020;
      border: 1px solid #304266;
      border-radius: 10px;
      color: var(--text);
      padding: 10px 14px;
      font-size: 15px;
      outline: none;
    }
    input[type="search"] { flex: 1; }
    input[type="search"]:focus, select:focus {
      border-color: var(--accent);
      box-shadow: 0 0 0 3px rgba(56, 189, 248, 0.25);
    }
    button {
      background: #0284c7;
      color: #fff;
      border: 0;
      border-radius: 10px;
      padding: 10px 18px;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
      transition: background 150ms ease, transform 80ms ease;
    }
    button:hover { background: #0ea5e9; }
    button:active { transform: scale(0.97); }
    .status {
      margin: 16px 0;
      padding: 12px 16px;
      border-radius: 10px;
      border: 1px solid var(--border);
      background: rgba(15, 23, 42, 0.75);
      color: #bae6fd;
      min-height: 44px;
    }
    .controls {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
      gap: 12px;
      margin: 16px 0;
    }
    .card {
      padding: 16px;
      border-radius: 12px;
      border: 1px solid var(--border);
      background: var(--card);
      transition: border-color 150ms ease;
    }
    .card:hover { border-color: var(--accent); }
    .drag-row { display: flex; gap: 16px; align-items: center; margin-top: 12px; }
    .drag-box {
      padding: 12px 18px;
      border-radius: 10px;
      background: #1d4ed8;
      color: #fff;
      font-weight: 600;
      user-select: none;
      cursor: grab;
    }
    .drop-zone {
      flex: 1;
      padding: 14px;
      border: 2px dashed #38bdf8;
      border-radius: 10px;
      text-align: center;
      color: #bae6fd;
    }
    iframe {
      width: 100%;
      height: 68px;
      border: 1px solid var(--border);
      border-radius: 12px;
      margin-top: 14px;
    }
    .spacer {
      height: 460px;
      display: flex;
      align-items: center;
      justify-content: center;
      color: var(--muted);
      border: 1px dashed var(--border);
      border-radius: 12px;
      margin: 28px 0;
    }
  </style>
</head>
<body>
  <div class="wrap">
    <h1>cursor-browser-human</h1>
    <p class="sub">Full Chrome interaction playground — glowing cursor, typing, dropdowns, checkboxes, drag, upload, iframes & dialogs.</p>

    <form id="search-form" class="search-box">
      <input id="q" name="q" type="search" placeholder="Search anything like a human..." aria-label="Search input" />
      <button id="search-btn" type="submit">Search</button>
    </form>

    <div id="status" class="status">Waiting for human cursor interaction...</div>

    <div class="controls">
      <div class="card">
        <label for="engine-select" style="display:block;margin-bottom:8px;">Mode Selector</label>
        <select id="engine-select" aria-label="Mode Selector">
          <option value="human">Human Speed</option>
          <option value="turbo">Turbo Speed</option>
          <option value="relaxed">Relaxed Speed</option>
        </select>
      </div>

      <div class="card" style="display:flex;align-items:center;gap:10px;">
        <input id="agree-box" type="checkbox" aria-label="Enable visible trail" />
        <label for="agree-box">Enable visible trail</label>
      </div>

      <div class="card">
        <label for="file-input" style="display:block;margin-bottom:8px;">Upload File</label>
        <input id="file-input" type="file" aria-label="Upload File" />
      </div>

      <div class="card" style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
        <button id="alert-btn" type="button">Trigger Confirm</button>
        <button id="async-btn" type="button">Load Async Badge</button>
      </div>
    </div>

    <div class="card">
      <strong>Pointer Drag &amp; Drop</strong>
      <div class="drag-row">
        <div id="drag-source" class="drag-box" role="button" tabindex="0">Drag Me</div>
        <div id="drop-target" class="drop-zone" role="region" aria-label="Drop Target">Drop Here</div>
      </div>
    </div>

    <iframe id="nested-frame" title="Nested Interactive Frame" src="/iframe"></iframe>

    <div id="results" style="display:grid;gap:12px;margin-top:16px;"></div>

    <div class="spacer">Scroll down zone — cursor scrolls smoothly via real mouseWheel ticks</div>

    <div class="card" style="display:flex;justify-content:space-between;align-items:center;">
      <div>
        <strong>Bottom Action Target</strong>
        <div style="color:#94a3b8;font-size:14px;">Reached only after smooth human wheel scrolling</div>
      </div>
      <button id="confirm-btn" type="button">Confirm Action</button>
    </div>
  </div>

  <script>
    const statusEl = document.getElementById('status');
    const inputEl = document.getElementById('q');
    const resultsEl = document.getElementById('results');

    document.getElementById('search-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const val = inputEl.value.trim();
      statusEl.textContent = 'Searched for: "' + val + '"';
      const card = document.createElement('div');
      card.className = 'card';
      card.textContent = 'Result: ' + (val || '(empty)');
      resultsEl.prepend(card);
    });

    document.getElementById('engine-select').addEventListener('change', (e) => {
      statusEl.textContent = 'Selected mode: ' + e.target.value;
    });

    document.getElementById('agree-box').addEventListener('change', (e) => {
      statusEl.textContent = 'Checkbox state: ' + String(e.target.checked);
    });

    document.getElementById('file-input').addEventListener('change', (e) => {
      const f = e.target.files && e.target.files[0];
      statusEl.textContent = f ? 'Uploaded file: ' + f.name : 'No file';
    });

    document.getElementById('alert-btn').addEventListener('click', () => {
      const ok = window.confirm('Proceed with human cursor action?');
      statusEl.textContent = 'Confirm result: ' + String(ok);
    });

    document.getElementById('async-btn').addEventListener('click', () => {
      setTimeout(() => {
        const badge = document.createElement('div');
        badge.className = 'card';
        badge.id = 'async-badge';
        badge.textContent = 'Async Badge Ready';
        resultsEl.prepend(badge);
      }, 280);
    });

    // Pointer-based drag tracking (works cleanly with real CDP mousePressed -> mouseMoved -> mouseReleased)
    let dragging = false;
    const dragSrc = document.getElementById('drag-source');
    const dropZone = document.getElementById('drop-target');
    dragSrc.addEventListener('mousedown', () => { dragging = true; });
    window.addEventListener('mouseup', (e) => {
      if (!dragging) return;
      dragging = false;
      const r = dropZone.getBoundingClientRect();
      if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) {
        dropZone.textContent = 'Dropped Successfully!';
        statusEl.textContent = 'Pointer drag completed!';
      }
    });

    window.addEventListener('message', (e) => {
      if (e.data && e.data.type === 'iframe-clicked') {
        statusEl.textContent = 'Received click from iframe!';
      }
    });

    document.getElementById('confirm-btn').addEventListener('click', () => {
      statusEl.textContent = 'Bottom "Confirm Action" button clicked by human cursor!';
      document.getElementById('confirm-btn').textContent = 'Confirmed!';
    });
  </script>
</body>
</html>`;

const ADVANCED_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>cursor-browser-human — Advanced Test Fixture</title>
  <style>
    body { font-family: sans-serif; background: #0f172a; color: #e2e8f0; padding: 24px; }
    .row { display: flex; gap: 12px; align-items: center; margin: 10px 0; }
    .overlay-wrap { position: relative; width: 280px; height: 64px; margin: 16px 0; }
    #occluded-btn { position: absolute; inset: 0; width: 100%; height: 100%; }
    #cookie-overlay {
      position: absolute; inset: 0; background: rgba(239, 68, 68, 0.92);
      color: #fff; display: flex; align-items: center; justify-content: space-between;
      padding: 8px 12px; z-index: 10; border-radius: 8px;
    }
    @media (prefers-color-scheme: dark) {
      #media-indicator { color: #38bdf8; }
    }
  </style>
</head>
<body>
  <article>
    <h1>Reader Mode Article Title</h1>
    <p>This is clean reader-mode content about visible human browser automation in Chrome.</p>
  </article>

  <div id="adv-status">ready</div>

  <div id="row-1" class="row"><span>Row 1</span><button type="button">Edit</button></div>
  <div id="row-2" class="row"><span>Row 2</span><button type="button">Edit</button></div>

  <fancy-widget id="shadow-host"></fancy-widget>

  <div class="overlay-wrap">
    <button id="occluded-btn" type="button">Covered Action</button>
    <div id="cookie-overlay">
      <span>Cookie Banner</span>
      <button id="dismiss-cookie" type="button">Accept Cookies</button>
    </div>
  </div>

  <div class="row">
    <a id="dl-link" href="/download-sample" download="cbh-report.txt">Download Report</a>
    <a id="dl-traversal" href="/download-traversal">Download Traversal</a>
    <button id="delete-btn" type="button">Delete Account</button>
    <button id="fetch-btn" type="button">Fetch Mock API</button>
  </div>

  <div id="wrap-blocker" class="row">
    <button id="pe-none-btn" type="button" style="pointer-events:none;">Non-Clickable Child</button>
  </div>

  <div id="media-indicator">theme-check</div>

  <script>
    const status = document.getElementById('adv-status');
    document.querySelector('#row-1 button').addEventListener('click', () => { status.textContent = 'edited-row-1'; });
    document.querySelector('#row-2 button').addEventListener('click', () => { status.textContent = 'edited-row-2'; });

    class FancyWidget extends HTMLElement {
      constructor() {
        super();
        const sr = this.attachShadow({ mode: 'open' });
        sr.innerHTML = '<button id="shadow-btn" type="button" style="padding:8px 14px;">Shadow Click Me</button>';
        sr.getElementById('shadow-btn').addEventListener('click', () => {
          status.textContent = 'shadow-clicked';
        });
      }
    }
    customElements.define('fancy-widget', FancyWidget);

    document.getElementById('dismiss-cookie').addEventListener('click', () => {
      document.getElementById('cookie-overlay').remove();
      status.textContent = 'cookie-dismissed';
    });
    document.getElementById('occluded-btn').addEventListener('click', () => {
      status.textContent = 'occluded-btn-clicked';
    });
    document.getElementById('delete-btn').addEventListener('click', () => {
      status.textContent = 'deleted-account';
    });
    document.getElementById('fetch-btn').addEventListener('click', async () => {
      const r = await fetch('/api/hello');
      const d = await r.json();
      status.textContent = 'api:' + JSON.stringify(d);
    });
  </script>
</body>
</html>`;

/** Starts a local interactive HTML demo server (including nested iframe & advanced fixtures) for offline testing. */
export async function startDemoPageServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    if (req.url === '/download-sample') {
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': 'attachment; filename="cbh-report.txt"',
      });
      res.end('cursor-browser-human downloaded report payload');
      return;
    }
    if (req.url === '/download-traversal') {
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': 'attachment; filename="../../escaped-evil.txt"',
      });
      res.end('traversal-sanitized');
      return;
    }
    if (req.url === '/api/hello') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ mocked: false, source: 'server' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    if (req.url === '/iframe') {
      res.end(IFRAME_HTML);
      return;
    }
    if (req.url === '/advanced') {
      res.end(ADVANCED_HTML);
      return;
    }
    res.end(DEMO_HTML);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to start demo HTTP server');
  }

  return {
    url: `http://127.0.0.1:${addr.port}/`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
