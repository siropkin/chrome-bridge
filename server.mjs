#!/usr/bin/env node
// chrome-bridge server — zero dependencies, Node >= 18.
// One port, two faces:
//   ws://127.0.0.1:9333/ws   — the Chrome extension connects here, and proves itself first (localauth.mjs)
//   POST 127.0.0.1:9333/cmd  — the CLI (or any agent) sends commands here, signed (localauth.mjs)
//   GET  127.0.0.1:9333/health
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createDiagnostics } from './diagnostics.mjs';
import { driftWarnings } from './drift.mjs';
import { badPort, bridgeFetch, CLI, createGuard, ensureKey, isNonce, LocalAuthError, mac, nonce, OTHER_PORT, otherPort, portFetch, portOf, registerCheckout, same, stateDir, UNAUTHENTICATED } from './localauth.mjs';
import { registerHosts } from './nativehost.mjs';
import './extension/commands.js';

const { replayLine, sessionName } = globalThis.BridgeCommands;

const diagnostics = createDiagnostics(
  process.env.BRIDGE_DIAGNOSTICS_DIR || fileURLToPath(new URL('./.diagnostics/', import.meta.url)),
  JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version
);

function diagnosticRequest(msg, meta) {
  switch (msg?.action) {
    case 'status': return diagnostics.status();
    // What the popup's prompts name (the folder, the versions): asked over the
    // extension's proven link, since /health is whatever holds the port.
    case 'about': return { v: BOOT_VERSION, disk: readVersion('./package.json'), repo: fileURLToPath(new URL('.', import.meta.url)) };
    case 'configure': return diagnostics.configure(msg);
    case 'clear': return diagnostics.clear();
    case 'client': diagnostics.client(msg, meta); return { recorded: diagnostics.status().enabled };
    default: throw new Error('Unknown diagnostics action. Use status, configure, clear, or client.'); // 'about' is the popup's
  }
}

// Port 9333 is hardcoded in FOUR places: extension/background.js (WS_URL —
// the extension can't read BRIDGE_PORT), cli.mjs, popup.js, here. Change all four.
// Read the way the CLI reads it (portOf), so the two never disagree on what
// BRIDGE_PORT names; one that is no port ends the server in the CLI's words.
let PORT;
try {
  PORT = portOf(process.env.BRIDGE_PORT || 9333);
} catch (e) {
  console.error(`[bridge] this server did not start: ${e.message}`);
  process.exit(1);
}
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
// Kept overridable only for the hermetic timeout regression. Production
// defaults to 70s because `wait` supports up to 60s.
const CMD_TIMEOUT_MS = Math.max(100, Number(process.env.BRIDGE_CMD_TIMEOUT_MS) || 70_000);
// Commands can carry a pasted value, but no CLI command needs an unbounded
// request body. This also limits a malformed local request before JSON.parse
// duplicates it in memory. Screenshot replies travel on the WebSocket instead
// and have their own, deliberately larger cap below.
const MAX_CMD_BYTES = 2 * 1024 * 1024;
const MAX_WS_FRAME_BYTES = 32 * 1024 * 1024;
const MAX_WS_BUFFER_BYTES = MAX_WS_FRAME_BYTES + 64 * 1024;
// DNS-rebinding guard for both faces: a page served from evil.com:9333 whose
// DNS flips to 127.0.0.1 becomes "same-origin" with the bridge — the Origin/
// Sec-Fetch guards still block its POSTs, but GET /log would read fine. Fetch
// can't forge Host, so requiring a loopback Host closes every route at once.
const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost)(:\d+)?$/;
// What a seat may say about itself (?v=&name=&id=), in the shapes the extension
// sends. The values reach places that trust them: /health and every reply's
// warnings, the `extreload --profile "<name>"` an agent may run, the release tag
// `cli.mjs update` downloads (v=99./../../attacker/repo/archive/main pointed a
// no-git install at another GitHub repo), the watch feed. Any local process or
// extension can open this socket, so anything else is refused (S1).
const SEAT_VERSION = /^\d{1,5}(\.\d{1,5}){0,3}$/;
const SEAT_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const SEAT_ID = /^[A-Za-z0-9-]{1,64}$/;

// Local authentication (localauth.mjs): /cmd, /diagnostics, /log and /stop
// need a request signed with this OS user's key — 127.0.0.1 is reachable by
// every user on the computer. Fail at boot, not on the first command, when the
// key folder can't be used.
const auth = createGuard(undefined, PORT);
const REPO_DIR = fileURLToPath(new URL('.', import.meta.url)).replace(/[\\/]$/, '');
try {
  ensureKey();
  registerCheckout(REPO_DIR);
} catch (e) {
  console.error(`[bridge] this server did not start: it can't use the local key folder ${stateDir()} (${e.message}). Next: give this user that folder to write in, then run node ${CLI} start`); // "this server did not start: " is what `start` relays a line by
  process.exit(1);
}
const refuseUnsigned = (res) => {
  res.writeHead(401, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: false, error: UNAUTHENTICATED }));
};
// The extension reads the key through Chrome native messaging: register the
// helper wherever Chrome looks (nativehost.mjs). Again when an extension
// dials without a key — a Chrome started after this server with its own
// --user-data-dir only becomes visible then (throttled: ps per call).
let hostsAt = 0;
function registerNativeHosts(why) {
  if (Date.now() - hostsAt < 3000) return;
  hostsAt = Date.now();
  try {
    // The key folder may have been deleted under this server: bring back the
    // key and this checkout's entry (its unpacked id is an allowed origin).
    ensureKey();
    registerCheckout(REPO_DIR);
    const r = registerHosts();
    if (r.errors.length) console.log(`[bridge] native host (${why}): couldn't write ${r.errors.join('; ')}`);
  } catch (e) {
    console.log(`[bridge] native host (${why}): ${e.message}`);
  }
}
registerNativeHosts('boot');
// Extensions that dialed without a key (profile → { reason, at }): /health
// names the cause until that profile authenticates.
const keyless = new Map();
const KEYLESS = {
  'not-found': `Chrome couldn't find the bridge's helper for this browser — it is registered in each installed Chrome's folder and in the --user-data-dir of running Chromes; restart the bridge with that Chrome open: node ${CLI} stop && node ${CLI} start`,
  forbidden: "Chrome refused this copy of the extension the bridge's helper: it was loaded from a folder no bridge on this computer started from — start the bridge from the checkout whose extension/ folder Chrome loaded (`node <that checkout>/cli.mjs start`)",
  failed: `Chrome couldn't start the bridge's helper — restart the bridge to rewrite it: node ${CLI} stop && node ${CLI} start`,
  missing: 'the local key was missing when the extension asked — the bridge recreated it; the extension retries by itself',
  other: `the extension couldn't read the local key — restart the bridge: node ${CLI} stop && node ${CLI} start`,
};
function authWarnings() {
  const out = [];
  for (const [who, k] of keyless) {
    if (Date.now() - k.at > 120_000) keyless.delete(who);
    // pid of its own: rides /cmd replies only when a command found no profile.
    else out.push({ pid: 'keyless:' + who, text: `profile ${who}'s extension can't connect: ${KEYLESS[k.reason]}` });
  }
  return out;
}

// server.log holds operational notices only. All start paths share this
// legacy boot-time cap; diagnostic events have their own rolling size limit.
try {
  const p = fileURLToPath(new URL('./server.log', import.meta.url));
  fs.chmodSync(p, 0o600); // the log holds URL fragments and page text — owner-only, every boot
  if (fs.statSync(p).size > 5_000_000) fs.truncateSync(p);
} catch {} // not started from the repo (spawned) or no log yet — the next writer creates it

// --- extension seats — one per Chrome profile ---------------------------------
// Every profile's extension connects with its stable ?id= and keeps its own
// seat: multiple profiles are drivable at once, each over its own socket. The
// server routes each command to ONE profile (never multi-casts side effects):
//   0 profiles  → the classic 'extension not connected' error
//   1 profile   → straight through, zero routing overhead
//   N profiles  → probe each for matching tabs; exactly one match routes
//                 automatically, several matches refuse with a --profile hint
//                 (never silently act in the personal browser when the agent
//                 meant the work one), msg.profile overrides with an explicit
//                 id (prefix match) or the exact profile name.
const seats = new Map(); // profileId -> { socket, v, name, install, boot, pending: Map, nextId }
// Profiles whose human switched Local AI agents off in the popup (name, or id
// when unnamed → when). The extension says so right before it hangs up, so
// "not connected" errors name the real cause instead of sending agents to
// chrome://extensions. Memory only: after a restart the generic hint covers it.
const localOff = new Map();
// A profile whose person switched Ask me first on and hasn't pressed Allow
// (the extension says so: event local-ask): its row in profiles and health.
const ASKS_FIRST = "the person asked to be asked first here: every command is refused until they click the chrome-bridge icon in Chrome's toolbar and press Allow";
function notConnected() {
  const off = [...localOff.keys()];
  return (
    'extension not connected — load extension/ at chrome://extensions' +
    (off.length
      ? ` (${off.join(', ')}: Local AI agents is switched off in that profile's chrome-bridge popup — ask the user to switch it on in ⚙ Settings)`
      : " (already loaded? the user may have switched Local AI agents off in its popup's ⚙ Settings)")
  );
}

// Drift warnings (drift.mjs): this server process vs its checkout, each
// connected extension vs the checkout's manifest. Stale-CODE (#63): a dev
// extension reports ?boot= — when that loaded instance last (re)loaded
// (chrome.storage.session-set, so service-worker restarts keep it while an
// extension reload / browser restart resets it); disk that changed after the
// load means the running worker is old code even at the same version (a
// since-reverted spike kept serving its broken snap once).
const readVersion = (rel) => {
  try {
    return JSON.parse(fs.readFileSync(new URL(rel, import.meta.url), 'utf8')).version;
  } catch {
    return null;
  }
};
const BOOT_VERSION = readVersion('./package.json');
const BOOT_MS = Date.now();
function newestMtime(rel) {
  let mtime = 0;
  try {
    const dir = fileURLToPath(new URL(rel, import.meta.url));
    const walk = (d) => {
      for (const f of fs.readdirSync(d, { withFileTypes: true })) {
        if (f.name === '.DS_Store') continue;
        const p = d + (d.endsWith('/') ? '' : '/') + f.name;
        if (f.isDirectory()) walk(p);
        else mtime = Math.max(mtime, fs.statSync(p).mtimeMs);
      }
    };
    walk(dir);
  } catch {}
  return mtime;
}
function serverCodeMtime() {
  let m = 0;
  for (const f of ['./server.mjs', './diagnostics.mjs', './drift.mjs', './localauth.mjs', './nativehost.mjs', './extension/commands.js']) {
    try {
      m = Math.max(m, fs.statSync(new URL(f, import.meta.url)).mtimeMs);
    } catch {}
  }
  return m;
}
function currentDrift() {
  return [...driftWarnings({
    bootVersion: BOOT_VERSION,
    diskVersion: readVersion('./package.json'),
    serverStale: serverCodeMtime() > BOOT_MS + 2000,
    manifestVersion: readVersion('./extension/manifest.json'),
    extMtime: newestMtime('./extension/'),
    seats: [...seats.entries()].filter(([, s]) => s.socket && !s.socket.destroyed).map(([pid, s]) => ({ pid, name: s.name, v: s.v, install: s.install, boot: s.boot })),
    cli: CLI,
  }), ...authWarnings()];
}

function dropSeatPending(seat, error) {
  for (const resolve of seat.pending.values()) resolve({ ok: false, error });
  seat.pending.clear();
}

// A reply that never came. The second half is for the one cause the agent can
// plan around: page work that outlasts any command (P66).
const afterDispatch = (ms) =>
  `extension timeout after dispatch — the command may have run before its reply was lost; inspect the tab or history before retrying; for page work longer than the ${ms / 1000} s this command gets, start it and wait for its flag (the skill's reference/recipes.md: "A job longer than one command")`;

// One command to one seat. Same shape as the old single-seat sendToExt: the
// MV3 service worker cycles, so a missing socket gets a brief reconnect grace.
function ask(seat, msg, timeoutMs = CMD_TIMEOUT_MS, dispatch) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    let dispatched = false;
    const attempt = (triesLeft) => {
      // Re-resolve each try: an SW-restart reconnect replaces the seat entry —
      // retrying against the captured one would retry a dead object while a
      // fresh seat sits in the map.
      const s = seats.get(seat.pid) ?? seat;
      if (s.socket && !s.socket.destroyed) {
        const id = s.nextId++;
        // The budget is end-to-end: time burned in the no-socket retry loop
        // below comes OUT of it (a '5s deaf-seat budget' probe used to retry
        // 10s and only then start its 5s write timeout — 15s total).
        const left = timeoutMs - (Date.now() - t0);
        if (left <= 0)
          return reject(
            new Error(
              dispatched
                ? afterDispatch(timeoutMs)
                : 'extension timeout before dispatch — the command did not run; retry after the extension reconnects'
            )
          );
        const t = setTimeout(() => {
          if (s.pending.delete(id))
            reject(new Error(afterDispatch(timeoutMs)));
        }, left);
        // Cleared on settle: one live 70s timer per command is storm litter.
        s.pending.set(id, (m) => {
          clearTimeout(t);
          resolve(m);
        });
        try {
          // Once write accepts the frame, the extension can act even if the
          // reply is lost. Every later timeout must preserve that uncertainty
          // so callers do not blindly retry a non-idempotent operation.
          s.socket.write(encodeFrame(JSON.stringify({ ...msg, id, deadlineAt: t0 + timeoutMs })));
          dispatched = true;
          if (dispatch) {
            dispatch.profile = s.pid;
            dispatch.extensionVersion = s.v;
            dispatch.id = id;
            dispatch.socket = s.socket;
          }
        } catch (e) {
          clearTimeout(t);
          s.pending.delete(id);
          reject(new Error('extension socket write failed before dispatch — the command did not run; retry after it reconnects: ' + String(e).slice(0, 120)));
        }
        return;
      }
      if (triesLeft <= 0) {
        reject(new Error(notConnected()));
        return;
      }
      setTimeout(() => attempt(triesLeft - 1), 250);
    };
    attempt(40);
  });
}

const idShort = (pid) => String(pid).slice(0, 4);
// Human-readable seat tag ('birch'), falling back to the id prefix: the watch
// feed is for humans, and a uuid fragment means nothing to one. The word is
// derived from the profile id by the extension — stable across restarts.
const seatTag = (pid) => seats.get(pid)?.name || idShort(pid);
function seatByProfile(want) {
  // id prefix OR exact profile name: the feed and tabs rows show the human-readable
  // name ('@poplar'), so that's what a human (or agent) will reach for first.
  const pids = [...seats.keys()].filter((p) => p.startsWith(want) || seats.get(p)?.name === want);
  if (pids.length > 1) throw new Error(`--profile '${want}' matches ${pids.length} profiles — a few more characters disambiguate`);
  if (!pids.length) {
    const off = [...localOff.keys()].find((k) => k === want || k.startsWith(want));
    if (off) throw new Error(`profile '${off}' has Local AI agents switched off in its chrome-bridge popup — ask the user to switch it on (⚙ Settings → Local AI agents); it reconnects by itself`);
    throw new Error(`no connected profile matching '${want}' — run: node ${CLI} profiles (a profile missing there may have Local AI agents switched off in its popup's ⚙ Settings)`);
  }
  return seats.get(pids[0]);
}
// Reconnect grace for the pinned path, symmetric with ask()'s 10s no-socket
// retry: right after a server restart the seats re-take in ~0.5-2s, and a
// --profile command landing in that window used to die instantly while an
// unpinned one rode the reconnect out (found by the parallel stress suite).
async function seatByProfileGrace(want) {
  const t0 = Date.now();
  for (;;) {
    try {
      return seatByProfile(want);
    } catch (e) {
      // Only the missing-seat case waits — an ambiguous prefix fails NOW.
      if (!/no connected profile matching/.test(String(e)) || Date.now() - t0 > 10_000) throw e;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}

// Route one command to exactly one profile's seat.
// Adding a command? EIGHT registries stay in sync (a missing one fails SILENTLY):
// cli.mjs USAGE · extension/commands.js REGISTRY + parse() (or cli.mjs run() for the
// commands the CLI handles itself) · extension/commands.js REPLAY · server.mjs route() (only if it
// needs special routing) · background.js handle() · ACT_VERBS (pill narration) · MUTATING.
async function route(msg, dispatch) {
  // The server's own messages to the extension (the heartbeat, the routing
  // probe): no client sends them. A probe answers with every matching tab's
  // address, also from a profile that asks the person first (review of 34).
  if (msg?.type === 'ping' || msg?.type === 'probe') throw new Error(`${msg.type} is the bridge server's own message to the extension, not a command — nothing ran`);
  if (msg.type === 'tabs') {
    // Read-only: merged across profiles. Single profile keeps today's output
    // byte-identical (no profile tags) — the common case stays the old shape.
    if (msg.profile) {
      const seat = await seatByProfileGrace(String(msg.profile));
      // Normalize to the pid: summarize/replayLine resolve the tag via
      // seatTag(msg.profile) — a NAME left here printed as its 4-char id
      // prefix in the feed ('@haze' for hazel, found live).
      msg.profile = seat.pid;
      return ask(seat, msg, CMD_TIMEOUT_MS, dispatch); // pinned: that seat's rows, untagged
    }
    if (!seats.size) throw new Error(notConnected());
    if (seats.size === 1) return ask(seats.values().next().value, msg, CMD_TIMEOUT_MS, dispatch);
    const rows = [];
    const seenIds = new Map(); // "id url" -> first seat reporting it
    let dualInstall = false;
    for (const [pid, seat] of seats) {
      // 5s deaf-seat budget, same as the match probe below — a live seat
      // answers tabs in ms (the heartbeat keeps the SW warm); without the cap
      // one wedged profile would hold the whole merged list for 70s.
      const reply = await ask(seat, msg, 5_000).catch(() => null);
      const tabs = reply?.ok ? reply.result : null;
      if (!tabs) {
        // A refusal says why (a profile that asks the person first), as doctor's rows do.
        rows.push({ profile: seatTag(pid), error: reply && !reply.ok ? String(reply.error) : 'unresponsive' });
        continue;
      }
      for (const t of tabs) {
        // Tab ids are unique per Chrome instance, and profiles of one Chrome
        // never share a tab: the same id AND url from two seats means two
        // bridge builds loaded in ONE Chrome (store + unpacked) — not two
        // profiles, not two instances (those differ in url). The human's
        // ⏏/reclaim gate is per-install, so the other install keeps driving
        // a released tab: say so loudly.
        const key = t.id + ' ' + (t.url || '');
        if (seenIds.has(key)) dualInstall = true;
        else seenIds.set(key, pid);
        rows.push({ ...t, profile: seatTag(pid) });
      }
    }
    if (dualInstall)
      rows.push({
        warning:
          '⚠ the same tab ids appear under several connected extensions — TWO bridge builds are loaded in one Chrome (store + unpacked?). Unload one at chrome://extensions: until then the pill ⏏ and the reclaim gate cover only one install, and both can drive the same tabs',
      });
    return { ok: true, result: rows };
  }

  if (msg.type === 'doctor') {
    // Residue report, merged across profiles like tabs — then every residue
    // row is annotated with the tab's last lifecycle-journal events (the
    // "why"). fix prunes dead-id memory extension-side; Chrome-side markers
    // are cleaned by the cli releasing each residue tab through the normal,
    // tested path — not a second cleaner here.
    if (!seats.size) throw new Error(notConnected());
    let entries = [...seats.entries()];
    if (msg.profile) {
      const seat = await seatByProfileGrace(String(msg.profile));
      msg.profile = seat.pid; // same normalize as pinned tabs — the feed tag, not a 4-char name prefix
      entries = [[seat.pid, seat]];
    }
    const out = [];
    for (const [pid, seat] of entries) {
      // Same 5s deaf-seat budget as the tabs merge — a wedged profile must
      // not hold the whole report for the full command timeout.
      const reply = await ask(seat, msg, 5_000, entries.length === 1 ? dispatch : undefined).catch(() => null);
      if (!reply?.ok) {
        out.push({ profile: seatTag(pid), error: reply ? String(reply.error) : 'unresponsive' });
        continue;
      }
      for (const row of reply.result?.rows || []) {
        if (!row.driven) {
          const last = journal
            .filter((j) => j.tabId === row.id && j.profile === pid)
            .slice(-3)
            .map((j) => `${new Date(j.ts).toTimeString().slice(0, 8)} ${j.kind}${j.detail ? ' — ' + j.detail : ''}`);
          if (last.length) row.last = last;
        }
        out.push({ ...row, profile: seatTag(pid) });
      }
      const stale = reply.result?.stale;
      if (stale?.length) out.push({ profile: seatTag(pid), staleMemory: stale, pruned: !!msg.fix });
    }
    return { ok: true, result: out };
  }

  let seat;
  if (msg.profile) {
    seat = await seatByProfileGrace(String(msg.profile));
  } else if (seats.size === 0) {
    throw new Error(notConnected());
  } else if (seats.size === 1) {
    seat = seats.values().next().value;
  } else {
    // Multi-seat: probe every profile for matching tabs. Commands without a
    // <match> (open, ping, swlogs, extreload) can't be probed — refuse with the hint.
    if (!msg.urlMatch) throw new Error(`multiple profiles are connected — name one: --profile <name or id>, before any -- (see: node ${CLI} profiles)`);
    const probes = await Promise.all(
      [...seats.entries()].map(async ([pid, s]) => {
        const reply = await ask(s, { type: 'probe', urlMatch: msg.urlMatch }, 5_000).catch(() => null);
        return { pid, tabs: reply?.ok ? reply.result : null };
      })
    );
    const deaf = probes.filter((p) => p.tabs === null);
    const live = probes.filter((p) => p.tabs !== null);
    const matching = live.filter((p) => p.tabs.length);
    // A probe that timed out is "can't know", NOT "no tabs match": excluding
    // it would auto-route into the other profile on a unique match — silently
    // bypassing the ambiguity refusal, the exact thing it exists to prevent
    // (usually a mid-restart service worker; retry or name a profile).
    if (deaf.length)
      throw new Error(
        `⚠ ${deaf.length} profile(s) didn't answer the match probe (${deaf
          .map((p) => seatTag(p.pid))
          .join(', ')}) — usually a service-worker restart; retry the command, or name a profile: --profile <name or id> (see: node ${CLI} profiles)`
      );
    if (!live.length) throw new Error('no profile answered — extensions disconnected? They reconnect on their own: check with health, then retry the command');
    if (!matching.length && /^\d+$/.test(msg.urlMatch)) {
      // A bare number is a URL/title substring, but it's usually an id copied
      // from open/tabs output: "run tabs to find it" sent agents after a live tab.
      const owners = (
        await Promise.all(
          live.map(async (p) => {
            const reply = await ask(seats.get(p.pid), { type: 'probe', urlMatch: `id:${msg.urlMatch}` }, 5_000).catch(() => null);
            return reply?.ok && reply.result?.length ? p.pid : null;
          })
        )
      ).filter(Boolean);
      // Ids are unique only inside one Chrome: never point at one profile of several.
      if (owners.length === 1) throw new Error(`no tab's URL or title contains "${msg.urlMatch}", but a tab in ${seatTag(owners[0])} has that id — an id goes as id:${msg.urlMatch} --profile ${seatTag(owners[0])}; nothing ran`);
      if (owners.length > 1) throw new Error(`no tab's URL or title contains "${msg.urlMatch}", but tabs in ${owners.map(seatTag).join(', ')} have that id — an id goes as id:${msg.urlMatch} --profile <the profile you got it from>; nothing ran`);
    }
    if (!matching.length)
      throw new Error(
        /^id:\d+$/.test(msg.urlMatch || '')
          ? `no tab with ${msg.urlMatch} in any connected profile — the tab was closed, or the id is from before a Chrome restart; run tabs to find the tab again (a person can re-copy its id from the toolbar popup)`
          : `no tab matching "${msg.urlMatch}" in any connected profile — run tabs to find it`
      );
    if (matching.length > 1) {
      // The SAME tab (id AND url) in several seats is not a multi-profile
      // ambiguity — it's ONE Chrome seen by two bridge builds (store +
      // unpacked share no storage, so each minted its own profile id). Name
      // the real cause: the human's ⏏ and the reclaim gate cover only one of
      // the installs. (Bare id equality is not enough: two separate Chrome
      // instances collide on low ids but show different urls.)
      const shared = matching[0].tabs.filter((t) => matching.every((p) => p.tabs.some((o) => o.id === t.id && o.url === t.url)));
      if (shared.length)
        throw new Error(
          `⚠ "${msg.urlMatch}" is the SAME tab (id:${shared[0].id}) seen through ${matching.length} connected extensions (${matching
            .map((p) => seatTag(p.pid))
            .join(', ')}) — two bridge builds are loaded in ONE Chrome. Unload one at chrome://extensions; until then ⏏ covers only one install. Force a seat with --profile <name or id>`
        );
      throw new Error(
        `⚠ "${msg.urlMatch}" matches tabs in ${matching.length} profiles (${matching.map((p) => seatTag(p.pid)).join(', ')}) — name one: --profile <name or id>, before any -- (see: node ${CLI} profiles)`
      );
    }
    seat = seats.get(matching[0].pid);
    if (!seat) throw new Error('the matching profile disconnected during routing — retry the command');
  }
  // The activity feed names who acted — but only when profiles are actually
  // in play (multi-seat, or the caller named one): a lone profile keeps the
  // old single-seat line shape.
  const explicit = !!msg.profile;
  if (seats.size > 1 || explicit) msg.profile = seat.pid;
  // A store-installed extension can't reload from disk — runtime.reload would
  // just re-fetch the same Web Store build. Say so instead of pretending.
  if (msg.type === 'extreload' && seat.install === 'store')
    throw new Error('this profile runs the Chrome Web Store build — it updates via the store; extreload only works on an unpacked (load-from-disk) install');
  // `wait --human` blocks for minutes (CAPTCHA/2FA handoff) — the 70s command
  // cap would kill it mid-handoff. 285s, just under the CLI HTTP client's
  // 5-min wall, which is the real ceiling (undici aborts the fetch at 300s).
  // `pick` waits for the person the same way (they look for the element).
  if ((msg.type === 'wait' && msg.human) || msg.type === 'pick') return await ask(seat, msg, 285_000, dispatch);
  // `type` pays per-char: the inter-key cadence PLUS the page's own per-event
  // framework work (a heavy block editor spends ~50-100ms per keystroke —
  // #29/#32: a 650-char payload legitimately needs >70s, and a timed-out
  // reply invites a retry while the first loop is still typing). Scale the
  // budget with the payload; the 285s ceiling is the same 300s undici wall.
  if (msg.type === 'type') return await ask(seat, msg, Math.min(285_000, CMD_TIMEOUT_MS + (msg.value?.length || 0) * 100), dispatch);
  return await ask(seat, msg, CMD_TIMEOUT_MS, dispatch);
}

// --- activity feed (`cli.mjs watch`) ----------------------------------------
// One line per relayed command: what ran, where, ok or the error, how long.
// Ring of 300; `since` in GET /log picks up only the new lines.
const activity = [];
let actSeq = 0;

// --- lifecycle journal (extension → server events) ---------------------------
// Marker transitions stay in a memory ring for doctor; the opt-in diagnostic
// collector persists fingerprinted events. watch/history stay command-focused.
const journal = []; // { ts, tabId, kind, detail, profile } — cap 500

// `watch` keys its `since` cursor on actSeq, which resets on restart — the
// boot id lets it detect the reset instead of silently filtering out every
// line until seq climbs back past the old high-water mark.
const bootId = Date.now();
function summarize(msg) {
  const s = [msg.type];
  if (msg.urlMatch) s.push(msg.urlMatch);
  if (msg.profile) s.push('@' + seatTag(msg.profile)); // multi-profile: who acted
  // value stays out on purpose: fill values can be secrets, even in the
  // in-memory activity feed. Same for a dialog's --text answer (a prompt
  // answer can be a code or a password); note/wait text stays — the note's
  // text is its whole purpose, and wait --text is a page-text expectation.
  const extra =
    msg.target || msg.url || msg.key || msg.selector || msg.find || (msg.type === 'dialog' ? '' : msg.text) || msg.question ||
    // total like the replay formatters (commands.js REPLAY): a non-array files ({"files":"a.txt"}
    // from a raw /cmd caller) must not throw here either — the ring would lose
    // the whole entry ('logging failed for upload').
    // How many, never their names: a paste with no target reached this branch
    // (upload's target always comes first), and "paste chat Offer letter
    // 2027.pdf" stood in watch and history (review of P111).
    (Array.isArray(msg.files) && msg.files.length ? msg.files.length + (msg.files.length === 1 ? ' file' : ' files') : '') || '';
  if (extra) s.push(String(extra).slice(0, 40));
  return s.join(' ');
}
function pushAct(msg, out, ms) {
  if (!msg?.type) return; // unparseable body — route already returned its error
  const line = (
    new Date().toTimeString().slice(0, 8) +
    ' ' +
    (msg.session ? `[${msg.session}] ` : '') +
    summarize(msg) +
    (out.ok ? ` · ok ${(ms / 1000).toFixed(1)}s` : ` · ✗ ${String(out.error).replace(/^(Error:\s*)+/, '').slice(0, 80)}`)
    // Page text reaches the line via error messages (click-overlay text,
    // select option values) — strip control chars so a page can't inject ANSI
    // escapes or forged newlines into server.log / the `watch` terminal.
  ).replace(/[\x00-\x1f\x7f\x9b]/g, ' ');
  // The replayable form rides the ring for `history --batch` (extension/
  // commands.js replayLine: redacted, failed/secret steps commented out). The
  // ring is memory-only — server.log keeps the value-free display line above,
  // so fill values still never reach the durable log.
  const cmd = replayLine(msg, { ok: out.ok, profile: msg.profile ? seatTag(msg.profile) : '' });
  activity.push({ seq: ++actSeq, line, cmd });
  if (activity.length > 300) activity.shift();
}

// --- minimal RFC 6455 server (text frames) -----------------------------------
function encodeFrame(data, op = 0x1) {
  const payload = Buffer.from(data);
  const len = payload.length;
  let head;
  if (len < 126) {
    head = Buffer.from([0x80 | op, len]);
  } else if (len < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x80 | op;
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | op;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([head, payload]);
}

function handleWsData(seat, chunk, state) {
  // RFC 6455 clients MUST mask frames. More importantly here, accepting an
  // arbitrary unmasked/local stream made it easy for a malformed seat to grow
  // the reassembly buffer without bound. Keep enough room for one legitimate
  // screenshot-sized extension reply, then drop the seat.
  if (state.buf.length + chunk.length > MAX_WS_BUFFER_BYTES) {
    state.buf = Buffer.alloc(0);
    state.fragments = [];
    seat.socket.destroy();
    return;
  }
  state.buf = state.buf.length ? Buffer.concat([state.buf, chunk]) : chunk;
  while (true) {
    const buf = state.buf;
    if (buf.length < 2) return;
    const fin = (buf[0] & 0x80) !== 0;
    const op = buf[0] & 0x0f;
    const masked = (buf[1] & 0x80) !== 0;
    let len = buf[1] & 0x7f;
    let off = 2;
    if (len === 126) {
      if (buf.length < 4) return;
      len = buf.readUInt16BE(2);
      off = 4;
    } else if (len === 127) {
      if (buf.length < 10) return;
      len = Number(buf.readBigUInt64BE(2));
      off = 10;
    }
    if (!Number.isSafeInteger(len) || len > MAX_WS_FRAME_BYTES) {
      state.buf = Buffer.alloc(0);
      state.fragments = [];
      seat.socket.destroy();
      return;
    }
    const maskLen = masked ? 4 : 0;
    if (buf.length < off + maskLen + len) return;
    if (!masked) {
      state.buf = Buffer.alloc(0);
      state.fragments = [];
      seat.socket.destroy();
      return;
    }
    let payload = buf.subarray(off + maskLen, off + maskLen + len);
    if (masked) {
      const mask = buf.subarray(off, off + 4);
      payload = Buffer.from(payload); // copy before mutating
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    }
    state.buf = buf.subarray(off + maskLen + len);
    if (op === 0x8) {
      seat.socket.end();
      return;
    }
    if (op === 0x9) {
      seat.socket.write(encodeFrame(payload, 0xa));
      continue;
    }
    if (op === 0xa) continue;
    // The bridge only speaks text JSON. Reject unsupported opcodes and bad
    // continuation sequences rather than treating their bytes as a command
    // reply; a hostile local client cannot turn framing ambiguity into server
    // work or a misleading result.
    if (op === 0x1 && state.fragments.length) {
      seat.socket.destroy();
      return;
    }
    if (op === 0x0 && !state.fragments.length) {
      seat.socket.destroy();
      return;
    }
    if (op !== 0x1 && op !== 0x0) {
      seat.socket.destroy();
      return;
    }
    state.fragments.push(payload);
    state.fragmentBytes += payload.length;
    if (state.fragmentBytes > MAX_WS_FRAME_BYTES) {
      state.buf = Buffer.alloc(0);
      state.fragments = [];
      state.fragmentBytes = 0;
      seat.socket.destroy();
      return;
    }
    if (fin) {
      const msg = Buffer.concat(state.fragments).toString();
      state.fragments = [];
      state.fragmentBytes = 0;
      seat.onMessage(msg); // replies are per-seat: ids are only unique within one socket
    }
  }
}

const server = http.createServer((req, res) => {
  if (!LOOPBACK_HOST.test(req.headers.host || '')) {
    res.writeHead(403);
    res.end();
    return;
  }
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        ok: true,
        extension: !![...seats.values()].find((s) => s.socket && !s.socket.destroyed),
        profiles: [...seats.entries()].map(([pid, s]) => ({ id: pid, v: s.v, ...(s.name ? { name: s.name } : {}), ...(s.install ? { install: s.install } : {}), ...(s.askFirst ? { askFirst: ASKS_FIRST } : {}) })),
        // Profiles the human switched off for local agents (popup → ⚙ Settings).
        ...(localOff.size ? { localOff: [...localOff.keys()] } : {}),
        // Drift warnings (the CLI prints them to stderr) — the same texts
        // ride /cmd replies below, filtered to the profile a command ran on.
        warn: currentDrift().map((w) => w.text),
        // The code this server process runs vs what its checkout holds now —
        // a pulled-but-not-restarted server is otherwise invisible. The popup
        // compares v with its own version for the update banner.
        v: BOOT_VERSION,
        disk: readVersion('./package.json'),
        // Where this server runs FROM. For the CLI: `health` prints it after
        // the signed check and `uninstall` compares it with its own folder
        // then; `update` compares it from an unproven answer on purpose and
        // prints it only after the proof. Never where an agent learns its
        // `<repo>`: this route is open, so any program on the port can name a
        // folder here. The skill takes it from the skill file's own path (P92).
        repo: fileURLToPath(new URL('.', import.meta.url)),
        diagnostics: diagnostics.status(),
      })
    );
    return;
  }
  // Challenge for a signed request (localauth.mjs). Answers only a non-browser
  // client, like every other control route.
  if (req.method === 'GET' && req.url.startsWith('/auth?')) {
    if (req.headers.origin || req.headers['sec-fetch-site'] || req.headers['sec-fetch-dest']) {
      res.writeHead(403);
      res.end();
      return;
    }
    let challenge;
    const cn = new URL(req.url, 'http://x').searchParams.get('c');
    try {
      challenge = auth.challenge(cn);
    } catch (e) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: `can't use the local key folder ${stateDir()}: ${e.message}` }));
      return;
    }
    res.writeHead(challenge ? 200 : 400, { 'content-type': 'application/json' });
    res.end(JSON.stringify(challenge || { ok: false, error: otherPort(cn, PORT) ? `c names another port than the one this server listens on (${PORT}): the request was passed on from there, so no proof is given` : 'c must be a 16-64 character base64url nonce' }));
    return;
  }
  if (req.method === 'POST' && (req.url === '/cmd' || req.url === '/diagnostics')) {
    // Drive-by protection: a browser page's fetch always carries Origin and
    // Sec-Fetch-* headers; the CLI (Node fetch) and curl never do. Reject
    // anything a malicious web page could have sent.
    if (req.headers.origin || req.headers['sec-fetch-site']) {
      res.writeHead(403);
      res.end();
      return;
    }
    // Never answer before the request is fully drained: responding while the
    // body is still inbound closes the socket with unread data, and the
    // resulting RST can erase the 413 before the client reads it (flaky
    // ECONNRESET on Node 18 CI, whose default agent sends Connection: close).
    // Drain-and-discard, then reject — one path for declared and chunked.
    const declared = Number(req.headers['content-length']);
    const chunks = [];
    let bytes = 0;
    let tooLarge = Number.isFinite(declared) && declared > MAX_CMD_BYTES;
    req.on('data', (c) => {
      bytes += c.length;
      if (bytes > MAX_CMD_BYTES) tooLarge = true;
      // Past the limit: keep draining but stop retaining chunks before an
      // oversized request can consume the server heap.
      if (tooLarge) return;
      chunks.push(c);
    });
    req.on('end', async () => {
      if (tooLarge) {
        res.writeHead(413);
        res.end(JSON.stringify({ ok: false, error: `command request too large: one command carries up to ${MAX_CMD_BYTES / 1024 / 1024} MB. To give a page a file, use upload <match> <@ref|css> <file...> or paste <match> [@ref|css] --file <path>, which read it from disk; split anything else.` }));
        return;
      }
      // Decode once: a multi-byte character can straddle two chunks.
      const raw = Buffer.concat(chunks);
      if (!auth.verify(req.headers['x-bridge-auth'], req.method, req.url, raw)) return refuseUnsigned(res);
      const body = raw.toString('utf8');
      let msg, out;
      const t0 = Date.now();
      const meta = {
        source: req.headers['x-bridge-source'],
        invocation: req.headers['x-bridge-invocation'],
        parent: req.headers['x-bridge-parent'],
        test: process.env.BRIDGE_DIAGNOSTICS_TEST === '1' || req.headers['x-bridge-test'] === '1',
      };
      let diagnosticToken;
      const dispatch = {};
      // The command line stopped waiting before the answer (the agent's tool
      // ended it at its own timeout, a Ctrl-C): a pick still on the page would
      // keep covering it, and tell the person "Sent ✓" for an answer no one
      // gets. The extension hears it and takes pick mode off (P116 review); a
      // wait --human stops, so its tab no longer says "handoff" (P118 review).
      // Every other command runs to its end as before.
      res.on('close', () => {
        if (res.writableEnded || !(msg?.type === 'pick' || (msg?.type === 'wait' && msg.human)) || !dispatch.socket || dispatch.socket.destroyed) return;
        try {
          dispatch.socket.write(encodeFrame(JSON.stringify({ type: 'cmd-abandoned', of: dispatch.id })));
        } catch {}
      });
      try {
        msg = JSON.parse(body);
        // Underscore fields (_tabId, _warn, _pill) are INTERNAL — set by the
        // extension while handling a command. A client that supplies them
        // bypasses findTab's ambiguity refusal bookkeeping: its catch/finally
        // would record activity and decrement an inflight counter on a tab no
        // command ever resolved. Strip them at the only client ingress.
        if (msg && typeof msg === 'object') for (const k of Object.keys(msg)) if (k.startsWith('_')) delete msg[k];
        if (msg && typeof msg === 'object' && 'session' in msg) {
          msg.session = sessionName(msg.session);
          if (!msg.session) delete msg.session;
        }
        if (req.url === '/diagnostics') {
          out = { ok: true, result: diagnosticRequest(msg, meta) };
        } else {
          diagnosticToken = diagnostics.start(msg, meta);
          out = await route(msg, dispatch);
        }
      } catch (e) {
        out = { ok: false, error: String(e) };
      }
      // Logging must never kill the relay: a malformed field ({"type":"shot",
      // "crop":"z"}) reached the replay formatter's m.crop.join and the throw — inside an
      // async 'end' handler — took the whole server down as an unhandled
      // rejection (found by the parallel stress suite; one curl repro).
      try {
        if (req.url === '/cmd') pushAct(msg, out, Date.now() - t0);
      } catch (e) {
        console.log('[bridge] activity formatting failed');
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      // Drift warnings ride EVERY command reply (#63 — a stale build
      // misbehaves in plain snap/tabs calls, which never run health), but
      // only the ones that touch this command: the server's own, plus the
      // profile it ran on (all profiles when it fanned out). Another
      // profile's stale build used to nag every command in this one.
      const warns = currentDrift()
        .filter((w) => !w.pid || !dispatch.profile || w.pid === dispatch.profile)
        .map((w) => w.text);
      // A reply can bring a line of its own (measure on a hidden tab): it follows the server's.
      if (warns.length && out && typeof out === 'object') out.warn = [...warns, ...(Array.isArray(out.warn) ? out.warn : [])];
      diagnostics.finish(diagnosticToken, { ...msg, profile: dispatch.profile }, out, dispatch.extensionVersion);
      res.end(JSON.stringify(out));
    });
    return;
  }
  if (req.method === 'GET' && req.url.startsWith('/log')) {
    // Read-only feed for `cli.mjs watch`; a page can't read the response
    // cross-origin (no CORS headers), and the Host guard above covers the
    // DNS-rebinding route to reading it same-origin. A browser TAB on
    // http://127.0.0.1:9333/log could still read it as its own page: an agent
    // on another link (Cloud Bridge) driving such a tab read the local agent's
    // commands (S1). The CLI's fetch sends neither header.
    if (req.headers.origin || req.headers['sec-fetch-site'] || req.headers['sec-fetch-dest']) {
      res.writeHead(403);
      res.end();
      return;
    }
    if (!auth.verify(req.headers['x-bridge-auth'], req.method, req.url, '')) return refuseUnsigned(res);
    const since = Number(new URL(req.url, 'http://x').searchParams.get('since') || 0);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ boot: bootId, lines: activity.filter((a) => a.seq > since) }));
    return;
  }
  if (req.method === 'POST' && req.url === '/stop') {
    // Same drive-by guard as /cmd: browsers must never stop the bridge.
    if (req.headers.origin || req.headers['sec-fetch-site']) {
      res.writeHead(403);
      res.end();
      return;
    }
    if (!auth.verify(req.headers['x-bridge-auth'], req.method, req.url, '')) return refuseUnsigned(res);
    res.writeHead(200, { 'content-type': 'application/json' });
    console.log('[bridge] stop requested — exiting');
    // Exit the moment the response is handed to the kernel, not 50ms later —
    // holding the port any longer races a `start` right behind us (the new
    // server hits EADDRINUSE while we're still bound).
    res.end(JSON.stringify({ ok: true }), () => process.exit(0));
    return;
  }
  res.writeHead(404);
  res.end();
});

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  // Only the extension (chrome-extension:// origin) or non-browser clients
  // (no Origin header) may take the WS seat — never a web page. The Host
  // check is the same anti-rebinding guard as the HTTP face.
  const origin = req.headers.origin;
  if (!key || (origin && !origin.startsWith('chrome-extension://')) || !LOOPBACK_HOST.test(req.headers.host || '')) {
    socket.destroy();
    return;
  }
  // The extension announces its manifest version and a stable per-profile id
  // (?v=…&id=…) — /health lets `cli health` compare versions (stale-extension
  // trap after git pull) and lists every connected profile.
  const u = new URL(req.url, 'http://x');
  const v = u.searchParams.get('v');
  // Human-readable profile word (see seatTag) — display only; the id stays
  // the identity everywhere.
  const name = u.searchParams.get('name');
  // 'dev' (unpacked) or 'store' (CWS) — drives version-mismatch advice:
  // extreload fixes a stale unpacked extension; a store install updates
  // through the Web Store and must not be told to reload from disk.
  const install = u.searchParams.get('install') === 'store' ? 'store' : u.searchParams.get('install') === 'dev' ? 'dev' : null;
  // When this loaded instance last (re)loaded — feeds currentDrift().
  const boot = Number(u.searchParams.get('boot')) || null;
  const id = u.searchParams.get('id');
  // Extension authentication (localauth.mjs): the extension sends its nonce
  // (?c=) and must answer this server's proof before it gets a seat — another
  // OS user's program can't, so it never receives this user's commands.
  const cn = u.searchParams.get('c');
  if ((v !== null && !SEAT_VERSION.test(v)) || (name !== null && !SEAT_NAME.test(name)) || id === null || !SEAT_ID.test(id) || cn === null || !isNonce(cn)) {
    console.log(`[bridge] seat refused — malformed handshake (v, name, id or c)`);
    socket.destroy();
    return;
  }
  // A nonce that names another port was passed on by a program there: no proof
  // for it (localauth.mjs, portNonce), here as on /auth.
  if (otherPort(cn, PORT)) {
    console.log(`[bridge] seat refused — the handshake was made on another port than this server's (${PORT}) and passed on id=${id}`);
    socket.destroy();
    return;
  }
  // The extension couldn't read the key (Chrome didn't find or start our
  // helper): register it again — a Chrome started after this server with its
  // own --user-data-dir becomes visible now — note why for health, refuse.
  // The extension retries by itself.
  const nokey = u.searchParams.get('nokey');
  if (nokey !== null) {
    const reason = Object.hasOwn(KEYLESS, nokey) ? nokey : 'other';
    const who = name || id.slice(0, 8);
    keyless.delete(who);
    keyless.set(who, { reason, at: Date.now() });
    if (keyless.size > 16) keyless.delete(keyless.keys().next().value);
    console.log(`[bridge] extension without a local key (${reason}) id=${id} — registering the native host again`);
    registerNativeHosts('extension without a key');
    socket.destroy();
    return;
  }
  let authKey;
  try {
    authKey = ensureKey();
  } catch (e) {
    console.log(`[bridge] seat refused — can't use the local key folder ${stateDir()}: ${e.message}`);
    socket.destroy();
    return;
  }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  socket.setNoDelay(true);
  const sn = nonce();
  let authTimer = null;
  // One seat per profile, taken only once the extension proved itself. A duplicate id is the SAME profile's service-worker reconnect
  // race — bounce it with a seat-taken frame (the SW backs off and lets its
  // 30s keepalive alarm re-probe) instead of evicting the live socket.
  const takeSeat = () => {
    const existing = seats.get(id);
    if (existing && existing.socket && !existing.socket.destroyed) {
      console.log(`[bridge] seat taken — rejected v=${v || '?'} id=${id} (duplicate; holder is alive)`);
      socket.end(encodeFrame(JSON.stringify({ type: 'seat-taken' }))); // end() flushes before FIN — write()+destroy() can lose the bounce frame
      return;
    }
    localOff.delete(name || id); // switched back on: it connects again
    keyless.delete(name || id.slice(0, 8));
    seats.set(id, seat);
    seat.ready = true;
    console.log(`[bridge] extension connected origin=${origin || 'none'} v=${v || '?'} id=${id}`);
  };
  const seat = {
    pid: id,
    v,
    name,
    install,
    boot,
    socket,
    ready: false,
    nextId: 1,
    pending: new Map(),
    onMessage(data) {
      let msg;
      try {
        msg = JSON.parse(data);
      } catch {
        if (!this.ready) socket.destroy();
        return;
      }
      if (!this.ready) {
        // Exactly one frame before the seat: the extension's proof.
        clearTimeout(authTimer);
        if (msg?.type === 'auth' && same(msg.m, mac(authKey, 'extension', sn, cn))) return takeSeat();
        console.log(`[bridge] seat refused — the extension's proof didn't match this OS user's key id=${id}`);
        socket.destroy();
        return;
      }
      if (msg?.type === 'diagnostics') {
        let response;
        try {
          if (!['status', 'about', 'configure', 'clear'].includes(msg.action)) throw new Error('Unknown popup diagnostics action.');
          response = { ok: true, result: diagnosticRequest(msg) };
        } catch (cause) {
          response = { ok: false, error: String(cause) };
        }
        socket.write(encodeFrame(JSON.stringify({ type: 'diagnostics-result', requestId: msg.requestId, ...response })));
        return;
      }
      // Unsolicited event frames (no pending id): the human clicked the pill's
      // ⏏. The feed must show it — otherwise the agent's next command silently
      // re-marks the tab and from the human's seat "nobody noticed".
      if (msg?.type === 'event' && msg.kind === 'self-release') {
        const line = (
          new Date().toTimeString().slice(0, 8) +
          ` ⏏ human released a tab via the pill${msg.url ? ' (' + String(msg.url).slice(0, 60) + ')' : ''} @${seatTag(this.pid)}`
        ).replace(/[\x00-\x1f\x7f\x9b]/g, ' '); // same ANSI/newline strip as pushAct — the URL is page-influenced
        activity.push({ seq: ++actSeq, line, cmd: null });
        if (activity.length > 300) activity.shift();
        diagnostics.lifecycle(msg, this.pid);
        return;
      }
      // The human switched Local AI agents off in this profile's popup; the
      // extension hangs up right after this frame.
      if (msg?.type === 'event' && msg.kind === 'local-off') {
        localOff.set(this.name || this.pid, Date.now());
        const line = `${new Date().toTimeString().slice(0, 8)} ⏻ Local AI agents switched off in the popup @${seatTag(this.pid)}`;
        activity.push({ seq: ++actSeq, line, cmd: null });
        if (activity.length > 300) activity.shift();
        diagnostics.lifecycle(msg, this.pid);
        return;
      }
      // Ask me first (the popup's ⚙ Settings): until the person presses
      // Allow there, this profile refuses every command; profiles and health
      // say so. Sent on every change, and when a seat is taken while it holds.
      if (msg?.type === 'event' && msg.kind === 'local-ask') {
        this.askFirst = msg.closed === true;
        return;
      }
      // Lifecycle events feed doctor and the opt-in diagnostic collector.
      if (msg?.type === 'event' && typeof msg.kind === 'string') {
        const detail = String(msg.detail || '').slice(0, 120);
        diagnostics.lifecycle(msg, this.pid);
        journal.push({ ts: Date.now(), tabId: typeof msg.tabId === 'number' ? msg.tabId : null, kind: String(msg.kind).slice(0, 24), detail, profile: this.pid });
        if (journal.length > 500) journal.shift();
        return;
      }
      const resolve = this.pending.get(msg.id);
      if (resolve) {
        this.pending.delete(msg.id);
        resolve(msg);
      }
    },
  };
  const state = { buf: Buffer.alloc(0), fragments: [], fragmentBytes: 0 };
  socket.on('data', (chunk) => handleWsData(seat, chunk, state));
  const onGone = () => {
    clearTimeout(authTimer);
    if (seats.get(id) === seat) {
      seats.delete(id);
      console.log(`[bridge] extension disconnected id=${id}`);
    }
    // Unconditional, NOT inside the guard: this pending map is THIS socket's
    // own, so draining it can never touch a replacement seat's commands. The
    // hazardous order — heartbeat destroy() in a timer phase sets destroyed
    // synchronously, a reconnect's upgrade lands in the same iteration's poll
    // phase and takes the seat, and only then does the close-phase onGone run
    // — used to skip this drain and hang the old seat's commands to the 70s
    // timeout (instrumented repro, stress review).
    dropSeatPending(seat, 'extension disconnected mid-command — it reconnects on its own; the command may have run before the reply was lost, so check the tab before retrying');
    socket.destroy();
  };
  // 'end' fires on a half-open socket (peer FIN) — 'close' may never follow.
  socket.on('end', onGone);
  socket.on('close', onGone);
  socket.on('error', onGone);
  socket.write(encodeFrame(JSON.stringify({ type: 'auth', s: sn, p: mac(authKey, 'server', cn, sn) })));
  authTimer = setTimeout(() => {
    if (seat.ready) return;
    console.log(`[bridge] seat refused — no proof from the extension within 5s id=${id}`);
    socket.destroy();
  }, 5000);
});

// A second server on the same port used to die as an unhandled 'error' event
// — a multi-line crash dump at the top of server.log. One clean line instead
// (cli start health-checks first, so this only fires on a race or a manual
// node server.mjs while something holds the port). Who holds the port is
// asked the way every command asks (the signed check): the line said "another
// bridge server owns it (use the running one, or: … stop)", a guess, and a
// stop that a program which can't make the proof is refused (P85).
// A port this account may not listen on (below 1024 on most systems; on
// macOS 127.0.0.1:1 is one) was a stack in server.log, and `start` waited its
// 5 s for it (P103). One line, which `start` relays.
server.on('error', (e) => {
  if (e?.code === 'EACCES') {
    console.error(`[bridge] this server did not start: this account may not listen on 127.0.0.1:${PORT} (the system said EACCES). Next: ${PORT === 9333 ? 'allow this account to listen there (the extension connects to 9333 only)' : OTHER_PORT}, then run node ${CLI} start`); // no range is named: Windows says EACCES for a port of 1024 and up in a range it has set aside, and fetch dials no port on its own list (P107)
    process.exit(1);
  }
  if (e?.code !== 'EADDRINUSE') throw e;
  bridgeFetch(`http://127.0.0.1:${PORT}`, '/health')
    .then(
      () => `this OS user's bridge server already runs there (use it, or stop it first: node ${CLI} stop)`,
      // A program on the port (it can't make the proof, it never answers, it
      // closed the connection, it speaks no HTTP) comes with its own sentence
      // and step. Anything else is a refused connection: the holder left
      // between the two calls, and start is right.
      (err) => (err instanceof LocalAuthError ? err.message : `nothing answers there now — run node ${CLI} start`)
    )
    .then((who) => {
      console.error(`[bridge] 127.0.0.1:${PORT} is already taken, so this server did not start: ${who}`);
      process.exit(1);
    });
});

// A port Node's fetch will not dial (6000, 10080 …: badPort in localauth.mjs)
// is one `listen` takes all the same, and no command could then reach or stop
// this server (P107). `start` refuses such a port before it starts one; a
// server run by hand asks itself once, and ends in the CLI's words. The
// refusal comes before anything is dialed; the limit is for a request that
// was. (Under a proxy setting nothing is sent: viaProxy.)
server.listen(PORT, '127.0.0.1', async () => {
  const bad = await portFetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(2000) }).then(() => null, (e) => badPort(e, PORT));
  if (bad) {
    console.error(`[bridge] this server did not start: ${bad.message}`);
    process.exit(1);
  }
  console.log(`[bridge] ws + control on 127.0.0.1:${PORT}`);
});

// Heartbeat: app-level ping every 20s per seat. A socket can be open at TCP
// level with a dead service worker behind it (health says "connected" while
// commands rot to the 70s timeout) — no pong means the seat is deaf, free it.
// The pong budget is 10s, not a hair trigger: a BUSY sw (a full-page --diff's
// synchronous pixel compare blocks its event loop for seconds) must not read
// as dead — destroying that seat errors every in-flight command for nothing.
// The ping traffic also wakes/extends the MV3 service worker, so this doubles
// as the keepalive.
setInterval(() => {
  for (const seat of seats.values()) {
    if (!seat.socket || seat.socket.destroyed) continue;
    const t = setTimeout(() => {
      if (seat.pending.delete(seat.pingId)) seat.socket.destroy();
    }, 10_000);
    seat.pingId = seat.nextId++;
    seat.pending.set(seat.pingId, () => clearTimeout(t));
    seat.socket.write(encodeFrame(JSON.stringify({ type: 'ping', id: seat.pingId })));
  }
}, 20_000);
