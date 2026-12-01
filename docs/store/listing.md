# Chrome Web Store listing — canonical copy

Paste-ready text for the Chrome Web Store console (no API for these fields — copy by hand).
Keep in sync with README.md's pitch sections. Last synced: 2026-11-10 for v1.34.5 (optional Cloud AI apps bullet; PRIVACY names the developer-operated Cloud Bridge hub — the v1.30.6 text said there was no developer-operated relay, which 1.34 makes untrue). The full outcome-first rewrite is cloud-bridge plan step F1.

## Title (= manifest `name`, ships with the extension — not a console field)

Chrome Bridge - AI Agent Browser Automation

## Short description (max 132 chars)

Claude.ai, Claude Code and other AI agents work in your own Chrome, logged in as you. You see each step and can take a tab back.

## Detailed description

Chrome Bridge is a small, open-source CLI bridge for shell-capable AI agents to work in the Chrome you're already using: existing tabs, logged-in sessions and SSO.

One Chrome extension connects to a local Node.js server and command-line interface with no third-party runtime dependencies. No separate browser or MCP server is required. The extension alone is not the full setup, and your chosen AI service may have its own costs.

WHAT YOU CAN DO

• Inspect a page using accessibility snapshots, scoped to one region or compared with the previous snapshot.
• Check a user flow, fill a form, and verify the resulting page or server response.
• Inspect network requests, console output, layout measurements and page-performance signals.
• Use screenshots, mobile emulation and trusted input when a task needs them.
• Work with a specific existing tab by copying its reference (id:… plus the Chrome profile name) from the extension popup.
• Optionally let cloud AI apps such as Claude.ai or ChatGPT use this browser through Cloud Bridge (off until you connect it: popup → ⚙ Settings → Cloud AI apps). They reach public web pages only, and you can disconnect at any time.

VISIBLE BROWSER FEEDBACK

Driven tabs show a purple activity pill, action history and tab group. The pill's release control refuses subsequent commands until an explicit reclaim. An action already running may still finish; this is not an undo button or a security boundary against a malicious local agent.

Multiple Chrome profiles are supported. Ambiguous matches require explicit profile selection. Some sites and commands require a visible tab, human authentication or other intervention. The bridge does not bypass login challenges or guarantee website compatibility.

GETTING STARTED

Requires Chrome 117 or newer, Node.js 18 or newer, and an AI agent that can run local shell commands. Documented setup supports macOS and Linux; Windows setup uses Git Bash.

1. Install this extension.
2. Click its toolbar button and press "Copy setup prompt".
3. Paste that text to your agent (Claude Code, Cursor, or any agent that can run shell commands).

The agent downloads the bridge, starts the local server and checks the connection. Follow any permission or login prompts yourself. Setup time depends on your environment; the popup indicates when the bridge is connected.

STAYING UP TO DATE

Chrome updates this extension automatically; the bridge on your computer changes only when your agent runs its update command. When the two differ, the agent's health check says so and the popup shows a banner with a "Copy update prompt" button. Paste it to your agent: it brings the bridge to the release that matches this extension and restarts it, without touching your own changes.

Chrome Bridge is free and MIT-licensed. Its focus is an inspectable, command-line workflow with visible browser feedback, not a claim to be faster, safer or more reliable than other automation tools. Interactive checks are not a replacement for a repeatable CI test suite.

Source, setup and operating manual: https://github.com/siropkin/chrome-bridge

PRIVACY

The extension-to-CLI connection is local, through 127.0.0.1. Optional Cloud Bridge (off until you connect it) links a profile to a hub so cloud AI apps you authorize can drive it: by default the developer-operated public hub, or one you run. Commands and their results pass through that hub, which stores call metadata, plus a file a command saves (fetch --out, net --har) for one hour; the policy lists what it keeps. The local link sends no browsing data to the developer. Your connected AI agent receives page content and may send it to its model provider or other services. Requested browser actions, including form submissions and uploads, can send data to websites.

Use only information and accounts you are authorized to expose to your chosen agent. Full policy: https://raw.githubusercontent.com/siropkin/chrome-bridge/master/PRIVACY.md

(The console's privacy-link checker rejected the github.com/blob/… URL as "not reachable" at v1.26.0 submission — the raw.githubusercontent.com URL passes. Paste the raw one into the console field, exactly, no trailing period.)

## Category

Developer Tools (or Productivity — Developer Tools is the honest fit)

## Notes for the console

- Upload these five screenshots in order (1280×800, 24-bit RGB PNG, no alpha):
  1. [E2E testing](screenshot-1-e2e.png): three tasks created, two completed, Active filter checked.
  2. [Form submission](screenshot-2-form.png): HTTP 201 and a matching server receipt.
  3. [Network inspection](screenshot-3-network.png): actual POST response, status and JSON.
  4. [Animation diagnosis](screenshot-4-performance.png): twelve animations found, paused, then zero running; not a comparative speed benchmark.
  5. [Visible activity and release](screenshot-5-controls.png): actual extension history and controls, enlarged from a local test session.
- The first four reuse verified local-test frames from the [four public demos](https://github.com/siropkin/chrome-bridge/discussions/69), without stretching the 1280×720 capture; an 80px editorial heading sits above it. The fifth copies the live control DOM and its unmodified history text for an explicitly enlarged view. No fabricated chat, network entries, receipts or human-release event.
- Refresh captures when the demonstrated behavior or control UI changes. The older `hero.html` / `panel.html` mocks and `screenshot-1-pill.png` / `screenshot-2-history.png` are not the source of this set. `shot` deliberately hides the bridge overlay; capture actual controls separately rather than inventing a history.
- Render text in Chrome, emulate the exact canvas size and use `shot --max 1280`. Verify final PNG dimensions, no alpha, complete text rows and no overlapping controls before upload. These assets do not imply the store draft has been saved or submitted.
- The single-purpose statement and permission justifications already filed cover the existing permission set; clipboardWrite (since v1.19.0) is for the popup's user-clicked Copy buttons (tab reference, setup prompt, update prompt) — nothing is read.
- nativeMessaging (since v1.34.0) needs its own justification on the dashboard before submitting: "Reads a per-user key from the chrome-bridge helper that the user's local bridge server registers, so the extension and that server authenticate each other and other accounts on the same computer cannot impersonate either. The helper returns only the key; no browsing data is sent to it." Chrome asks existing users to accept the new permission once on update and pauses the extension until they do.
