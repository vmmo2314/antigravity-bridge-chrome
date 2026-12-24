---
name: agy-chrome
description: >-
  Operating playbook for the agy-chrome MCP server (Antigravity Chrome Bridge).
  Use whenever controlling, reading, navigating, testing, or inspecting tabs in
  the user's real Chrome browser (including multi-profile tabs) via chrome_tabs,
  chrome_navigate, chrome_read, chrome_act, chrome_eval, chrome_screenshot, or
  chrome_logs.
---

# `agy-chrome` Browser Control Playbook

Follow this exact workflow to stay fast, accurate, and minimal in token usage.

## 1. Reuse Existing Tabs & Profiles (`chrome_tabs`)
- Start with `chrome_tabs(action="list")`. Multiple Chrome profiles (e.g. Personal + Work) may be connected at once; each section lists `[Profile <name> (<id>)]` and its `tabId`s.
- Always pass explicit `tabId` on subsequent calls (`chrome_read`, `chrome_act`, `chrome_eval`, etc.) so commands route to the right tab and profile.
- Reuse an already-open tab before opening a new one. To open a new tab in a specific profile, pass `chrome_tabs(action="open", url="...", profile="<name-or-id>")`.

## 2. Read Surgically (`chrome_read` over `chrome_screenshot`)
- **Find controls:** use `chrome_read(mode="interactive", tabId=...)`. Pass `query="Save"` (or field/button text) on dense pages to return only matching `r1..rN` refs in a few lines.
- **Read text content:** use `chrome_read(mode="text", selector="...", maxChars=4000, tabId=...)`.
- **Verify focus/input:** use `chrome_read(mode="focused", tabId=...)`.
- **Screenshots (`chrome_screenshot`):** use **only** when visual layout, styling, or canvas/image inspection is required — never to locate normal buttons or inputs. To keep a capture as a file, pass `savePath` (absolute `.jpg` path): it overwrites the file and returns one line of text, not the image.

## 3. Act Precisely (`chrome_act`)
- Target elements by `ref` from the latest `chrome_read` (e.g. `chrome_act(action="click", ref="r4", tabId=...)` or `chrome_act(action="type", ref="r2", text="...", clear=true, tabId=...)`).
- `chrome_act` does **not** dump the page back. Only call `chrome_read` again when the UI changes or you need fresh `ref`s (navigation/modal changes invalidate old `ref`s).
- **Safety:** because this controls the user's real logged-in browser, never trigger destructive or irreversible actions (deleting data, uninstalling apps, sending messages/emails, submitting payments) without explicit user instruction.

## 4. Zero Multi-Turn Polling (`chrome_eval`)
- **Never** loop `chrome_act(action="wait")` -> `chrome_read` across multiple turns.
- When waiting for async content (SPAs, spinners, streaming replies), run **one** `chrome_eval` async loop inside the page and return the result directly:
  ```js
  (async () => {
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      const el = document.querySelector('.target-selector');
      if (el && el.innerText.trim()) return el.innerText.trim().slice(0, 3000);
      await new Promise(r => setTimeout(r, 400));
    }
    return 'TIMEOUT';
  })()
  ```

## 5. Always Detach When Done
- As soon as browser actions for the user's request are complete, call `chrome_tabs(action="detach", tabId=...)` so Chrome removes the debugger banner and visual overlay from the user's tab.
