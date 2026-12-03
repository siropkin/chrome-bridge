# Contributing

Thanks for helping. Issues and pull requests are both welcome, from people and from their AI agents.

## Report a problem

Open an [issue](https://github.com/siropkin/chrome-bridge/issues) with: the command you ran, its full output, the output of `node cli.mjs health`, and the site it happened on. Cut anything private from the output first (page text, names, tokens). A missing feature counts too.

A security hole doesn't go in an issue: see [SECURITY.md](SECURITY.md).

## Send a change

1. **Run the selftest:** `node test/selftest.mjs`. It takes about a minute and needs no Chrome. It also checks that the docs match the commands, and names the file that drifted.
2. **Try it in a real Chrome** when you touched `extension/`: in a spare Chrome profile open `chrome://extensions`, turn on Developer mode, **Load unpacked** → this repo's `extension/` folder, then `node cli.mjs start` and `node cli.mjs health`. After each edit: `node cli.mjs extreload`. Don't load it in a profile that has the Web Store build.
3. **Don't change the version and don't tag.** The maintainer does both when merging, and a bump in a pull request only conflicts.
4. **Change the docs in the same pull request** when a command or its output changes: both READMEs and the skill in `.claude/skills/chrome-bridge/`.
5. **Open a pull request.** CI runs the selftest on Node 18, 20, 22 and 24 and the real-extension suite in a real Chrome, so you don't have to run that suite yourself. Your first run starts when the maintainer approves it.

Commit messages read `area: what — why`. Style is 2 spaces, single quotes, semicolons; there is no linter. The rest of the house rules are in the *Developing* section of [AGENTS.md](AGENTS.md).

The easiest first contribution is a recipe for a site you use: [recipes/README.md](recipes/README.md).

Contributions are under the [MIT license](LICENSE).
