# cursor-browser-human (`cbh`)

Fast, visible, human-like browser automation strictly for **Chrome / Chromium**.

Instead of invisible `page.click()` / DOM-teleport actions, `cursor-browser-human`:
- Reads Chrome's **Accessibility Tree** & live bounding boxes over persistent **CDP WebSockets** so it always knows *what* it is clicking in milliseconds.
- Performs **every action visibly on screen** with an isolated **glowing pointer cursor** inside Chrome:
  - Curved **cubic Bezier + minimum-jerk** cursor movement (Fitts's-Law pacing)
  - Real `:hover` triggers, hover settle, press animation & cyan click ripple
  - Smooth incremental `mouseWheel` scrolling to offscreen targets
  - Character-by-character human keystroke cadence (`Ctrl+A` -> `Backspace` -> natural typing)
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
cursor-browser open https://duckduckgo.com
cursor-browser snapshot
cursor-browser search "visible human cursor chrome"
cursor-browser click @e3
cursor-browser type "Search" "hello world" --clear --submit
cursor-browser scroll down 600
cursor-browser screenshot ./page.png --annotate
cursor-browser tabs
cursor-browser close
```

### Options
- `--session <name>` — Isolated Chrome session & persistent profile (default: `default`)
- `--speed <multiplier>` — Speed multiplier (`1.0` natural human speed, `2.0` faster, `0.6` slower)
- `--cdp <port>` / `--auto-connect` — Attach to an already running Chrome instance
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
