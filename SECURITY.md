# Security

chrome-bridge hands an AI agent your logged-in Chrome, so a hole here matters. Thank you for looking for one.

## Report a problem privately

Use GitHub's private form: **[Report a vulnerability](https://github.com/siropkin/chrome-bridge/security/advisories/new)** (this repo's Security tab). Only the maintainer sees it. Please don't open a public issue for a hole that isn't fixed yet.

The same form covers everything: the extension, the local server and CLI in this repo, and the Cloud Bridge hub ([siropkin/cloud-bridge](https://github.com/siropkin/cloud-bridge)), including the public one at `cloud-bridge.ivan-seredkin.workers.dev`.

A good report says who the attacker is (a web page, another account on the computer, an AI app, the hub), the steps, what they get, and your versions (`node cli.mjs health` prints them).

One person maintains this project, so an answer can take a few days. A fix ships as a new release; only the newest one (the Web Store build and `master`) gets fixes.

## What is protected, and what isn't

Worth a report: anything that crosses one of the lines under "Protected".

**Protected**

- **A website you visit can't use the bridge.** The server listens on `127.0.0.1`, rejects requests that come from web pages, and runs only commands signed with a key that only your user account can read.
- **Another user account on the same computer can't use it either.** It can't send commands, and it can't pose as the server to your extension or as your extension to the server. What a prompt the popup copies says about your bridge (its folder, its version) comes only from your own server, over the link your extension checked with the key: a program on the port can't put a folder of its own there.
- **Over Cloud Bridge, the extension itself refuses some things, whatever the hub says:** opening, fetching, reading or acting on a page at an address on this computer or the local network, or a `file:` page (a `fetch` redirected to one has its answer withheld, and is never retried where a redirect can't be seen); opening, reading or acting on Cloud Bridge's own pages (your settings, your Activity, the approval pages), so an AI app can't change the rules you set there; taking a picture of, or sending trusted input to, a page that holds a frame from any of those; closing or sending elsewhere a tab at such an address that the AI app didn't take there itself; reading your disk or clipboard; managing the local install; acting on a tab a local agent is driving or one you took back; running a step before the hub has sent that connection your rules; and everything while the Cloud AI apps switch is off.

**Not protected, by design**

- **A program you run yourself can do what your agent can.** That means every tab in every Chrome profile where the extension is installed, with no question asked, including the signed-in cookies of those sites (`net --har`, `fetch --csrf`). The fence is a separate Chrome profile without the extension, or the Local AI agents switch in the popup's Settings.
- **`/health` is open to every account on the computer.** It shows profile names, versions and the bridge folder's path.
- **Page text can mislead the agent that reads it.** The bridge returns what the page holds. [The skill](.claude/skills/chrome-bridge/SKILL.md) tells agents to treat it as data; that is guidance, not a lock.
- **Your agent reads the pages you point it at and may send them to its model provider.** That part is between you and your agent.
- **Taking a tab back (⏏) stops the agent on that tab; it is not a lock.** The agent can open the same address in a new tab.
- **Whoever runs the Cloud Bridge hub can read what passes through it** and can send commands to a paired, switched-on profile, on public websites, as you. There is no end-to-end encryption. The rules you set on the hub's settings page come from the hub, so they are as trustworthy as the hub. A public web name that points into your network isn't caught. Cloud Bridge is off until you pair a profile, and you can run your own hub.

What is stored, and where, is in [PRIVACY.md](PRIVACY.md).

## Check the store build yourself

The Web Store build is the files in [`extension/`](extension), zipped from the release tag, with no build step. Four lines download it and compare it with its tag: [README → Security → Readable code](README.md#security).
