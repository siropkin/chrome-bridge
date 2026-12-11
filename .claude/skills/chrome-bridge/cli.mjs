#!/usr/bin/env node
// The skill's one fixed command: `node <skill folder>/cli.mjs <command>` runs the checkout's cli.mjs, so an
// agent has no step to find the checkout and a command allowlist can name this path. The checkout is the
// folder this file really lives in (the skill is installed as a link), else the two usual folders. Never
// from the port: any program can hold it.
import fs from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fs.realpathSync(fileURLToPath(import.meta.url)));
const repo = [join(here, '..', '..', '..'), join(homedir(), 'chrome-bridge'), join(homedir(), '.chrome-bridge')].find(
  (d) => fs.existsSync(join(d, 'cli.mjs')) && fs.existsSync(join(d, 'extension', 'manifest.json'))
);
if (!repo) {
  const q = (p) => `'${p}'`;
  console.error(
    `ERROR: this skill folder (${here}) is a copy, and no chrome-bridge checkout is in ~/chrome-bridge or ~/.chrome-bridge. Next: if the user has chrome-bridge in another folder, run node <that folder>/cli.mjs <command>, and replace this copy with a link so this command works: rm -rf ${q(here)} && ln -s <that folder>/.claude/skills/chrome-bridge ${q(here)} (where links don't work, as on Windows without Developer Mode, copy that folder over this one instead); if it is not installed, set it up as SKILL.md says (the Chrome Web Store extension's Copy setup prompt)`
  );
  process.exit(1);
}
globalThis.chromeBridgeLauncher = process.argv[1]; // the CLI's "run this next" lines name this path as the agent typed it (Node made it absolute, links kept)
await import(pathToFileURL(join(repo, 'cli.mjs')).href);
