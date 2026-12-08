# cursor-browser-human (`cbh`)

Complete, visible, human-like browser automation strictly for **Chrome / Chromium**.

Instead of invisible `page.click()` / DOM-teleport actions, `cursor-browser-human`:
- Reads Chrome's visible interactive elements in **top-to-bottom reading order**, piercing **open Shadow DOM**, **same-origin nested iframes**, and **out-of-process `<iframe>`s** over persistent **CDP WebSockets**.
- Performs **every action visibly on screen** with an isolated **glowing pointer cursor** inside Chrome:
  - Curved **cubic Bezier + minimum-jerk** cursor movement (Fitts's-Law pacing)
  - Multi-point **hit-test occlusion checks** (`document.elementFromPoint`) so modals, banners, and `pointer-events: none` traps fail clearly instead of silent misclicks
  - Automatic scrollable-panel detection for split-pane SPAs (e.g., Google Maps, Slack, Gmail)
  - Character-by-character human keystroke cadence (`Ctrl+A` -> `Backspace` -> natural typing)
  - Visible drag-and-drop, `<select>` / ARIA combobox selection, checkboxes, file uploads, download tracking, PDF export, reader-mode extraction, clipboard control, network mocking/blocking, environment emulation, snapshot diffs, and `.mp4`/`.webm`/`.gif` screencast recording
  - Keeps your **physical Windows mouse completely free** while Chrome is automated!

## Quick Start

```bash
npm install
npm run build

# Watch the glowing cursor run live in a real visible Chrome window (works offline):
node dist/cli.js demo
```

Or link the global CLI (`cursor-browser` / `cbh`):

```bash
npm link
cursor-browser demo
```

## CLI Commands

### Navigation & Inspection
```bash
cursor-browser open https://duckduckgo.com
cursor-browser snapshot [-a]
cursor-browser read
cursor-browser get <text|html|value|attr|url|title> [target] [--attr name]
cursor-browser highlight @e3
cursor-browser screenshot ./page.png --annotate [--full]
cursor-browser pdf ./page.pdf [--landscape]
cursor-browser diff snapshot
cursor-browser diff url https://example.com https://example.org
cursor-browser back | forward | reload
cursor-browser tabs
cursor-browser tab new [url] | tab switch <index> | tab close [index]
```

### Visible Human Cursor Actions
```bash
cursor-browser search "mechanical keyboard" --url https://www.amazon.in
cursor-browser click @e3 [--force] [--confirm]
cursor-browser dblclick @e3
cursor-browser rightclick @e3
cursor-browser hover @e3
cursor-browser find <role|text|label|placeholder|testid|css> <value> [click|hover|type|check|uncheck|text] [--nth N] [--within sel]
cursor-browser drag "Drag Me" "Drop Target"
cursor-browser type "Search" "hello world" --clear --submit
cursor-browser select "Country" "India" [--by auto|value|label]
cursor-browser check "Accept terms" | uncheck "Subscribe"
cursor-browser upload "Upload File" ./resume.pdf
cursor-browser download "Download Report" ./downloads/report.txt
cursor-browser scroll down 600 [--target "css:[role='feed']"]
cursor-browser press Enter
cursor-browser wait 1000 | wait "Loaded" | wait --text "Ready" | wait --url "**/home" | wait --idle
```

### Clipboard, Environment, Network & Recording
```bash
cursor-browser clipboard write "hello"
cursor-browser clipboard read
cursor-browser set viewport 390 844 --mobile --scale 2
cursor-browser set geo 17.49 78.39
cursor-browser set timezone Asia/Kolkata
cursor-browser set media dark --reduced-motion
cursor-browser network log [--filter api]
cursor-browser network route "**/api/user" --status 200 --body '{"ok":true}'
cursor-browser network unroute
cursor-browser network block "*doubleclick*" "*analytics*"
cursor-browser network body <requestId>
cursor-browser record start ./walkthrough.mp4 --fps 12   # supports .mp4, .webm, .gif, or directory
cursor-browser record stop
```

### State, Encrypted Auth Vault, Security & Debugging
```bash
cursor-browser dialog <status|accept|dismiss> [promptText]
cursor-browser cookies <get|set|clear> [json]
cursor-browser storage <local|session> <get|set|clear> [key] [value]
cursor-browser state save ./auth.json [--encrypt passphrase]
cursor-browser state load ./auth.json [--encrypt passphrase]
cursor-browser auth save myapp https://example.com/login alice s3cr3t --vault-key mypass
cursor-browser auth login myapp --vault-key mypass
cursor-browser auth list | auth delete myapp
cursor-browser confirm <id> | deny <id>
cursor-browser console [--clear] | errors [--clear]
cursor-browser sessions | close
```

### Global Launch & Security Flags
- `--session <name>` — Isolated Chrome session & persistent profile (default: `default`)
- `--speed <multiplier>` — Speed multiplier (`1.0` natural human speed, `2.0` faster, `0.6` slower)
- `--cdp <port>` / `--auto-connect` — Attach to an already running Chrome instance
- `--no-auto-dialog` — Keep JS `alert`/`confirm`/`prompt` dialogs open for explicit `dialog accept|dismiss`
- `--proxy <url>` / `--proxy-bypass <hosts>` — Launch Chrome behind an HTTP/SOCKS proxy
- `--allowed-domains <csv>` / `--blocked-domains <csv>` — Restrict navigation to permitted domains (supports `*.domain`)
- `--guard-destructive` / `--confirm-actions <csv>` — Gate destructive clicks (`Delete`, `Pay`, `Checkout`, etc.) behind `confirm <id>` / `deny <id>`
- `--chrome-path <path>` / `--profile <dir>` / `--width <px>` / `--height <px>` / `--json`

## Autonomous Agent Loop (`run`)

Set any supported API key (`GEMINI_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, or `OLLAMA_HOST`) in `.env` or your environment:

```bash
cursor-browser run "open amazon.in, search mechanical keyboard, and open the 3rd mechanical keyboard product"
cursor-browser run "find pricing on example.com" --vision --max-steps 20
```

*(Default mode uses compact text snapshots only and works with text-only tool-calling models; `--vision` attaches annotated screenshots and automatically falls back to text mode if the model rejects images.)*

## MCP Server (`mcp`)

By default, `mcp` exposes a single ultra-lean **`browser_exec`** tool (minimal schema tokens for fast LLM reasoning):

```json
{
  "mcpServers": {
    "cursor-browser-human": {
      "command": "node",
      "args": ["a:/claude code/cursor-browser-human/dist/cli.js", "mcp"]
    }
  }
}
```

Pass `--full-tools` (or set `CURSOR_BROWSER_MCP_FULL=1`) if a client needs every individual `browser_*` tool registered separately.

## Development & Tests

```bash
npm run typecheck
npm test
```
