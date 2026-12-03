#!/bin/bash
# chrome-bridge installer: checks Node, starts the server, prints the agent snippet.
# The only manual step is loading the extension (chrome://extensions requires a click).
set -euo pipefail
cd "$(dirname "$0")"
ROOT="$(pwd)"
PORT=${BRIDGE_PORT:-9333}
EXT='"extension":[[:space:]]*true'
STORE='"install":[[:space:]]*"store"'

command -v node >/dev/null || { echo "✗ Node.js >= 18 required: https://nodejs.org"; exit 1; }
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 18 ] || { echo "✗ Node >= 18 required (you have $(node --version))"; exit 1; }
echo "✓ Node $(node --version)"

# Who holds the port is the CLI's question: `start` and `health` read it only
# after the program there proved it is this user's bridge server. This script
# had its own unsigned read, and any program whose answer held "ok": true read
# as "server already running", then "setup complete".
health() { node cli.mjs health 2>/dev/null || true; }

# The extension hardcodes port 9333 (extension/background.js WS_URL) — a custom
# BRIDGE_PORT would split the stack and leave the extension dialing nothing.
# (BRIDGE_DIAGNOSTICS_TEST: the selftest runs this script against its own port,
# and the script then never opens Chrome.)
if [[ -n ${BRIDGE_PORT+x} && $PORT != 9333 && ${BRIDGE_DIAGNOSTICS_TEST:-} != 1 ]]; then
  echo "✗ BRIDGE_PORT=$PORT: the extension connects to 9333 only — unset BRIDGE_PORT or edit extension/background.js WS_URL to match"
  exit 1
fi

# A Chrome Web Store extension can be older than this download (the latest code
# runs ahead of the store): update moves the download to that extension's release.
store_hint() { [[ $body =~ $STORE ]] && echo "  Chrome Web Store extension: run  node $ROOT/cli.mjs update  (matches this download to the release your extension runs)" || true; }

if ! out=$(node cli.mjs start 2>&1); then
  # start's own sentence: it names who holds the port, or the log, and the next step.
  out=${out##*ERROR: }
  echo "✗ server did not start — ${out#the server did not start: }"
  echo "  once that is fixed, re-run ./install.sh (it starts the server)"
  exit 1
elif [[ $out == *"already running"* ]]; then
  echo "✓ server already running (localhost:$PORT)"
  # The running server is the one from when it was started — if the repo was
  # upgraded since, it's old code with a passing health check. Say so.
  echo "  updating? node $ROOT/cli.mjs update  (matches the checkout to your extension and restarts the server)"
else
  echo "✓ server started (localhost:$PORT, log: $ROOT/server.log)"
fi
body=$(health)

if [[ $body =~ $EXT ]]; then
  # e.g. a Chrome Web Store install — loading the unpacked folder too would
  # seat a second 'profile' in the same browser and every command would
  # demand --profile. Skip the manual step.
  echo "✓ extension already connected — nothing to load"
  store_hint
else
  echo
  echo "One manual step left — load the Chrome extension:"
  echo "  1. open chrome://extensions"
  echo "  2. enable Developer mode (top right)"
  echo "  3. Load unpacked → $ROOT/extension/"
  echo "  (installed from the Chrome Web Store? skip this — the store copy connects on its own:"
  echo "   https://chromewebstore.google.com/detail/chrome-bridge/kmhjlnokjigmnimgjjmiahlinjbcebkg)"
  [ "$(uname)" = "Darwin" ] && [ "${BRIDGE_DIAGNOSTICS_TEST:-}" != 1 ] && open -a "Google Chrome" "chrome://extensions" || true
fi

echo
echo "Connect your AI agent — pick ONE:"
echo "  Claude Code / GitHub Copilot in VS Code — link the skill:"
echo "    mkdir -p ~/.claude/skills && ln -sfn $ROOT/.claude/skills/chrome-bridge ~/.claude/skills/chrome-bridge"
echo "  any other agent — add this line to its instructions (AGENTS.md, CLAUDE.md, .cursorrules, system prompt, …):"
echo "    To drive my Chrome browser (real logged-in tabs), read $ROOT/.claude/skills/chrome-bridge/SKILL.md and run \`node $ROOT/cli.mjs <command>\`. If the health check fails, run \`node $ROOT/cli.mjs start\`; if the extension is disconnected, tell me to reload it."

# Don't leave the user guessing whether the manual step worked — the server
# already knows (health.extension); poll until the extension says hello.
echo
printf "waiting for extension to connect"
for ((i=0;i<45;i++)); do
  body=$(health)
  [[ $body =~ $EXT ]] && break
  printf "."; sleep 2
done
echo
if [[ $body =~ $EXT ]]; then
  echo "✓ extension connected — setup complete"
  store_hint
  echo "  (to remove it later: node $ROOT/cli.mjs uninstall — it lists what goes before removing anything)"
elif [[ -z $body ]]; then
  echo "⚠ server stopped responding — check $ROOT/server.log (restart: node $ROOT/cli.mjs start)"
else
  echo "⚠ extension not connected yet — finish the steps above (or reload the extension), then re-run ./install.sh to confirm; the server keeps waiting either way"
fi
echo
