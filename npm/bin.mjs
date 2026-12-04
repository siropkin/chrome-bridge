#!/usr/bin/env node
// chrome-bridge installer/launcher.
//   npx @siropkin/chrome-bridge           install into ~/.chrome-bridge, start the server, match it to the extension, print next steps
//   npx @siropkin/chrome-bridge <args…>   same, then run the real CLI with <args>
// The bridge lives at github.com/siropkin/chrome-bridge — this package only
// fetches and runs it, so the npm version can lag the repo.
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';

const DIR = process.env.CHROME_BRIDGE_HOME || join(homedir(), '.chrome-bridge');
const REPO = 'https://github.com/siropkin/chrome-bridge';
const cli = join(DIR, 'cli.mjs');
const args = process.argv.slice(2);

const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { stdio: 'inherit', ...opts });
  if (r.error) {
    console.error(`chrome-bridge: failed to run ${cmd} — ${r.error.message}`);
    process.exit(1);
  }
  return r.status ?? 0;
};

if (!existsSync(cli)) {
  console.log(`chrome-bridge: installing into ${DIR}`);
  if (run('git', ['clone', '--depth', '1', REPO, DIR]) !== 0) {
    console.error(`chrome-bridge: git clone failed — install git, or clone by hand: git clone ${REPO}`);
    process.exit(1);
  }
}

// The server start is a no-op when one is already up (any checkout, port 9333).
if (run(process.execPath, [cli, 'start']) !== 0) process.exit(1);

if (args.length) process.exit(run(process.execPath, [cli, ...args]));

// A BARE `npx @siropkin/chrome-bridge` only: bring the checkout to the code
// that matches the connected extension (`update`: the release tag of a Chrome
// Web Store install, the branch for an unpacked one) and restart the server
// on it. This was `git pull`, which moved a checkout that `update` had pinned
// to the store's release on to master, ahead of the extension. Forwarded
// commands never update: that costs a network round trip, and a session's
// CLI must not change under it. Best effort: with no extension connected
// yet, offline or with local edits it changes nothing, prints nothing on
// stdout, and the launcher goes on. What it did do is shown; a checkout that
// moved while the server could not be restarted ends here, since "is up"
// would be false.
const updated = spawnSync(process.execPath, [cli, 'update'], { encoding: 'utf8' });
if (updated.stdout) process.stdout.write(updated.stdout);
if (updated.status && updated.stdout) process.exit(1);

console.log(`
chrome-bridge is up (checkout: ${DIR})
Next: install the Chrome extension — easiest from the Chrome Web Store:
  https://chromewebstore.google.com/detail/chrome-bridge/kmhjlnokjigmnimgjjmiahlinjbcebkg
  (or load ${join(DIR, 'extension')} unpacked at chrome://extensions)
Then connect your AI agent — tell it:
  read ${join(DIR, 'docs', 'agent-setup.md')} and do what it says. The bridge is already in ${DIR}: use that folder as the repo.
Verify: npx @siropkin/chrome-bridge health`);
