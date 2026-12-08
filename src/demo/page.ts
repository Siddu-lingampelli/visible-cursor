import http from 'node:http';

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
      min-height: 1800px;
      padding: 40px 24px 120px;
    }
    .wrap {
      max-width: 820px;
      margin: 0 auto;
    }
    h1 {
      margin: 0 0 8px;
      font-size: 28px;
      letter-spacing: -0.02em;
    }
    p.sub {
      margin: 0 0 28px;
      color: var(--muted);
    }
    .search-box {
      display: flex;
      gap: 10px;
      background: var(--card);
      border: 1px solid var(--border);
      padding: 12px;
      border-radius: 14px;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.35);
    }
    input[type="search"] {
      flex: 1;
      background: #091020;
      border: 1px solid #304266;
      border-radius: 10px;
      color: var(--text);
      padding: 12px 14px;
      font-size: 16px;
      outline: none;
      transition: border-color 150ms ease, box-shadow 150ms ease;
    }
    input[type="search"]:focus {
      border-color: var(--accent);
      box-shadow: 0 0 0 3px rgba(56, 189, 248, 0.25);
    }
    button {
      background: #0284c7;
      color: #fff;
      border: 0;
      border-radius: 10px;
      padding: 12px 20px;
      font-size: 15px;
      font-weight: 600;
      cursor: pointer;
      transition: background 150ms ease, transform 80ms ease;
    }
    button:hover {
      background: #0ea5e9;
    }
    button:active {
      transform: scale(0.97);
    }
    .status {
      margin: 18px 0;
      padding: 12px 16px;
      border-radius: 10px;
      border: 1px solid var(--border);
      background: rgba(15, 23, 42, 0.75);
      color: #bae6fd;
      min-height: 44px;
    }
    .results {
      display: grid;
      gap: 14px;
      margin-top: 24px;
    }
    .card {
      padding: 18px;
      border-radius: 12px;
      border: 1px solid var(--border);
      background: var(--card);
      transition: border-color 150ms ease, transform 150ms ease;
    }
    .card:hover {
      border-color: var(--accent);
      transform: translateY(-2px);
    }
    .spacer {
      height: 520px;
      display: flex;
      align-items: center;
      justify-content: center;
      color: var(--muted);
      border: 1px dashed var(--border);
      border-radius: 12px;
      margin: 36px 0;
    }
  </style>
</head>
<body>
  <div class="wrap">
    <h1>cursor-browser-human</h1>
    <p class="sub">Watch the glowing cursor glide, focus, type letter-by-letter, scroll, and click inside Chrome.</p>

    <form id="search-form" class="search-box">
      <input id="q" name="q" type="search" placeholder="Search anything like a human..." aria-label="Search input" />
      <button id="search-btn" type="submit">Search</button>
    </form>

    <div id="status" class="status">Waiting for human cursor interaction...</div>

    <div id="results" class="results">
      <div class="card"><strong>Tip:</strong> Hover states and click ripples respond to real trusted CDP pointer events.</div>
      <div class="card"><strong>Notice:</strong> Your physical mouse stays completely free while Chrome is driven.</div>
    </div>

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
      card.innerHTML = '<strong>Result:</strong> ' + (val || '(empty)') + ' — submitted via human cursor & keyboard';
      resultsEl.prepend(card);
    });

    document.getElementById('confirm-btn').addEventListener('click', () => {
      statusEl.textContent = 'Bottom "Confirm Action" button clicked by human cursor!';
      document.getElementById('confirm-btn').textContent = 'Confirmed!';
    });
  </script>
</body>
</html>`;

/** Starts a local interactive HTML demo page for testing visible cursor actions offline. */
export async function startDemoPageServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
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
