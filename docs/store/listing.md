# Chrome Web Store listing — canonical copy

Paste-ready text for the Chrome Web Store console (no API for these fields — copy by hand).
Keep in sync with README.md's pitch sections. Last synced: 2026-12-01 for v1.36.12 (two ways to start with the no-terminal one first, what your AI can reach, the rules, the privacy section in PRIVACY.md's own words, the trademark line, the data categories and the reviewer note). Order for a release: tag → the release run's upload succeeds → paste and save everything here in the dashboard → `gh workflow run cws-submit.yml`.

## Title (= manifest `name`, ships with the extension — not a console field)

Chrome Bridge - AI Agent Browser Automation

## Short description (max 132 chars)

Claude.ai, Claude Code and other AI agents work in your own Chrome, logged in as you. You see each step and can take a tab back.

## Detailed description

Chrome Bridge lets your AI agent work in the Chrome you already use: your open tabs and logged-in sessions, with no second browser and no logging in again. Each step shows on the tab, and one click takes the tab back.

TWO WAYS TO START

With Claude.ai (preview: it works and is still changing; nothing else to install)
1. Install this extension.
2. Click the puzzle-piece icon in Chrome's toolbar, then Chrome Bridge → ⚙ Settings. Turn on "Cloud AI apps" and click Connect.
3. On the page that opens, sign in with GitHub (a free account works; it is only your sign-in) and click Connect.
4. Add the link that page gives you to Claude as a custom connector (a remote MCP server).
Then start a new chat and type: "Use Cloud Bridge to list my open tabs."
Claude Free (one custom connector), Pro, Max and Ultra can add it. On a Team or Enterprise plan an owner adds it first. Claude will say the connector isn't verified by Anthropic. That is expected.

With Claude Code or another AI agent on your computer (also needs Node.js 18 or newer)
1. Install this extension.
2. Click Chrome Bridge in the toolbar and press "Copy setup prompt".
3. Paste it to your agent. It sets up the rest and says when it is ready.
Works on macOS and Linux; on Windows the setup uses Git Bash. Chrome 117 or newer.

THINGS TO ASK
• "Find my last three orders on this site and list what I paid."
• "Compare the options in these open tabs and show the differences."
• "Fill this form with the details I give you, then stop before submitting."

WHAT YOUR AI CAN REACH
It sees what you see and clicks what you can click, on any website, signed in as you. That includes your email and your bank. With Claude.ai, name them before your first task: on your Cloud Bridge page, open "Choose what AI apps may do" and list them under "Websites AI apps can't use". AI apps can't read or act on a website in that list. On the same page each kind of step is Allow, Ask or Off: Ask shows a small Chrome Bridge window that names the AI app, the step and the website, and nothing runs until you click Allow once. Cloud AI apps can't read files on your computer, and they are refused at addresses on your computer or home network. An agent on your computer has no such list. It reaches every tab in the Chrome profiles where this extension is installed, so use a separate profile as the fence.
Cloud Bridge is a relay run by this extension's developer, off until you connect it. The privacy section below says what passes through it and what it keeps.

A site with a CAPTCHA, a login prompt or bot protection may still need you.

WHAT YOU SEE

A tab your AI is working in shows a purple pill with the current step, its history, and a tab group. The pill's ⏏ takes the tab back: commands on it are refused from then on. A step already running may still finish, and an agent can deliberately take the tab up again, so this is not an undo button, and not a lock against a harmful program on your own computer.

STAYING UP TO DATE

Chrome updates this extension automatically; the bridge on your computer changes only when your agent runs its update command. When the two differ, the popup shows a banner with a "Copy update prompt" button. Paste it to your agent: it brings the bridge to the release that matches this extension and restarts it, without touching your own changes.

Chrome Bridge is free and MIT-licensed. Source, setup and operating manual: https://github.com/siropkin/chrome-bridge

PRIVACY

On your computer, nothing goes to the developer: the extension talks only to a helper program on the same computer. Your AI agent gets the pages you point it at and may send them to its model provider. Cloud AI apps is off until you connect it. Once on, what the AI app reads and does in your Chrome passes through the Cloud Bridge server, run by the developer unless you run your own, and its operator could technically read it. That server keeps your GitHub username and account number, your connected profiles, AI apps and rules, a list of steps (time, AI app, website, kind of step, whether it worked) for 30 days, any file a step saved for 1 hour and, only if you switch it on, each step's details for 24 hours. "Delete my data" on your Cloud Bridge page removes all of that at once. Browser actions such as form submissions and uploads can send data to the websites involved.

Use only information and accounts you are authorized to expose to your chosen agent. Full policy: https://raw.githubusercontent.com/siropkin/chrome-bridge/master/PRIVACY.md

Google Chrome is a trademark of Google LLC. Use of this trademark is subject to Google Permissions.

(The console's privacy-link checker rejected the github.com/blob/… URL as "not reachable" at v1.26.0 submission — the raw.githubusercontent.com URL passes. Paste the raw one into the console field, exactly, no trailing period. This note and the one below are not part of the description.)

(Not in the description on purpose: ChatGPT. OpenAI's help page lists custom MCP servers for Business, Enterprise and Edu only; add it beside Claude.ai once a personal plan has been checked.)

## Privacy practices tab: data the item handles

Tick these five. The first three are new; the store showed only the last two on 2026-11-30, and an item whose privacy fields contradict its policy "may be removed".

- Personally identifiable information: with Cloud AI apps on, the Cloud Bridge server keeps the GitHub username and account number you sign in with.
- Authentication information: a network capture saved from a signed-in tab (`net --har`) contains that site's cookies and tokens, and over Cloud Bridge that file is kept at the server for one hour.
- Location: the server keeps the approximate place (city, region, country) a pairing request came from for about 20 minutes, to show it on the confirmation page.
- Web history: tab titles and addresses, when the agent lists tabs.
- Website content: page text, screenshots, console and network lines, for the tab a command names.

The three certifications below the list stay ticked (not sold, not used for unrelated purposes, not used for creditworthiness): PRIVACY.md's Limited Use paragraph says the same.

## Note for the reviewer: why `eval` is not remote code

Paste with every upload (the remote-code justification on the Privacy practices tab, and "Additional instructions" on the Test instructions tab):

Chrome Bridge's single purpose is to let the user's own AI agent act in the user's tabs. Every command it accepts is defined in the package (commands.js); a connected agent chooses which to run, as with a remote-control tool. One command, eval (and wait --js), runs a JavaScript expression the agent supplies in the web page's main world, as the DevTools console does: through chrome.scripting.executeScript, inside which the page's own eval evaluates it, or through the Debugger API (Runtime.evaluate) when the page's CSP forbids eval. That expression runs as page script: it has no access to chrome.* or any extension API and cannot change the extension's code or behavior.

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
