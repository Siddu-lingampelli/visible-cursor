# cursor-browser-human (`cbh`)

Complete, visible, human-like browser automation strictly for **Chrome / Chromium**.

Instead of invisible `page.click()` / DOM-teleport actions, `cursor-browser-human`:
- Reads Chrome's **Accessibility Tree** across pages and nested/cross-origin `<iframe>`s over persistent **CDP WebSockets** so it always knows *what* it is clicking in milliseconds.
- Performs **every action visibly on screen** with an isolated **glowing pointer cursor** inside Chrome:
  - Curved **cubic Bezier + minimum-jerk** cursor movement (Fitts's-Law pacing)
  - Real `:hover` triggers, hover settle, press animation & cyan click ripple
  - Smooth incremental `mouseWheel` scrolling to offscreen targets
  - Character-by-character human keystroke cadence (`Ctrl+A` -> `Backspace` -> natural typing)
  - Visible drag-and-drop, `<select>` / ARIA combobox selection, checkboxes, file uploads (no OS modal lockups), JS dialog handling, cookies/storage/state save & restore, and console/error/network inspection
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

```bash
# Navigation & Inspection
cursor-browser open https://duckduckgo.com
cursor-browser snapshot [-a]
cursor-browser get text "css:#main"
cursor-browser highlight @e3
cursor-browser screenshot ./page.png --annotate
cursor-browser back | forward | reload
cursor-browser tabs
cursor-browser tab new https://example.com
cursor-browser tab switch 0
cursor-browser tab close 1

# Visible Human Cursor Actions
cursor-browser search "visible human cursor chrome"
cursor-browser click @e3
cursor-browser dblclick @e3
cursor-browser rightclick @e3
cursor-browser hover @e3
cursor-browser drag "Drag Me" "Drop Target"
cursor-browser type "Search" "hello world" --clear --submit
cursor-browser select "Country" "India"
cursor-browser check "Accept terms"
cursor-browser uncheck "Subscribe"
cursor-browser upload "Upload File" ./resume.pdf
cursor-browser scroll down 600
cursor-browser press Enter
cursor-browser wait --text "Loaded"
cursor-browser wait --idle

# State, Dialogs & Debugging
cursor-browser dialog accept
cursor-browser cookies get
cursor-browser storage local get
cursor-browser state save ./auth.json
cursor-browser state load ./auth.json
cursor-browser console
cursor-browser errors
cursor-browser network --filter api
cursor-browser close
```

### Options
- `--session <name>` — Isolated Chrome session & persistent profile (default: `default`)
- `--speed <multiplier>` — Speed multiplier (`1.0` natural human speed, `2.0` faster, `0.6` slower)
- `--cdp <port>` / `--auto-connect` — Attach to an already running Chrome instance
- `--no-auto-dialog` — Keep JS `alert`/`confirm`/`prompt` dialogs open for explicit `dialog accept|dismiss`
- `--chrome-path <path>` — Custom Chrome / Chromium / Edge executable

## Autonomous Agent Loop (`run`)

Set any supported API key (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, or `OLLAMA_HOST`) in `.env` or your environment:

```bash
cursor-browser run "open duckduckgo.com, search for OpenAI, and open the top result"
cursor-browser run "find pricing on example.com" --vision --max-steps 15
```

## MCP Server (`mcp`)

Expose all visible-cursor browser tools over stdio MCP to `ONE`, Claude Code, Codex, Cursor, or Antigravity:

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

## Development & Tests

```bash
npm run typecheck
npm test
```
