# @siropkin/chrome-bridge

Installer/launcher for [chrome-bridge](https://github.com/siropkin/chrome-bridge) — drive your real, logged-in Chrome from any AI agent (Claude Code, Cursor, Qwen, GLM, a script, a cron job) through a plain CLI: pages as compact text trees, click/type/scroll with trusted CDP input when an app ignores synthetic events, multi-profile routing, per-tab 🟣 markers so you see what the agent touches.

```bash
npx @siropkin/chrome-bridge          # install + start, print the two next steps
npx @siropkin/chrome-bridge health   # then it IS the CLI — args forward to it
```

Update later with `npx @siropkin/chrome-bridge update`: it brings the checkout to the code matching your extension (the matching release for a Chrome Web Store install) and restarts the server.

What it does: clones the repo into `~/.chrome-bridge` (override with `CHROME_BRIDGE_HOME`), starts the local server (127.0.0.1:9333), then forwards your args to the real CLI. A bare run prints the two next steps: install the extension, then give your AI agent the sentence it prints (read `~/.chrome-bridge/docs/agent-setup.md` and do what it says, with that folder as the repo); the agent then sets up its own end, the skill it reads before it drives Chrome. A bare `npx @siropkin/chrome-bridge` (no args) also runs `update` when an extension is connected, so the checkout matches it — forwarded commands never update, so a running server and its CLI can't silently drift apart mid-session. The Chrome half is the [Chrome Web Store extension](https://chromewebstore.google.com/detail/chrome-bridge/kmhjlnokjigmnimgjjmiahlinjbcebkg) (or load `~/.chrome-bridge/extension` unpacked).

This package is intentionally thin — the npm version can lag the repo: the launcher gets the bridge from git and matches it to your extension. The canonical source, docs, and issue tracker are the GitHub repo.

**Not to be confused with** the bare [`chrome-bridge`](https://www.npmjs.com/package/chrome-bridge) package — an unrelated 2017 project (chrome-pagevars) that happens to hold the name. Also unrelated: `chrome-bridge-mcp`, `codex-chrome-bridge`.
