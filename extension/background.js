// The CLI's command grammar (parse/render/registry), shared with the cloud
// link so a command line means the same thing on both. Classic script →
// globalThis.BridgeCommands; must load before anything below runs.
importScripts('commands.js');

// Port 9333 is hardcoded in FOUR places: here, cli.mjs, server.mjs, popup.js. The extension
// can't read BRIDGE_PORT — change all four together (README 'Install detail').
const WS_URL = 'ws://127.0.0.1:9333/ws';

// Section map (each '// ---' banner, in order):
//   Service-worker log ring · Links (one WebSocket per command source) ·
//   Cloud arm (the hub link: MCP tools over the commands module) ·
//   Driven-tab marking (pill/banner injection) ·
//   Live status in the corner pill (narration, ticker, activity ring) ·
//   Status on the group · CDP debugger refcount · Device emulation · Boot hydration
//   (storage.session restore) · Network capture · Page-side scripts (every
//   injected JS template: snap/click/fill/…/find/measure/console/wall) ·
//   pixel diff + capture (banner suppression lives here) · trusted input ·
//   eval machinery · --diff on actions · wait --human · Commands (handle()).

// Stable per-profile id (uuid, persisted): the server logs and /health report
// WHICH Chrome holds the seat — with two profiles loaded, a silent seat
// migration would start driving the browser the human isn't watching.
let PROFILE_ID = '';
let PROFILE_NAME = '';
// True once PROFILE_ID is the one in storage (read from it, or just written
// to it). The hub keeps this profile's Cloud AI apps rules under the id, so
// the cloud link never dials with any other: the hub would find no rules for
// it, and none set means every step allowed.
let PROFILE_ID_STORED = false;
// Short stable human-readable profile name (e.g. 'birch'), derived once from
// the profile id: '@4371' in the watch feed means nothing to a human, and
// Chrome never exposes the profile's display name to an extension. Collision
// between two profiles is possible (20 words) but harmless — ids stay the
// identity for --profile and /health.
const NAME_WORDS = ['ash', 'birch', 'cedar', 'cypress', 'elm', 'fir', 'hazel', 'ironwood', 'juniper', 'larch', 'maple', 'oak', 'pine', 'poplar', 'rowan', 'spruce', 'sumac', 'walnut', 'willow', 'yew'];
function setProfileId(id) {
  PROFILE_ID = id;
  // Stable pick from the id — same id always gets the same word, across SW
  // restarts, without a second storage key.
  PROFILE_NAME = NAME_WORDS[[...id].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7) % NAME_WORDS.length];
}
const idReady = chrome.storage.local
  .get('profileId')
  .then(({ profileId }) => {
    setProfileId(profileId || crypto.randomUUID());
    if (profileId) PROFILE_ID_STORED = true;
    else return chrome.storage.local.set({ profileId: PROFILE_ID }).then(() => { PROFILE_ID_STORED = true; }, () => {});
  })
  // Unreadable: an id for this worker's life (the server seats no id-less dial).
  .catch(() => setProfileId(crypto.randomUUID()));

// Store install or unpacked? getSelf is the one chrome.management method that
// needs no permission. Rides the WS handshake so health/extreload can stop
// telling store users to reload from disk (that only works for unpacked).
let INSTALL_TYPE = '';
const installReady = chrome.management
  .getSelf()
  .then((i) => {
    INSTALL_TYPE = i.installType === 'development' ? 'dev' : 'store';
  })
  .catch(() => {});

// --- Service-worker log ring ------------------------------------------------
// The SW console is invisible to the CLI (it's not a tab); keep the tail so
// `swlogs` can read it. Cleared on SW restart, like everything else here.
const swLogs = [];
// Write-through to storage.session (merged back in `ready`): a bare in-memory
// ring dies with the worker — the one extension-side diagnostic, gone exactly
// when the SW crashed. logsHydrated is its own flag (not `hydrated`, declared
// far below): logLine runs at module load, before that declaration — touching
// it here would TDZ-crash the worker.
let logsHydrated = false;
const logLine = (line) => {
  swLogs.push(new Date().toISOString().slice(11, 19) + ' ' + line);
  if (swLogs.length > 100) swLogs.shift();
  if (logsHydrated) chrome.storage.session.set({ swLogs }).catch(() => {});
};
self.addEventListener('error', (e) => logLine('ERROR ' + e.message + (e.filename ? ` @${e.filename}:${e.lineno}` : '')));
self.addEventListener('unhandledrejection', (e) => logLine('REJECT ' + String(e.reason)));
for (const lvl of ['error', 'warn']) {
  const orig = console[lvl].bind(console);
  console[lvl] = (...a) => {
    logLine(lvl.toUpperCase() + ' ' + a.map((x) => String(x?.stack || x)).join(' '));
    orig(...a);
  };
}
// First entry of every fresh worker's ring: `swlogs` answers "which file is
// actually running, since when" — the one question reload trouble-shooting
// can't answer otherwise (behavior can't distinguish loaded from stale).
logLine('background v' + chrome.runtime.getManifest().version + ' loaded ' + new Date().toISOString());

// Boot timestamp for the stale-CODE guard (#63): set once per LOADED instance
// and kept in storage.session — it survives service-worker restarts (which do
// NOT re-read the script Chrome has cached) and is wiped by an extension
// reload / browser restart, so it stays "when this build was loaded". The
// server compares it with the newest mtime under <repo>/extension and warns
// when the disk moved on after the load — the version compare can't see
// same-version drift (a since-reverted spike kept running once).
const BOOT_TS_P = chrome.storage.session
  .get('bootTime')
  .then(({ bootTime }) => bootTime || (chrome.storage.session.set({ bootTime: Date.now() }), Date.now()))
  .catch(() => Date.now());

// --- Links -------------------------------------------------------------------
// A link is one outbound WebSocket to something that sends commands. Today the
// only one is `local` (the server on 127.0.0.1); the Cloud Bridge hub joins as
// a second link and both run at the same time. Every command is tagged with
// the link it came in on (msg._link): the reply goes back on that socket, the
// tab it marks belongs to that link, and the other links may only read that
// tab (assertLinkMayDrive).
//   id       stable key, and the owner tag on the tabs the link drives
//   url      where to dial — dial() returns it with the per-connect query
//   label    how errors and `tabs` name the link to an agent
//   policy   'full' runs everything (local); the hub's Allow/Ask/Off map lands here
//   socket   the live WebSocket, or null
//   backoff  next reconnect delay in ms: doubles per drop from retry[0] up to
//            retry[1], back to retry[0] once open (local: a flat 500ms)
const links = new Map();
function addLink(def) {
  const link = { policy: 'full', retry: [500, 500], ...def, socket: null, wasOffline: false, offlinePainted: false };
  link.backoff = link.retry[0];
  links.set(link.id, link);
  return link;
}
// Open AND usable: the local link counts only once the server proved itself
// and accepted our proof (Local authentication, below).
const linkOpen = (id) => {
  const s = links.get(id)?.socket;
  return s?.readyState === WebSocket.OPEN && (id !== 'local' || !!s._authed);
};
// Fire-and-forget: false when the link is down (the caller decides whether
// to queue), never a throw.
function linkSend(id, data) {
  if (!linkOpen(id)) return false;
  try {
    links.get(id).socket.send(data);
    return true;
  } catch {
    return false;
  }
}
// Local AI agents switch (popup → ⚙ Settings), on unless the human turned it
// off. Off, the local link never dials: agents on this computer can't see or
// reach this profile until it's on again. Cloud AI apps don't depend on it.
// Off until the stored switch is read: a keepalive alarm that wakes a cold
// worker runs before that read lands and must not dial a profile the human
// switched off (found by review). The boot watchdog sets it if the read wedges.
let localOn = true;
let localLoaded = false;
const LOCAL_OFF_ERROR = "Local AI agents was switched off in this Chrome profile's chrome-bridge popup — ask the user to switch it on (⚙ Settings → Local AI agents)";
const localReady = chrome.storage.local
  .get('localAgents')
  .then(({ localAgents }) => {
    if (localAgents !== false) return;
    localOn = false;
    // A read slower than the boot watchdog: it already connected with the
    // default (on) — hang up like the toggle does, or the open socket
    // refuses every command, the server's routing probes included (found by
    // review).
    if (linkOpen('local')) linkSend('local', JSON.stringify({ type: 'event', kind: 'local-off' }));
    links.get('local')?.socket?.close();
  })
  .catch(() => {})
  .finally(() => {
    localLoaded = true;
  });
// Ask me first (popup → ⚙ Settings, under Local AI agents; off unless the
// person switched it on — setup must never stall on a question): every command
// from the local link is refused until the person presses Allow in the popup,
// and the yes lives in storage.session, so it ends when Chrome restarts (an
// extension reload or update wipes it too). No
// window opens: the toolbar icon wears a ? while a question waits, and the
// popup's first screen asks it. The server's heartbeat ping and routing probe
// still answer — they act on no page, the probe's matching tab ids go only to
// the server's routing, and a refused probe stops routing to every profile.
// Cloud AI apps keep their own Ask rules.
const localAsk = { on: false, allowed: false, waiting: 0 }; // waiting: when the question came (ms), 0 = none
const ASK_FIRST_ERROR = "The person asked to be asked first in this Chrome profile: tell them to click the chrome-bridge icon in Chrome's toolbar and press Allow, then run the command again — nothing ran";
const ASK_UNREAD_ERROR = "chrome-bridge couldn't read this Chrome profile's Ask me first setting, so nothing ran: tell the person to click the chrome-bridge icon in Chrome's toolbar, open ⚙ Settings and set Ask me before an agent starts working here (on or off), then run the command again";
const ASK_FREE = new Set(['ping', 'probe']);
// The stored switch, read once: 'pending', then 'ok' — or 'failed' (the read
// threw, or gave no answer in 5 s, as the boot watchdog waits). Until it is
// 'ok' every local command is refused: a switch that can't be read must not
// open the gate (review of 34). Setting it in the popup makes it 'ok'. A
// command that comes while it is 'pending' waits for it (onmessage).
let askRead = 'pending';
const askReady = Promise.race([
  chrome.storage.local.get('localAsk').then(async ({ localAsk: on }) => {
    if (askRead === 'ok') return; // the popup set it meanwhile: that is the value
    askRead = 'ok';
    if (on !== true) return;
    localAsk.on = true; // closed from here: a command before the session read is refused, never let through
    const { localAskState: s } = await chrome.storage.session.get('localAskState').catch(() => ({}));
    localAsk.allowed = s?.allowed === true;
    localAsk.waiting = !localAsk.allowed && Number.isFinite(s?.waiting) ? s.waiting : 0;
    actionBadge();
  }),
  new Promise((r) => setTimeout(r, 5000)),
])
  .catch(() => {})
  .finally(() => {
    if (askRead === 'pending') askRead = 'failed';
  });
const askClosed = () => localAsk.on && !localAsk.allowed;
const askTell = () => linkSend('local', JSON.stringify({ type: 'event', kind: 'local-ask', closed: askClosed() }));
// After every change: kept until Chrome restarts, shown on the toolbar icon,
// told to the server (its profiles and health say this profile asks first).
function askSave() {
  chrome.storage.session.set({ localAskState: { allowed: localAsk.allowed, waiting: localAsk.waiting } }).catch(() => {});
  actionBadge();
  askTell();
}
// A local command that may not run yet: the question goes up (once) and the
// agent gets the sentence to relay. Null when it may run.
function askFirstRefusal(msg) {
  if (ASK_FREE.has(msg?.type)) return null;
  if (askRead !== 'ok') return ASK_UNREAD_ERROR;
  if (!askClosed()) return null;
  if (!localAsk.waiting) {
    localAsk.waiting = Date.now();
    askSave();
  }
  return ASK_FIRST_ERROR;
}
addLink({
  id: 'local',
  label: 'local',
  url: WS_URL,
  enabled: () => localLoaded && localOn,
  async dial() {
    // ?boot= feeds the server's stale-code check (#63) — see BOOT_TS_P.
    let boot = null;
    try {
      boot = await BOOT_TS_P;
    } catch {}
    // No key yet (worker start, or the last read failed): ask the helper.
    // Without one the dial still goes out, once, with &nokey=<why>: the server
    // registers its helper again and says why in health, then refuses.
    const why = localKey ? null : await readLocalKey();
    if (why) setLocalAuth('no-key', why);
    // ?v= lets `cli health` catch a stale extension after git pull; ?id= names
    // which profile holds the seat in the server log and /health; ?c= is our
    // nonce for the server's proof. It names the port we dial: this user's
    // server on another port gives no proof for it, so a program on our port
    // can't fetch one there and pass it on (localauth.mjs, portNonce).
    return (
      this.url +
      '?v=' +
      chrome.runtime.getManifest().version +
      '&id=' +
      PROFILE_ID +
      '&name=' +
      PROFILE_NAME +
      (INSTALL_TYPE ? '&install=' + INSTALL_TYPE : '') +
      (boot ? '&boot=' + boot : '') +
      '&c=' +
      b64u(crypto.getRandomValues(new Uint8Array(18))) +
      '-port-' +
      new URL(this.url).port +
      (why ? '&nokey=' + why : '')
    );
  },
});

// --- Local authentication -----------------------------------------------------
// 127.0.0.1:9333 is reachable by every OS user on this computer. The server
// (localauth.mjs) holds a per-user key; this worker reads the same key from
// the native messaging helper the server registers (nativehost.mjs — Chrome
// runs it only for this user, only for our extension ids). On every connect
// the server proves it holds the key BEFORE we say anything; then we prove it
// back and only then get a seat. Another account's program on the port can't
// prove it: it gets nothing from us and we run nothing it sends. Never falls
// back to an unauthenticated connection.
const LOCAL_HOST = 'com.siropkin.chrome_bridge';
const LOCAL_KEY_RE = /^[A-Za-z0-9_-]{43}$/;
let localKey = null;
// What the popup shows: connecting | ok | no-key (why: not-found, forbidden,
// failed, missing, other) | unverified.
let localAuth = { state: 'connecting' };
function setLocalAuth(state, why) {
  if (localAuth.state !== state || localAuth.why !== why) logLine(`local link: ${state}${why ? ' (' + why + ')' : ''}`);
  localAuth = why ? { state, why } : { state };
}
const b64u = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function localMac(key, ...parts) {
  const raw = Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  const k = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64u(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(['chrome-bridge/1', ...parts].join('\n'))));
}
const macEqual = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
};
// Ask the helper for the key → null when we have it, else why not (Chrome's
// own error texts: "Specified native messaging host not found.", "Access to
// the specified native messaging host is forbidden.", "Failed to start native
// messaging host.").
async function readLocalKey() {
  localKey = null;
  try {
    const r = await chrome.runtime.sendNativeMessage(LOCAL_HOST, { want: 'key' });
    if (typeof r?.k === 'string' && LOCAL_KEY_RE.test(r.k)) {
      localKey = r.k;
      return null;
    }
    return r?.e === 'missing' ? 'missing' : 'other';
  } catch (e) {
    const t = String(e?.message || e);
    return /not found/i.test(t) ? 'not-found' : /forbidden/i.test(t) ? 'forbidden' : /failed to start|has exited/i.test(t) ? 'failed' : 'other';
  }
}
// Retry delay after a refused or unproven connect: 1s, 2s, 4s… capped (a
// helper-less profile would otherwise re-ask Chrome and the server at 2Hz).
function localAuthDelay(link, cap) {
  link.authFails = (link.authFails || 0) + 1;
  return Math.min(1000 * 2 ** (link.authFails - 1), cap);
}
function localAuthFailed(link, s, state) {
  setLocalAuth(state);
  s._retryMs = localAuthDelay(link, state === 'unverified' ? 30_000 : 5_000);
  try {
    s.close();
  } catch {}
}
// The one frame the server sends before the seat: {type:'auth', s, p}.
async function localAuthStep(link, s, msg) {
  clearTimeout(s._authTimer);
  if (s._retryMs !== undefined || s.readyState !== WebSocket.OPEN) return; // already refused: frames still in flight change nothing
  if (s._authBusy) return localAuthFailed(link, s, 'unverified'); // an honest server waits for our proof
  s._authBusy = true;
  // Anything that talks before proving itself isn't this user's bridge.
  if (msg.type !== 'auth' || typeof msg.s !== 'string' || !localKey) return localAuthFailed(link, s, localKey ? 'unverified' : 'no-key');
  const cn = new URL(s.url).searchParams.get('c');
  const key = localKey;
  if (!macEqual(msg.p, await localMac(key, 'server', cn, msg.s))) {
    // The key may have changed (rotated, reinstalled): read it once more
    // before calling the server an impostor; a new key redials right away.
    if ((await readLocalKey()) === null && localKey !== key) {
      s._retryMs = 0;
      try {
        s.close();
      } catch {}
      return;
    }
    return localAuthFailed(link, s, 'unverified');
  }
  const m = await localMac(key, 'extension', msg.s, cn);
  if (link.socket !== s || s.readyState !== WebSocket.OPEN) return;
  s.send(JSON.stringify({ type: 'auth', m }));
  s._authed = true;
  link.authFails = 0;
  setLocalAuth('ok');
  linkUp(link, s);
}

// Lifecycle journal — one WS event per marker-affecting transition (mark,
// release, reap, boot, …) so server.log can answer "why is this tab still
// marked?" after the fact. Fire-and-forget like self-release, except events
// fired while the socket is down (boot, extreload) queue briefly and flush
// on the next connect — losing boot events would defeat the point. Local
// link only: server.log is the local server's, and a remote hub has no use
// for this profile's marker bookkeeping.
const pendingJournal = [];
const pendingDiagnostics = new Map();

// Logging settings live on the local server (the one link with a disk). The
// popup also asks it here where the bridge folder is and which version runs
// (action 'about'): this link is the one the server proved itself on, and
// /health answers for whatever program holds the port.
function requestDiagnostics(msg) {
  const ws = links.get('local').socket;
  if (!linkOpen('local')) return Promise.resolve({ ok: false, error: 'Bridge not connected. Start the server and reopen settings.' });
  return new Promise((resolve) => {
    const requestId = crypto.randomUUID();
    const timer = setTimeout(() => {
      pendingDiagnostics.delete(requestId);
      resolve({ ok: false, error: 'Settings request timed out. Update/restart the server, then reopen settings to check its state.' });
    }, 4000);
    pendingDiagnostics.set(requestId, (response) => {
      clearTimeout(timer);
      pendingDiagnostics.delete(requestId);
      resolve(response);
    });
    try {
      ws.send(JSON.stringify({ type: 'diagnostics', requestId, action: msg.action, enabled: msg.enabled, limitMiB: msg.limitMiB }));
    } catch {
      pendingDiagnostics.get(requestId)({ ok: false, error: 'Bridge disconnected. Reopen settings to check its state.' });
    }
  });
}

function journal(kind, tabId, detail) {
  const line = JSON.stringify({ type: 'event', kind, tabId: tabId ?? null, detail: String(detail || '').slice(0, 120) });
  if (!linkSend('local', line)) {
    pendingJournal.push(line);
    if (pendingJournal.length > 50) pendingJournal.shift();
  }
}

// Chrome refuses a tab that shows an ordinary web page with the error meant for
// another extension's page ("Cannot access a chrome-extension:// URL…"): the tab
// is stuck in Chrome. Seen after a debugger session ended, and live on
// 2026-11-10 after a sign-in redirect, where a reload didn't clear it but a new
// tab on the same URL worked. "That tab shows another extension's page" sent
// the agent looking for an extension that wasn't there.
const STUCK_TAB = "Chrome refuses scripts on this tab as if it showed another extension's page, though it shows a web page (a stuck tab, e.g. after a debugger session ended) — reload it (nav <match> <its url>); if it's still refused, close it and open the page in a new tab";
// The same words come when the debugger ALONE is refused while a script still
// runs: another extension (a password manager) drew its menu frame beside a
// field focused inside a frame (seen 2026-12-04, backlog 6). It lasts while
// that field keeps focus — 30 s and more — and ends the moment focus moves out
// of the frame, so the bridge moves it and says so: "stuck tab, reload it"
// threw away what was typed on the page.
const DEBUGGER_REFUSED = "Chrome refused the debugger on this tab: another extension has drawn its own frame into the page (most often a password manager's menu beside a field that has focus inside a frame). Nothing was sent to the page";
async function stuckTab(err, tabId) {
  if (tabId == null || !/Cannot access a chrome-extension:\/\/ URL/.test(String(err?.message || err))) return null;
  const url = (await chrome.tabs.get(tabId).catch(() => null))?.url || '';
  if (!/^https?:/.test(url)) return null;
  const moved = await Promise.resolve()
    .then(() => chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: () => {
        const a = document.activeElement;
        if (!a || !/^i?frame$/i.test(a.tagName)) return false;
        let other = true;
        try { other = !a.contentDocument; } catch {}
        const b = document.body;
        const had = b.hasAttribute('tabindex');
        if (!had) b.tabIndex = -1;
        b.focus({ preventScroll: true });
        if (!had) b.removeAttribute('tabindex');
        return other ? 'other' : true;
      },
    }))
    .then((r) => r?.[0]?.result || false, () => null);
  if (moved === null) return STUCK_TAB; // no script runs either: the tab itself is stuck
  // Another website's frame (seen by hand in a profile with a password
  // manager): the menu comes back with the focus, and fill or type without
  // --trusted cannot look into that frame.
  if (moved === 'other') return DEBUGGER_REFUSED + " — the field is in a frame from another website, where the bridge has only real input, and Chrome refuses it while that menu shows (it opens again each time the field gets the focus). The bridge moved focus out of the frame, so the tab works again. A person can type there: wait <match> --human hands it over";
  return DEBUGGER_REFUSED + (moved ? ' — the bridge moved focus out of that frame, which ends the refusal: run the step again (the page keeps what was typed). To type into a field inside the frame, use fill or type without --trusted: they need no debugger' : ' — it lasts while that menu is open: click somewhere else on the page, or wait for the menu to close, then run the step again (no reload needed)');
}

// Commands and cloud calls running now, on any link: a downloaded update waits
// for none (updateWhenIdle).
let busy = 0;

// The ⚠ lines beside an answer or an error: what a swap changed (swapNotes), then the command's own.
const asides = (msg) => {
  const warn = [...(msg._swap || []), msg._aside, ...(msg._notes || [])].filter(Boolean);
  return warn.length ? { warn } : {};
};

// One command from any link: strip caller-supplied _fields, tag the link, run
// it with the pill/group-status bookkeeping, and answer with the reply envelope
// {ok, result | error, pageErrors?} (the local link sends it as-is with its id;
// the cloud arm renders it). ask: the question for a command the person set to
// Ask (the cloud arm's; askGate asks it once the command's tab is known).
async function runCommand(link, msg, ask) {
  // Underscore fields (_tabId, _pill, _markedByMe, _warn, …) are INTERNAL —
  // set while handling a command, and trusted by onmessage's catch/finally
  // and the ownership gate. The server strips them at /cmd, but that guards
  // one ingress: strip on every link, THEN tag the command with the link it
  // came in on (a peer can't claim to be another link).
  for (const k of Object.keys(msg)) if (k.startsWith('_')) delete msg[k];
  msg._link = link.id;
  if (ask) msg._ask = ask;
  let failed = false;
  busy++;
  try {
    let result = await handle(msg);
    const off = await offLimitsNow(msg);
    // An error, not a swapped result: every renderer (shot's image, fetch's body) handles one.
    if (off && !BACK_OUT.has(msg.type)) throw Object.assign(new Error(withheld(off, 'ran')), { offLimits: true });
    // A few legacy/diagnostic call paths can still attach a warning. Keep
    // it visible whatever the result shape is; tab-targeting commands now
    // reject ambiguity before they can dispatch an action (findTab).
    if (msg._warn) {
      if (typeof result === 'string') result += '\n' + msg._warn;
      else if (Array.isArray(result)) result = { result, warning: msg._warn }; // spread would reshape the array into {0:…}
      else if (result && typeof result === 'object') result = { ...result, warning: msg._warn };
      else if (result !== undefined && result !== null) result = [result, msg._warn]; // primitives (eval "1+1") — the warning must not vanish
    }
    // A separate field, never merged into result: eval output stays byte-identical for scripts parsing it.
    const pageErrors = off ? null : await pageErrorsFor(msg);
    // msg._aside: a ⚠ line about the answer that is not part of it (measure on
    // a hidden tab). It rides the envelope's `warn`, next to the server's own
    // lines: the CLI prints those to stderr, the cloud arm under the result.
    return { ok: true, result, ...asides(msg), ...(pageErrors ? { pageErrors } : {}) };
  } catch (err) {
    failed = true;
    let wrapped = wrapErr(err); // raw Chrome tab-gone noise → named cause + recovery
    // The gate's own refusal stands; any other error from a tab now off-limits is withheld (it can quote the page).
    const off = err?.offLimits || (await offLimitsNow(msg));
    // Looked at first: stuckTab runs a script that moves the page's focus, and
    // a cloud link does not act on such a tab (review L9).
    const stuck = !off && (await stuckTab(err, msg._tabId));
    if (stuck) wrapped = stuck;
    if (off && !err?.offLimits) wrapped = withheld(off, 'failed');
    // #37: a command that MARKED the tab (this command, just now) and then
    // hit Chrome's permanent "nothing here is drivable" wall (chrome://,
    // Web Store, PDF, another extension's page, an unattachable debugger)
    // must not leave its fresh mark behind — the tab would sit in the
    // 🟣 Bridge group with no pill and no owner. Undo THIS command's claim
    // through the normal release path — never a pre-existing one (a
    // transient failure on a tab the agent has been driving is not this).
    if (msg._markedByMe && msg._tabId != null && !wrapped.startsWith(DEBUGGER_REFUSED) && /off-limits to extensions|another extension's page|Cannot access a chrome|cannot be scripted|extensions gallery|Cannot attach/i.test(errText(err) + ' ' + wrapped)) {
      releaseTab(msg._tabId).catch(() => {});
      wrapped += ' — nothing on that page is drivable, so the tab was released again (no markers left)';
    }
    // Failures belong in the human-visible history too — a red-ink line in
    // the pill log, not just an error back to the agent.
    if (msg._tabId != null && currentActivity(msg._tabId, msg)) {
      if (err?.stillTurn) {
        // A hand-off nobody acted in: nothing failed for the person to read, it is still their turn (P114).
        pillWrite(msg._tabId, [STILL_TURN, tabActivity.get(msg._tabId) || [], null, false], 'MAIN');
      } else {
        const { done } = activityPhrases(msg);
        // Same 'Error: Error:' dedup the CLI and the watch feed got (756df17)
        // — the pill history is the third place this line lands.
        const lines = pushActivity(msg._tabId, '✗ ' + done + ' — ' + humanizeErr(wrapped));
        // Same world as the success path: refs live in the world snap ran
        // in, so on CSP/MAIN-world pages this resolves the @ref to a name
        // instead of narrating agent-speak ('✗ clicked @e4').
        pillWrite(msg._tabId, ['✗ ' + done, lines, msg.target || null, false], 'MAIN');
      }
    }
    const pageErrors = off ? null : await pageErrorsFor(msg);
    return { ok: false, error: wrapped, ...asides(msg), ...(pageErrors ? { pageErrors } : {}) };
  } finally {
    busy--;
    // ✅ when a command on a driven tab lands, ✗ when it failed — the strip
    // icon must not claim success on an error. Non-driven tabs are left
    // alone — otherwise any stray command would stick an icon on them with
    // no release to ever restore it. Release restores in releaseTab.
    const tabId = msg._tabId;
    if (link.id === 'local' && tabId != null && ownerOf(tabId) === 'local' && msg._ownership === (ownershipSeq.get(tabId) || 0) && tabSession.get(tabId) !== msg.session) {
      if (msg.session) tabSession.set(tabId, msg.session);
      else tabSession.delete(tabId);
      persist();
    }
    // Decrement only an EXISTING entry: a tab closed mid-command already
    // had its entry deleted by onRemoved — recreating it as a deadId->0
    // pair leaks one inert entry per such command until the SW restarts.
    if (msg._pill && inflight.has(tabId)) {
      const n = (inflight.get(tabId) || 1) - 1;
      if (n > 0) inflight.set(tabId, n);
      else inflight.delete(tabId);
    }
    // The group's ✅/✗ is set by the last command to end on the tab, also one
    // that loaded a new page (navSeq moved, so the pill's reset below skips
    // it): before, ⏳ stayed on the group after a nav (P119 review). While it
    // is still the person's turn the hand-off's ⏳ stays (P114).
    if (tabId != null && msg._pill && drivenTabs.has(tabId) && msg._pillOwnership === (ownershipSeq.get(tabId) || 0) && !stillTurn.has(tabId) && !(inflight.get(tabId) > 0)) setStatus(tabId, failed ? '✗' : '✅');
    if (tabId != null && currentActivity(tabId, msg)) {
      // Consecutive failures since the last ok: the durable "something
      // failed" glance — ✗ on the tab group is small in the strip, but the
      // pill itself must not read 'AI idle' like nothing happened. Only a
      // successful MUTATING command clears it — a read-only success (snap,
      // measure, eval…) is the agent inspecting the wreckage, not the
      // recovery; found live when an observer eval wiped the ⚠ a click
      // had earned.
      // While it is still the person's turn (a hand-off nobody acted in, a
      // note after it) nothing failed and nothing landed: no count (P114).
      const turn = stillTurn.has(tabId);
      if (failed) turn || failedSinceOk.set(tabId, (failedSinceOk.get(tabId) || 0) + 1);
      else if (MUTATING.has(msg.type) && msg.type !== 'eval') failedSinceOk.delete(tabId);
      if (!(inflight.get(tabId) > 0)) {
        stopTick(tabId);
        pillBusy.delete(tabId); // the tab is idle — restoreBanner goes back to idleLabel
      } // a still-running sibling keeps the ticker (and its label) going
      // Pill back to neutral after a beat — the in-flight label needs
      // ~800ms to be glanceable, and the tooltip ring keeps the history.
      // A note holds ~4s instead: its label IS the message, and the note
      // command itself runs in ~100ms — the standard beat would flash it
      // too briefly to ever be seen (found live in v1.5.0 testing).
      // The seq guard skips the reset if a newer command already started;
      // the inflight guard skips it if a sibling command is STILL running
      // (its own reset will fire when it finishes). The pillQ chain (not a
      // guard) is what orders this reset behind a tick that was injected
      // just before the command ended — the #41 frozen-label race.
      const seq = pillSeq.get(tabId) || 0;
      setTimeout(() => {
        if (!currentActivity(tabId, msg)) return;
        if ((pillSeq.get(tabId) || 0) !== seq) return;
        if ((inflight.get(tabId) || 0) > 0) return;
        // A gone pill (page wiped it; a first mark gated by a capture
        // window) gets rebuilt inside pillWrite's revivePill — this reset
        // can be the last guaranteed pill touch on the tab.
        pillWrite(tabId, [idleLabel(tabId), tabActivity.get(tabId) || [], null, false]);
      }, msg.type === 'note' ? 4000 : 800);
    }
  }
}

// A link is usable: reset its backoff, flush the local journal, and repaint
// pills that showed "offline" (a command still running keeps its label —
// local page-side work survives a server blip).
function linkUp(link, s) {
  link.backoff = link.retry[0];
  if (link.id === 'local') {
    for (const l of pendingJournal.splice(0)) s.send(l);
    if (askClosed()) askTell(); // a new seat knows nothing of it
  }
  link.wasOffline = false; // disarms the offline-paint grace timer in onclose
  if (link.offlinePainted) {
    link.offlinePainted = false;
    for (const tabId of drivenTabs) {
      if (ownerOf(tabId) !== link.id) continue; // another link's tabs never painted offline
      const busy = (inflight.get(tabId) || 0) > 0;
      pillWrite(tabId, [busy ? pillBusy.get(tabId) || idleLabel(tabId) : idleLabel(tabId), tabActivity.get(tabId) || [], null, busy]);
    }
  }
}

// Async: awaits link.dial() (BOOT_TS_P for local) before dialing. Callers
// fire-and-forget, and the double-connect guard runs synchronously at entry,
// so the await can't wedge a second connect behind a first one — only the
// dial itself moves later.
async function connect(link) {
  // Two connects in flight on one link (reconnect timer + keepalive alarm)
  // means two sockets; the server seats the first and rejects the second.
  // Reply on the socket that received the message (s), never link.socket —
  // after a race those differ, and replying on the rejected socket leaves
  // every command unanswered while health still says "connected".
  try {
    link.socket?.close();
  } catch {}
  // A link that isn't set up (cloud: not paired, or switched off) never dials.
  if (link.enabled && !link.enabled()) return;
  let s;
  try {
    const url = await link.dial();
    // Switched off while the dial awaited (the human's toggle, or a link
    // whose setting just loaded as off): don't open a socket nobody closes.
    if (link.enabled && !link.enabled()) return;
    s = link.socket = new WebSocket(url, link.protocols?.());
  } catch {
    return;
  }
  s.onopen = () => {
    if (link.rpc) cloudOpen(link, s);
    // Local: up only once the server proved itself (localAuthStep). One that
    // says nothing in 5s isn't ours.
    if (link.id === 'local') s._authTimer = setTimeout(() => s._authed || localAuthFailed(link, s, 'unverified'), 5000);
    else linkUp(link, s);
  };
  s.onmessage = async (e) => {
    if (link.rpc) return cloudMessage(link, s, e.data);
    // The local relay is normally the only peer, but a malformed WebSocket
    // frame must not throw out of this async event handler and strand the
    // socket in an apparently connected, command-deaf state. Close this
    // connection and let onclose establish a known-good seat instead.
    let msg;
    try {
      msg = JSON.parse(e.data);
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) throw new Error('message must be an object');
    } catch {
      logLine('bad relay message — reconnecting');
      s.close();
      return;
    }
    if (link.id === 'local' && !s._authed) return localAuthStep(link, s, msg);
    if (msg.type === 'diagnostics-result' && link.id === 'local') {
      pendingDiagnostics.get(msg.requestId)?.(msg);
      return;
    }
    // The command line stopped waiting for a command (its HTTP request closed):
    // only a pick (P116 review) and a wait --human (P118 review) do something with that.
    if (msg.type === 'cmd-abandoned' && link.id === 'local') return cmdAbandoned(msg.of);
    if (msg.type === 'seat-taken') {
      // This profile already holds a live socket (a service-worker reconnect
      // race — the server keeps ONE seat per profile). Intercept BEFORE
      // handle() (an unknown type there throws) and mark the socket: the
      // 500ms hot reconnect in onclose would churn the server at 2Hz — let
      // the 30s keepalive alarm re-probe instead.
      // Drop the queued journal lines too: the seat HOLDER journals its own
      // transitions — a loser that queued boot lines (two extension builds in
      // one profile share the storage keys and the profile id) flushes
      // duplicate boot events into server.log before it ever reads this.
      if (link.id === 'local') pendingJournal.length = 0;
      s._seatTaken = true;
      if (link.socket === s) link.socket = null;
      // The losing side was silent — a cloned profile dir (machine migration)
      // bounced this worker forever and nothing anywhere said why.
      logLine('seat taken — another live connection holds this profile id (SW reconnect race, or a cloned Chrome profile dir); standing down, the keepalive re-probes');
      return;
    }
    // The stored Ask me first switch still being read (a worker's first
    // milliseconds: a command the server sends as an extreload's new seat is
    // taken): wait for it (5 s at most), so a person who never touched it is
    // not told it couldn't be read. Every later check of this command
    // (assertLinkOn, open's) sees the settled read: it never goes back to pending.
    if (link.id === 'local' && askRead === 'pending') await askReady;
    // Switched off while this socket was still open, or Ask me first and no
    // Allow yet: run nothing.
    const refused = link.enabled && !link.enabled() ? LOCAL_OFF_ERROR : link.id === 'local' && askFirstRefusal(msg);
    if (refused) {
      try {
        s.send(JSON.stringify({ id: msg.id, ok: false, error: refused }));
      } catch {}
      return;
    }
    const reply = await runCommand(link, msg);
    try {
      s.send(JSON.stringify({ id: msg.id, ...reply }));
    } catch {} // the socket closed mid-command: onclose reconnects
    // A recorded tab's picture of this step: after the answer, so it adds no time to the command.
    if (reply.ok) recordStep(msg);
  };
  s.onclose = (ev) => {
    if (link.rpc) {
      clearInterval(s._ping);
      cloudDropPending(s);
      askCancel(s);
    }
    clearTimeout(s._authTimer);
    if (link.socket !== s) return; // a newer socket already took over — don't double-reconnect
    link.socket = null;
    if (s._seatTaken) return;
    if (link.rpc && ev?.code === CLOUD_UNPAIRED) return cloudUnpaired(ev.reason); // lost the seat race — the 30s keepalive alarm re-probes
    // Say so in the pill: 'AI idle' during a bridge outage reads as "done,
    // waiting" — the human can't tell a dead server from a resting agent.
    // But a sub-second reconnect blip must not flash ⚠ on every driven tab
    // either: paint only if the link is still down after a short grace
    // (link.wasOffline arms now so a second onclose can't stack paints;
    // onopen disarms). link.offlinePainted: the ⚠ paint actually landed, so
    // onopen only re-paints tabs that showed it. Only this link's tabs — a
    // tab another link drives is still live.
    if (!link.wasOffline) {
      link.wasOffline = true;
      setTimeout(() => {
        if (!link.wasOffline) return; // reconnected inside the grace — stay calm
        if (link.enabled && !link.enabled()) return; // switched off on purpose, not an outage
        link.offlinePainted = true;
        for (const tabId of drivenTabs) {
          if (ownerOf(tabId) !== link.id) continue;
          pillWrite(tabId, ['⚠ bridge offline — reconnecting…', tabActivity.get(tabId) || [], null, false]);
        }
      }, 2500);
    }
    // Refused for want of a key (the server refuses a &nokey dial), or the
    // server couldn't prove itself: retry on the auth backoff, not at 2Hz.
    if (link.id === 'local' && s._retryMs === undefined && /[?&]nokey=/.test(s.url)) s._retryMs = localAuthDelay(link, 5_000);
    if (s._retryMs !== undefined) return void setTimeout(() => connect(link), s._retryMs);
    // Reconnect right away (local: a flat 500ms); the alarm is only a
    // backstop for a killed SW.
    const delay = link.backoff;
    link.backoff = Math.min(link.backoff * 2, link.retry[1]);
    setTimeout(() => connect(link), delay);
  };
}

// --- Cloud arm ---------------------------------------------------------------
// The Cloud Bridge hub as a second link, running beside `local`: same
// commands, spoken as MCP over JSON-RPC text frames (arm/hello → arm/policy,
// tools/list, tools/call; the text frame `ping` every 20s, answered `pong`).
// Dormant until this profile is paired from the popup: no hub URL and token,
// no dial. Command lines go through commands.js — the CLI's own grammar,
// validation and rendering — then runCommand, so a cloud command is marked,
// narrated and refused exactly like a local one (plus this link's policy).
const CLOUD_PROTOCOL = 'cloud-bridge.v1';
const CLOUD_UNPAIRED = 4401; // the hub's "unknown or revoked arm token" close code
// unrevoked: tokens signed out here while their hub was unreachable, kept only
// to retry the sign-out there (see cloudRevokePending).
let cloudCfg = { hub: '', token: '', enabled: false, pairing: null, notice: '', unrevoked: [] };
const cloudReady = chrome.storage.local
  .get('cloud')
  .then(({ cloud }) => {
    if (cloud && typeof cloud === 'object') cloudCfg = { ...cloudCfg, ...cloud };
    // A pairing stored by 1.36.64 or older holds the hub's expiresIn as it
    // came (hubSeconds holds a new one): a huge one kept the code on the
    // toolbar until the person cancelled (P110). Held to an hour from now, as
    // a new one is, and saved, so a worker that starts again does not move it
    // on; one that is no number has run out.
    const p = cloudCfg.pairing;
    if (p && typeof p === 'object' && !(p.expires <= Date.now() + 3600_000)) saveCloud({ pairing: { ...p, expires: Number.isFinite(p.expires) ? Date.now() + 3600_000 : 0 } });
    actionBadge(); // a pairing that outlived the worker keeps its badge; none clears a stale one
  })
  .catch(() => {});
function saveCloud(patch) {
  cloudCfg = { ...cloudCfg, ...patch };
  if ('pairing' in patch) actionBadge();
  return chrome.storage.local.set({ cloud: cloudCfg }).catch(() => {});
}
// While a pairing waits, the toolbar icon shows the code's first 4 characters:
// the hub's confirm page says to compare them, and the popup (which shows the
// whole code) closes the moment that page opens (Ivan, live: "where i see that
// number?"). Else a ? while an agent on this computer waits for the person's
// Allow (Ask me first). Global badge: per-tab driven markers (•) still win on their tabs.
function actionBadge() {
  const code = cloudCfg.pairing?.code;
  const asking = localOn && localAsk.waiting; // Local AI agents off: no question shows anywhere
  const text = code ? String(code).slice(0, 4) : asking ? '?' : '';
  chrome.action?.setBadgeText({ text })?.catch(() => {});
  if (text) chrome.action?.setBadgeBackgroundColor({ color: '#7c3aed' })?.catch(() => {});
  chrome.action?.setTitle({ title: code ? `chrome-bridge — Cloud Bridge code ${code}` : asking ? 'chrome-bridge — an agent on this computer asks to work in this profile' : 'chrome-bridge' })?.catch(() => {});
}
function cloudArmUrl(hub) {
  const u = new URL('/arm', hub);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  return u.href;
}
addLink({
  id: 'cloud',
  label: 'Cloud Bridge',
  rpc: true,
  retry: [1000, 60000],
  // Replaced by the hub's arm/policy (see cloudPolicy).
  policy: { commands: {}, blockedDomains: [], settingsUrl: '' },
  // Never with an id that isn't the stored one (PROFILE_ID_STORED): the rules are kept under it.
  enabled: () => !!(cloudCfg.enabled && cloudCfg.hub && cloudCfg.token && PROFILE_ID_STORED),
  async dial() {
    cloudHub = bareHost(new URL(cloudCfg.hub).hostname); // its own pages are off-limits to this link
    return cloudArmUrl(cloudCfg.hub);
  },
  // Browsers can't set headers on a WebSocket: the token rides as a subprotocol.
  protocols: () => [CLOUD_PROTOCOL, 'cbtoken.' + cloudCfg.token],
});

function cloudOpen(link, s) {
  const version = chrome.runtime.getManifest().version;
  link.hubName = ''; // until this connection's hub sends its own (arm/name)
  link.hubLogin = '';
  // instanceId: the profile's own id, so the rules the user set for this
  // profile survive turning Cloud AI apps off and on (a new hub record each
  // time). registry: what the hub's settings page lists for it.
  s.send(JSON.stringify({ jsonrpc: '2.0', method: 'arm/hello', params: {
    kind: 'chrome', name: PROFILE_NAME, version, selector: 'profile', instanceId: PROFILE_ID, registry: CLOUD_REGISTRY(),
    offlineHint: `Ask the user to open Chrome (the profile chrome-bridge calls "${PROFILE_NAME}") and check that Cloud AI apps is on in the chrome-bridge popup's ⚙ Settings`,
  } }));
  s._lastPong = Date.now();
  s._ping = setInterval(() => {
    try {
      s.send('ping');
    } catch {}
  }, 20000);
  if (cloudCfg.notice) saveCloud({ notice: '' });
}

// The hub forgot this arm (revoked in its UI, or a reset hub): drop the token
// and stay down — redialing with it would only be refused again.
// The notice is for people (the popup's Cloud AI apps line): no "hub", no "pair".
const CLOUD_FORGOTTEN = 'Cloud Bridge disconnected this Chrome profile (on its web page, or the account\'s data was deleted). To connect it again, turn on Cloud AI apps.';
function cloudUnpaired(reason) {
  logLine('cloud: the hub refused this profile (' + (reason || 'revoked') + ') — unpaired; pair again from the popup');
  saveCloud({ token: '', enabled: false, notice: CLOUD_FORGOTTEN });
}

// The tools live in commands.js (the hub syncs its pre-pairing list from
// there). All of them, whatever the user turned Off: the hub hides an Off
// command's typed tools itself (it knows which from CLOUD_REGISTRY), so its
// list follows a settings change at once. Calls are still refused here.
const CLOUD_TOOLS = () => globalThis.BridgeCommands.TOOLS.map(({ command, ...t }) => t);
// Every command a cloud link may send, in people's words, with the typed tools
// that run it: the hub's settings page lists these per Chrome profile, grouped
// in the order they come — so group by group, in GROUPS order.
const CLOUD_REGISTRY = () => {
  const C = globalThis.BridgeCommands;
  const browser = C.REGISTRY.filter((c) => c.scope === 'browser');
  return C.GROUPS.flatMap((g) => browser.filter((c) => c.group === g)).map((c) => ({
    name: c.name, group: C.GROUP_TITLES[c.group], title: c.title, tools: C.TOOLS.filter((t) => t.command === c.name).map((t) => t.name),
  }));
};

const cloudText = (text, isError = false) => ({ content: [{ type: 'text', text }], isError });
// The dispatch deadline the local server stamps on every command (server.mjs
// ask()): a --diff action queued past it refuses to run rather than act late.
// Without one, every cloud --diff action expired before running (found live).
// Inside the hub's own 120s call timeout; a human hand-off gets its timeout
// (at most CLOUD_CALL_MS: cloudArgv's parse cuts a cloud wait to its call).
const cloudDeadline = (msg) => Date.now() + (msg.human ? Math.min(Number(msg.timeout) || 120000, 280000) + 5000 : 70000);
// The module's errors are worded for the CLI; the cloud has no cli.mjs.
const cloudWords = (text) => String(text).replace(' (see: cli.mjs profiles)', ': pick the Chrome with the tool\'s profile argument instead');

// Requests this arm sends the hub (arm/download, arm/file), answered by id.
let cloudSeq = 0;
const cloudPending = new Map(); // id -> { resolve, reject, timer, socket }
function cloudRequest(link, method, params, ms = 45000) {
  const s = link.socket;
  if (!s || s.readyState !== WebSocket.OPEN) return Promise.reject(new Error('Cloud Bridge is not connected right now; try again in a few seconds'));
  const id = 'arm-' + ++cloudSeq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cloudPending.delete(id);
      reject(new Error(`Cloud Bridge didn't answer within ${ms / 1000}s`));
    }, ms);
    cloudPending.set(id, { resolve, reject, timer, socket: s });
    try {
      s.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    } catch (err) {
      clearTimeout(timer);
      cloudPending.delete(id);
      reject(err);
    }
  });
}
function cloudDropPending(s) {
  for (const [id, p] of cloudPending) {
    if (p.socket !== s) continue;
    cloudPending.delete(id);
    clearTimeout(p.timer);
    p.reject(new Error('the connection to Cloud Bridge dropped before it answered'));
  }
}

// upload over the cloud: no disk, so a file is a public http(s) URL or a
// data: URL (#fragment = file name). URLs are downloaded by the HUB, never
// here: this browser can reach the user's LAN (router, NAS, the local bridge)
// and page content can steer the AI's URL — no hostname check stops a DNS
// name that points there (review). The hub only reaches public addresses.
const CLOUD_UPLOAD_MAX = 10 * 1024 * 1024;
const CLOUD_FILE_HELP = "Cloud Bridge can't read files on the user's computer: give a public http(s) URL, or the bytes as data:<type>;base64,<data>#<name> (chrome_upload takes files: [{url}] or [{name, base64, mimeType}]).";
function b64FromBytes(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
const tooBig = (n) => `the file is ${(n / 1048576).toFixed(1)} MB — Cloud Bridge uploads take up to ${CLOUD_UPLOAD_MAX / 1048576} MB`;
function cloudDataFile(token) {
  const hash = token.lastIndexOf('#');
  let name = 'file';
  try {
    if (hash > 0) name = decodeURIComponent(token.slice(hash + 1)) || 'file';
  } catch {}
  const body = hash > 0 ? token.slice(0, hash) : token;
  const m = /^data:([^,]*),(.*)$/is.exec(body);
  if (!m) throw new Error('unreadable data: URL — ' + CLOUD_FILE_HELP);
  const meta = m[1].split(';');
  const mimeType = meta[0] || 'application/octet-stream';
  let data;
  if (meta.some((p) => p.toLowerCase() === 'base64')) {
    data = m[2].replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data)) throw new Error(`the base64 for ${name} has characters base64 doesn't use (URL-safe -_ ? convert to +/)`);
  } else {
    let text;
    try {
      text = decodeURIComponent(m[2]);
    } catch {
      throw new Error(`the data: URL for ${name} has a broken %-escape — send it as base64`);
    }
    data = b64FromBytes(new TextEncoder().encode(text));
  }
  if (data.length * 0.75 > CLOUD_UPLOAD_MAX) throw new Error(tooBig(data.length * 0.75));
  return { name: name.replace(/[\\/]/g, '_'), mimeType, data };
}
// One upload file the hub downloads; ms: the time it gets (cloudRequest's own when not given).
async function cloudDownload(link, url, ms) {
  const file = await cloudRequest(link, 'arm/download', { url }, ms);
  if (!file || typeof file.data !== 'string' || typeof file.name !== 'string') throw new Error('Cloud Bridge sent back no file for ' + url);
  if (file.data.length * 0.75 > CLOUD_UPLOAD_MAX) throw new Error(tooBig(file.data.length * 0.75));
  return { name: file.name, mimeType: typeof file.mimeType === 'string' ? file.mimeType : 'application/octet-stream', data: file.data };
}
// askFirst: upload is set to Ask, so a link stays {url} until the person says
// yes (askFiles downloads it then). Before that the hub went to an address the
// AI app chose with nobody asked, and a slow file used up the question's time.
function cloudIo(link, askFirst) {
  return {
    async resolveFile(token) {
      if (/^data:/i.test(token)) return cloudDataFile(token);
      if (!/^https?:\/\//i.test(token)) throw new Error(`${token} is not a URL. ${CLOUD_FILE_HELP}`);
      return askFirst ? { url: token } : cloudDownload(link, token);
    },
  };
}
// After the yes to an upload (askGate): the links its question named, each
// downloaded in what is then left of the call — past that its AI app has
// stopped waiting, and the upload would run unseen.
async function askFiles(link, msg, ends) {
  const files = [];
  for (const f of msg.files) {
    const left = ends - Date.now();
    if (typeof f?.url === 'string' && left <= 0) throw new Error(`this call ran out of time before Cloud Bridge could fetch ${f.url}, so nothing was ${msg.type === 'paste' ? 'pasted' : 'uploaded'}. Run ${msg.type === 'paste' ? 'paste' : 'upload'} again in a new call; the user is asked again.`);
    files.push(typeof f?.url === 'string' ? await cloudDownload(link, f.url, Math.ceil(left / 1000) * 1000) : f);
  }
  msg.files = files;
}

// fetch --out / eval --out / net --har over the cloud: there is no disk here, so the hub
// keeps the file for an hour and answers with a link that opens only for the
// signed-in Cloud Bridge account (a HAR carries cookies). The AI app gets it as
// a resource_link it can read back with resources/read.
async function cloudKeep(link, path, mimeType, body, detail) {
  const name = String(path).split(/[\\/]/).pop() || 'download';
  let file;
  try {
    file = await cloudRequest(link, 'arm/file', { name, mimeType, ...body });
  } catch (err) {
    throw new Error(`${name} wasn't saved: ${errMsg(err)}`);
  }
  if (!file || typeof file.url !== 'string') throw new Error(`Cloud Bridge sent back no link for ${name}`);
  const kb = Math.max(1, Math.round((Number(file.size) || 0) / 1024));
  return [
    { type: 'text', text: `saved ${file.name || name} (${kb} KB, ${detail}) → ${file.url}\nThe link works for an hour, only for the user signed in to Cloud Bridge; resources/read on it returns the file to you.` },
    { type: 'resource_link', uri: file.url, name: file.name || name, mimeType: file.mimeType || mimeType, ...(Number.isFinite(file.size) ? { size: file.size } : {}), description: `${detail}; expires ${file.expiresAt || 'in an hour'}` },
  ];
}

// The user's rule for a command on this link: 'off', 'ask', or null (Allow).
// Every command the arm runs goes through it — including the open/close/
// release it runs itself for fetch and doctor --fix.
function policyRule(link, name) {
  const commands = link.policy?.commands || {};
  const rule = Object.hasOwn(commands, name) ? commands[name] : null;
  return rule === 'off' || rule === 'ask' ? rule : null;
}
const PASTE_FILE_RULE = 'paste --file gives a page a file, which the rule for upload covers: ';
// An Off rule as refusal text (null = not off).
function policyRefusal(link, name) {
  if (policyRule(link, name) !== 'off') return null;
  const where = link.policy?.settingsUrl ? ` (${link.policy.settingsUrl})` : '';
  return `${name} is turned off for this Chrome profile in the user's Cloud Bridge settings, so nothing ran. Do the task without it, or ask the user to allow it there${where}.`;
}
// Who a question says is asking: the name the AI app gave itself, in quotes
// (askQuote), or "An AI app" for one that gave none. lookalike: the hub saw
// that name claim Claude or ChatGPT while access went somewhere else (its
// approval page warned once; the question says so every time).
function appName(raw, lookalike) {
  const name = askQuote(raw);
  return !name ? 'An AI app' : lookalike ? `An app calling itself ${name}` : name;
}
// What the question says under its line, by the step: what the line can't say.
function askNote(msg) {
  if (msg.type === 'eval' || (msg.type === 'wait' && msg.js != null)) return 'This is code the AI app wrote. It runs inside that page and can do almost anything you can do there.';
  if (msg.type === 'upload' || (msg.type === 'paste' && Array.isArray(msg.files))) return 'The file comes from the AI app, not from your computer.';
  return '';
}
// The @refs a step points at (askGate reads their names from the page), from
// the message's own fields: text it types or code it runs is never searched.
function askRefs(msg) {
  return [...new Set([msg.target, msg.from, msg.to, msg.scope, msg.selector].filter((v) => typeof v === 'string' && /^@e\d+$/.test(v)))];
}
// The question for a command set to Ask (askUser shows it): the AI app asking,
// what the command does in people's words, the line it would run, one note
// (askNote), its refs, and where the rules change. The line is the whole of it
// — the text it types, the file it uploads, header values — unlike the line the
// hub gets ("***"): this window never leaves the computer. Page code is shown
// as written, and a line that is cut says by how much. askGate adds the website
// and what each ref is once the tab is known. after: what a yes still has to
// fetch (an upload's links). It belongs to its call: the connection the call came on (closed: nobody to tell, so no
// question), and one budget of ASK_MS from the call's start for all its
// questions — a batch's later step can't be allowed after its AI app gave up.
const ASK_LINE_MAX = 2000;
function askFor(link, report, name, msg) {
  const C = globalThis.BridgeCommands;
  // Characters that show as nothing, reorder the text around them or break the
  // line (a file named report<U+202E>fdp.exe reads "reportexe.pdf") show as their code.
  const line = String(C.replayLine(msg, { raw: true }) ?? msg.code ?? msg.js ?? '').replace(/[\p{Cf}\p{Zl}\p{Zp}]|(?![\n\t])\p{Cc}/gu, (c) => `\\u{${c.codePointAt(0).toString(16)}}`);
  const more = line.length - ASK_LINE_MAX;
  const shown = more > 0 ? `${line.slice(0, ASK_LINE_MAX)}\n… ${more} more character${more === 1 ? '' : 's'}` : line;
  const ends = report.started + CLOUD_CALL_MS;
  const after = msg.type === 'upload' || (msg.type === 'paste' && Array.isArray(msg.files)) ? (sent) => askFiles(link, sent, ends) : null;
  return { app: report.app, command: name, title: C.lookup(name)?.title || name, line: shown, note: askNote(msg), refs: askRefs(msg), settingsUrl: link.policy?.settingsUrl || '', socket: report.socket, deadline: report.started + ASK_MS, ends, after };
}
// The hub's rules for this profile (decision d3-design): per-command 'off' (or
// 'ask'), websites the user blocked (each with its subdomains), and the page
// where the user changes them. Anything malformed counts as nothing set.
function cloudPolicy(params) {
  const p = params && typeof params === 'object' ? params : {};
  const commands = p.commands && typeof p.commands === 'object' && !Array.isArray(p.commands) ? p.commands : {};
  const blockedDomains = (Array.isArray(p.blockedDomains) ? p.blockedDomains : []).filter((d) => typeof d === 'string' && d.trim()).map((d) => d.trim().toLowerCase().replace(/\.+$/, ''));
  const settingsUrl = typeof p.settingsUrl === 'string' && /^https?:\/\/[^\s]+$/.test(p.settingsUrl) ? p.settingsUrl : '';
  return { commands, blockedDomains, settingsUrl };
}
const errMsg = (err) => String(err?.message ?? err).replace(/^(Error:\s*)+/, '');
const CLOUD_NO_RULES = "This Chrome profile hasn't received the user's Cloud Bridge rules on this connection yet, so nothing ran. Try again in a few seconds.";
// What one cloud call gets, from the moment it came in: an AI app waits about
// a minute for a call's answer (see ASK_MS) and the hub drops it at 120s. A
// wait is cut to what is left of it, and a batch starts no line after it —
// chrome_wait offered 280s, so a hand-off outlived its call (the AI app read
// a transport error while the pill still said "your turn"), and a batch kept
// acting after its caller had given up.
const CLOUD_CALL_MS = 50_000;
const CLOUD_WAIT_CUT = `Cloud Bridge gives one call ${CLOUD_CALL_MS / 1000} seconds in all, and this one has used them: call again to keep waiting`;
// A hand-off nobody acted in: the local words (waitHumanRun), and the cloud's —
// there is no longer --timeout to offer there, and the chat is where the person is.
const HUMAN_QUIET = 'the human did not act in this tab; nudge them (note <match> …) or re-run with a longer --timeout';
const CLOUD_HUMAN_QUIET = "the user hasn't acted yet; it is still their turn in that tab. Tell them in the chat what to do there, then call chrome_wait with human again";

async function cloudMessage(link, s, data) {
  if (data === 'pong') {
    s._lastPong = Date.now();
    return;
  }
  let msg;
  try {
    msg = JSON.parse(data);
  } catch {
    logLine('cloud: unreadable hub frame ignored');
    return;
  }
  if (!msg || typeof msg !== 'object') return;
  if (msg.method === 'arm/policy') {
    link.policy = cloudPolicy(msg.params);
    s._policy = true; // this connection has its rules: calls may run (see tools/call)
    // The off-limits checks read it. The hub lists its own host too, for a
    // chrome-bridge that doesn't know hubSite: here that one isn't the user's.
    cloudBlocked = link.policy.blockedDomains.filter((d) => !hubSite(d));
    return;
  }
  // The name AI apps pick this profile by: the user may rename it on the
  // hub's page ("Work laptop"), and a command line saying --profile with that
  // name means this Chrome. Sent on every connection and on each rename.
  if (msg.method === 'arm/name') {
    const name = msg.params?.name;
    link.hubName = typeof name === 'string' && name.trim() ? name.trim().slice(0, 64) : '';
    // Whose Cloud Bridge account this profile is connected to, for the popup:
    // a pairing code can be approved under another account than the person
    // meant. Held for this connection only — never saved, never sent on.
    const login = msg.params?.login;
    link.hubLogin = typeof login === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/.test(login) ? login : '';
    return;
  }
  if (msg.id === undefined || msg.id === null) return; // a notification this version doesn't know
  if (!msg.method && cloudPending.has(msg.id)) {
    const p = cloudPending.get(msg.id);
    cloudPending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.error) p.reject(new Error(String(msg.error.message || 'Cloud Bridge refused the request')));
    else p.resolve(msg.result || {});
    return;
  }
  if (!msg.method) return; // an answer nobody waits for any more (timed out, or its socket closed)
  const reply = (body) => {
    try {
      s.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...body }));
    } catch {} // gone: the hub tells its caller the arm dropped
  };
  if (msg.method === 'tools/list') return reply({ result: { tools: CLOUD_TOOLS() } });
  if (msg.method === 'tools/call') {
    const { name, arguments: args, _meta: meta } = msg.params || {};
    // app: who a question in Chrome says is asking (the name the user allowed the AI app under,
    // and the hub's flag for a name that looks like another app's).
    const app = appName(meta?.clientName, meta?.clientLookalike === true);
    // socket + started: a question belongs to this call — the connection it came
    // on, and the time it has left (askUser).
    const report = { command: null, site: null, steps: [], batch: false, app, socket: s, started: Date.now() };
    // No rules on this connection yet: link.policy is the last connection's, or
    // the default with every step allowed. The hub sends them right after
    // arm/hello, before any call; one that comes first runs nothing.
    if (!s._policy) return reply({ result: cloudText(CLOUD_NO_RULES, true) });
    let result;
    busy++; // the whole call, not only its commands: between two steps, or while the hub fetches a file, it runs none
    try {
      result = await cloudCall(link, name, args && typeof args === 'object' ? args : {}, report);
    } catch (err) {
      result = cloudText(errMsg(err), true);
    } finally {
      busy--;
    }
    const activity = cloudActivity(report);
    return reply({ result: activity ? { ...result, _meta: { [CLOUD_ACTIVITY]: activity } } : result });
  }
  if (msg.method === 'ping') return reply({ result: {} });
  reply({ error: { code: -32601, message: 'Method not found: ' + msg.method } });
}

// What the hub's Activity page shows for a call, in the result's _meta (the hub
// never forwards _meta to the AI app): the command word, the site it acted on,
// its replay line — commands.js replayLine, the history --batch form, so
// typed values, dialog answers, upload files and header values are already
// "***" and a step a replay must skip is a comment — and a preview of what it
// answered. The hub keeps line and preview only when the user opted in. A batch
// reports "batch", its lines in order, the last site it acted on, and a preview
// that echoes each step by its replay line (the AI app's own "$ <line>" echo
// carries the typed values). A step with a value to hide keeps no output: a
// --diff verdict can show the value it typed. Capped so a long eval or a big
// fetch can't bloat every frame.
const CLOUD_ACTIVITY = 'cloud-bridge/activity';
const CLOUD_LINE_MAX = 2000;
const CLOUD_LINES_MAX = 8000;
const CLOUD_PREVIEW_MAX = 2000;
function cloudReplay(name, msg, ok) {
  const line = globalThis.BridgeCommands.replayLine(msg, { ok });
  const failed = ok ? '' : 'failed · ';
  if (line == null) return `# ${failed}${name}: its code spans several lines, which one line of a script can't hold`;
  return line.length > CLOUD_LINE_MAX ? `# ${failed}${name}: ${line.length} characters, too long to keep` : line;
}
function cloudStep(name, msg, result) {
  const secret = /^# secret · /.test(globalThis.BridgeCommands.replayLine(msg, { ok: true }) ?? '');
  const text = secret ? "(its answer isn't kept: it can show what was typed)" : (result.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  return { line: cloudReplay(name, msg, !result.isError), text };
}
function cloudActivity(report) {
  const out = {};
  const command = report.batch ? 'batch' : report.command;
  if (command) out.command = command;
  if (report.site) out.site = report.site;
  const kept = [];
  let size = 0;
  for (const [i, { line }] of report.steps.entries()) {
    if (size + line.length + 1 > CLOUD_LINES_MAX) {
      kept.push(`# … ${report.steps.length - i} more line(s), too long to keep`);
      break;
    }
    kept.push(line);
    size += line.length + 1;
  }
  if (kept.length) out.line = kept.join('\n');
  const preview = report.batch ? report.steps.map((s) => `${s.line.startsWith('#') ? s.line : '$ ' + s.line}${s.text ? '\n' + s.text : ''}`).join('\n') : (report.steps[0]?.text ?? '');
  if (preview) out.preview = preview.length > CLOUD_PREVIEW_MAX ? preview.slice(0, CLOUD_PREVIEW_MAX - 1) + '…' : preview;
  return Object.keys(out).length ? out : null;
}
// The site (host) a command acted on: the address it opened, went to or
// fetched, else its tab's when the command picked it (findTab's _tabAt; a
// close leaves no tab to ask afterwards), else the tab it has now (open).
// Never one on this computer or its network: tabs hides those from the cloud
// too, and the hub's page is no place to learn them.
async function cloudSite(msg) {
  const tab = msg._tabAt || (msg._tabId != null ? await chrome.tabs.get(msg._tabId).catch(() => null) : null);
  const goes = ['open', 'navigate', 'fetch'].includes(msg.type);
  if (!goes && (!tab || tabOffLimits(tab))) return null;
  const raw = goes ? msg.url : tab.url;
  let u;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  // offLimitsUrl refuses every other scheme; about:blank and blob: have no host.
  if (offLimitsUrl(raw)) return null;
  return u.host.toLowerCase() || null;
}

async function cloudCall(link, name, args, report) {
  if (name === 'chrome') return cloudLine(link, String(args.command ?? ''), report);
  if (name === 'chrome_batch') {
    report.batch = true;
    const lines = (Array.isArray(args.lines) ? args.lines : []).map((l) => String(l).trim()).filter((l) => l && !l.startsWith('#'));
    if (!lines.length) return cloudText('chrome_batch needs lines, e.g. ["tabs", "snap <match>"].', true);
    const content = [];
    for (const [i, line] of lines.entries()) {
      // The hub connection this call came on dropped: the hub has already told
      // the AI app the call failed, so a later line would act with nobody told.
      if (report.socket && report.socket.readyState !== WebSocket.OPEN) {
        content.push({ type: 'text', text: `stopped here: Cloud Bridge disconnected, so the ${lines.length - i} line(s) from here did not run` });
        return { content, isError: true };
      }
      // Out of time: the AI app is about to stop waiting for this call's answer.
      if (Date.now() - report.started > CLOUD_CALL_MS) {
        content.push({ type: 'text', text: `stopped here: this call has run for ${CLOUD_CALL_MS / 1000} seconds, about as long as an AI app waits for an answer, so the ${lines.length - i} line(s) from here did not run — send them in a new call` });
        return { content, isError: true };
      }
      report.stop = null;
      const r = await cloudLine(link, line, report);
      content.push({ type: 'text', text: '$ ' + line }, ...r.content);
      if (r.isError) {
        if (i < lines.length - 1) content.push({ type: 'text', text: `stopped here: the ${lines.length - 1 - i} line(s) after it did not run` });
        return { content, isError: true };
      }
      // A wall is no failure, but the lines after it were written for the page behind it (P46: the batch ran on, and clicked).
      if (report.stop && i < lines.length - 1) {
        content.push({ type: 'text', text: `stopped here: that step answered ${report.stop}, so the ${lines.length - 1 - i} line(s) after it did not run — do what its answer says, then send them in a new call (lines that are meant to go on from that page: send that step without --diff)` });
        return { content, isError: true };
      }
    }
    return { content, isError: false };
  }
  let argv;
  try {
    argv = globalThis.BridgeCommands.toolArgv(name, args);
  } catch (err) {
    return cloudText(errMsg(err), true);
  }
  if (argv) return cloudArgv(link, argv, report);
  return cloudText(`Unknown tool ${name}: this Chrome offers ${CLOUD_TOOLS().map((t) => t.name).join(', ')}. Call tools/list to refresh.`, true);
}

// One command line → MCP content, the way cli.mjs would run and print it.
async function cloudLine(link, line, report) {
  let split;
  try {
    split = globalThis.BridgeCommands.splitLine(line);
  } catch (err) {
    return cloudText(cloudWords(errMsg(err)), true);
  }
  const { profile, argv } = split;
  // Through the cloud a Chrome is the name AI apps pick it by. Once the user
  // renamed it on the hub's page, that name (any case, as the hub compares)
  // is the only one: hub names are unique only among themselves, so this
  // Chrome's word name may be ANOTHER Chrome's hub name, and accepting it
  // would run the line here when the hub routed it here for another reason
  // (review). Without a hub rename the word name is the hub name.
  const hubName = link?.hubName || '';
  const renamed = hubName && hubName !== PROFILE_NAME;
  const named = renamed ? profile?.toLowerCase() === hubName.toLowerCase() : profile === PROFILE_NAME || (hubName && profile?.toLowerCase() === hubName.toLowerCase());
  if (profile && !named && !(PROFILE_ID && PROFILE_ID.startsWith(profile))) {
    const known = renamed ? `"${hubName}" on Cloud Bridge${profile === PROFILE_NAME ? `; "${PROFILE_NAME}" is its chrome-bridge name, which Cloud Bridge doesn't use since the rename` : ''}` : `"${PROFILE_NAME}"`;
    return cloudText(`--profile ${profile} is not this Chrome (${known}). Pick the Chrome with the tool's profile argument instead.`, true);
  }
  return cloudArgv(link, argv, report);
}

async function cloudArgv(link, argv, report) {
  const C = globalThis.BridgeCommands;
  let parsed;
  let ask = null;
  try {
    if (!argv[0]) return cloudText('Empty command. Start with: tabs', true);
    // help <command> and <command> --help, as the CLI answers them: here `help`
    // was an unknown word, `snap --help` looked for a tab named --help, and a
    // wrong word got the names with no way to one command's form (P51). --help
    // counts only as the first word after the command (`note m --help` is text).
    const names = `Commands: ${C.REGISTRY.filter((c) => c.scope === 'browser').map((c) => c.name).join(', ')}. One command's form: help <command>`;
    const asked = argv[0] === 'help' || argv[1] === '--help';
    while (argv[0] === 'help') argv = argv.slice(1); // `help help` is `help`
    if (!argv[0]) return cloudText(names);
    const entry = C.lookup(argv[0]);
    if (!entry) return cloudText(`Unknown command: ${argv[0]}. ${names}`, true);
    if (asked && entry.scope === 'browser') {
      const typed = C.TOOLS.filter((t) => t.command === entry.name).map((t) => t.name);
      return cloudText([
        `usage: ${entry.usage}`,
        ...(entry.diskBound === 'clipboard' ? ['Through Cloud Bridge there is no clipboard to read: give the text after --. --file takes a public http(s) URL or a data: URL, not a path.'] : entry.diskBound ? ["Through Cloud Bridge the part that is a file on the CLI's computer differs: the chrome tool's description says how."] : []),
        ...(typed.length ? [`Or call ${typed.join(' / ')}: a typed tool takes named arguments and describes each.`] : []),
      ].join('\n'));
    }
    report.command = entry.name;
    if (entry.scope !== 'browser') return cloudText(`${entry.name} manages the user's local chrome-bridge install; it isn't available through Cloud Bridge.`, true);
    // shot's <out> is a file on the CLI's disk; the cloud returns the image, so the name is optional.
    if (entry.name === 'shot' && argv[1] && (argv[2] === undefined || argv[2].startsWith('-'))) argv = [argv[0], argv[1], 'shot.png', ...argv.slice(2)];
    // Policy before parse: parse downloads upload files, and an Off command must not fetch anything
    // (one set to Ask fetches after the yes: cloudIo).
    // paste --file gives a page a file from the AI app, as upload does, so
    // upload's rule covers it too (review of P111: with Upload files set to
    // Off or Ask and Paste on Allow, the file went in with nobody asked). Any
    // --file before the -- counts: the rule is read before parse can fetch.
    const dashes = argv.indexOf('--');
    const pasteFiles = entry.name === 'paste' && argv.slice(1, dashes < 0 ? argv.length : dashes).includes('--file');
    const early = policyRefusal(link, entry.name) || (pasteFiles && policyRefusal(link, 'upload') ? PASTE_FILE_RULE + policyRefusal(link, 'upload') : null);
    if (early) return cloudText(early, true);
    // No stdin or clipboard here: parse names the alternative. A wait gets what is left of its call.
    parsed = await C.parse(argv, { ...cloudIo(link, policyRule(link, entry.name) === 'ask' || (pasteFiles && policyRule(link, 'upload') === 'ask')), waitMax: Math.max(1000, CLOUD_CALL_MS - (Date.now() - report.started)) });
    // wait --js runs page code like eval, so eval's rule covers it too; a paste with files is under upload's.
    const ruled = parsed.name === 'wait' && parsed.msg.js ? 'eval' : parsed.name === 'paste' && Array.isArray(parsed.msg.files) ? 'upload' : parsed.name;
    const refused = ruled !== parsed.name && policyRefusal(link, ruled) ? (ruled === 'upload' ? PASTE_FILE_RULE : '') + policyRefusal(link, ruled) : null;
    if (refused) {
      const r = cloudText(refused, true);
      report.steps.push(cloudStep(parsed.name, parsed.msg, r));
      return r;
    }
    // Either rule set to Ask asks: the command's own, or the one that covers what it does (eval's for page code, upload's for a pasted file), named first.
    const asking = [ruled, parsed.name].find((name) => policyRule(link, name) === 'ask');
    if (asking) ask = askFor(link, report, asking, parsed.msg);
  } catch (err) {
    return cloudText(cloudWords(errMsg(err)), true);
  }
  const sent = { ...parsed.msg, deadlineAt: cloudDeadline(parsed.msg) };
  const result = parsed.name === 'fetch' ? await cloudFetch(link, parsed, report, ask) : await cloudRun(link, parsed, sent, report, ask);
  // A wait that ran out of time names the next call, in the cloud's words: a
  // hand-off always, a page wait when it is the call's time that ran out.
  const said = result.isError && parsed.name === 'wait' ? result.content[0] : null;
  if (said && /timeout after \d+ms/.test(said.text)) { // unanchored: a page wait's reads "async: timeout after…" (runEval)
    if (parsed.msg.human) said.text = said.text.replace(HUMAN_QUIET, CLOUD_HUMAN_QUIET);
    else if (Date.now() - report.started >= CLOUD_CALL_MS) said.text += '\n' + CLOUD_WAIT_CUT;
  }
  report.steps.push(cloudStep(parsed.name, parsed.msg, result));
  report.site = (await cloudSite(parsed.name === 'fetch' ? parsed.msg : sent)) || report.site;
  if (!result.isError) report.stop = C.batchStop(parsed.msg, result.content[0]?.text); // chrome_batch reads it
  return result;
}

// A parsed command → its reply rendered as MCP content.
async function cloudRun(link, parsed, sent, report, ask) {
  const C = globalThis.BridgeCommands;
  const reply = await runCommand(link, sent, ask);
  const warnings = C.replyWarnings(reply);
  if (!reply.ok) return cloudText([String(reply.error), ...warnings].join('\n'), true);
  if (parsed.name === 'doctor') {
    // The extension answers {rows, stale}; server.mjs flattens that into the
    // rows render() and cli.mjs expect (one profile here, so no profile tags).
    const { rows = [], stale = [] } = reply.result || {};
    reply.result = [...rows, ...(stale.length ? [{ staleMemory: stale, pruned: !!parsed.msg.fix }] : [])];
  }
  if (parsed.name === 'doctor' && parsed.msg.fix) {
    // cli.mjs's doctor --fix: one release per residue row, never a driven tab.
    const residue = reply.result.filter((row) => !(row.driven || row.error || row.staleMemory) && (row.grouped || row.status || row.emulated || row.debugger));
    let refused = policyRefusal(link, 'release');
    // Release set to Ask: one question for all of them, not one per tab.
    if (!refused && residue.length && policyRule(link, 'release') === 'ask') {
      const q = { ...askFor(link, report, 'release', { type: 'release', urlMatch: 'id:' + residue[0].id }), line: residue.map((row) => `release id:${row.id}`).join('\n'), site: null };
      const answer = await askUser(q);
      if (answer !== 'once') refused = askRefusal(q, answer);
    }
    for (const row of residue) {
      const r = refused ? { ok: false, error: refused } : await runCommand(link, { type: 'release', urlMatch: 'id:' + row.id });
      row.fixed = r.ok ? 'released' : 'release failed: ' + r.error;
    }
  }
  if (parsed.name === 'net' && parsed.view?.har) {
    const { lines, har } = reply.result || {};
    const text = { type: 'text', text: [String(lines ?? ''), ...warnings].join('\n') };
    if (!har?.log) return { content: [text, { type: 'text', text: 'the extension returned no HAR for this capture' }], isError: true };
    try {
      const kept = await cloudKeep(link, parsed.view.har, 'application/json', { text: JSON.stringify(har, null, 1) }, `HAR 1.2, ${har.log.entries.length} entries — contains cookies/tokens: treat it as a secret`);
      return { content: [text, ...kept], isError: false };
    } catch (err) {
      return { content: [text, { type: 'text', text: errMsg(err) }], isError: true };
    }
  }
  if (parsed.name === 'shot') {
    const result = reply.result;
    const note = result && typeof result === 'object' ? result.note : null;
    const dataUrl = String(note ? result.data : result);
    const m = /^data:([^;,]+);base64,(.*)$/s.exec(dataUrl);
    const content = [{ type: 'image', data: m ? m[2] : dataUrl, mimeType: m ? m[1] : 'image/png' }];
    const text = [note, ...warnings].filter(Boolean).join('\n');
    if (text) content.unshift({ type: 'text', text });
    return { content, isError: false };
  }
  let out;
  try {
    out = C.render(parsed, reply.result);
  } catch (err) {
    return cloudText(errMsg(err), true);
  }
  // eval --out (P111): the result whole, as a link, like fetch --out.
  if (parsed.name === 'eval' && parsed.view?.outFile) {
    const post = warnings.length ? [{ type: 'text', text: warnings.join('\n') }] : [];
    try {
      const kept = await cloudKeep(link, parsed.view.outFile, typeof reply.result === 'string' ? 'text/plain' : 'application/json', { text: out.text }, `${out.text.length} characters`);
      return { content: [...kept, ...post], isError: false };
    } catch (err) {
      return { content: [{ type: 'text', text: errMsg(err) }, ...post], isError: true };
    }
  }
  return cloudText([out.text, ...out.warnings, ...warnings].join('\n'));
}

// cli.mjs's fetch: no matching tab → a scratch tab on the target's origin
// (fetching from an unrelated tab is cross-origin and dies on CORS).
async function cloudFetch(link, parsed, report, ask) {
  const C = globalThis.BridgeCommands;
  const { urlMatch: match, url } = parsed.msg;
  const { keep, host, outFile } = parsed.view;
  const notes = [];
  let res = await runCommand(link, { ...parsed.msg }, ask);
  if (!res.ok && String(res.error).includes('no tab matching') && !String(res.error).includes('in any connected profile')) {
    const refused = policyRefusal(link, 'open') || (keep ? null : policyRefusal(link, 'close'));
    if (refused) return cloudText(`${res.error}\nA scratch tab on ${host} would need it: ${refused}`, true);
    // One question for all of it (the try above found no tab, so it asked
    // nothing): the fetch when it's set to Ask, the tab it opens and closes when those are.
    const asked = [ask?.command, policyRule(link, 'open') === 'ask' && 'open', !keep && policyRule(link, 'close') === 'ask' && 'close'].filter(Boolean);
    if (asked.length) {
      const base = ask || askFor(link, report, 'open', parsed.msg);
      const q = { ...base, command: asked.length > 1 ? `${asked.slice(0, -1).join(', ')} and ${asked.at(-1)}` : asked[0], line: `${base.line}\n# in a new tab on ${host}${keep ? '' : ', closed after'}`, site: hostOf(url) };
      const answer = await askUser(q);
      if (answer !== 'once') return cloudText(`${res.error}\n${askRefusal(q, answer)}`, true);
    }
    notes.push(`no tab matching "${match}" — opened a scratch tab on ${host} for this fetch${keep ? ' (kept open)' : ''}`);
    const opened = await runCommand(link, { type: 'open', url });
    if (!opened.ok) return cloudText(String(opened.error), true);
    res = await runCommand(link, { ...parsed.msg, urlMatch: `id:${opened.result.id}` });
    if (!keep) await runCommand(link, { type: 'close', urlMatch: `id:${opened.result.id}` });
  }
  const warnings = C.replyWarnings(res);
  if (!res.ok) return cloudText([...notes, String(res.error), ...warnings].join('\n'), true);
  const r = res.result;
  if (r.binary && !outFile) return cloudText([...notes, `binary response (${r.ct || 'unknown type'}) — save it: fetch <match> <url> --out <name> (you get a download link)`, ...warnings].join('\n'), true);
  if (/text\/html/i.test(r.ct || '')) notes.push(`⚠ response is HTML, not the JSON you likely wanted — an unmatched dev-proxy route serves the SPA shell; check the path (status ${r.status})`);
  if (outFile) {
    const mime = String(r.ct || '').split(';')[0].trim() || (r.binary ? 'application/octet-stream' : 'text/plain');
    const pre = notes.length ? [{ type: 'text', text: notes.join('\n') }] : [];
    const post = warnings.length ? [{ type: 'text', text: warnings.join('\n') }] : [];
    try {
      const kept = await cloudKeep(link, outFile, mime, r.binary ? { data: r.body || '' } : { text: r.body || '' }, `${r.status} ${r.ct || ''}${r.truncated ? ' — page capped the body at 512KB' : ''}`.trim());
      return { content: [...pre, ...kept, ...post], isError: false };
    } catch (err) {
      return { content: [...pre, { type: 'text', text: errMsg(err) }, ...post], isError: true };
    }
  }
  const cap = 50_000;
  const body = r.body || '';
  const shown = body.length > cap ? body.slice(0, cap) + `\n… body truncated at ${cap} chars — fetch a narrower URL` : body || '(empty body)';
  return cloudText([...notes, `${r.status} ${r.ct || ''}${r.truncated ? ' (page capped the body at 512KB)' : ''}`, shown, ...warnings].join('\n'));
}

// Pairing (device code): /pair/start → the user approves the code in a tab →
// /pair/poll hands over the arm token. The pending pairing lives in storage,
// so a service worker that dies mid-pairing resumes polling on its next wake
// (keepalive alarm, popup).
function cloudState() {
  const p = cloudCfg.pairing;
  return {
    hub: cloudCfg.hub, paired: !!cloudCfg.token, enabled: !!cloudCfg.enabled, connected: linkOpen('cloud'), profile: PROFILE_NAME,
    login: (linkOpen('cloud') && links.get('cloud').hubLogin) || '', // the account, as this connection's hub said it (arm/name)
    noId: !PROFILE_ID_STORED, // the cloud link stays down (its enabled()): the popup says why
    pairing: p ? { code: p.code, verificationUri: p.verificationUri, expires: p.expires } : null, notice: cloudCfg.notice || '',
  };
}
// Signing out tells the hub too, so AI apps stop listing this profile (before,
// off → on left a second "poplar" there, offline forever). The hub can't
// replace a record by name (20 profile names, so two profiles can share one):
// a token the hub didn't confirm stays in cloudCfg.unrevoked and is retried on
// the keepalive alarm and on the next pairing until the hub answers.
async function cloudRevoke(hub, token) {
  if (!hub || !token) return true;
  try {
    const res = await fetch(new URL('/arm/revoke', hub).href, { method: 'POST', headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(5000) });
    return res.ok;
  } catch {
    return false;
  }
}
let cloudRevoking = false;
async function cloudRevokePending() {
  if (cloudRevoking || !cloudCfg.unrevoked?.length) return;
  cloudRevoking = true;
  try {
    const batch = cloudCfg.unrevoked;
    const left = [];
    for (const t of batch) if (!(await cloudRevoke(t.hub, t.token))) left.push(t);
    // Entries added while these were in flight (cloudForget saves a NEW array) stay too.
    const tried = new Set(batch);
    await saveCloud({ unrevoked: [...left, ...(cloudCfg.unrevoked || []).filter((t) => !tried.has(t))] });
  } finally {
    cloudRevoking = false;
  }
}
// The hub answers every 20s "ping" with "pong". None for 70s: the socket is dead
// without having closed (calls on it hung until the hub's 120s timeout — found
// live with ChatGPT). Close it so onclose redials.
const CLOUD_PONG_STALE_MS = 70000;
function cloudHeartbeatCheck(now = Date.now()) {
  const s = links.get('cloud')?.socket;
  if (!s || s.readyState !== WebSocket.OPEN || !s._lastPong || now - s._lastPong <= CLOUD_PONG_STALE_MS) return;
  logLine('cloud: no heartbeat from the hub for ' + Math.round((now - s._lastPong) / 1000) + 's — reconnecting');
  try {
    s.close();
  } catch {}
}
// Detach before closing: the hub's own 4401 for this socket must not read as
// "the hub forgot this profile" (cloudUnpaired) while we're the ones leaving.
function cloudDrop() {
  const link = links.get('cloud');
  const s = link.socket;
  link.socket = null;
  try {
    s?.close();
  } catch {}
}
// Forget this profile's token here; tell its hub (now, or until it answers).
async function cloudForget(patch) {
  const { hub, token } = cloudCfg;
  cloudDrop();
  await saveCloud({ ...patch, token: '', enabled: false });
  if (await cloudRevoke(hub, token)) return true;
  if (hub && token) await saveCloud({ unrevoked: [...(cloudCfg.unrevoked || []), { hub, token }].slice(-5) });
  logLine('cloud: signed out here, but ' + hub + ' was unreachable — the sign-out there is retried until it answers');
  return false;
}
async function cloudSignOut() {
  if (await cloudForget({ pairing: null, notice: '' })) return { ok: true, ...cloudState() };
  return { ok: true, ...cloudState(), notice: "Signed out here. Cloud Bridge couldn't be reached, so AI apps may list this profile until it can be; chrome-bridge keeps trying." };
}
// What a hub answers is shown to the person: a message on the popup's Cloud AI
// apps line, the code on its line, on the toolbar icon and in its tooltip. The
// person chose the hub, and it is still another computer's text (P88): a
// message is one line of 200 characters at most, a code is shown only in the
// shape Cloud Bridge makes (ABCD-2345), the page to confirm it on is a web
// page, and an answer that is no JSON object counts as an empty one.
const HUB_TEXT_MAX = 200;
function hubText(raw) {
  const chars = typeof raw === 'string' ? [...raw.slice(0, HUB_TEXT_MAX * 8).replace(/\p{Cf}/gu, '').replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, ' ').trim()] : [];
  return chars.length > HUB_TEXT_MAX ? chars.slice(0, HUB_TEXT_MAX - 1).join('') + '…' : chars.join('');
}
const hubCode = (raw) => (typeof raw === 'string' && /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(raw) ? raw : '');
const hubPage = (raw) => (typeof raw === 'string' && raw.length <= 2000 && /^https?:\/\/[^\s]+$/.test(raw) ? raw : '');
// A pairing's two numbers are the hub's as well (P100): seconds between two
// polls, and seconds until the code is gone. A text for the first made the
// poll loop turn as fast as the hub answered (NaN is no delay), a huge second
// kept the code on the toolbar until the person cancelled. A number is held
// to its range, anything else gets what Cloud Bridge itself would send.
const hubSeconds = (raw, usual, max) => (Number.isFinite(raw) ? Math.min(Math.max(raw, 1), max) : usual);
const HUB_NO_CODE = "That address answered, but not with a Cloud Bridge code. Check the address, or use the public Cloud Bridge.";
async function hubPost(hub, path, body) {
  const res = await fetch(new URL(path, hub).href, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const answer = await res.json().catch(() => null);
  return { status: res.status, body: answer && typeof answer === 'object' && !Array.isArray(answer) ? answer : {} };
}
async function cloudPair(hubInput) {
  let hub;
  try {
    // No fallback to the stored hub: an empty address must not pair with a
    // hub the user just chose not to use (found by review).
    hub = new URL(String(hubInput || ''));
    if (!/^https?:$/.test(hub.protocol)) throw new Error('scheme');
  } catch {
    return { ok: false, error: 'Enter the Cloud Bridge hub URL, e.g. https://cloud-bridge.<you>.workers.dev' };
  }
  // Only a hub that answered becomes this profile's hub: a typo must not
  // point the current token at another host.
  const { status, body } = await hubPost(hub.origin, '/pair/start', { kind: 'chrome', name: PROFILE_NAME });
  if (!body.code) return { ok: false, error: hubText(body.message) || `The hub answered ${status}. Check the URL.` };
  const code = hubCode(body.code), page = hubPage(body.verificationUri);
  if (!code || !page) return { ok: false, error: HUB_NO_CODE };
  // The previous token's record goes (now or on a later retry), or AI apps would list this profile twice.
  cloudForget({}).then(() => cloudRevokePending());
  await saveCloud({ hub: hub.origin, token: '', enabled: false, notice: '', pairing: { code, pollToken: body.pollToken, verificationUri: page, interval: hubSeconds(body.interval, 3, 60), expires: Date.now() + hubSeconds(body.expiresIn, 600, 3600) * 1000 } });
  chrome.tabs.create({ url: page }).catch(() => {});
  cloudPollPairing();
  return { ok: true, ...cloudState() };
}
let cloudPolling = false;
async function cloudPollPairing() {
  if (cloudPolling || !cloudCfg.pairing) return;
  cloudPolling = true;
  try {
    while (cloudCfg.pairing && Date.now() < cloudCfg.pairing.expires) {
      await new Promise((r) => setTimeout(r, hubSeconds(cloudCfg.pairing.interval, 3, 60) * 1000)); // held here too: a pairing stored by 1.36.64 or older holds the hub's number as it came
      const p = cloudCfg.pairing;
      if (!p) return;
      let reply;
      try {
        reply = await hubPost(cloudCfg.hub, '/pair/poll', { code: p.code, pollToken: p.pollToken });
      } catch {
        continue; // hub unreachable for a moment: keep polling until the code expires
      }
      if (cloudCfg.pairing !== p) return; // cancelled or restarted meanwhile
      if (reply.body.status === 'pending') continue;
      // A busy or failing hub isn't an answer: the code is still waiting (a 429
      // or a 5xx used to end the pairing). slow_down (RFC 8628; the hub's
      // per-network limit) or any 429: poll 5 seconds slower, as the RFC says.
      const slowDown = reply.body.status === 'slow_down' || reply.status === 429;
      if (slowDown || reply.status >= 500) {
        if (slowDown) await saveCloud({ pairing: { ...p, interval: Math.min((p.interval || 3) + 5, 60) } });
        continue;
      }
      if (reply.body.status === 'approved' && reply.body.armToken) {
        await saveCloud({ token: reply.body.armToken, enabled: true, pairing: null, notice: '' });
        logLine('cloud: paired with ' + cloudCfg.hub);
        connect(links.get('cloud'));
        return;
      }
      await saveCloud({ pairing: null, notice: hubText(reply.body.message) || 'Pairing ended. Start again.' });
      return;
    }
    if (cloudCfg.pairing) await saveCloud({ pairing: null, notice: 'The pairing code expired. Start again.' });
  } finally {
    cloudPolling = false;
  }
}

// Wait for the profile id before the first dial — otherwise this connect
// races the storage read and the seat is held with extId=null until the next
// SW cycle (days, on a healthy server). Reconnects run after idReady settled.
// Watchdog: a WEDGED storage read (profile corruption) must not keep the
// bridge offline forever — connect with an id for this worker's life (the
// server seats no id-less dial) and say so. Only when the timer WON: logging from the timer itself fired on every healthy
// boot too, 5s after the id had loaded — a false wedge in every swlogs.
Promise.race([
  Promise.all([idReady, installReady, cloudReady, localReady, askReady]),
  new Promise((r) => setTimeout(() => r('wedged'), 5000)),
]).then((won) => {
  if (won === 'wedged') {
    if (!PROFILE_ID) setProfileId(crypto.randomUUID());
    logLine('profile-id storage read wedged (5s) — connecting with an id for this session only');
  }
  localLoaded = true; // a wedged read keeps the default: on
  for (const link of links.values()) connect(link);
  if (!PROFILE_ID_STORED && cloudCfg.enabled && cloudCfg.token) logLine("cloud: not connecting — this profile's stored id hasn't loaded, and the hub keeps the user's rules under it; the keepalive alarm dials once it has, and an id Chrome couldn't read or save stays out until Chrome restarts");
  cloudPollPairing();
});

// A store update Chrome has downloaded installs only once this worker goes
// idle, and a connected one never does (the links' pings, the alarm below): it
// waited for a Chrome restart. So take it at the first alarm with nothing to
// lose: no command or cloud call running, no driven tab (a reload forgets
// them, as extreload does; the debugger is only ever on a driven tab) and none
// of our pages open (a reload closes the popup under the person's hand). The
// flag is memory only: a worker that dies is idle, and Chrome installs the
// update itself.
let updateWaiting = false;
chrome.runtime.onUpdateAvailable.addListener(() => {
  updateWaiting = true;
});
async function updateWhenIdle() {
  const idle = () => updateWaiting && !busy && !drivenTabs.size;
  if (!idle()) return;
  const pages = await chrome.runtime.getContexts({ contextTypes: ['POPUP', 'TAB'] }).catch(() => [null]);
  if (pages.length || !idle()) return;
  updateWaiting = false; // one reload, however many alarms land before it
  journal('update', null, 'installing the update Chrome downloaded — the extension reconnects in a few seconds');
  // The journal line goes out first, as extreload's reply does. A command that
  // arrived meanwhile keeps the worker: the next idle alarm tries again.
  setTimeout(() => (busy || drivenTabs.size ? (updateWaiting = true) : chrome.runtime.reload()), 250);
}

// Keep the service worker (and its WebSockets) alive; re-dial every link
// that dropped. Chrome floors sub-30s alarm periods to 30s (and warns) — ask
// for 0.5 outright.
chrome.alarms.create('keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => {
  updateWhenIdle();
  cloudHeartbeatCheck();
  // A local socket still proving itself (≤5s, its own timer ends it) isn't dead.
  for (const link of links.values()) if (!linkOpen(link.id) && !(link.socket?.readyState === WebSocket.OPEN && link.socket._authTimer && !link.socket._authed)) connect(link);
  cloudPollPairing();
  cloudRevokePending();
});

// --- Driven-tab marking -----------------------------------------------------
// Tabs the bridge touches get a gradient frame + corner tag in-page and a
// shared "🟣 Bridge" tab group, so the user can see at a glance what's being
// driven. `release` undoes all of it.
const drivenTabs = new Set();
// tabId -> id of the link whose command marked it (see Links and
// assertLinkMayDrive). Set when a command claims a tab, dropped on release.
const tabOwner = new Map();
// tabId -> the session name (BRIDGE_SESSION) of the last local command on the driven tab: `tabs` shows it.
const tabSession = new Map();

// The human's ⏏ reclaim, ENFORCED: tabId → reclaim time. Without this the
// next command in the agent's loop re-marks a ⏏-released tab within seconds
// (findTab auto-marks every match) — the reclaim was visible but not
// durable, and from the human's seat "nobody noticed". findTab refuses every
// command on a reclaimed tab except an explicit `mark` (the deliberate
// re-claim, which clears the flag) and `release` (cleanup — it keeps the
// flag, so an agent can't bypass the gate by releasing). No time-based lapse:
// a 60s expiry let a polling agent silently re-drive a tab the human took
// back — the gate now holds until `mark` says the human handed it back.
// Persisted like tabActivity: an SW restart used to wipe the flag and let the
// agent's next command re-drive a tab the human had taken back — the veto
// outlived its worker only by luck (the heartbeat keeps the SW warm while the
// bridge runs, but a crash or an update kills it mid-gate).
const humanReclaimed = new Map();
const ownershipSeq = new Map();

// A tab Chrome replaced (tabs.onReplaced gives it a new id): old id -> the id
// the tab has now. The agent's id:<old> stays a name for the tab (tabMatches)
// and the answer says the new one (swapNotes). Before 1.36.72 the old id was
// answered "no tab with id:… re-copy it from the toolbar popup", and an agent
// that opened the tab itself has no popup. Kept in storage.session with the
// rest: gone with an extension reload or a browser restart.
// Not seen live: on Chrome 156 (2026-12-03) a speculation-rules prerender
// that was activated and chrome.tabs.discard both kept the tab's id, and
// onReplaced fired for neither. Built on the event as Chrome documents it.
const tabAlias = new Map();
const oldIdsOf = (tabId) => [...tabAlias].filter(([, now]) => now === tabId).map(([was]) => was);
// New ids whose emulation ended with the swap (remapTabId drops it: the
// debugger session died with the old page). The next answer on the tab says so.
const emulationLost = new Set();

// Per-tab bridge state lives in chrome.storage.session: it survives the MV3
// service-worker cycle and dies with the browser — exactly the lifetime these
// visuals have. Without it an SW restart wiped the maps while the pages kept
// their banners/emulation: driven tabs became strangers (no pill
// updates, release wouldn't clean up) and unemulate no-op'd on a still-live
// override. The in-memory maps stay the fast path; persist() writes through.
// (tabStatus/tabActivity are declared below; persist() only runs after them.)
// False until the `ready` rehydration below completes. persist() during the
// hydration window would serialize the half-empty maps over the good copy in
// storage.session — and the wake-up event is often itself a tab close
// (onRemoved fires before hydration fills drivenTabs). If the SW then dies
// before the next command's persist, emulatedTabs is gone while the device
// override is still live and unemulate no-ops forever.
let hydrated = false;
// onReplaced pairs that fired before hydration completed — replayed inside
// `ready` after the storage restore (the old id's state exists again) and
// BEFORE the live prune (the old id is already gone from tabs.query; the
// prune would delete the very state the replay needs to move).

// Runs in the page; must be self-contained.
// No document.title prefix: pages rewrite their title constantly (unread
// counts, SPA navs), so it never stays put — and it leaks into any page that
// reads its own title. The tab group is the strip marker; it can't clobber it.
// Runs in the page; must be self-contained. respectHide (the SW-death
// catch-up passes it): honor a ✕ hide recorded on THIS document instead of
// resurrecting a pill the human dismissed — markTab's own re-mark (a new
// agent action) still re-banners, matching the old behavior.
function injectBanner(respectHide) {
  const existing = document.getElementById('bridge-banner');
  if (existing) {
    // A banner from a previous extension load carries handlers bound to a
    // dead service worker — ⏏/✕/history all dead after a reload. Rebuild.
    // dataset.fading: a '✓ released' pill mid-fade must not block a re-mark
    // either — rebuild, or the re-driven tab keeps a dead 'released' pill.
    if (existing.dataset.v === chrome.runtime.getManifest().version && !existing.dataset.fading) return;
    existing.remove();
  }
  if (respectHide && document.documentElement.dataset.bridgeHide === '1') return; // ✕'d this document, no navigation since
  // Building the pill ends the hide — clear the flag so a stale '1' can never
  // outlive a visible pill and silently block a later respectHide revive
  // (✕ → release → re-drive leaves the flag behind otherwise).
  delete document.documentElement.dataset.bridgeHide;
  const d = document.createElement('div');
  d.id = 'bridge-banner';
  d.dataset.v = chrome.runtime.getManifest().version; // load tag — handlers die with their worker, see the rebuild above
  // The viewport frame starts invisible: it lights up only while a command is
  // in flight (pillInject toggles opacity) — a peripheral "the agent is acting
  // RIGHT NOW" signal — while the pill carries identity + history and idle
  // tabs stay clean. pointer-events: none, covers nothing. The frame is four
  // gradient edge-stripes (a CSS border can't hold a gradient, and
  // border-image can't transition — the opacity fade keeps the on/off from
  // snapping at command boundaries); the stops chain violet→indigo→cyan
  // continuously around the perimeter, matching the pill's own gradient.
  d.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;opacity:0;transition:opacity .15s ease;' +
    'background:' +
    'linear-gradient(90deg,#7c3aed,#4f46e5,#0e7490) 0 0/100% 3px no-repeat,' +
    'linear-gradient(180deg,#0e7490,#4f46e5,#7c3aed) 100% 0/3px 100% no-repeat,' +
    'linear-gradient(90deg,#0e7490,#4f46e5,#7c3aed) 0 100%/100% 3px no-repeat,' +
    'linear-gradient(180deg,#7c3aed,#4f46e5,#0e7490) 0 0/3px 100% no-repeat';
  // The pill lives in a shadow root, not the light DOM: innerText/textContent
  // never cross a shadow boundary, so `document.body.innerText` (eval, agent
  // scripts) stops scraping the pill's own narration — on an unrendered page
  // the pill was the ONLY body text and eval returned it as the result (#57).
  // OPEN mode: pillInject/flashReleased run in whatever world the tab's refs
  // live in (MAIN on CSP-fallback tabs) and must reach in via .shadowRoot — a
  // closed root's saved reference wouldn't cross worlds. The page could still
  // reach in too, but it could already remove the host outright; the ⏏ guard
  // is isTrusted, not DOM obscurity. Bonus: page CSS resets can't clobber us.
  const shadow = d.attachShadow({ mode: 'open' });
  const pill = document.createElement('div');
  // The gradient stops stay dark enough that white 12px text keeps passing
  // WCAG AA (violet #7c3aed ≈ 6.6:1, indigo #4f46e5 ≈ 6.9:1, cyan #0e7490 ≈
  // 5.2:1 — a lighter cyan would drop under 4.5:1) — the pill's whole job is
  // being read at a glance. system-ui matches the OS face (SF/Segoe) next to
  // native Chrome UI.
  pill.style.cssText =
    'position:fixed;bottom:8px;right:8px;background:linear-gradient(135deg,#7c3aed,#4f46e5,#0e7490);color:#fff;font:12px system-ui,sans-serif;padding:3px 10px;border-radius:11px;pointer-events:auto;cursor:pointer;box-shadow:0 1px 4px rgba(0,0,0,.4);user-select:none;display:flex;align-items:center;gap:6px';
  // The pill is the product's trust surface — make it reachable and announced
  // for keyboard/screen-reader users (this tool's own pitch is an a11y tree).
  // role=GROUP, not button: the ⏏/✕ spans are role=button children, and a
  // button inside a button hides the children from some screen readers — a
  // group exposes all three controls. tabIndex + Enter/Space stay: the pill
  // body still opens the history panel for keyboard users.
  pill.setAttribute('role', 'group');
  pill.tabIndex = 0;
  pill.setAttribute('aria-label', 'An AI agent is driving this tab (chrome-bridge) — press Enter for action history');
  const label = document.createElement('span');
  label.setAttribute('role', 'status'); // narration changes announced politely
  label.setAttribute('aria-live', 'polite');
  // Long labels (a 90-char note) ellipsize instead of wrapping into a ragged
  // two-line pill — and never clip the ✕/⏏ buttons (⏏ must stay clickable).
  // min-width:0 lets the flex item shrink below its content width so the
  // ellipsis can actually engage; flex+align-items:center on the pill keeps
  // the emoji glyphs (✕/⏏ sit on different font baselines than system-ui
  // text) vertically centered with the label instead of baseline-misaligned.
  label.style.cssText = 'white-space:nowrap;max-width:min(60vw,480px);overflow:hidden;text-overflow:ellipsis;min-width:0';
  label.textContent = '🟣 AI idle';
  const x = document.createElement('span');
  x.textContent = '✕';
  x.title = 'hide until next navigation';
  x.setAttribute('role', 'button');
  x.tabIndex = 0;
  x.setAttribute('aria-label', 'hide agent pill until next navigation');
  x.style.opacity = '.75';
  x.onclick = (e) => {
    e.stopPropagation();
    // Record the hide on the DOCUMENT: it survives SW restarts (the DOM
    // outlives the worker) and dies with the next navigation — exactly the
    // "hidden until next navigation" contract. The SW-death catch-up reads
    // it to know not to resurrect the pill on a still-same document.
    document.documentElement.dataset.bridgeHide = '1';
    d.remove();
  };
  x.onkeydown = (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      e.stopPropagation();
      document.documentElement.dataset.bridgeHide = '1';
      d.remove();
    }
  };
  pill.title = 'An AI agent is driving this tab (chrome-bridge) — click for history · ⏏ releases · ✕ hides';
  // Click the pill body → a scrolling log of what the agent did on this tab
  // (pill.dataset.log, fed by pillInject). Click again to close. The ✕ span
  // keeps the old whole-pill click-to-hide behavior.
  pill.onclick = () => {
    if (shadow.querySelector('#bridge-log')) {
      shadow.querySelector('#bridge-log').remove();
      return;
    }
    const p = document.createElement('pre');
    p.id = 'bridge-log';
    // Keyboard-reachable (tabIndex + role=log so it scrolls and announces),
    // Esc closes — the panel was Enter-openable but never focusable before.
    p.tabIndex = 0;
    p.setAttribute('role', 'log');
    p.style.cssText =
      'position:fixed;bottom:36px;right:8px;width:380px;max-width:calc(100vw - 16px);max-height:50vh;overflow:auto;margin:0;background:rgba(24,12,40,.94);color:#e9d5ff;font:11px/1.6 monospace;padding:8px 10px;border-radius:8px;pointer-events:auto;white-space:pre-wrap;box-shadow:0 2px 12px rgba(0,0,0,.5)';
    p.textContent = pill.dataset.log || '(no activity yet)';
    p.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        p.remove();
      }
    });
    shadow.appendChild(p);
    p.focus();
  };
  pill.onkeydown = (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      pill.onclick(e);
    }
  };
  // ⏏: the human's "disconnect the agent from this tab" — no CLI needed.
  // Release, not hide: ✕ only hides until the next navigation; ⏏ ends the
  // bridge's claim (markers, group, device emulation). isTrusted is the
  // security boundary: a hostile page can dispatchEvent synthetic clicks,
  // and without this guard it could strip its own driven markers while the
  // agent keeps driving — the one signal README promises a page can't fake.
  // Same defense wait --human already uses for trusted input.
  const off = document.createElement('span');
  off.id = 'bridge-disconnect';
  off.textContent = '⏏';
  off.title = 'disconnect the agent from this tab — it stays released until deliberately re-marked';
  off.setAttribute('role', 'button');
  off.tabIndex = 0;
  off.setAttribute('aria-label', 'disconnect the agent from this tab');
  off.style.opacity = '.75';
  const selfRelease = (e) => {
    if (!e.isTrusted) return; // synthetic — page JS can't fake trusted input
    e.preventDefault();
    e.stopPropagation();
    chrome.runtime.sendMessage({ type: 'self-release' }).catch(() => {
      // The worker is mid-reload (extreload/update) — the release died with
      // it. A dead click that changes nothing reads as broken; say so in
      // place. The new worker's boot catch-up re-asserts the pill on the
      // still-driven tab within seconds, resetting this label.
      label.textContent = '🟣 ⚠ bridge reloading — click ⏏ again in a moment';
    });
  };
  off.onclick = selfRelease;
  off.onkeydown = (e) => {
    if (e.key === 'Enter' || e.key === ' ') selfRelease(e); // Enter/Space only — Tab must keep moving focus (any-key released on keydown, found by review)
  };
  // Order: label, ⏏ release, ✕ hide LAST — the toast/notification convention
  // (dismiss is always the terminal control; Material chips, macOS banners).
  pill.append(label, off, x);
  shadow.appendChild(pill);
  (document.body || document.documentElement).appendChild(d);
}

function removeBanner() {
  document.getElementById('bridge-banner')?.remove();
}

// Runs in the page; must be self-contained. The human clicked ⏏: confirm the
// release in place and let the pill fade out — a pill that just vanishes
// reads as a glitch, not an acknowledgement. dataset.fading tells injectBanner
// to rebuild (not early-return) if the agent re-marks inside the fade window.
function flashReleased() {
  const banner = document.getElementById('bridge-banner');
  const pill = banner?.shadowRoot?.querySelector('div');
  if (!pill) return;
  banner.dataset.fading = '1';
  banner.style.opacity = '0';
  // Honest about in-flight work: a synthetic type loop already dispatched
  // page-side keeps running to its end — the README says so, the pill must
  // not claim otherwise at the exact moment it matters.
  pill.firstChild.textContent = '🟣 ✓ released — yours again (a running action may still finish)';
  pill.title = 'released';
  pill.style.pointerEvents = 'none';
  banner.shadowRoot.querySelector('#bridge-log')?.remove();
  setTimeout(() => banner.remove(), 2000);
}

// --- Live status in the corner pill ------------------------------------------
// The human watching the tab sees what the agent is doing, not just that it
// is: every command re-labels the pill ("🟣 clicking @e4") and appends to a
// 30-entry ring shown as the pill tooltip and the click-to-open log panel.
// recordActivity is fire-and-forget — never awaited, so it adds no latency to
// the command path. A pill the user hid via ✕ stays hidden: pillInject no-ops
// when the banner is absent.
const tabActivity = new Map(); // tabId -> last 30 "HH:MM:SS label" lines

// Runs in the page; must be self-contained. `@e21`-style refs mean nothing to
// a human, so resolve them to the element's own name right here — refs live in
// this world's window.__bridgeRefs, no extra round trip needed. `active` also
// lights the viewport frame for the duration of the command. (target is
// vestigial — every @eN in label/lines resolves, not just the command's own.)
function pillInject(label, lines, target, active) {
  const banner = document.getElementById('bridge-banner');
  // Sentinels let the SW tell a page-deleted pill (rebuild it — a page or SPA
  // re-render can wipe #bridge-banner mid-session) from the user's ✕ hide
  // (respect it — bridgeHide is set only by the ✕ handler).
  if (!banner) return document.documentElement.dataset.bridgeHide === '1' ? 'hid' : 'gone';
  const pill = banner.shadowRoot?.querySelector('div');
  if (!pill) return;
  banner.style.opacity = active ? '1' : '0';
  // Every @eN — in the current label AND the 30-line history ring — resolves
  // to the element's own name: the ring is the human-readable record, and raw
  // refs are agent-speak. Refs live in this world's window.__bridgeRefs (they
  // persist across snaps in the same document); a dead ref (navigated away,
  // nameless element) stays as @eN.
  const refName = (r) => {
    const el = window.__bridgeRefs?.[r.slice(1)];
    const name = String(el?.getAttribute('aria-label') || el?.innerText || el?.placeholder || '').replace(/\s+/g, ' ').trim().slice(0, 24);
    return name ? '"' + name + '"' : r;
  };
  label = label.replace(/@e\d+/g, refName);
  lines = lines.map((l) => l.replace(/@e\d+/g, refName));
  pill.firstChild.textContent = '🟣 ' + label;
  const log = lines.join('\n');
  pill.dataset.log = log;
  // Fixed short hint naming all three affordances — a 30-line native tooltip
  // doesn't scroll and duplicates the click-to-open panel that holds the log.
  pill.title = 'AI is driving this tab — click for history · ⏏ releases · ✕ hides';
  const p = banner.shadowRoot?.querySelector('#bridge-log');
  if (p) {
    p.textContent = log || '(no activity yet)'; // panel open → live-update it
    p.scrollTop = p.scrollHeight; // newest last — an opened panel shows what just happened, not the oldest lines
  }
}

// Per-tab command counter: the idle-reset in onmessage is delayed ~800ms so a
// fast command's in-flight label stays glanceable, and the counter keeps that
// delayed reset from clobbering a NEWER command's label in rapid sequences.
const pillSeq = new Map();
// tabId -> commands currently running. The seq guard alone can't tell "a newer
// command started" from "a sibling started during this one and is still
// running" — both bump seq — so the idle-reset also checks this.
const inflight = new Map();
// tabId -> the in-flight command's 'ing…' label. restoreBanner and the
// reconnect restore repaint THIS (not 'AI idle') while a command is still
// running — a shot's banner window used to blink the pill idle mid-command.
const pillBusy = new Map();
// tabId -> chain of pill writes. Pill-bound executeScripts land whenever
// Chrome runs them: a tick fired just before its command ended used to land
// AFTER the idle reset, freezing its '… 5s' label on the pill forever (#41).
// Every narration write rides one per-tab chain so the last write SCHEDULED
// is the last to LAND. Fire-and-forget like every narration (executeScript
// can pend forever on an uncommitted navigation — never await this in a
// command path).
const pillQ = new Map();
function pillWrite(tabId, args, world) {
  const nav = navSeq.get(tabId) || 0;
  const ownership = ownershipSeq.get(tabId) || 0;
  const current = () => drivenTabs.has(tabId) && (navSeq.get(tabId) || 0) === nav && (ownershipSeq.get(tabId) || 0) === ownership;
  const document = chrome.scripting.executeScript({ target: { tabId }, world: 'ISOLATED', func: () => null })
    .then((result) => result?.[0]?.documentId).catch(() => null);
  const run = (pillQ.get(tabId) || Promise.resolve()).then(async () => {
    if (!current()) return;
    const documentId = await document;
    if (!documentId || !current()) return;
    const target = { tabId, documentIds: [documentId] };
    const inj = { target, func: pillInject, args };
    if (world) inj.world = world;
    const result = await chrome.scripting.executeScript(inj);
    if (current()) await revivePill(tabId, result, args, target, current);
  }).catch(() => {});
  const tail = run.catch(() => {});
  pillQ.set(tabId, tail);
  tail.then(() => pillQ.get(tabId) === tail && pillQ.delete(tabId)); // self-pruning, groupChain-style
  return run;
}
// tabId -> consecutive failures since the last ok (cleared by a success,
// release, or tab close). Drives the failure-aware idle label.
const failedSinceOk = new Map();
const idleLabel = (tabId) => {
  if (stillTurn.has(tabId)) return STILL_TURN;
  const n = failedSinceOk.get(tabId) || 0;
  return n ? `AI idle — ⚠ ${n} failed since last ok` : 'AI idle';
};
// tabId -> { url, t0, nav, timer }: a hand-off ended with nobody acting (its time
// ran out, or its command line stopped waiting) and the AI is expected back
// (P114). Until its next command there the pill goes on saying whose turn it
// is: it read "✗ 🙋 the AI is back on this tab", then "AI idle — ⚠ 1 failed
// since last ok" with a ✗ on the group, again every 50 seconds through Cloud
// Bridge. url and t0 are the first hand-off's: the next one goes on from
// them, so what the person did in between counts. nav is the page's count
// (navSeq) when the turn began: another one is another page.
const stillTurn = new Map();
const STILL_TURN = '🙋 still your turn — act in this tab';
const HAND_OFF_DONE = '🙋 asked you to act in this tab';
// How long the AI is expected back. An AI app asks again within seconds, a
// local agent after its tool's timeout; an agent that is gone must not leave
// "your turn" on a tab for good.
const STILL_TURN_MS = 120_000;
function stillTurnStart(tabId, url, t0) {
  clearTimeout(stillTurn.get(tabId)?.timer);
  stillTurn.set(tabId, { url, t0, nav: navSeq.get(tabId) || 0, timer: setTimeout(() => stillTurnEnd(tabId, true), STILL_TURN_MS) });
}
// lapsed: the AI did not come back, and the tab reads as it did after any
// hand-off that ran out: a ✗ line, a ✗ on the group, one more failure. Not on
// another page than the hand-off's: the person went there, so they did act,
// and no failure goes on a page they brought.
function stillTurnEnd(tabId, lapsed) {
  const turn = stillTurn.get(tabId);
  if (!turn) return;
  clearTimeout(turn.timer);
  stillTurn.delete(tabId);
  if (!lapsed || !drivenTabs.has(tabId)) return;
  const same = (navSeq.get(tabId) || 0) === turn.nav;
  if (same) failedSinceOk.set(tabId, (failedSinceOk.get(tabId) || 0) + 1);
  setStatus(tabId, same ? '✗' : '✅');
  if (same) pushActivity(tabId, '✗ ' + HAND_OFF_DONE + ' — gave up waiting — time ran out');
  if (!(inflight.get(tabId) > 0)) pillWrite(tabId, [idleLabel(tabId), tabActivity.get(tabId) || [], null, false]);
}
// The pill is read by the human, not the agent: raw Error text ('timeout
// after 120000ms — nudge them (note <match> …)') is agent-speak on the
// product's trust surface. Map the common failures to human words here, at
// the single pill-bound site — the agent-facing error field stays verbatim.
const humanizeErr = (err) => {
  const s = String(err).replace(/^(Error:\s*)+/, '');
  if (/timeout after \d+ms/.test(s)) return 'gave up waiting — time ran out';
  if (/tab was closed/i.test(s)) return 'the tab was closed';
  if (/debugger|detached|extension disconnected|not connected/i.test(s)) return 'lost the connection to the page';
  return s.replace(/[;—] (use|nudge|re-run|tell the user|run) [\s\S]*$/i, '').slice(0, 60);
};
// Chrome's raw tab-gone errors ('No tab with id: …') read as internal noise —
// name what happened and the recovery move, in the house style of findTab's
// 'run tabs to re-find it'. 'Cannot access contents of' is a different beast:
// the restricted-page rejection (chrome://, Web Store, PDF), not a gone tab.
// chrome.debugger protocol errors surface with the JSON envelope AS the
// message ('Error: {"code":-32602,"message":"No dialog is showing"}') — the
// agent read the envelope instead of the cause (log-mining find).
const errText = (e) => {
  const s = String(e?.message || e);
  const m = /^(?:Error: )?\{"code":-\d+,"message":"((?:[^"\\]|\\.)*)"/.exec(s.trim());
  return m ? m[1].replace(/\\"/g, '"') : s;
};
const wrapErr = (err) => {
  const s = errText(err);
  // Case-SENSITIVE on Chrome's raw shape ("No tab with id: 123."): findTab's
  // own curated "no tab with id:… — … run tabs to find the tab again" must
  // survive untouched (the /i version ate it — surfaced in single-profile CI,
  // where commands skip the server's multi-profile probe and hit this path).
  if (/No tab with id: \d|The frame was removed/.test(s)) return 'the tab was closed (or navigated) mid-command — run tabs to re-find it';
  if (/Cannot access contents of/i.test(s)) return 'that page is off-limits to extensions (chrome://, Web Store, PDF) — pick another tab';
  // runEval already names the wedge case (http tab with a dead debugger);
  // what lands here is a tab genuinely ON another extension's page.
  if (/Cannot access a chrome-extension:\/\/ URL/.test(s)) return "that tab shows another extension's page — Chrome blocks cross-extension scripting; pick another tab";
  return s;
};
// tabId -> interval re-labeling the pill with elapsed seconds while a command
// runs. One 5s tick per tab (not per command): a 30s net capture stops
// reading as "stuck" — the human sees honest progress without the DOM being
// touched at animation frequency. Stopped the moment inflight hits 0.
const pillTick = new Map();
function startTick(tabId, msg, t0) {
  if (pillTick.has(tabId)) return; // a sibling command is already ticking
  const { ing } = activityPhrases(msg);
  pillTick.set(
    tabId,
    setInterval(() => {
      if (!inflight.get(tabId) || !currentActivity(tabId, msg)) return stopTick(tabId);
      const args = [`${ing}… ${Math.round((Date.now() - t0) / 1000)}s`, tabActivity.get(tabId) || [], msg.target || null, true];
      pillWrite(tabId, args, 'MAIN');
    }, 5000)
  );
}
function stopTick(tabId) {
  clearInterval(pillTick.get(tabId));
  pillTick.delete(tabId);
}

function pushActivity(tabId, line) {
  const lines = tabActivity.get(tabId) || [];
  lines.push(new Date().toISOString().slice(11, 19) + ' ' + line);
  if (lines.length > 30) lines.shift();
  tabActivity.set(tabId, lines);
  persist();
  return lines;
}

// The pill is page DOM — a page script or SPA re-render can delete
// #bridge-banner mid-session, and every narration then no-ops silently while
// the agent keeps driving. pillInject's 'gone' sentinel (vs 'hid' — the
// user's ✕ sets bridgeHide, and that stays respected) re-asserts the banner
// on the next narration, mirroring restoreBanner's two-call pattern.
// bannerSuppressed gates this: never rebuild the pill into a shot/wait
// capture window — the exact regression removeBannerForCapture exists to
// prevent.
async function revivePill(tabId, res, args, target, current) {
  if (res?.[0]?.result !== 'gone') return;
  if (!current() || bannerSuppressed.has(tabId)) return;
  await chrome.scripting.executeScript({ target, func: injectBanner });
  if (!current() || bannerSuppressed.has(tabId)) return;
  await chrome.scripting.executeScript({ target, func: pillInject, args, world: 'MAIN' });
}

function currentActivity(tabId, msg) {
  return msg._pill && drivenTabs.has(tabId) && msg._pillNav === (navSeq.get(tabId) || 0) && msg._pillOwnership === (ownershipSeq.get(tabId) || 0);
}

function recordActivity(tabId, msg) {
  // A hand-off after one nobody acted in goes on with the same turn: one
  // history line and one count of seconds for all of it (P114). Any other
  // command of the link that drives the tab is the AI back on it — but a
  // note, its word to the person. Another link's command here is a read.
  const turn = msg.type === 'wait' && msg.human ? stillTurn.get(tabId) : null;
  if (turn) {
    clearTimeout(turn.timer); // it came back: nothing lapses while this hand-off runs
    msg._still = turn.t0;
  } else if (msg.type !== 'note' && msg._link === ownerOf(tabId)) stillTurnEnd(tabId);
  const { ing, done } = activityPhrases(msg);
  // the line is there from the first hand-off, unless a new page emptied the history
  const lines = msg._still && tabActivity.get(tabId)?.length ? tabActivity.get(tabId) : pushActivity(tabId, done);
  pillSeq.set(tabId, (pillSeq.get(tabId) || 0) + 1);
  msg._pill = true; // onmessage's finally decrements inflight only for commands that recorded
  msg._pillNav = navSeq.get(tabId) || 0;
  msg._pillOwnership = ownershipSeq.get(tabId) || 0;
  inflight.set(tabId, (inflight.get(tabId) || 0) + 1);
  pillBusy.set(tabId, ing + '…'); // what restoreBanner/reconnect repaints while a command runs
  startTick(tabId, msg, msg._still || Date.now());
  // Refs live in the MAIN world (snap runs there) — inject there or the pill
  // falls back to raw '@e4' agent-speak.
  pillWrite(tabId, [ing + '…', lines, msg.target || null, true], 'MAIN');
}

// One-line command summary for the pill, in human words: present-continuous
// while the command runs ("taking screenshot…"), past tense for the tooltip
// history ring. The user glances at the tab to see what the agent is doing
// RIGHT NOW — agent-speak like "click @e4" doesn't answer that.
// Adding a command? EIGHT registries stay in sync (a missing one fails SILENTLY):
// cli.mjs USAGE · extension/commands.js REGISTRY + parse() (or cli.mjs run() for the
// commands the CLI handles itself) · extension/commands.js REPLAY · server.mjs route() (only if it
// needs special routing) · background.js handle() · ACT_VERBS (pill narration) · MUTATING.
const ACT_VERBS = {
  open: ['opening page', 'opened page'],
  navigate: ['opening page', 'opened page'],
  close: ['closing tab', 'closed tab'],
  mark: ['marking tab', 'marked tab'],
  release: ['releasing tab', 'released tab'],
  activate: ['activating tab', 'activated tab'],
  snap: ['reading page', 'read page'],
  shot: ['taking screenshot', 'took screenshot'],
  click: ['clicking', 'clicked'],
  drag: ['dragging', 'dragged'],
  dialog: ['answering a dialog', 'answered a dialog'],
  fill: ['filling in', 'filled in'],
  clear: ['clearing', 'cleared'],
  select: ['selecting text in', 'selected text in'],
  paste: ['pasting into', 'pasted into'],
  upload: ['uploading file to', 'uploaded file to'],
  type: ['typing into', 'typed into'],
  press: ['pressing', 'pressed'],
  hover: ['hovering over', 'hovered over'],
  scroll: ['scrolling', 'scrolled'],
  wait: ['waiting for', 'waited for'],
  ask: ['asking Nano', 'asked Nano'],
  eval: ['running a script', 'ran a script'],
  measure: ['measuring layout', 'measured layout'],
  grid: ['toggling alignment grid', 'toggled alignment grid'],
  net: ['watching network', 'watched network'],
  perf: ['measuring CPU', 'measured CPU'],
  console: ['reading page logs', 'read page logs'],
  emulate: ['emulating device', 'emulated device'],
  unemulate: ['clearing device emulation', 'cleared device emulation'],
  resize: ['resizing window', 'resized window'],
  fetch: ['fetching', 'fetched'],
  cookies: ['reading cookies', 'read cookies'],
  record: ['starting a clip', 'started a clip'],
  pick: ['🙋 your turn — click what you mean', 'asked you to point at an element'],
};
function activityPhrases(msg) {
  if (msg.type === 'note') {
    const t = msg.text.length > 90 ? msg.text.slice(0, 87) + '…' : msg.text;
    return { ing: '💬 ' + t, done: '💬 ' + t };
  }
  // --human: the pill label IS the handoff — the human must notice it's their
  // turn; the ticker appends elapsed seconds while they take it.
  // done is in the history from the hand-off's first second: it read "the AI is back on this tab" all through the person's turn.
  if (msg.type === 'wait' && msg.human) return { ing: msg._still ? STILL_TURN : '🙋 your turn — act in this tab', done: HAND_OFF_DONE };
  // --pixel-change has no selector/text detail — bare 'waiting for' told the
  // human nothing about the longest watch the bridge runs.
  if (msg.type === 'wait' && msg.pixel) return { ing: 'watching for pixel changes', done: 'saw pixels change' };
  if (msg.type === 'wait' && msg.js) return { ing: 'waiting for a page condition', done: 'saw the page condition' };
  if (msg.type === 'emulate' && msg.focus) return { ing: 'emulating focus', done: 'emulated focus' };
  if (msg.type === 'record' && msg.action === 'stop') return { ing: 'saving the clip', done: 'saved the clip' };
  let v = ACT_VERBS[msg.type] || [msg.type, msg.type];
  // dialog's --text answer stays OUT of the pill, mirroring the server's
  // summarize() redaction — a prompt answer can be a password or a 2FA code,
  // and the pill is page DOM anyone reading the screen can see.
  const detail = msg.target || msg.key || msg.selector || msg.find || (msg.type === 'dialog' ? '' : msg.text) || msg.question || msg.url || '';
  if (msg.type === 'snap' && msg.find) v = ['searching page for', 'searched page for'];
  if (msg.type === 'snap' && msg.plain) v = ['reading text', 'read text'];
  if (msg.type === 'scroll' && detail && !['up', 'down', 'top', 'bottom'].includes(detail)) v = ['scrolling to', 'scrolled to'];
  const cut = (s) => (s.length > 36 ? s.slice(0, 33) + '…' : s);
  return { ing: cut(detail ? v[0] + ' ' + detail : v[0]), done: cut(detail ? v[1] + ' ' + detail : v[1]) };
}

// Serialized per window: two concurrent first-ever marks would both query
// "no Bridge group yet" and each create one — tab groups never auto-dissolve,
// so the duplicate would live forever. The group's title goes through the
// same chain, so it never paints a group a queued ungroup is about to empty.
const groupChain = new Map(); // windowId -> in-flight grouping
function onGroupChain(windowId, fn) {
  const run = (groupChain.get(windowId) || Promise.resolve()).then(fn);
  const tail = run.catch(() => {});
  groupChain.set(windowId, tail);
  tail.then(() => groupChain.get(windowId) === tail && groupChain.delete(windowId)); // self-pruning; the identity guard keeps a newer in-flight chain's entry
  return run;
}
async function groupTab(tabId) {
  let windowId;
  try {
    ({ windowId } = await chrome.tabs.get(tabId));
  } catch {
    return; // tab died mid-command — grouping is best-effort
  }
  try {
    // Gate at resume: a release that landed while this mark sat queued must
    // not be un-done by the queued grouping (markTab adds to drivenTabs
    // synchronously before calling, so every call site passes the gate).
    await onGroupChain(windowId, () => (drivenTabs.has(tabId) ? groupTabNow(tabId) : null));
  } catch {} // e.g. chrome:// pages can't be grouped
}

// --- Status on the group ------------------------------------------------------
// The tab group's title is the driven tabs' status, as Claude in Chrome's
// "⌛Claude" is (P119; the page's own favicon is left alone): ⏳ while a
// command runs on any tab of the group, else ✅ or ✗ as the last command that
// ended there went, 🟣 before any. One group per window, so one status for
// all its tabs. The title changes, so the group is found by any of them
// (and "🟣 Bridge" is every group made before 1.36.170).
const tabStatus = new Map(); // tabId -> '⏳' | '✅' | '✗', in the order they were set
const isBridgeGroup = (g) => /^(?:🟣|⏳|✅|✗) Bridge$/.test(g?.title || '');
function groupTitle(tabIds) {
  let last = '🟣';
  for (const [id, s] of tabStatus) if (tabIds.includes(id)) last = s === '⏳' || last === '⏳' ? '⏳' : s;
  return last + ' Bridge';
}
// Runs on the window's group chain: retitles its Bridge groups from their tabs' status
// (a person can drag a second one in from another window).
async function paintGroupNow(windowId) {
  for (const g of (await chrome.tabGroups.query({ windowId })).filter(isBridgeGroup)) {
    const title = groupTitle((await chrome.tabs.query({ groupId: g.id })).map((t) => t.id));
    if (g.title !== title) await chrome.tabGroups.update(g.id, { title });
  }
}
// Chrome refuses a group change while the person drags a tab ("Tabs cannot be
// edited right now"): try again, 5 times a second apart. The paint reads the
// status when it runs, so a late one paints what is true then.
const paintGroup = (windowId, n = 0) =>
  onGroupChain(windowId, () => paintGroupNow(windowId)).catch(() => n < 5 && setTimeout(() => paintGroup(windowId, n + 1), 1000));
async function setStatus(tabId, emoji) {
  tabStatus.delete(tabId); // set again at the end: the map's order is the order commands ended in
  if (emoji !== null) tabStatus.set(tabId, emoji);
  persist();
  try {
    await paintGroup((await chrome.tabs.get(tabId)).windowId);
  } catch {} // the tab is gone: onRemoved repaints its window
}
async function groupTabNow(tabId) {
  // The Bridge group is ALWAYS re-derived from the tab's own window — a
  // cached global id teleports tabs in multi-window sessions:
  // chrome.tabs.group with a cross-window groupId does not throw, it MOVES
  // the tab into the cached group's window (verified against Chromium's
  // tabs_api.cc — found by the v1.18.12 flow review). Derived at EXECUTION
  // time, not enqueue time: a tab dragged to another window while queued
  // must group where it lives NOW, not where it lived when queued.
  let windowId;
  try {
    ({ windowId } = await chrome.tabs.get(tabId));
  } catch {
    return;
  }
  try {
    const group = (await chrome.tabGroups.query({ windowId })).find(isBridgeGroup);
    if (group) {
      await chrome.tabs.group({ tabIds: tabId, groupId: group.id });
      return paintGroupNow(windowId); // the tab brings its own status
    }
  } catch {} // fall through to create
  // The new group is made in the tab's own window. Without a window Chrome
  // makes it in the "current" one, the profile's last-used window: with a
  // second normal window as that one the tab was MOVED into it (seen live
  // 2026-12-02, Chrome 158), and with a site's popup as that one nothing was
  // grouped at all (P72).
  const gid = await chrome.tabs.group({ tabIds: tabId, createProperties: { windowId } });
  await chrome.tabGroups.update(gid, {
    title: groupTitle([tabId]),
    color: 'purple',
  });
}

// Takes back the ⏳/✅/✗ page icon that versions before 1.36.170 stamped
// into the page: release runs it on every tab. Runs in the page.
// shortcut: kept for one release (stamps from before the update), remove after the next tag.
function faviconRestore() {
  for (const l of document.querySelectorAll('link[data-bridge-made], link[data-bridge-orig]')) {
    if (l.dataset.bridgeMade) l.remove();
    else {
      l.href = l.dataset.bridgeOrig;
      delete l.dataset.bridgeOrig;
    }
  }
}

// In-flight marks, per tab. Handlers whose correctness needs the banner to
// have LANDED (note's visibility probe; shot / wait --pixel-change / trusted
// input's suppression windows) await this via awaitMark — a SIBLING command's
// fire-and-forget mark is otherwise invisible to them (drivenTabs already
// reads true by the time they look). Self-pruning; a re-mark's entry
// replaces the prior one's (its own prune then no-ops on the identity check).
const markInflight = new Map(); // tabId -> in-flight markTab promise
function markTab(tabId) {
  drivenTabs.add(tabId);
  journal('mark', tabId);
  persist();
  // Toolbar badge on EVERY driven tab: on non-injectable pages (chrome://,
  // Web Store, PDF) the pill and the group ALL fail, and
  // the tab used to carry zero human-visible markers while the agent drove
  // it — this is the one marker that works everywhere (chrome.action needs
  // no injection). Survives navigations, cleared in releaseTab.
  chrome.action.setBadgeText({ tabId, text: '•' }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#7c3aed' }).catch(() => {}); // solid-only API — the gradient's violet anchor
  const p = (async () => {
    await groupTab(tabId);
    if (!drivenTabs.has(tabId)) return; // a release landed mid-mark — don't resurrect the pill
    // A capture/trusted-input window is open on this tab — injecting now
    // would put the pill inside it (a mid-window re-mark is exactly the
    // interleave awaitMark can't see: it started after the await). After the
    // window: a non-hidden tab heals via revivePill on the next narration;
    // a ✕-hidden tab stays hidden until the next navigation — inside a
    // capture window the human's ✕ outranks even an explicit re-mark.
    if (bannerSuppressed.has(tabId)) return;
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        func: injectBanner,
      });
    } catch {
      // Non-http pages (chrome://, WebGL-heavy SPAs mid-load) reject injection.
    }
  })();
  markInflight.set(tabId, p);
  const done = () => markInflight.get(tabId) === p && markInflight.delete(tabId);
  p.then(done, done);
  return p;
}
// Bounded await of the tab's in-flight mark: injectBanner can pend forever on
// an uncommitted navigation (the reason every AUTO-mark site is
// fire-and-forget — the explicit `mark` command awaits and carries that hang
// risk by choice), so race a short fuse — a no-show banner degrades to each
// caller's existing backstop (at-capture re-removal; note's loud probe
// failure).
const awaitMark = (tabId, ms = 2000) => {
  const p = markInflight.get(tabId);
  return p ? Promise.race([p, new Promise((r) => setTimeout(r, ms))]).catch(() => {}) : Promise.resolve();
};

async function releaseTab(tabId, opts = {}) {
  ownershipSeq.set(tabId, (ownershipSeq.get(tabId) || 0) + 1);
  if (opts.flash) humanReclaimed.set(tabId, Date.now());
  drivenTabs.delete(tabId);
  tabOwner.delete(tabId);
  tabSession.delete(tabId);
  // null, not '': an empty per-tab value would hide the global badge (the
  // Cloud Bridge pairing code) on this tab for the rest of its life (review).
  chrome.action.setBadgeText({ tabId, text: null }).catch(() => {}); // the everywhere-marker (markTab) — restore it everywhere too
  // The human's ⏏ (flash) also cuts a live net capture short — the same
  // detached/wake handshake onDetach uses: the capture reports "cut short"
  // and detaches NOW instead of sleeping out its --dur on a tab it no
  // longer drives. An agent/CLI release leaves captures alone (old
  // behavior): the agent owns that timing.
  if (opts.flash) {
    const c = netCollectors.get(tabId);
    if (c) {
      c.detached = true;
      c.wake?.();
    }
  }
  tabActivity.delete(tabId); // else a re-mark resurrects the stale history ring
  shotBaselines.delete(tabId); // else a later session's first --diff compares against a previous session's pixels
  recordings.delete(tabId); // a clip ends with the claim, unsaved: the tab is the person's again
  // pillSeq/inflight deliberately STAY: they're per-command bookkeeping, not
  // markers. A command in flight at release time decrements its OWN count in
  // onmessage's finally — deleting the counter here unpairs that math, so the
  // finishing pre-release command zeroes a post-release sibling's count and
  // the pill reads 'AI idle' mid-command (found by the race audit).
  failedSinceOk.delete(tabId);
  stillTurnEnd(tabId);
  stopTick(tabId);
  // Release = the tab is the human's again, ALL of it. A marker-only release
  // left phone-sized tabs with a live debugger infobar and nothing on screen
  // to explain why (found by the flow review) — same clear as unemulate,
  // serialized behind any in-flight CDP sibling.
  if (emulatedTabs.has(tabId)) await withCdp(tabId, () => clearEmulation(tabId)).catch(() => {}); // best-effort like every other step — a wedged CDP clear must not abort the release tail
  if (dialogAhead.has(tabId)) await endDialogAhead(tabId).catch(() => {}); // an answer given ahead holds a session (and maybe focus emulation): the tab is the person's again
  // A leaked debugger refcount with no emulation is the one residue class
  // doctor --fix couldn't clear (the release path cleaned every marker but
  // the attached session; only a tab close freed it). Detach it, serialized
  // behind any in-flight CDP sibling. No-op on the common balanced path —
  // and a live capture is not "leaked": its own finally detaches.
  if (cdpRefs.has(tabId) && !emulatedTabs.has(tabId)) await withCdp(tabId, () => detachDbg(tabId)).catch(() => {});
  if (drivenTabs.has(tabId)) return; // re-marked mid-release — the new mark owns the markers now (mirrors markTab's guard); stripping them here would leave a naked driven tab
  await setStatus(tabId, null);
  chrome.scripting.executeScript({ target: { tabId }, func: faviconRestore }).catch(() => {});
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      // The human's own ⏏ click gets a '✓ released' fade instead of a silent
      // vanish — an acknowledgement, not a glitch.
      func: opts.flash ? flashReleased : removeBanner,
    });
  } catch {}
  // Ungroup through the SAME per-window chain groupTab uses, gated at
  // EXECUTION time like groupTabNow's: a re-mark's grouping then orders
  // cleanly against this ungroup whichever lands first — a pre-check alone
  // left the re-mark's fresh 🟣 Bridge group stripped with no re-group path
  // (found by the verify pass). The Bridge title check stays: releasing a
  // tab the bridge never drove must not yank it out of a group the USER made.
  try {
    const { windowId } = await chrome.tabs.get(tabId);
    await onGroupChain(windowId, async () => {
      if (drivenTabs.has(tabId)) return; // re-marked mid-release — the new mark owns the group
      const { groupId } = await chrome.tabs.get(tabId);
      if (groupId !== -1 && isBridgeGroup(await chrome.tabGroups.get(groupId))) await chrome.tabs.ungroup(tabId);
    });
  } catch {}
  journal('release', tabId, opts.flash ? 'pill ⏏' : '');
}

// Re-banner a driven tab after every load (navigations wipe the DOM marker).
chrome.tabs.onUpdated.addListener((tabId, info) => {
  // A new document kills the pinned diff frame — its page-absolute clip and
  // baseline died with the old page; re-baseline instead of garbage-diffing.
  // status:'loading' with no url change is a same-URL reload — ALSO a new
  // document, and info.url never fires for it.
  if (info.url || info.status === 'loading') {
    shotBaselines.delete(tabId);
    dialogShowing.delete(tabId); // a navigation drops the page's question
    navSeq.set(tabId, (navSeq.get(tabId) || 0) + 1);
    tabActivity.delete(tabId);
    pillBusy.delete(tabId);
    failedSinceOk.delete(tabId);
    stopTick(tabId);
    persist();
  }
  if (info.status === 'complete' && drivenTabs.has(tabId) && !bannerSuppressed.has(tabId)) {
    // respectHide while a debugger is or was JUST attached: Chrome fires a
    // SPURIOUS status:'complete' ~0.5-1s after attach (live-observed, see
    // bannerSuppressed) on the SAME document — sometimes after a fast command
    // already detached, hence the dbgSince grace — and it must not resurrect
    // a pill the human ✕-hid. Real navigations get a fresh document
    // (bridgeHide gone — moot either way); a bfcache restore re-fires
    // complete on the preserved document with no debugger involved, so the
    // hide ends there as the ✕ contract ('hide until next navigation')
    // promises. KNOWN RESIDUAL: a bfcache restore keeps the hide past the
    // navigation when it lands inside a debugger session (emulated tabs hold
    // one for the whole session) or within the 1.5s post-attach grace —
    // telling it apart from the spurious event needs webNavigation's
    // from_back_forward qualifier; parked while the CWS listing is in review
    // (a permission change mid-review is a re-review trap).
    chrome.scripting
      .executeScript({ target: { tabId }, func: injectBanner, args: [cdpRefs.has(tabId) || Date.now() - (dbgSince.get(tabId) || 0) < 1500] })
      // A new pill reads "AI idle": while it is still the person's turn it says that (P114). A command that runs writes its own label.
      .then(() => stillTurn.has(tabId) && !(inflight.get(tabId) > 0) && pillWrite(tabId, [idleLabel(tabId), tabActivity.get(tabId) || [], null, false]))
      .catch(() => {});
    // New document: re-arm the error tap now, not at the next command, so errors in between are counted.
    chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: pageErrorTap, args: [false] }).catch(() => {});
  }
});

chrome.tabs.onRemoved.addListener((tabId, { windowId } = {}) => {
  if (drivenTabs.has(tabId)) journal('tab-closed', tabId, 'driven tab closed');
  drivenTabs.delete(tabId);
  tabOwner.delete(tabId);
  tabSession.delete(tabId);
  if (tabStatus.delete(tabId)) paintGroup(windowId); // a tab closed mid-command must not leave ⏳ on its group
  tabActivity.delete(tabId);
  pillSeq.delete(tabId);
  inflight.delete(tabId);
  pillBusy.delete(tabId);
  pillQ.delete(tabId); // the chain self-prunes; this just doesn't wait for it
  humanWaits.delete(tabId);
  stillTurnEnd(tabId);
  humanReclaimed.delete(tabId);
  for (const was of oldIdsOf(tabId)) tabAlias.delete(was);
  emulationLost.delete(tabId);
  ownershipSeq.delete(tabId);
  navSeq.delete(tabId);
  dbgSince.delete(tabId);
  markInflight.delete(tabId); // a mark whose injectBanner pends forever (uncommitted nav) never self-prunes
  failedSinceOk.delete(tabId);
  cdpRefs.delete(tabId); // debugger auto-detaches on close
  cdpQ.delete(tabId);
  emulatedTabs.delete(tabId);
  emulatedNet.delete(tabId);
  emulatedScheme.delete(tabId);
  emulatedDsf.delete(tabId); // the pin died with the tab (declared below — listeners run post-eval)
  shotBaselines.delete(tabId); // full-png baselines must not outlive their tab
  recordings.delete(tabId); // a clip's pictures too
  saidOnce.delete(tabId);
  dialogAhead.delete(tabId); // its timer then finds nothing to end
  dialogShowing.delete(tabId);
  dialogSaid.delete(tabId);
  persist();
});

// Prerender/Instant swaps the tab id under us (onReplaced, NOT onRemoved —
// onRemoved only fires on close): without a remap the new id drops out of
// drivenTabs and sheds every marker (banner died with the old document;
// onUpdated won't re-banner an id it has never seen) while the old id's
// state leaks and the session still believes the tab is driven.
//
// Durable per-tab DATA follows the id; volatile command lifecycle does NOT:
// commands in flight at swap time are keyed to the OLD id (msg._tabId) and
// their finallys settle there — remapping their bookkeeping (inflight,
// pillSeq, a mid-command ⏳ tabStatus) strands it on the new id forever, and
// the debugger session died with the old renderer, so emulatedTabs/cdpQ/
// cdpRefs must DROP, not follow (onDetach fires with the old id and would
// miss entries that had already moved).
// A tab dragged to another window leaves its old group: that group's title must not keep its ⏳.
chrome.tabs.onDetached.addListener((tabId, { oldWindowId }) => tabStatus.has(tabId) && paintGroup(oldWindowId));

chrome.tabs.onReplaced.addListener((newTabId, oldTabId) => {
  if (!hydrated) {
    pendingSwaps.push([newTabId, oldTabId]); // replayed inside ready, after the storage restore
    return;
  }
  remapTabId(newTabId, oldTabId);
});
function remapTabId(newTabId, oldTabId) {
  stopTick(oldTabId); // the ticker would inject into a dead id
  cdpRefs.delete(oldTabId);
  cdpQ.delete(oldTabId); // the dead session's pending chain can only wedge the new id (up to 65s)
  // The override died with the old renderer — the new id is fresh for the next
  // emulate, and the next answer on the tab says that it ended (swapNotes).
  // Not seen live: if Chrome tells an awake worker that the debugger detached
  // (onDetach drops the entry) before it tells it of the swap, nothing is said.
  if (emulatedTabs.delete(oldTabId) || emulationLost.delete(oldTabId)) emulationLost.add(newTabId);
  for (const was of oldIdsOf(oldTabId)) tabAlias.set(was, newTabId); // replaced twice: every old id names the tab
  tabAlias.set(oldTabId, newTabId);
  tabAlias.delete(newTabId); // a tab's own id is never one of its old ones
  emulatedNet.delete(oldTabId);
  emulatedScheme.delete(oldTabId);
  emulatedDsf.delete(oldTabId); // same lifetime as the override — must not follow the id (stale dpr for shot)
  tabActivity.delete(oldTabId);
  pillBusy.delete(oldTabId);
  stillTurnEnd(oldTabId); // its timer names the old id
  for (const m of [failedSinceOk, shotBaselines, humanReclaimed, tabOwner, tabSession, recordings]) { // recordings: a clip goes on under the new id
    if (m.has(oldTabId)) {
      m.set(newTabId, m.get(oldTabId));
      m.delete(oldTabId);
      persist(); // a reclaimed tab is NOT driven — the persist below would skip it, and the moved veto would die with the next SW restart
    }
  }
  if (drivenTabs.delete(oldTabId)) {
    drivenTabs.add(newTabId);
    persist();
    // Banner + group died with the old document — re-assert them on the new
    // id, or the pill stays gone until the next navigation.
    markTab(newTabId).catch(() => {});
  }
  persist(); // the tab's names and its emulation line: a tab that is not driven has no other persist
}

// The pill's ⏏: the human can end the bridge's claim on a tab without the
// CLI. sender.tab.id is set by the browser — page JS can't forge it, and the
// click handler's isTrusted guard keeps synthesized clicks out. releaseTab
// is idempotent on a non-driven tab, so no entry guard needed; it also clears
// device emulation (release = the tab is the human's again, ALL of it).
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (['diagnostics', 'bridge-state', 'release-active', 'local-toggle', 'local-ask', 'cloud-state', 'cloud-pair', 'cloud-unpair', 'pick-start'].includes(msg?.type) &&
      (sender?.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('popup.html') || sender.tab)) {
    sendResponse({ ok: false, error: msg.type === 'diagnostics' ? 'Logging settings are restricted to the popup.' : 'Tab controls are restricted to the popup.' });
    return;
  }
  if (msg?.type?.startsWith?.('cloud-')) {
    Promise.all([cloudReady, idReady])
      .then(async () => {
        if (msg.type === 'cloud-pair') return cloudPair(msg.hub);
        if (msg.type === 'cloud-unpair') return cloudSignOut();
        cloudPollPairing(); // a pairing the worker forgot while it slept
        return { ok: true, ...cloudState() };
      })
      .then(sendResponse, (error) => sendResponse({ ok: false, error: 'Could not reach the hub: ' + errMsg(error), ...cloudState() }));
    return true;
  }
  if (msg?.type === 'local-toggle') {
    Promise.all([ready, localReady, askReady])
      .then(async () => {
        const local = links.get('local');
        localOn = !!msg.enabled;
        localLoaded = true;
        if (localOn) {
          await chrome.storage.local.set({ localAgents: true }).catch(() => {});
          if (!linkOpen('local')) connect(local);
          return { ok: true, local: true, released: 0 };
        }
        // Off, in this order (found by review): stop serving first — tell
        // the server why this profile is leaving (its "not connected" errors
        // name the switch), hang up, and every local claim now refuses
        // (assertLinkOn) — THEN hand back every tab a local agent drives, so
        // no pill says an AI is working when none can reach it. A command
        // that marked mid-sweep is caught by the next pass.
        linkSend('local', JSON.stringify({ type: 'event', kind: 'local-off' }));
        local.socket?.close();
        await chrome.storage.local.set({ localAgents: false }).catch(() => {});
        if (localAsk.waiting) {
          localAsk.waiting = 0; // its card hides with the switch: the ? goes too
          askSave();
        }
        let released = 0;
        for (let pass = 0; pass < 3; pass++) {
          const mine = [...drivenTabs].filter((tabId) => ownerOf(tabId) === 'local');
          if (!mine.length) break;
          for (const tabId of mine) {
            try {
              await releaseTab(tabId, { flash: true });
              released++;
            } catch {}
          }
        }
        persist();
        logLine(`local AI agents switched off in the popup — released ${released} tab(s), local link down`);
        return { ok: true, local: false, released };
      })
      .then(sendResponse, (error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }
  // Ask me first: the Settings switch (on/off: a fresh question either way),
  // and the first screen's answers — allow (until Chrome restarts), not-now
  // (the card goes; the next command asks again), stop (take the yes back).
  if (msg?.type === 'local-ask') {
    Promise.all([localReady, askReady])
      .then(async () => {
        const { action } = msg;
        if (action === 'on' || action === 'off') {
          await chrome.storage.local.set({ localAsk: action === 'on' }); // saved first: a failed save changes nothing
          Object.assign(localAsk, { on: action === 'on', allowed: false, waiting: 0 });
          askRead = 'ok'; // a definite value now, also after a read that failed
        } else if (action === 'allow') Object.assign(localAsk, { allowed: localAsk.on, waiting: 0 });
        else if (action === 'not-now') localAsk.waiting = 0;
        else if (action === 'stop') localAsk.allowed = false;
        else throw new Error('unknown action ' + JSON.stringify(action));
        askSave();
        logLine(`ask me first: ${action} in the popup`);
        return { ok: true, ask: { ...localAsk, ...(askRead === 'ok' ? {} : { unread: true }) } };
      })
      .then(sendResponse, (error) => sendResponse({ ok: false, error: String(error?.message || error) }));
    return true;
  }
  if (msg?.type === 'diagnostics') {
    Promise.resolve().then(() => requestDiagnostics(msg)).then(sendResponse, (error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }
  if (msg?.type === 'self-release' && sender?.tab?.id != null) {
    logLine('self-release tab ' + sender.tab.id + ' (pill ⏏ — human)');
    // Wait for hydration like every command does: this click may be the very
    // event that woke a dead worker — releasing against the still-empty maps
    // would no-op, then hydration + the catch-up would resurrect everything
    // (found by review). On a live worker `ready` is already settled.
    // The event goes to the link that drove the tab — its agent is the one
    // whose next command the reclaim refuses. Read the owner before
    // releaseTab forgets it.
    let owner = 'local';
    ready
      .then(() => {
        owner = ownerOf(sender.tab.id) || 'local';
        return releaseTab(sender.tab.id, { flash: true });
      })
      .then(() => {
        // The reclaim is enforced, not just narrated: findTab refuses every
        // later command on this tab until a deliberate `mark` re-claim.
        humanReclaimed.set(sender.tab.id, Date.now());
        persist(); // the veto must survive an SW restart — see the map's comment
        // Tell the agent's feed (watch/history): the human took the tab back.
        // Without this the next command silently re-marks and nobody noticed.
        linkSend(owner, JSON.stringify({ type: 'event', kind: 'self-release', tabId: sender.tab.id, url: sender.tab.url || '' }));
      })
      .catch(() => {});
    return;
  }
  // The popup's surfaces — the one reclaim path that works even when a driven
  // tab can't show the pill (chrome://, Web Store, PDF). Popup-originated
  // messages have no sender.tab; extension pages are the trusted context.
  if (msg?.type === 'bridge-state') {
    // connected: THIS profile's own local socket — the popup's "Ready"
    // must not ride /health's any-seat flag (another profile's live seat says
    // nothing about this one).
    // profile: the popup shows it and puts it in the copied tab reference —
    // the human never sees the code name anywhere else.
    // cloud: the Settings → Cloud Bridge state rides along (no second round trip).
    // local: the Local AI agents switch.
    // ask: Ask me first — on, allowed until Chrome restarts, and when a question came (0: none).
    // localAuth: why the local link isn't up when the server is running (popup's one fix).
    Promise.all([ready, idReady, cloudReady, localReady, askReady]).then(() => ({ count: drivenTabs.size, active: msg.tabId != null && drivenTabs.has(msg.tabId), connected: linkOpen('local'), local: localOn, ask: { ...localAsk, ...(askRead === 'ok' ? {} : { unread: true }) }, localAuth: { ...localAuth }, profile: PROFILE_NAME, cloud: cloudState() }))
      .then(sendResponse, (error) => sendResponse({ error: String(error) }));
    return true;
  }
  if (msg?.type === 'release-active' && msg.tabId != null) {
    // The popup's ⏏ is the same human reclaim as the pill's — arm the same
    // sticky gate, or an agent mid-loop re-marks the tab seconds after the
    // human stopped it from the one surface that always exists.
    ready
      .then(() => releaseTab(msg.tabId, { flash: true }))
      .then(() => {
        humanReclaimed.set(msg.tabId, Date.now());
        persist();
        return { count: drivenTabs.size };
      })
      .then(sendResponse, (error) => sendResponse({ error: String(error) }));
    return true;
  }
  // Point at an element (P116): the popup starts pick mode (checked above:
  // only the popup); the page's layer, in this extension's own world, says
  // what the person did. A web page can't send either.
  if (msg?.type === 'pick-start') {
    Promise.resolve()
      .then(() => pickFromPopup(msg.tabId))
      .then(sendResponse, (error) => sendResponse({ ok: false, error: errMsg(error) }));
    return true;
  }
  if ((msg?.type === 'pick-done' || msg?.type === 'pick-cancel') && sender?.id === chrome.runtime.id && sender.tab?.id != null) {
    pickMessage(msg, sender).then(sendResponse, (error) => sendResponse({ ok: false, error: errMsg(error) }));
    return true;
  }
});

// --- CDP debugger refcount ---------------------------------------------------
// Concurrent debugger commands on one tab (parallel agent calls: emulate + net
// on the same tab) used to race attach against detach — one attach failed
// "already attached", a detach mid-capture killed the other's in-flight
// sendCommand ("Detached while handling command", and Chrome occasionally
// dropped the callback entirely, hanging the command to the server's 70s cap
// with the debugger left attached). Owners now share the session; the last one
// out detaches. One pair of helpers replaces the per-call-site attachedByUs
// dance that only covered two of the five CDP users.
const cdpRefs = new Map(); // tabId -> active owners
const dbgSince = new Map(); // tabId -> last attach ts — the spurious post-attach status:'complete' (live-observed at 0.5-1s) can land AFTER a fast command already detached
async function attachDbg(tabId) {
  // Claim the share BEFORE the await: an attach-in-flight must still count,
  // or a sibling's detach (e.g. runEval's CDP fallback, which runs outside
  // withCdp) can drop the count to zero and pull the session out from under
  // this attach between its resolution and the increment.
  const n = (cdpRefs.get(tabId) || 0) + 1;
  cdpRefs.set(tabId, n);
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
    // onUpdated's respectHide grace: the spurious attach-complete can outlive
    // a fast detach. Stamped on SUCCESS only — a failed attach provokes no
    // event, and a stale stamp would needlessly extend the bfcache residual.
    dbgSince.set(tabId, Date.now());
    logLine('dbg +' + tabId);
    // Page events on every session: Chrome lets the debugger answer a pop-up
    // question (confirm, prompt) only when they were on BEFORE it opened, and
    // only upload --chooser switched them on, so dialog answered "cannot be
    // answered" after every recipe the manual named (backlog 3). Bounded: on a
    // renderer that a question already blocks, Page.enable never answers.
    await Promise.race([chrome.debugger.sendCommand({ tabId }, 'Page.enable').catch(() => {}), new Promise((r) => setTimeout(r, 500))]);
  } catch (e) {
    if (!/already attached/i.test(String(e))) {
      // Roll back against the CURRENT map value, not the pre-await capture —
      // a sibling may have incremented while our attach was in flight.
      const cur = cdpRefs.get(tabId) || 1;
      if (cur <= 1) cdpRefs.delete(tabId);
      else cdpRefs.set(tabId, cur - 1);
      throw e;
    }
    // 'already attached' with no sibling share and no emulation zombie can be
    // a FOREIGN debugger (the user's own DevTools) — sharing that breaks both
    // sides. Probe ownership with one read-only command: our zombie session
    // (pre-restart SW) answers it, a foreign one throws.
    if (n === 1 && !emulatedTabs.has(tabId)) {
      try {
        await chrome.debugger.sendCommand({ tabId }, 'Page.getLayoutMetrics');
      } catch {
        cdpRefs.delete(tabId); // n === 1 — roll back our share
        throw new Error('another debugger holds tab ' + tabId + ' (DevTools open?) — close it and retry');
      }
    }
    dbgSince.set(tabId, Date.now()); // shared live session — its own attach's spurious complete may still be in flight
    logLine('dbg +' + tabId + ' (shared)'); // ours from a sibling command — share it
  }
}
async function detachDbg(tabId) {
  const n = (cdpRefs.get(tabId) || 1) - 1;
  if (n > 0) {
    logLine('dbg -' + tabId + ' (share left: ' + n + ')');
    return cdpRefs.set(tabId, n);
  }
  cdpRefs.delete(tabId);
  // The session that saw a question open is gone: nothing hears it close now,
  // and a stale one ended later commands at 3 s with no look (review).
  dialogShowing.delete(tabId);
  logLine('dbg -' + tabId + ' (detaching)');
  try {
    await chrome.debugger.detach({ tabId });
  } catch (e) {
    logLine('dbg detach ' + tabId + ' FAILED: ' + String(e).slice(0, 80));
    // A FAILED detach on a live tab leaves the debugger attached and the
    // infobar up with no state anywhere — doctor couldn't see it (only a tab
    // close freed it). Re-enter the refcount at 0: entry present = doctor's
    // debugger row lights and doctor --fix retries the detach; 0 = no owner.
    if (await chrome.tabs.get(tabId).catch(() => null)) cdpRefs.set(tabId, 0); // a dead tab needs no tracking — Chrome auto-detached
  }
}

// A worker that died mid-command (a crash: a sleeping worker can't hold a
// session, the attach keeps it awake) leaves its debugger attached. cdpRefs
// died with it, so the "debugging this browser" bar stayed up, unseen by
// doctor, until a command happened to touch that tab. Called at the END of
// hydration and nowhere else: emulatedTabs is restored by then (an emulation
// owns its session across restarts) and no command has run (handle() awaits
// `ready`), so nothing this worker attached can be in the list. A blind
// detach is safe: it reaches this extension's own session only, and DevTools
// or another extension's answers "Debugger is not attached" (review EE-F6).
async function sweepOrphanDebuggers() {
  for (const t of await chrome.debugger.getTargets()) {
    if (!t.attached || !Number.isInteger(t.tabId) || emulatedTabs.has(t.tabId) || cdpRefs.has(t.tabId)) continue;
    await chrome.debugger.detach({ tabId: t.tabId }).then(() => logLine('dbg -' + t.tabId + ' (boot: left attached by a worker that died)'), () => {});
  }
}

// External detach (user cancels the "debugging" infobar, DevTools opens on the
// tab, extension reload) invalidates the refcount silently — without this, a
// stale count makes every later unemulate's detach a no-op and the session
// stays wedged until the tab closes.
// The mid-command error names all three causes: the third is the dangerous
// one — on a debugger-hostile page (console.cloud.google.com kills sessions
// on sight) 'retry the command' alone re-attaches, gets re-killed, and wedges
// the tab for ALL commands until a nav reload.
const DBG_GONE =
  'the "debugging this browser" infobar was dismissed, DevTools opened on this tab, or the page itself killed the session (debugger-hostile, e.g. console.cloud.google.com); ' +
  'retry the command — if every command on the tab then fails (even snap), the tab wedged: heal it with nav <match> <its url>';
chrome.debugger.onDetach.addListener((src) => {
  if (cdpRefs.delete(src.tabId) || emulatedTabs.has(src.tabId)) {
    logLine('dbg DETACHED EXTERNALLY ' + src.tabId);
    journal('dbg-external-detach', src.tabId);
  }
  emulatedTabs.delete(src.tabId);
  // An answer given ahead dies with its session (its timer would detach nothing).
  dialogAhead.delete(src.tabId); // its timer then finds nothing to end
  dialogShowing.delete(src.tabId);
  // The DSF override must die with the session too — otherwise shot's dpr math
  // keeps reading a pin that no longer applies (stale after an infobar cancel
  // or a foreign-DevTools detach). Memory-only, so no hydration catch-up
  // below: nothing of it is restored from storage.session.
  emulatedNet.delete(src.tabId);
  emulatedScheme.delete(src.tabId);
  emulatedDsf.delete(src.tabId);
  // Fired during the hydration window (often the very event that woke the
  // SW): the delete hit the still-empty map, and hydration then resurrects
  // the stale emulatedTabs entry from storage.session — re-apply once
  // hydrated so the cleanup lands on the real map and persists.
  if (!hydrated) ready.then(() => { emulatedTabs.delete(src.tabId); persist(); });
  persist();
  // A detach can drop an in-flight sendCommand's callback entirely — the
  // queued chain behind it would never advance, wedging every later CDP
  // command on this tab. Drop the chain; the stuck command itself still
  // fails via the withCdp timeout.
  cdpQ.delete(src.tabId);
  const c = netCollectors.get(src.tabId);
  if (c) {
    // A live capture self-completes via c.wake with a cut-short report —
    // don't also fast-reject its withCdp, or the partial capture (the useful
    // part) turns into a bare error.
    c.detached = true; // captureNetwork reports the cut-short capture
    c.kill?.(new Error('debugger detached during capture setup — ' + DBG_GONE)); // pre-sleep awaits race this
    c.wake?.(); // and stops sleeping out the rest of --dur
  } else {
    cdpInflight.get(src.tabId)?.(new Error('debugger detached mid-command — ' + DBG_GONE));
    cdpInflight.delete(src.tabId);
  }
});

// Serialize the CDP-holding commands per tab. The refcount makes concurrent
// owners SHARE a session; this makes the attach/clear/detach lifecycle ORDERED
// — an unemulate racing a sibling used to tear the shared session out from its
// in-flight sendCommand ("Detached while handling command"; 5.5% of
// deliberately interleaved CDP commands in stress). The session outlives the
// lock: net piggybacking an emulation still shares it, and unemulate's release
// is the one that detaches. runEval's CDP fallback stays outside — upload's
// cleanup runs eval right after (not inside) this lock, and runEval itself
// must never queue behind a command waiting on it.
const cdpQ = new Map(); // tabId -> in-flight CDP command chain
// tabId -> early-reject handle of the RUNNING command. onDetach fires it: a
// detach drops sendCommand callbacks, so the command fails NOW with the real
// cause instead of sleeping out the 65s backstop. The slot is claimed when fn
// STARTS — set at enqueue time it named the newest caller, and a detach with
// one command running and one queued rejected the QUEUED one (which never
// started) while the genuinely stuck one rotted (stress-review finding).
const cdpInflight = new Map();
function withCdp(tabId, fn) {
  let wake;
  let timer;
  let started = false;
  let cancelled = false;
  const run = (cdpQ.get(tabId) || Promise.resolve()).then(() => {
    // Timed out while QUEUED: the caller already has the error — running fn
    // now would land side effects (attach, emulation cleared, capture started)
    // after the failure was reported.
    if (cancelled) return undefined;
    started = true;
    cdpInflight.set(tabId, wake);
    return fn();
  });
  // Timeout under the server's 70s cap: a dropped sendCommand callback (Chrome
  // does this on detach) must fail THIS command and let the queue advance —
  // otherwise every later CDP command on the tab chains onto a promise that
  // never settles and rots to 'extension timeout' until the SW restarts.
  // One end-to-end budget (the server cap is end-to-end too), but the message
  // names the phase: 'stuck' once started, 'queued too long' before — a 60s
  // wait --pixel-change holds this lock and used to fail healthy queued
  // commands with the misleading 'stuck (dropped callback?)'.
  const timed = Promise.race([
    run,
    new Promise((_, rej) => {
      timer = setTimeout(() => {
        if (!started) cancelled = true;
        rej(
          new Error(
            started
              ? // The 65s budget starts at ENQUEUE — a command that queued 60s
                // behind a long wait --pixel-change dies mid-work, and 'stuck
                // (dropped callback?)' sent the agent down a debugger-wedge
                // theory when the truth was budget arithmetic. Name both.
                'CDP command timed out in flight — its 65s budget includes time queued behind a long CDP command on this tab (wait --pixel-change?); a dropped callback is the other cause. The queue advanced; check the tab before retrying'
              : 'queued 65s behind another CDP command on this tab (a long wait --pixel-change?) — cancelled without running; retry after it finishes'
          )
        );
      }, 65_000);
      wake = (e) => {
        clearTimeout(timer);
        rej(e);
      };
    }),
  ]);
  run.then(clearTimeout.bind(null, timer), clearTimeout.bind(null, timer)); // no 65s timer litter per command
  timed.catch(() => {}).finally(() => {
    if (cdpInflight.get(tabId) === wake) cdpInflight.delete(tabId); // don't delete a newer sibling's handle
  });
  cdpQ.set(tabId, timed.catch(() => {}));
  return timed;
}

// The common CDP shape: queue, attach, run, detach — with the detach in a
// finally that only runs when the attach SUCCEEDED. The hand-copied
// attach/try/finally at every site had the detach run after a FAILED attach
// too (the attach had already rolled its own share back): the extra detach
// reached a real chrome.debugger.detach, failed, and re-entered the refcount
// at 0 — a permanent phantom debugger row in doctor. Site-specific cleanup
// (restoreBanner, flags) stays in each fn's own try/finally.
const withDbg = (tabId, fn) =>
  withCdp(tabId, async () => {
    await attachDbg(tabId);
    try {
      return await fn();
    } finally {
      await detachDbg(tabId);
    }
  });

// --- Device emulation (CDP) -------------------------------------------------
// DevTools-device-toolbar behavior without resizing the window. Attaches
// chrome.debugger (shows the "debugging this browser" infobar while active);
// `unemulate` clears and detaches. Survives navigations while attached.
const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const emulatedTabs = new Set();
const emulatedDsf = new Map(); // tabId -> live DSF override — shot's dpr math (see setEmulation)

// --- Boot hydration (storage.session -> in-memory maps) ------------------------
// Declared DOWN HERE on purpose: the IIFE touches tabActivity, groupTab,
// tabStatus, setStatus, remapTabId, emulatedTabs — every one of them is now
// lexically above it, so no TDZ timing invariant is being relied on. It still
// runs at boot (module eval reaches here in microseconds) and handle() awaits it.
const pendingSwaps = [];
function persist() {
  if (!hydrated) return;
  chrome.storage.session
    .set({
      drivenTabs: [...drivenTabs],
      emulatedTabs: [...emulatedTabs],
      tabStatus: [...tabStatus], // pairs, not an object: an object puts number keys in order, and the order is which command ended last
      tabActivity: Object.fromEntries(tabActivity),
      humanReclaimed: Object.fromEntries(humanReclaimed),
      tabOwner: Object.fromEntries(tabOwner),
      tabSession: Object.fromEntries(tabSession),
      tabAlias: Object.fromEntries(tabAlias),
      emulationLost: [...emulationLost],
    })
    .catch(() => {});
}

// SW restarts wipe the in-memory maps — rehydrate from storage.session and
// prune ids of tabs that no longer exist. handle() awaits `ready` so no
// command can observe a half-empty map. NOTE: the old belt-and-braces merge
// from the 🟣 Bridge tab group is GONE on purpose: the group is a user-
// editable strip object, so a human dragging a never-driven tab into it made
// hydration resurrect the tab as driven — forever, with no release coming
// (found by the flow review). Group membership is bridge-MADE state, not
// bridge-proof state; storage.session is the only source of truth.
const ready = (async () => {
  let stored = false; // the stored state was read: the boot sweep below needs the emulations it names
  try {
    // Watchdog: a wedged storage.session read (profile corruption) used to
    // hang EVERY command to the server's 70s cap with a "may have run" lie —
    // proceed with empty maps (the fresh-profile path) and say so in swlogs.
    const s = await Promise.race([
      chrome.storage.session.get(['drivenTabs', 'emulatedTabs', 'tabAlias', 'emulationLost', 'tabStatus', 'tabActivity', 'tabOwner', 'humanReclaimed', 'swLogs', 'tabSession']),
      new Promise((r) => setTimeout(() => r(null), 5000)),
    ]);
    if (s === null) logLine('storage.session read wedged (5s) — starting with empty state');
    for (const id of s?.drivenTabs || []) drivenTabs.add(id);
    for (const id of s?.emulatedTabs || []) emulatedTabs.add(id);
    stored = s !== null;
    for (const [k, v] of Array.isArray(s?.tabStatus) ? s.tabStatus : Object.entries(s?.tabStatus || {})) tabStatus.set(Number(k), v); // an object: what 1.36.169 left
    for (const [k, v] of Object.entries(s?.humanReclaimed || {})) humanReclaimed.set(Number(k), v);
    for (const [k, v] of Object.entries(s?.tabOwner || {})) tabOwner.set(Number(k), v);
    for (const [k, v] of Object.entries(s?.tabSession || {})) tabSession.set(Number(k), v);
    for (const [k, v] of Object.entries(s?.tabAlias || {})) tabAlias.set(Number(k), v);
    for (const id of s?.emulationLost || []) emulationLost.add(id);
    // The dead worker's log tail rides along — this worker's own lines (the
    // 'background vX loaded' marker) stay newest at the end.
    swLogs.unshift(...(s?.swLogs || []));
    if (swLogs.length > 100) swLogs.length = 100;
    logsHydrated = true;
  } catch {}
  // Prerender swaps that fired before hydration (the swap itself is often the
  // wake event): replay now — restored old-id state moves to the live new id
  // in time to survive the prune right below.
  for (const [n, o] of pendingSwaps.splice(0)) remapTabId(n, o);
  try {
    const live = new Set((await chrome.tabs.query({})).map((t) => t.id));
    for (const id of [...drivenTabs]) if (!live.has(id)) drivenTabs.delete(id);
    for (const id of [...emulatedTabs]) if (!live.has(id)) emulatedTabs.delete(id);
    for (const id of [...tabStatus.keys()]) if (!live.has(id)) tabStatus.delete(id);
    for (const id of [...tabActivity.keys()]) if (!live.has(id)) tabActivity.delete(id);
    for (const id of [...humanReclaimed.keys()]) if (!live.has(id)) humanReclaimed.delete(id);
    for (const id of [...tabOwner.keys()]) if (!live.has(id) || !drivenTabs.has(id)) tabOwner.delete(id);
    for (const id of [...tabSession.keys()]) if (!live.has(id) || !drivenTabs.has(id)) tabSession.delete(id);
    for (const [was, now] of tabAlias) if (!live.has(now) || live.has(was)) tabAlias.delete(was); // a live tab's own id is never a name for another
    for (const id of [...emulationLost]) if (!live.has(id)) emulationLost.delete(id);
  } catch {}
  // A ⏳ tabStatus outlived its worker: the finally that clears it died with
  // the SW, and inflight is memory-only — nothing is running in this fresh
  // worker. Reset the stale ones or the group says ⏳ for good.
  for (const id of [...tabStatus.keys()]) if (tabStatus.get(id) === '⏳') setStatus(id, null);
  // What survived the restart is THE diagnostic question after reload trouble
  // (storage.session dies on extension reload; the re-mark on the next command
  // rebuilds the rest).
  logLine(`hydrated driven=${drivenTabs.size} emulated=${emulatedTabs.size}`);
  hydrated = true; // persist() is safe from here on — the catch-up below persists
  for (const [n, o] of pendingSwaps.splice(0)) remapTabId(n, o); // a swap that came during the prune's tabs.query: it was queued and never read
  // SW-death catch-up: a driven tab that navigated while the worker was dead
  // lost its 'complete' event (never replayed) — findTab won't re-mark it
  // (already driven) and pillInject no-ops without the banner, so the bridge
  // could keep acting on a tab wearing NO markers. Re-assert banner, group
  // (and with it the group's status) on every driven tab each time the worker starts; convergence
  // then holds across SW cycles no matter which events were lost — except a
  // pill the human ✕'d on THIS document (respectHide), which stays hidden.
  for (const id of [...drivenTabs]) {
    groupTab(id).catch(() => {}); // strip marker, like markTab's
    chrome.scripting
      .executeScript({ target: { tabId: id }, func: injectBanner, args: [true] })
      // Then reset the label — restoreBanner's two-call pattern: the dead
      // worker's last pillInject left the IN-FLIGHT label up with the gradient
      // frame lit ('clicking "Submit"… 14s', or a dead handoff's '🙋 your
      // turn'), and injectBanner early-returns on the same-version banner —
      // without this reset the "agent is acting RIGHT NOW" signal stays lit
      // on a worker that isn't running anything.
      .then(() => pillWrite(id, [idleLabel(id), tabActivity.get(id) || [], null, false]))
      .catch(() => {});
  }
  persist(); // the ⏳ resets above became durable only now

  // Boot reconciliation — the REAP direction only (re-deriving driven state
  // FROM group membership was removed on purpose: the group is not a source
  // of truth, 5655484). A tab in a 🟣 Bridge group that hydration did NOT
  // restore as driven belongs to a dead session (extension reload / browser
  // restart wipe storage.session; Chrome keeps the group): nothing will ever
  // release it, so its markers are residue. Full release path + a journal
  // line. A tab the user dragged into the group by hand gets swept too —
  // accepted: the bridge owns the 🟣 Bridge group.
  try {
    for (const g of (await chrome.tabGroups.query({})).filter(isBridgeGroup)) {
      for (const t of await chrome.tabs.query({ groupId: g.id })) {
        if (drivenTabs.has(t.id)) continue;
        journal('reap', t.id, 'in 🟣 Bridge group with no driven state — dead-session residue');
        await releaseTab(t.id).catch(() => {});
      }
    }
  } catch {}
  // Two seconds at most: every command awaits `ready`, and a Chrome call that
  // never answers here would hang them all (the storage read above has seen it).
  // Not after a stored state that could not be read: emulatedTabs is empty then,
  // and the sweep would end an emulation's session under the agent using it (review).
  if (stored) await Promise.race([sweepOrphanDebuggers().catch(() => {}), new Promise((r) => setTimeout(r, 2000))]);
  journal('boot', null, `v${chrome.runtime.getManifest().version} driven=${drivenTabs.size}`);
})();


// What `emulate <match> offline|slow` sends (slow = DevTools' "3G" preset:
// 2 s per request, 50 kB/s each way). Chrome applies them only while the
// tab's Network domain is on (seen by hand: "offline" let every request
// through), so emulate switches it on, and a net capture that ends leaves it
// on while they hold.
// emulate geo's answer, by what the page may do now (navigator.permissions).
const GEO_NOTES = {
  granted: 'this website may read the location: the page now gets this place, not the real one; unemulate puts the real one back',
  denied: "this website is blocked from the location in this profile: the page gets an error, not this place, and only the person can change that (the website's settings in Chrome)",
  prompt: "when the page asks, Chrome shows its question first, which only a person can answer (Allow); the page then gets this place, not the real one. The bridge does not allow it itself: that would let every tab of this website read the real location",
};
const NETWORK_MODES = {
  offline: { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 },
  slow: { offline: false, latency: 2000, downloadThroughput: 50000, uploadThroughput: 50000 },
  online: { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 },
};
const emulatedNet = new Map(); // tabId -> NETWORK_MODES entry in effect
// Tabs with dark|light emulated: only their unemulate reads the page to tell
// it of the end (a read on any other tab waits behind a busy page or a
// question box before anything is cleared: review). ponytail: memory-only,
// so after a worker restart the page hears the end when it is next shown.
const emulatedScheme = new Set();
// One drawn frame: a page hears a change of its media ('change' on its
// matchMedia) only when Chrome draws one, and a background tab draws none.
const ONE_FRAME = 'new Promise((r) => requestAnimationFrame(() => setTimeout(() => r(true), 0)))';

async function setEmulation(tabId, { width, height, mobile, focus, dsf, scheme, network, geo }) {
  // The emulation share in cdpRefs is owned by emulatedTabs membership, not by
  // each call — re-emulating a tab (resize the device) must not take a second
  // share, or N emulates + one unemulate would leave the debugger attached and
  // the metrics uncleared. Membership is set before the first await so a
  // concurrent emulate on the same tab can't double-claim the share.
  const fresh = !emulatedTabs.has(tabId);
  if (fresh) {
    emulatedTabs.add(tabId);
    persist();
    try {
      await attachDbg(tabId);
    } catch (e) {
      emulatedTabs.delete(tabId);
      persist();
      throw e;
    }
  }
  try {
    if (focus) {
      // Focus emulation: the page believes it's focused AND seen, with no tab
      // or window moving. Chrome holds the tab as "being captured", so it
      // draws frames and runs timers at full rate whatever covers it.
      // Measured 2026-12-02 on Chrome 158, macOS (P69): a background tab went from 0
      // to 120 frames a second and from ~2 to 20 timers a second, in a window
      // on screen and in one Chrome reported hidden; trusted input lands.
      // On Linux (P74, xvfb) trusted input lands too, but a page that is
      // changing draws 1 to 4 frames a second: perf says so (PERF_LINUX_BG).
      await chrome.debugger.sendCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', { enabled: true });
      // The emulation owns it now: a kept dialog answer that switched it on
      // must not switch it off when it ends (review L3).
      const ahead = dialogAhead.get(tabId);
      if (ahead) ahead.focus = false;
      return;
    }
    if (scheme) {
      // prefers-color-scheme for this tab only (backlog 22): the computer's
      // own setting and the person's other tabs stay as they are.
      await chrome.debugger.sendCommand({ tabId }, 'Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
      emulatedScheme.add(tabId);
      return;
    }
    if (network) {
      if (network !== 'online') await chrome.debugger.sendCommand({ tabId }, 'Network.enable', { maxTotalBufferSize: 0, maxResourceBufferSize: 0 });
      await chrome.debugger.sendCommand({ tabId }, 'Network.emulateNetworkConditions', NETWORK_MODES[network]);
      if (network !== 'online') return void emulatedNet.set(tabId, NETWORK_MODES[network]);
      emulatedNet.delete(tabId);
      if (!netCollectors.has(tabId)) await chrome.debugger.sendCommand({ tabId }, 'Network.disable');
      return;
    }
    if (geo) {
      // The location only: the page still has to be allowed to ask, and that
      // question stays the person's. A grant by the bridge (Browser.
      // grantPermissions) holds for every tab of the website, which would then
      // read the real location unasked (review of backlog 30).
      await chrome.debugger.sendCommand({ tabId }, 'Emulation.setGeolocationOverride', { latitude: geo[0], longitude: geo[1], accuracy: 10 });
      return;
    }
    await chrome.debugger.sendCommand(
      { tabId },
      'Emulation.setDeviceMetricsOverride',
      { width, height, deviceScaleFactor: dsf || (mobile ? 2 : 1), mobile: !!mobile }
    );
    // getLayoutMetrics reports a 1:1 visualViewport ratio under a DSF override
    // (found live: dsf=2 captures came out native-size, --max never
    // downsampling) — shot's dpr math consults this instead. Not persisted:
    // an SW restart forgets it and shot merely under-downsamples, never
    // miscrops.
    emulatedDsf.set(tabId, dsf || (mobile ? 2 : 1));
    await chrome.debugger.sendCommand(
      { tabId },
      'Emulation.setTouchEmulationEnabled',
      { enabled: !!mobile }
    );
    if (mobile) {
      await chrome.debugger.sendCommand(
        { tabId },
        'Network.setUserAgentOverride',
        { userAgent: MOBILE_UA }
      );
    }
  } catch (e) {
    // Mid-setup failure: only a fresh attach owns a share to give back — a
    // re-emulation's failure leaves the previous emulation in effect.
    if (fresh) {
      emulatedTabs.delete(tabId);
      persist();
      await detachDbg(tabId);
    }
    throw e;
  }
}

async function clearEmulation(tabId) {
  // A stray unemulate (nothing emulated) is a clean no-op — firing the CDP
  // clear at an unattached debugger logged a FAILED in swlogs while the caller
  // got ok (stress: 1 per 40 interleaved cycles). The entry guard also keeps
  // it from decrementing a piggybacking net/shot off the shared session.
  if (!emulatedTabs.has(tabId)) return;
  try {
    await chrome.debugger.sendCommand(
      { tabId },
      'Emulation.clearDeviceMetricsOverride'
    );
    // setEmulation also sets touch + (mobile) a UA override + (focus mode)
    // focus emulation — clear all, or the tab keeps the phone UA / fake focus.
    await chrome.debugger.sendCommand({ tabId }, 'Emulation.setTouchEmulationEnabled', { enabled: false });
    await chrome.debugger.sendCommand({ tabId }, 'Network.setUserAgentOverride', { userAgent: '' });
    await chrome.debugger.sendCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', { enabled: false });
    await chrome.debugger.sendCommand({ tabId }, 'Emulation.setEmulatedMedia', { features: [] });
    await chrome.debugger.sendCommand({ tabId }, 'Emulation.clearGeolocationOverride');
    if (emulatedNet.delete(tabId)) {
      await chrome.debugger.sendCommand({ tabId }, 'Network.emulateNetworkConditions', NETWORK_MODES.online);
      if (!netCollectors.has(tabId)) await chrome.debugger.sendCommand({ tabId }, 'Network.disable');
    }
    logLine('emulation cleared ' + tabId);
  } catch (e) {
    logLine('emulation clear ' + tabId + ' FAILED: ' + String(e).slice(0, 80));
  }
  emulatedTabs.delete(tabId);
  emulatedDsf.delete(tabId);
  emulatedScheme.delete(tabId);
  persist();
  await detachDbg(tabId);
}

// --- Network capture (CDP) ---------------------------------------------------
// Opt-in debug mode: attaches the debugger (infobar shows) for `duration` ms,
// returns one compact line per request. Bodies are opt-in (--body <substr>):
// only matching JSON/text URLs, 8 max, 1500 chars each — enough to read an
// API answer, capped so a busy page can't flood the agent's context.
const netCollectors = new Map(); // tabId -> Map(requestId -> entry)

chrome.debugger.onEvent.addListener((src, method, params) => {
  const c = netCollectors.get(src.tabId);
  if (!c) return;
  // --ws: WebSocket frames — chat/streaming apps are invisible to the request
  // lines. Nearly free: the debugger is attached for the capture anyway.
  if (c.ws && method.startsWith('Network.webSocket')) {
    if (method === 'Network.webSocketCreated') c.wsUrls.set(params.requestId, params.url);
    else if (method === 'Network.webSocketFrameSent' || method === 'Network.webSocketFrameReceived') {
      const out = method === 'Network.webSocketFrameSent';
      const d = params.response?.payloadData || '';
      // What the page sent stays on this computer for a cloud capture, as a
      // request's body does: a socket's first frame can carry its sign-in token (review).
      const hidden = out && c.publicOnly;
      if ((c.wsFrames.length || 0) < 200)
        c.wsFrames.push({
          url: c.wsUrls.get(params.requestId) || '(closed socket)',
          dir: out ? '→' : '←',
          sent: hidden,
          data: hidden ? `(sent, ${params.response?.opcode === 2 ? bytesOf(d).length : new TextEncoder().encode(d).length} B — not shown to Cloud AI apps)` : params.response?.opcode === 2 ? '(binary ' + d.length + 'B)' : d.slice(0, 300),
        });
    }
    return;
  }
  // The headers as sent on the wire (Cookie, Set-Cookie): Chrome sends them
  // apart, sometimes before the request itself (backlog 9: a HAR said it held
  // cookies and had none). Kept for the local HAR alone: a cloud HAR is a
  // download link, and cookies never leave this computer through Cloud Bridge.
  if (method === 'Network.requestWillBeSentExtraInfo' || method === 'Network.responseReceivedExtraInfo') {
    if (c.har && !c.publicOnly) {
      const m = method === 'Network.requestWillBeSentExtraInfo' ? c.xreq : c.xres;
      m.set(params.requestId, { headers: params.headers, n: (m.get(params.requestId)?.n || 0) + 1 });
    }
    return;
  }
  // Another extension's own files (27 of 30 entries in one capture, backlog 9):
  // not the page's traffic, and they tell what the person has installed.
  if (method === 'Network.requestWillBeSent' && params.request.url.startsWith('chrome-extension://')) return;
  if (method === 'Network.requestWillBeSent') {
    // Initiator (already on the wire): the request→issuing-script jump —
    // first stack frame with a URL, or the parser's URL. 'other' with no URL
    // adds nothing and stays off the line.
    const i = params.initiator || {};
    let init = '';
    const tail = (u, ln) => u.split('/').pop().slice(0, 40) + (ln != null ? ':' + ln : '');
    if (i.type === 'script' && i.stack?.callFrames) {
      const fr = i.stack.callFrames.find((f) => f.url && !f.url.startsWith('chrome-extension://'));
      if (fr) init = ' ⟵ ' + tail(fr.url, fr.lineNumber);
    } else if (i.url) init = ' ⟵ ' + tail(i.url, i.lineNumber);
    else if (i.type && i.type !== 'other') init = ' ⟵ ' + i.type;
    // req/wallTime/initiator ride the entry for the HAR export (--har) — the
    // payloads are already in this event, keeping them costs nothing.
    // A redirect's hops share the requestId (hops counts them): the HAR gave
    // a 302's wire headers as the final answer's when that one sent none
    // (served from the cache: review L8).
    c.set(params.requestId, { t: Date.now(), wall: params.wallTime, method: params.request.method, url: params.request.url, type: params.type, frame: params.frameId, init, req: params.request, initObj: params.initiator, hops: (c.get(params.requestId)?.hops || 0) + 1 });
  } else if (method === 'Network.responseReceived') {
    const r = c.get(params.requestId);
    if (r) { r.status = params.response.status; r.mime = params.response.mimeType; r.res = params.response; }
  } else if (method === 'Network.loadingFinished') {
    const r = c.get(params.requestId);
    if (r) {
      r.ms = Date.now() - r.t; r.size = params.encodedDataLength;
      askBody(c, src.tabId, params.requestId, r);
    }
  } else if (method === 'Network.loadingFailed') {
    const r = c.get(params.requestId);
    if (r) { r.ms = Date.now() - r.t; r.error = params.errorText; }
  }
});

// --body: filtered bodies append to the printed lines (agent context — 8 max).
// --har: text/JSON bodies go into the FILE (50 max, they don't cost context),
// the lines stay untouched.
function askBody(c, tabId, requestId, r) {
  const textish = /json|text|xml|javascript/.test(r.mime || '');
  const forLine = !!(c.bodyFilter && (c.bodyCount || 0) < 8 && r.url.includes(c.bodyFilter));
  const forHar = !!(c.har && (c.bodyCount || 0) < 50);
  if (textish && (forLine || forHar) && !(c.publicOnly && netOffLimits(r.url))) {
    c.bodyCount = (c.bodyCount || 0) + 1;
    r.lineBody = forLine;
    r.bodyP = chrome.debugger.sendCommand({ tabId }, 'Network.getResponseBody', { requestId }).catch(() => null);
  }
}

// What a request sent, as text: CDP's Request.postData is a STRING (the HAR
// read .text of it, and every POST came out empty — backlog 7); a large or
// binary one comes only as postDataEntries, or not at all (hasPostData).
// The bytes are UTF-8 text: atob alone gave one character per byte, and every
// Cyrillic letter, accent and emoji came out garbled (review L7). The entries
// are joined as bytes first: one character can sit across two of them.
const bytesOf = (b64) => { try { return Uint8Array.from(atob(b64 || ''), (c) => c.charCodeAt(0)); } catch { return new Uint8Array(0); } };
const utf8 = (...parts) => {
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  parts.reduce((at, p) => (all.set(p, at), at + p.length), 0);
  return new TextDecoder().decode(all);
};
const sentText = (req) =>
  req?.postData != null ? String(req.postData) :
  req?.postDataEntries?.length ? utf8(...req.postDataEntries.map((e) => bytesOf(e.bytes))) :
  null;
const SENT_STAYS_LOCAL = "what the page sent is not shown to Cloud AI apps (it can hold a password); the command line's net shows it";
const headerOf = (hdrs, name) => Object.entries(hdrs || {}).find(([k]) => k.toLowerCase() === name)?.[1];

// publicOnly: the caller is a cloud link (see refuseOffLimitsTab).
// reload: net --reload (P111) — the page is loaded again once the capture is on.
const RELOAD_HELD = '… the page did not start loading again, so these lines are not its load: Chrome may be asking in that tab whether to leave the page (unsaved input) or to send a form again — that question is the person\'s to answer';
async function captureNetwork(tabId, duration, filter, bodyFilter, har, ws, publicOnly = false, reload = false) {
  let nav0 = 0;
  await attachDbg(tabId);
  const c = new Map();
  c.publicOnly = publicOnly;
  c.bodyFilter = bodyFilter;
  c.har = har;
  c.ws = ws;
  c.wsUrls = new Map();
  c.wsFrames = [];
  c.xreq = new Map();
  c.xres = new Map();
  netCollectors.set(tabId, c);
  // Kill switch for the pre-sleep awaits: onDetach sets c.detached and fires
  // c.wake — but c.wake only exists once the sleep starts, so a detach during
  // Network.enable (whose callback Chrome drops) used to hang the capture to
  // the 65s withCdp backstop and leak the collector meanwhile.
  c.dead = new Promise((_, rej) => (c.kill = rej));
  c.dead.catch(() => {}); // handled even when no await is racing it (sleep window)
  try {
    await Promise.race([
      chrome.debugger.sendCommand({ tabId }, 'Network.enable', {
        maxTotalBufferSize: 10_000_000,
        maxResourceBufferSize: 5_000_000,
      }),
      c.dead,
    ]);
    // A cloud capture withholds everything when the TAB went off-limits; an
    // iframe there (a blocked site's reCAPTCHA or video embed) only loses its
    // own requests. Unknown main frame: every document load counts.
    if (publicOnly) c.mainFrame = (await Promise.race([chrome.debugger.sendCommand({ tabId }, 'Page.getFrameTree'), c.dead]).catch(() => null))?.frameTree?.frame?.id || null;
    // The debugger is attached and Network is on, so the load is seen from its
    // first request: the docs taught a reload on a timer of one second, started
    // before net, and a script of the owner's went by way of about:blank.
    if (reload) {
      nav0 = navSeq.get(tabId) || 0;
      await Promise.race([chrome.tabs.reload(tabId), c.dead]);
    }
    await Promise.race([new Promise((r) => setTimeout(r, Math.min(duration || 4000, 30000))), new Promise((r) => (c.wake = r))]); // onDetach wakes us — a cut-short capture reports now, not after the full --dur
    if ((bodyFilter || har) && !c.detached) {
      // An answer the page never read has no loadingFinished (a fetch whose
      // script checks r.ok only): ask for its body once now — a small one has
      // arrived — and say so when Chrome holds none (backlog 8: no body and no
      // word, and the agent pressed Save a second time to see it). One still
      // loading (a stream, a long poll, a big download) looks the same here,
      // so the note names both (review L8).
      for (const [id, r] of c)
        if (r.res && r.size === undefined && !r.error && !r.bodyP) {
          askBody(c, tabId, id, r);
          r.unread = true;
        }
      // What the page sent, when Chrome left it out of the first notice.
      for (const [id, r] of c)
        if (!publicOnly && r.req?.hasPostData && sentText(r.req) == null && (har || (bodyFilter && r.url.includes(bodyFilter)))) {
          const p = await Promise.race([chrome.debugger.sendCommand({ tabId }, 'Network.getRequestPostData', { requestId: id }), c.dead]).catch(() => null);
          if (p?.postData != null) r.req = { ...r.req, postData: p.base64Encoded ? utf8(bytesOf(p.postData)) : p.postData };
        }
      // Await body fetches while still attached — they fail after detach.
      // (Skipped after a detach: those callbacks may never fire.)
      for (const r of c.values())
        if (r.bodyP) {
          if (c.detached) break; // detached mid-loop: further callbacks never fire
          const b = await Promise.race([r.bodyP, c.dead]).catch(() => null);
          if (b) r.bodyRaw = b; // kept whole for the HAR (base64 flag and all)
          if (r.lineBody)
            // #65: name the cut and the remedy — a body silently missing its
            // tail read as the whole list (the entries past 1500 chars looked
            // absent from the API).
            r.body =
              !b ? (r.unread ? '(no body: this answer was still loading when the capture ended, or the page never read it, so Chrome holds none to give)' : '(body unavailable)') :
              b.base64Encoded ? '(binary body)' :
              b.body.length > 1500 ? b.body.slice(0, 1500) + ` … ${b.body.length - 1500} chars more — full body: fetch <match> <url> --out <file>` : b.body;
        }
    }
    // Still offline or slow: the domain stays on, or the conditions end with it.
    if (!emulatedNet.has(tabId)) await chrome.debugger.sendCommand({ tabId }, 'Network.disable').catch(() => {});
  } finally {
    netCollectors.delete(tabId);
    await detachDbg(tabId);
  }
  if (publicOnly) {
    // The page itself went there during the window: everything it loaded is its.
    const landed = [...c.values()].find((r) => r.type === 'Document' && (!c.mainFrame || r.frame === c.mainFrame) && offLimitsUrl(r.url));
    const now = await chrome.tabs.get(tabId).catch(() => null);
    const where = (landed && offLimitsUrl(landed.url)) || (now && tabOffLimits(now));
    if (where) throw offLimitsError(`the tab went to ${where} during the capture, which`, 'nothing from the capture comes back', where);
    for (const [id, r] of c) if (netOffLimits(r.url)) c.delete(id);
    c.wsFrames = c.wsFrames.filter((f) => !netOffLimits(f.url));
  }
  const lines = [];
  for (const r of c.values()) {
    if (filter && !r.url.includes(filter)) continue;
    let u;
    try {
      const p = new URL(r.url);
      // The path tells calls apart (.../{id}/items); the query can carry
      // tokens — cut the query first, never the path (#64: the id sat past
      // the old flat 100-char cut, and every {id} line read identical).
      const path = p.pathname.length > 200 ? p.pathname.slice(0, 197) + '…' : p.pathname;
      u = path.length + p.search.length > 200 ? path + '?' + p.search.slice(1, Math.max(1, 197 - path.length)) + '…' : path + p.search;
    } catch {
      u = r.url;
    }
    if (u.length > 200) u = u.slice(0, 197) + '…';
    const status = r.error ? 'ERR:' + r.error : r.status || '…';
    const kb = r.size !== undefined ? ' ' + (r.size > 1024 ? Math.round(r.size / 1024) + 'kB' : r.size + 'B') : '';
    const ms = r.ms !== undefined ? ' ' + r.ms + 'ms' : '';
    lines.push(`${r.method} ${status} ${u}${kb}${ms}${r.init || ''}`);
    // What the page sent: no command showed it (backlog 7).
    // A cloud capture keeps none: a sign-in form sends the password (review).
    const sent = !publicOnly && bodyFilter && r.url.includes(bodyFilter) ? sentText(r.req) : null;
    if (sent) lines.push('  ↳ sent: ' + (sent.length > 1500 ? sent.slice(0, 1500) + ` … ${sent.length - 1500} chars more` : sent).replace(/\s+/g, ' ').trim());
    if (r.body) lines.push('  ↳ ' + r.body.replace(/\s+/g, ' ').trim());
    if (lines.length >= 100) { lines.push('… truncated at 100 requests — use --filter'); break; }
  }
  // External detach mid-capture (user cancelled the infobar): the sleep ran
  // out the full duration but events stopped — say so, don't pass the partial
  // list off as a full capture.
  // A cloud capture shows no sent body (above): one line says so, or "↳ sent:"
  // missing reads as "the page sent nothing" (the owner's decision, 2026-12-05).
  if (publicOnly && (c.wsFrames.some((f) => f.sent) || [...c.values()].some((r) => (har || (bodyFilter && r.url.includes(bodyFilter) && (!filter || r.url.includes(filter)))) && (r.req?.hasPostData || sentText(r.req) != null))))
    lines.push(SENT_STAYS_LOCAL);
  if (c.detached) lines.push('⚠ capture cut short — debugger detached mid-capture');
  // The --ws frame section rides the same output, grouped per connection.
  // --filter keeps applying to request lines only (frame URLs rarely match
  // the API path being filtered on).
  if (c.ws) {
    if (!c.wsFrames.length) lines.push('(no WebSocket frames this window)');
    else {
      lines.push('— WebSocket frames —');
      let url = null;
      for (const f of c.wsFrames) {
        if (f.url !== url) {
          url = f.url;
          lines.push('WS ' + (url.length > 80 ? url.slice(0, 77) + '…' : url));
        }
        lines.push('  ' + f.dir + ' ' + f.data.replace(/\s+/g, ' ').trim());
      }
      if (c.wsFrames.length >= 200) lines.push('… frame cap 200 reached — run another capture for more');
    }
  }
  // A load that outlasts the window is cut where the window ends, and its lines read like a whole one.
  // Chrome can hold a reload back and ask the person first (a page with unsaved
  // input, one that came from a sent form): no new document started, and the
  // lines, or none, read like an idle page (review of P111).
  if (reload && (navSeq.get(tabId) || 0) === nav0) lines.push(RELOAD_HELD);
  if (reload && (await chrome.tabs.get(tabId).catch(() => null))?.status === 'loading') lines.push('… the page was still loading when the capture ended — a longer --dur shows the rest (30000 at most)');
  const text = lines.join('\n') || '(no requests captured — is the page idle? trigger the action, then run net again)';
  if (!har) return text;
  // HAR 1.2 (DevTools/Burp/Caido open it): everything here was already riding
  // the events — headers, postData, wallTime, initiator (#11 → the standard
  // _initiator field). Bodies ride content.text (base64-encoded flagged) for
  // the requests the capture fetched them for.
  const H = (hdrs) => Object.entries(hdrs || {}).map(([name, value]) => ({ name, value: Array.isArray(value) ? value.join('\n') : String(value) }));
  // name=value pairs of a Cookie header, or of each Set-Cookie line (with its flags).
  const jar = (v, set) =>
    v == null ? [] :
    String(v).split(set ? '\n' : ';').map((x) => x.trim()).filter(Boolean).map((line) => {
      const [pair, ...attrs] = set ? line.split(';').map((x) => x.trim()) : [line];
      const at = pair.indexOf('=');
      const flag = (f) => attrs.some((a) => a.toLowerCase() === f);
      return { name: pair.slice(0, at < 0 ? pair.length : at).trim(), value: at < 0 ? '' : pair.slice(at + 1).trim(), ...(set && flag('httponly') ? { httpOnly: true } : {}), ...(set && flag('secure') ? { secure: true } : {}) };
    });
  const qs = (u) => {
    try {
      return [...new URL(u).searchParams].map(([name, value]) => ({ name, value }));
    } catch {
      return [];
    }
  };
  return {
    lines: text,
    har: {
      log: {
        version: '1.2',
        creator: { name: 'chrome-bridge', version: chrome.runtime.getManifest().version },
        entries: [...c].map(([id, r]) => {
          // The wire's headers, when Chrome sent them, are the whole set. The
          // last hop's only when there is one of them for each hop: Chrome
          // sends them apart, in no fixed order with the hops (review).
          const xq = c.xreq.get(id), xs = c.xres.get(id);
          const reqH = (xq?.n === r.hops && xq.headers) || r.req?.headers;
          const resH = (xs?.n === r.hops - 1 + (r.res ? 1 : 0) && xs.headers) || r.res?.headers;
          const sent = publicOnly ? null : sentText(r.req);
          return {
          startedDateTime: r.wall != null ? new Date(r.wall * 1000).toISOString() : new Date(r.t).toISOString(),
          time: r.ms || 0,
          request: {
            method: r.method,
            url: r.url,
            httpVersion: r.req?.protocol || 'HTTP/1.1',
            headers: H(reqH),
            queryString: qs(r.url),
            cookies: jar(headerOf(reqH, 'cookie')),
            headersSize: -1,
            bodySize: sent != null ? sent.length : -1,
            ...(sent != null ? { postData: { mimeType: headerOf(reqH, 'content-type') || '', text: sent.slice(0, 100_000) } } : {}),
          },
          response: r.res
            ? {
                status: r.res.status,
                statusText: r.res.statusText || '',
                httpVersion: r.res.protocol || 'HTTP/1.1',
                headers: H(resH),
                cookies: jar(headerOf(resH, 'set-cookie'), true),
                content: {
                  size: r.size || 0,
                  mimeType: r.res.mimeType || '',
                  ...(r.bodyRaw ? (r.bodyRaw.base64Encoded ? { text: r.bodyRaw.body.slice(0, 300_000), encoding: 'base64' } : { text: r.bodyRaw.body.slice(0, 300_000) }) : {}),
                },
                redirectURL: '',
                headersSize: -1,
                bodySize: r.size ?? -1,
              }
            : { status: 0, statusText: r.error || '(no response)', httpVersion: '', headers: [], cookies: [], content: { size: 0, mimeType: '' }, redirectURL: '', headersSize: -1, bodySize: -1 },
          cache: {},
          timings: { send: 0, wait: r.ms || 0, receive: 0 },
          _initiator: { type: r.initObj?.type || 'other', ...(r.initObj?.url ? { url: r.initObj.url } : {}), ...(r.initObj?.stack?.callFrames?.[0]?.url ? { frame: r.initObj.stack.callFrames[0].url + ':' + r.initObj.stack.callFrames[0].lineNumber } : {}) },
        }; }),
      },
    },
  };
}

// In-page fetch/fetch-fallback body cap — one number, interpolated into the
// page-side template and used by the SW-side fallback alike.
const BODY_CAP = 512_000;

// --- Page-side scripts ------------------------------------------------------
// These run through runEval (MAIN world, CDP fallback on a page-CSP EvalError).
// Refs from snap live in the page's `window.__bridgeRefs`; click/fill run
// through the same pipeline, so they resolve there too.

// roleOf/nameOf, shared by TWO consumers that must never drift apart: SNAP_SRC
// mints a ref's identity key from them, and DEEPQ's @ref resolution recomputes
// them to catch a stale ref — a virtualized list (LinkedIn messaging) reuses
// the NODE for a different row after a re-sort, and a ref resolved by node
// alone then silently acts on the wrong element and reports success.
const REFKEY_SRC = `
  const ROLE_BY_TAG = { A:'link', BUTTON:'button', SELECT:'combobox', TEXTAREA:'textbox', SUMMARY:'button',
    H1:'heading', H2:'heading', H3:'heading', H4:'heading', H5:'heading', H6:'heading',
    IMG:'img', NAV:'navigation', MAIN:'main', HEADER:'banner', FOOTER:'contentinfo', ASIDE:'complementary',
    FORM:'form', DIALOG:'dialog', TABLE:'table', UL:'list', OL:'list', LI:'listitem', LABEL:'label',
    IFRAME:'frame' };
  const INPUT_ROLE = { checkbox:'checkbox', radio:'radio', range:'slider', button:'button', submit:'button', reset:'button', search:'searchbox', file:'file' };
  function roleOf(el) {
    const explicit = el.getAttribute('role');
    if (explicit) return ['presentation', 'none'].includes(explicit) ? null : explicit;
    if (el.tagName === 'INPUT') return INPUT_ROLE[el.type] || 'textbox';
    // editing HOSTS (the attr marks the host; inheritors read 'inherit') —
    // fill/paste drive contenteditable editors, but the tree never showed
    // them (stress: rich fixture's #ce invisible between its headings)
    const ce = el.getAttribute('contenteditable');
    if (ce === 'true' || ce === 'plaintext-only') return 'textbox';
    // Only an HTML element's tagName reads in capitals: a link inside an SVG
    // (a chart's label, an icon) is "a", so one with no role was in no snap
    // at all (P99). It is a link when it has an address, in either spelling.
    return ROLE_BY_TAG[el.tagName] || (el.tagName === 'a' && (el.hasAttribute('href') || el.hasAttribute('xlink:href')) ? 'link' : null);
  }
  // A cut name says so — a status line read as 'radio=t' instead of 'radio=two' looked complete.
  // The cut is mid-name: breadcrumb-style names differ at the END
  // ('JavaScript / Reference / … / Array.prototype.map()'), and a head-only
  // cut made every sibling read the same.
  const clip = (s) => (s.length > 60 ? s.slice(0, 40) + '…' + s.slice(-19) : s);
  function nameOf(el, role) {
    const al = el.getAttribute('aria-label');
    if (al && al.trim()) return clip(al.trim());
    const lb = el.getAttribute('aria-labelledby');
    if (lb) {
      const t = lb.split(/\\s+/).map((id) => document.getElementById(id)?.textContent).filter(Boolean).join(' ').trim();
      if (t) return clip(t);
    }
    if (role === 'img') return el.alt || '';
    if (el.tagName === 'IFRAME') return (el.getAttribute('src') || '').slice(0, 60); // a cross-origin frame is otherwise a black hole in the tree
    // label for= / a wrapping label: the visible name real forms rely on —
    // without it a field read as its name attribute (textbox "n") and a select
    // as all its options. The control's own text is skipped, or a wrapped
    // select would name itself after its options again.
    if (el.labels && el.labels.length && el.tagName !== 'BUTTON') {
      let t = '';
      const walk = (n) => {
        if (n === el) return;
        if (n.nodeType === 3) t += n.textContent + ' ';
        else if (n.nodeType === 1 && !/^(SELECT|TEXTAREA|INPUT|BUTTON|SCRIPT|STYLE)$/i.test(n.tagName)) n.childNodes.forEach(walk); // /i: an icon's <style> inside the label is "style" (P99), and its rules read as the field's name
      };
      for (const l of el.labels) walk(l);
      t = t.replace(/\\s+/g, ' ').trim();
      if (t) return clip(t);
    }
    if (el.tagName === 'INPUT') return el.placeholder || el.name || '';
    const text = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
    if (text) return clip(text);
    return clip((el.getAttribute('title') || '').trim());
  }
`;

const SNAP_SRC = (scope, diff, href, skel, nofold) => `(() => {
  const MAX = 300;
  // --skeleton: depth-limited map — past the cut, count instead of emit.
  const SKEL = ${skel ? 'true' : 'false'};
  const CUT = 3;
  // width-fold threshold: near the cap, skeleton mode stops WALKING further
  // children and counts them instead — a wide tree at/below the depth cut
  // used to blow past MAX and truncate exactly like the plain snap.
  const WCUT = MAX - 40;
  // Live caps: the modal-layer pass below walks with its own budget.
  let cap = MAX, wcut = WCUT;
  // Elements the walk reached (not cut, not truncated) — the modal-layer pass
  // skips them. Visited, not emitted: a role-less aria-modal host gets no
  // line of its own, yet its content was printed.
  const visited = new Set();
  // Refs persist across snaps within one navigation: an element keeps its @eN
  // while its role+name are unchanged (playwright-mcp style), so a re-snap
  // after a DOM change doesn't renumber the page the agent already read.
  const refs = (window.__bridgeRefs = window.__bridgeRefs || {});
  // A star prefix marks refs not present in any earlier snap this navigation,
  // so a re-snap shows new content (browser-use does the same) without a
  // separate --diff round trip. Skipped on a page's first snap (everything
  // would be new) and inside --diff output (its '+ ~' lines already say it).
  // NOTE: no backticks in comments inside these templates — one closes the
  // template and the function silently becomes string * string = NaN.
  const seen = (window.__bridgeSeen = window.__bridgeSeen || new Set());
  const markFresh = seen.size > 0 && !${diff ? 'true' : 'false'};
  for (const k in refs) if (!refs[k].isConnected) delete refs[k];
  // A node about to get a fresh ref gives up its old one (see walk).
  const unmint = (el, ref) => { if (refs[ref] === el) delete refs[ref]; return null; };
  let n = (window.__bridgeRefN = window.__bridgeRefN || 0);
  let truncated = false;
  let skipped = 0;
  const lines = [];
  // roleOf/nameOf/ROLE_BY_TAG/INPUT_ROLE arrive via the DEEPQ embed below
  // (REFKEY_SRC) — declared once there so snap's minting and DEEPQ's @ref
  // staleness recheck can never drift apart. (Never write a dollar-brace
  // interpolation inside a template's comment — it still interpolates.)
  const hidden = (el) => { const s = getComputedStyle(el); return s.display === 'none' || s.visibility === 'hidden'; };
  const hasBox = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  function stateOf(el, role, name) {
    const s = [];
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') s.push('disabled');
    if (el.checked || el.getAttribute('aria-checked') === 'true') s.push('checked');
    if (el.getAttribute('aria-expanded') === 'true') s.push('expanded');
    if (el.getAttribute('aria-expanded') === 'false') s.push('collapsed');
    if (el.getAttribute('aria-selected') === 'true' || el.selected) s.push('selected');
    // a modal blocks the page under it — the first thing to know about a dialog
    if (el.getAttribute('aria-modal') === 'true' || (el.tagName === 'DIALOG' && el.matches(':modal'))) s.push('modal');
    if (['textbox', 'searchbox', 'combobox', 'slider', 'file'].includes(role)) {
      // Never print a password field's value — an autofilled credential is
      // exactly what "your logged-in browser" means, and snap lines land in
      // the agent's context and terminal scrollback.
      if (el.type === 'password') {
        if (el.value) s.push('value=•••');
      } else {
        const v = el.value ?? el.getAttribute('aria-valuenow');
        if (v !== undefined && v !== null && v !== '') s.push('value=' + JSON.stringify(String(v).slice(0, 40)));
      }
    }
    // hrefs are the biggest token sink in snap (~60% on link-heavy pages) and
    // almost never needed — the @eN ref is what you click. Keep them only for
    // nameless links (else they'd be unidentifiable) or when --href is passed.
    // --href is the agent asking for the address, so it comes whole (P83: it
    // was cut at 60 like a nameless link's, and no flag gave it back). Not a
    // data: or javascript: link: that is a document, not an address.
    // A link inside an SVG answers .href with an object, not a string, and
    // the line read "[object SVGAnimatedString]" (P89). Its baseVal is the
    // address as the page wrote it ("report?year=2026"), so it is made whole
    // against the page's own address, as an HTML link's .href already is:
    // nav takes it as printed.
    let addr = role === 'link' ? el.href : '';
    if (addr && typeof addr !== 'string') {
      const raw = typeof addr.baseVal === 'string' ? addr.baseVal : '';
      try { addr = raw && new URL(raw, el.baseURI).href; } catch { addr = raw; }
    }
    if (addr && (${href ? 'true' : 'false'} || !name)) {
      const whole = ${href ? 'true' : 'false'} && !/^(data|javascript):/i.test(addr);
      s.push(addr.length > 60 && !whole ? addr.slice(0, 57) + '…' : addr);
    }
    return s.length ? ' ' + s.join(' ') : '';
  }
  // Count of line-worthy elements in a subtree (the --skeleton cut's payload):
  // same line rules as walk, no refs, no output.
  function countLines(el) {
    if (el.id === 'bridge-banner' || el.id === 'bridge-grid' || el.id === 'bridge-cursor') return 0;
    if (hidden(el)) return 0;
    const role = roleOf(el);
    let count = 0;
    if (role && hasBox(el)) {
      const name = nameOf(el, role);
      if (!name && (role === 'img' || role === 'status')) skipped++;
      else count = 1;
    }
    for (const c of el.children) count += countLines(c);
    const sr = shadowOf(el);
    if (sr) for (const c of sr.children) count += countLines(c);
    if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
      try { if (el.contentDocument?.body) count += countLines(el.contentDocument.body); } catch {} // cross-origin
    }
    return count;
  }
  function walk(el, depth) {
    // --skeleton: past the cut, count instead of emit — the count rides the
    // nearest emitted container as '… N inside', so the agent sees exactly
    // which subtrees were skipped (and their size) instead of a silent
    // truncation that grep/--find can't see past. Drill: snap <match> @ref.
    if (SKEL && depth > CUT) return countLines(el);
    if (lines.length >= cap) { truncated = true; return 0; }
    // The bridge's own UI is not page content: the pill is a role=button
    // whose label mutates every command — it would mint a ref and own the
    // --diff output. Skip it (and the cursor/grid overlays) entirely.
    if (el.id === 'bridge-banner' || el.id === 'bridge-grid' || el.id === 'bridge-cursor') return 0;
    if (hidden(el)) return 0;
    visited.add(el);
    const role = roleOf(el);
    let childDepth = depth;
    let myRef = null;
    let myLineIdx = -1; // where MY line landed — annotations append here even
                        // when children emitted lines after it (width fold)
    if (role && hasBox(el)) {
      const name = nameOf(el, role);
      // Unnamed imgs/statuses are decorative icons and empty live regions —
      // zero information, but 60-80 lines per snap on real apps. No line, no
      // ref; children still walked at the same depth.
      if (!name && (role === 'img' || role === 'status')) {
        skipped++;
      } else {
        const key = role + ' ' + name;
        let ref = el.__bridgeRef;
        // name/role changed → mint fresh, and the old number stops answering:
        // left in the table it kept resolving to this node under its NEW name
        // (deepQuery compares the node's key with itself), so a click on the
        // ref a snap had shown as "Follow" pressed "Unfollow" (P71).
        if (ref && (refs[ref] !== el || el.__bridgeRefKey !== key)) ref = unmint(el, ref);
        if (!ref) {
          ref = 'e' + ++n;
          window.__bridgeRefN = n;
          el.__bridgeRef = ref;
          el.__bridgeRefKey = key;
        }
        refs[ref] = el;
        myRef = ref;
        const fresh = markFresh && !seen.has(ref);
        seen.add(ref);
        myLineIdx = lines.push('  '.repeat(Math.min(depth, 10)) + (fresh ? '* ' : '') + role + (name ? ' ' + JSON.stringify(name) : '') + ' @' + ref + stateOf(el, role, name)) - 1;
        childDepth = depth + 1;
      }
    }
    let inside = 0;
    let foldCnt = 0;
    const kid = (c) => {
      // width fold: once the map nears the cap, stop WALKING further children
      // and count them — a skeleton must never silently truncate at MAX
      // (a wide tree at role-depth <= CUT used to).
      if (SKEL && lines.length >= wcut) { foldCnt += countLines(c); return; }
      inside += walk(c, childDepth);
    };
    for (const c of el.children) kid(c);
    const sr = shadowOf(el);
    if (sr) for (const c of sr.children) kid(c);
    if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') { // FRAME: old <frameset> pages — walk them too, else the tree is silently empty
      try { if (el.contentDocument?.body) kid(el.contentDocument.body); } catch {} // cross-origin
    }
    if (SKEL && foldCnt) {
      // attach the fold count to the parent's line; a role-less parent gets
      // a minted container line so the drill (snap <match> @ref) always has
      // a handle — counts used to vanish silently up div-soup ancestors.
      let idx = myLineIdx;
      if (idx < 0) {
        const crole = role || 'container';
        const cname = nameOf(el, crole) || '';
        const key2 = crole + ' ' + cname;
        let ref = el.__bridgeRef;
        if (ref && (refs[ref] !== el || el.__bridgeRefKey !== key2)) ref = unmint(el, ref);
        if (!ref) { ref = 'e' + ++n; window.__bridgeRefN = n; el.__bridgeRef = ref; el.__bridgeRefKey = key2; }
        refs[ref] = el;
        myRef = ref;
        idx = lines.push('  '.repeat(Math.min(depth, 10)) + crole + (cname ? ' ' + JSON.stringify(cname) : '') + ' @' + ref + stateOf(el, crole, cname)) - 1;
      }
      lines[idx] += ' … ' + foldCnt + ' inside';
    }
    if (SKEL && myRef && childDepth > CUT && inside) lines[myLineIdx] += ' … ' + inside + ' inside';
    return (myRef ? 1 : 0) + inside + foldCnt;
  }
  const scopeSel = ${JSON.stringify(scope || null)};
  ${DEEPQ}
  // Scope = subtree root: a CSS selector (document-level, then open shadow
  // roots) or an @ref — the --skeleton drill-down is 'snap <match> @eN'.
  // Same staleness rules as deepQuery: a detached scope node is gone (#47).
  const scopeRef = scopeSel?.startsWith('@') ? window.__bridgeRefs?.[scopeSel.slice(1)] : undefined;
  let root;
  if (!scopeSel) root = document.body;
  else if (scopeSel.startsWith('@')) root = scopeRef?.isConnected ? scopeRef : null;
  else {
    root = document.querySelector(scopeSel) || deepAll(scopeSel, document)[0];
    // #68: [role=dialog] can not match a NATIVE <dialog> — the role is
    // implicit, there is no attribute, and it is the first selector everyone
    // tries. Retry with the bare name as a tag selector ('[role=X]' → 'X,
    // [role=X]') so the natural scope just works.
    if (!root) {
      const m = scopeSel.match(/^\\[role=([\\w-]+)\\]$/);
      if (m) root = document.querySelector(m[1] + ', ' + scopeSel) || deepAll(m[1] + ', ' + scopeSel, document)[0];
    }
  }
  if (!root)
    throw new Error(
      'scope not found: ' + scopeSel +
      (scopeSel.startsWith('@')
        ? staleRefHint()
        : ${JSON.stringify(SCOPE_MISS)})
    );
  walk(root, 0);
  if (truncated) lines.push('… truncated at ' + MAX + ' nodes' + (scopeSel ? '' : ' — scope with: snap <match> <css>'));
  // Modal layers are never lost to a cut: a visible open dialog / role=dialog
  // / alertdialog / aria-modal that the depth cut, the width fold or the MAX
  // truncation swallowed is appended with its own budget. Found live: BBC's
  // Sourcepoint consent dialog is portaled to the END of body, so --skeleton
  // folded it into a count while it blocked every click on the page.
  const layers = [];
  for (const d of deepAll('dialog[open], [role=dialog], [role=alertdialog], [aria-modal=true]', root)) {
    if (visited.has(d) || hidden(d) || !hasBox(d) || layers.some((p) => p.contains(d))) continue;
    layers.push(d);
  }
  let header = false;
  for (const d of layers.slice(0, 5)) {
    // an earlier layer's walk may have reached this one (nested across a shadow root / frame)
    if (visited.has(d)) continue;
    if (!header) { lines.push('(modal layer past the cut — shown anyway; drill: snap <match> @ref)'); header = true; }
    cap = lines.length + 60;
    wcut = cap - 20;
    truncated = false;
    walk(d, 0);
    if (truncated) lines.push('  … layer truncated — scope with: snap <match> @ref');
  }
  // --diff: lines added/changed/removed since the last snap at THIS scope.
  const store = (window.__bridgeSnapLines = window.__bridgeSnapLines || {});
  // Key by scope AND href mode: lines embed hrefs only in --href snaps, so a
  // shared key would report every link as changed when the flag is toggled.
  const skey = (scopeSel || '') + (${href ? 'true' : 'false'} ? '|href' : '') + (${skel ? 'true' : 'false'} ? '|skel' : '');
  const prev = store[skey] || null;
  // --diff with NO baseline at this scope (the --skeleton drill-down's first
  // diff, or a --diff on a never-snapped tab) used to print the full tree
  // unlabeled — the agent asked 'what changed' and got an unmarked everything.
  // Name the shape; the marker line carries no @eN ref so the store below
  // (and any later diff) never sees it.
  if (${diff ? 'true' : 'false'} && !prev) lines.unshift('(first snap at this scope — the full tree follows, not a diff; act, then snap --diff again)');
  const cur = {};
  // Star markers are display-only — strip them before storing, else a starred
  // line from a full snap diffs as "changed" against its unstarred diff twin.
  for (const l of lines) { const m = l.match(/@(e\\d+)/); if (m) cur[m[1]] = l.replace(/^(\\s*)\\* /, '$1'); }
  store[skey] = cur;
  if (${diff ? 'true' : 'false'} && prev) {
    const out = [];
    for (const ref in cur) if (prev[ref] !== cur[ref]) out.push((prev[ref] ? '~' : '+') + ' ' + cur[ref].trim());
    for (const ref in prev) if (!cur[ref]) out.push('- @' + ref);
    return out.length ? out.join('\\n') : '(no changes since last snap)';
  }
  // Display elision (full snaps only): identical lines — same indent, role,
  // name, state, differing only by ref — collapse after the first occurrence
  // into trailing "… N more" summaries that keep the refs clickable. Repeated
  // rows (avatar stacks, row checkboxes, icon buttons) were ~25% of snap
  // bytes on real apps. Starred (fresh) lines always show. The diff store
  // above is built from full lines, so --diff is unaffected. --no-fold (#67):
  // the summaries move refs to the END, out of document order, so a scripted
  // 'grep | tail -1' picked the wrong row — the flag keeps every line inline.
  // (The img elision note rides the lines array below the gate, so --no-fold keeps it.)
  if (skipped) lines.push('… ' + skipped + ' unnamed img/status elided (decorative — no name, no ref)');
  if (!${diff ? 'true' : 'false'} && !${nofold ? 'true' : 'false'}) {
    // Two passes: count identical lines first so dups occurring only twice
    // stay inline in place (a "1 more" summary costs what it saves), and only
    // lines seen 3+ times collapse — first occurrence in place, rest summarized.
    const keys = lines.map((l) => (/^\\s*\\* /.test(l) ? null : l.replace(/ @e\\d+/, '')));
    const counts = new Map();
    for (const k of keys) if (k) counts.set(k, (counts.get(k) || 0) + 1);
    const shown = new Set();
    const extra = new Map();
    const out = [];
    for (let i = 0; i < lines.length; i++) {
      const k = keys[i];
      if (!k || counts.get(k) < 3 || !shown.has(k)) {
        if (k) shown.add(k);
        out.push(lines[i]);
        continue;
      }
      if (!extra.has(k)) extra.set(k, []);
      extra.get(k).push(lines[i].match(/@(e\\d+)/)[1]);
    }
    for (const [k, refs2] of extra) {
      out.push('… ' + refs2.length + ' more · ' + k.trim() + ' → ' + refs2.map((r) => '@' + r).join(' '));
    }
    return out.join('\\n');
  }
  return lines.join('\\n');
})()`;

// Page-side: fake pointer at (x, y) so the user sees where the agent is
// acting. `ripple` = the click ping. Style block is idempotent; the cursor
// element self-erases. String-concat inside — this gets interpolated into
// other template literals below.
const CURSOR_SRC = `
  const showCursor = (x, y, ripple) => {
    if (!document.getElementById('bridge-cursor-style')) {
      const st = document.createElement('style');
      st.id = 'bridge-cursor-style';
      st.textContent =
        '@keyframes bridge-ripple{from{transform:scale(.3);opacity:.9}to{transform:scale(2.4);opacity:0}}' +
        '@keyframes bridge-cursor-fade{to{opacity:0}}';
      document.documentElement.appendChild(st);
    }
    const c = document.createElement('div');
    c.id = 'bridge-cursor'; // id'd so the settle filter can ignore its mutations
    c.style.cssText =
      'position:fixed;z-index:2147483647;pointer-events:none;left:' + x + 'px;top:' + y +
      'px;animation:bridge-cursor-fade .3s .9s forwards';
    // ponytail: DOM-built nodes, not innerHTML — Trusted-Types CSPs (Gmail)
    // make innerHTML assignments throw and kill the whole click.
    if (ripple) {
      const r = document.createElement('div');
      r.style.cssText =
        'position:absolute;left:-14px;top:-14px;width:28px;height:28px;border:3px solid rgba(124,58,237,.9);border-radius:50%;animation:bridge-ripple .6s ease-out forwards';
      c.appendChild(r);
    }
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', '20');
    svg.setAttribute('height', '20');
    svg.setAttribute('viewBox', '0 0 20 20');
    svg.style.filter = 'drop-shadow(0 1px 1px rgba(0,0,0,.4))';
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    p.setAttribute('d', 'M3 1v16l3.9-3.7 2.3 5.5 2.8-1.2-2.4-5.4 5.6-.6z');
    p.setAttribute('fill', '#7c3aed');
    p.setAttribute('stroke', '#fff');
    p.setAttribute('stroke-width', '1.3');
    svg.appendChild(p);
    c.appendChild(svg);
    (document.body || document.documentElement).appendChild(c);
    setTimeout(() => c.remove(), 1300);
  };
`;

// File inputs can't be driven synthetically: the chooser needs a trusted
// gesture and JS value-set is ignored. Fail loudly toward upload instead of
// returning fake success ('clicked'/'filled'/'typed' while nothing happened).
const FILE_INPUT_GUARD = `if (el.tagName === 'INPUT' && el.type === 'file') throw new Error('file input — synthetic events cannot set it; use: upload <match> ' + sel + ' <file...>');`;
// Shadow-piercing target resolution, embedded into the page scripts that
// resolve a selector. @refs and document-level CSS stay the fast path; the
// deep fallback walks OPEN shadow roots (Reddit's faceplate-*, LinkedIn's
// nested roots) — document.querySelector can't reach those. snap already
// shows shadow elements with refs, so this is the CSS escape hatch, not the
// main road. The fallback runs only on a document miss (it walks every
// element to find shadow hosts), and closed roots stay invisible to it.
// Why a ref or a scope was not found: one wording for the page scripts below
// (built as strings) and for snap --text's function (pageText).
const STALE_RERENDER = ' — the page re-rendered since the snap (this node is gone, hidden or renamed, no navigation happened); run snap again for fresh refs';
const STALE_NAV = ' — refs expire on navigation; run snap again';
const SCOPE_MISS = ' — no element matches (native elements carry implicit roles: [role=dialog] can not match a native <dialog>; try the tag: dialog, or snap unscoped and scope with @ref)';
const DEEPQ = `
  ${REFKEY_SRC}
  // A component's open shadow root. A closed one stays out of reach: page
  // scripts run in the page's own world, where Chrome hands no closed root
  // over (chrome.dom is the content script's only; backlog 28 waits for a
  // route through the debugger).
  const shadowOf = (el) => el.shadowRoot || null;
  const deepAll = (sel, root) => {
    let out = [...root.querySelectorAll(sel)];
    for (const el of root.querySelectorAll('*')) {
      const sr = shadowOf(el);
      if (sr) out = out.concat(deepAll(sel, sr));
      // same-origin frames: their elements sit in the snap tree and are
      // drivable in place — CSS resolution must reach them (stress: click
      // iframe.html #kid-btn → 'element not found' while @ref worked)
      if ((el.tagName === 'IFRAME' || el.tagName === 'FRAME') && el.contentDocument?.body) {
        try { out = out.concat(deepAll(sel, el.contentDocument.body)); } catch {}
      }
    }
    return out;
  };
  const deepQuery = (sel) => {
    if (sel.startsWith('@')) {
      let refEl = window.__bridgeRefs?.[sel.slice(1)] || null;
      // A re-render (SPA poll, dialog unmount) detaches the node but leaves it
      // in the refs map until the next snap prunes it — acting on it measures
      // a 0x0 rect and misreads as 'covered by overlay' at 0,0, or dispatches
      // into the void (#47). Detached = gone.
      if (refEl && !refEl.isConnected) refEl = null;
      // A re-render can also hide-but-keep the old subtree (leave transitions,
      // keep-alive caches, v-show): the husk stays connected and identity-stable,
      // so it survives the prune — and click dispatches into the void at 0,0
      // behind a 'succeeded' verdict (#58). Mint only stamps nodes with a box
      // and no display/visibility:none, so not-rendered at resolve always means
      // the page changed under the ref. checkVisibility (not a 0x0-rect test)
      // so a scrolled-off content-visibility:auto element is NOT misread as dead.
      if (refEl && refEl.checkVisibility && !refEl.checkVisibility({ checkVisibilityCSS: true })) refEl = null;
      // A ref's identity is its snap-time role+name, not the node: a re-sorted
      // virtualized list (LinkedIn messaging) keeps the NODE alive but puts a
      // different row's content in it — acting on it reports success at the
      // WRONG element (a message to the wrong conversation). Recompute the
      // key and fail loudly toward a re-snap instead.
      if (refEl?.__bridgeRefKey) {
        const r = roleOf(refEl);
        const key = (r || 'container') + ' ' + nameOf(refEl, r);
        if (key !== refEl.__bridgeRefKey)
          throw new Error(sel + ' was "' + refEl.__bridgeRefKey + '" at snap time, now resolves to "' + key + '" — the DOM re-sorted or rewrote under the ref; re-snap and use fresh refs');
      }
      return refEl;
    }
    return document.querySelector(sel) || deepAll(sel, document)[0] || acrossRoots(selParts(sel), document);
  };
  // A selector that names the host and then what is inside its shadow root
  // ("profile-card input") matches in no single root (backlog 10: "element
  // not found" for a field snap listed). Split it at its descendant spaces:
  // the left part finds a host, the rest is looked for inside its root, and
  // so on down nested roots. Only on a miss: it walks every element.
  // ponytail: a comma list and the + ~ combinators across a root are not split.
  const selParts = (sel) => {
    const out = [];
    let cur = '', depth = 0, q = '';
    for (const ch of sel) {
      if (q) { if (ch === q) q = ''; cur += ch; continue; }
      if (ch === '"' || ch === "'") q = ch;
      else if (ch === '[' || ch === '(') depth++;
      else if (ch === ']' || ch === ')') depth--;
      else if (ch === ',' && !depth) return [];
      else if (!ch.trim() && !depth) { if (cur) out.push(cur); cur = ''; continue; }
      cur += ch;
    }
    if (cur) out.push(cur);
    return out;
  };
  const acrossRoots = (parts, root) => {
    for (let i = 1; i < parts.length; i++) {
      if (['>', '+', '~'].includes(parts[i - 1]) || ['+', '~'].includes(parts[i])) continue;
      let rest = parts.slice(i);
      if (rest[0] === '>') rest = rest.slice(1);
      if (!rest.length) continue;
      let hosts;
      try { hosts = deepAll(parts.slice(0, i).join(' '), root); } catch { return null; }
      for (const h of hosts) {
        const sr = shadowOf(h);
        if (!sr) continue;
        let hit = null;
        try { hit = deepAll(rest.join(' '), sr)[0] || null; } catch { return null; }
        hit = hit || acrossRoots(rest, sr);
        if (hit) return hit;
      }
    }
    return null;
  };
  // deepQuery + the canonical miss error in one place — every action script
  // embeds this; the '@' suffix teaches the recovery move. The hint splits on
  // WHY the ref is dead (#47): navigation destroys the page's refs map
  // entirely; an SPA re-render (poll refetch, dialog state change) kills the
  // node while the map lives — blaming navigation sends the agent looking for
  // a nav that never happened. A CSS miss gets the same hint style.
  const staleRefHint = () =>
    window.__bridgeRefs
      ? ${JSON.stringify(STALE_RERENDER)}
      : ${JSON.stringify(STALE_NAV)};
  // The bridge's own pill is a shadow host too: it does not count, or every
  // miss on a driven tab is said to be inside a web component.
  const queryErr = (sel) => 'element not found: ' + sel + (sel.startsWith('@') ? staleRefHint() : ' — check the selector against a fresh snap' + ([...document.querySelectorAll('*')].some((e) => e.shadowRoot && e.id !== 'bridge-banner') ? ' (an element inside a web component: use its @ref from snap)' : ''));
  const mustQuery = (sel) => {
    const el = deepQuery(sel);
    if (!el) throw new Error(queryErr(sel));
    return el;
  };
  // React-safe value write: the native setter, so React's value tracker sees
  // a real change. fill/type/paste all go through this.
  const nativeSet = (el, val) => {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, val);
  };
`;
// fill on a checkbox/radio would set .value without toggling checked and
// report 'filled' — fake success. Fail loudly toward click instead.
const CHECK_RADIO_GUARD = `if (el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) throw new Error('checkbox/radio — fill cannot toggle checked; use: click <match> ' + sel);`;

// Same-origin frame plumbing: an element inside an <iframe> has getBoundingClientRect
// relative to ITS OWN frame's viewport, while elementFromPoint / the top document
// / CDP Input all speak top-viewport coords. Without the hop, an iframe child was
// unclickable ('click covered by <body>' — stress) and --trusted input went to the
// wrong point. toTop translates element coords up the frame chain; pierceFromPoint
// is elementFromPoint that descends INTO same-origin frames (a cross-origin frame
// is a wall, matching the "one frame line, not drivable" rule).
const FRAME_SRC = `
  // Where a frame's own viewport starts, in its parent's: the frame element's
  // CONTENT corner, inside its border and padding (P76). Counted from the
  // border corner, every point inside a frame with a 20 px border and 15 px
  // of padding was 35 px up and left: a trusted click answered 'clicked' and
  // landed beside the button, and shot --box drew its box beside it.
  // ponytail: a frame under a CSS transform (scale, rotate) is not handled;
  // DOMMatrix from the frame's computed transform if a page needs it.
  const frameCorner = (f) => {
    const r = f.getBoundingClientRect(), cs = f.ownerDocument.defaultView.getComputedStyle(f);
    return [r.left + f.clientLeft + (parseFloat(cs.paddingLeft) || 0), r.top + f.clientTop + (parseFloat(cs.paddingTop) || 0)];
  };
  const toTop = (el, x, y) => {
    let d = el.ownerDocument;
    while (d !== document) {
      const f = d.defaultView?.frameElement;
      if (!f) break;
      const [fx, fy] = frameCorner(f);
      x += fx; y += fy;
      d = f.ownerDocument;
    }
    return [x, y];
  };
  const pierceFromPoint = (x, y) => {
    let hit = document.elementFromPoint(x, y);
    while (hit && (hit.tagName === 'IFRAME' || hit.tagName === 'FRAME') && hit.contentDocument?.body) {
      const [fx, fy] = frameCorner(hit);
      x -= fx; y -= fy;
      hit = hit.contentDocument.elementFromPoint(x, y);
    }
    return hit;
  };
  // One way to aim, for everything that points at an element (click, hover,
  // drag, the trusted point). Each used to scroll and read the box by itself:
  // a plain scrollIntoView() on a page with scroll-behavior: smooth returns
  // before the page has moved, so the box read next was the place the element
  // was leaving (a trusted click then landed off screen, behind 'clicked');
  // and a box with no size put the point at its corner or at 0,0 (#70:
  // Gmail's action buttons are 0x0 until their row is hovered, and a click on
  // one answered 'clicked'). Scrolls instantly, then refuses only a box with
  // NEITHER side: a horizontal SVG line has no height and is clickable.
  // With no box of its own, by what the target is:
  //   an @ref: snap gives refs only to elements with a box, so the page changed;
  //   an <option>: chosen through its <select>;
  //   an <area>: its shape on the image that uses the map;
  //   a control with a <label> (a hidden native checkbox): the label;
  //   a wrapper (display: contents, a custom element): its first part with a box.
  // Returns the element to point at (events still go to el), the point in its
  // own frame (cx, cy) and in the top document (x, y), and the box. still: a
  // second look that must not move the page (no scrolling). Needs DEEPQ.
  const aim = (el, sel, still) => {
    const box = (e) => { const b = e.getBoundingClientRect(); return b.width || b.height ? b : null; };
    const see = (e) => { if (!still) e.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' }); return box(e); };
    let at = el, r = see(el);
    if (!r) {
      if (sel.startsWith('@')) throw new Error(sel + ' has no size on the page now (0×0) — the page changed since the snap; run snap again for fresh refs');
      if (el.tagName === 'OPTION') throw new Error(sel + ' is an <option>, which is chosen through its <select>, not pointed at — use: fill <match> <its select> ' + JSON.stringify(el.label || el.text));
      if (el.tagName === 'AREA') {
        at = [...el.ownerDocument.images].find((i) => i.useMap === '#' + el.closest('map')?.name);
        const b = at && see(at), n = el.coords.split(',').map(Number), circle = el.shape === 'circle';
        const xs = circle ? [n[0] - n[2], n[0] + n[2]] : n.filter((v, i) => i % 2 === 0), ys = circle ? [n[1] - n[2], n[1] + n[2]] : n.filter((v, i) => i % 2);
        r = b && n.length > 2 ? new DOMRect(b.left + Math.min(...xs), b.top + Math.min(...ys), Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)) : b;
      } else {
        at = [...(el.labels || []), ...(shadowOf(el) ? deepAll('*', shadowOf(el)) : []), ...deepAll('*', el)].find(box);
        r = at && see(at);
      }
      if (!r) throw new Error(sel + ' has no size (0×0): the page has not laid it out, so there is nowhere to point and nothing was done — hover its row or open its menu first, then snap again (to fire its handler anyway, call .click() on it with eval)');
    }
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const [x, y] = toTop(at, cx, cy);
    return { at, r, cx, cy, x, y };
  };
`;

// Coverage preflight (shared by the synthetic click and --trusted input):
// fail loudly when an overlay intercepts the click point instead of letting
// a click silently land on the wrong element. elementFromPoint never pierces
// shadow roots — for a point inside one it returns the HOST, and
// host.contains() walks light DOM only, so a target inside a shadow tree
// whose host covers the point used to read as a stranger overlay (LinkedIn:
// every modal element lives in one shadow tree). Walk the target's composed
// chain: a host whose shadow subtree contains the target is a container, not
// an occluder. The walk only ever CLEARS hosts on the target's own chain —
// a real stranger overlay still fails. Requires el, at (the element aim()
// points at: el itself unless el has no box) and covX/covY (the point in the
// top document) in scope. el counts too: the point on an image map's shape
// answers with the <area>, while aim() points at the image.
const COVERAGE_SRC = `
  // pierceFromPoint comes from FRAME_SRC, embedded by the calling src
  const top = pierceFromPoint(covX, covY);
  let covered = !!(top && top !== el && top !== at && !at.contains(top) && !top.contains(at) && !top.closest('#bridge-banner'));
  if (covered) {
    // nodeType 11, not instanceof ShadowRoot: a shadow root inside a frame is
    // an instance of the frame's class, and its target read as covered by its host.
    for (let n = at, root = n.getRootNode(); root.nodeType === 11 && root.host; n = root.host, root = n.getRootNode())
      if (root.host === top) { covered = false; break; }
  }
  if (covered) {
    // The pick layer (P116): the person is choosing an element, and a click
    // would land on the layer, not here. No overlay to close: say what it is.
    if (top.id === 'bridge-pick') throw new Error('pick mode is on in this tab (the person is choosing an element) and covers the page — it ends when they click one or press Esc (ask them), at its timeout, or when the page loads again; then act');
    const cls = typeof top.className === 'string' && top.className.trim() ? '.' + top.className.trim().split(/\\s+/).slice(0, 2).join('.') : '';
    const txt = (top.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 40);
    // The second half (P62): a sticky bar or a menu an earlier hover left open
    // has no close button, and "close the overlay" then names a step that does
    // not exist. The click from the page comes first: it changes nothing else.
    // A reload clears a stuck menu, not a bar the page draws again, and it
    // loses what was typed. The refusal stays: it is what keeps a click from
    // going through a dialog. (Two string kinds, so the page code needs no escape.)
    // The click from the page is a line the agent can type as it is (P79): it
    // said querySelector('<css>'), and an agent that clicked by @ref has no
    // selector, and querySelector stops at a shadow root and at a frame. One
    // step per document or shadow root on the way to el: its id where that is
    // a plain word and the only one, else its place among its tag. No
    // character in it that a shell or a JS string reads (an id that needs
    // escaping is not used). An element with no .click() (SVG) gets the event.
    // The bridge's own nodes (the pill, the cursor: ids that start with
    // bridge-, in this document) are not counted: every shot takes the pill
    // out and puts it back at the end of the page, and the cursor goes away
    // by itself, so a place that counted them pointed at another element next.
    const step = (e, root) => {
      if (e.id && /^[A-Za-z][\\w-]*$/.test(e.id) && root.querySelectorAll('#' + e.id).length === 1) return ".querySelector('#" + e.id + "')";
      const tag = (/^[a-z][a-z0-9-]*$/.test(e.localName) ? e.localName : '*') + (root === document ? ':not([id^=bridge-], [id^=bridge-] *)' : '');
      return ".querySelectorAll('" + tag + "')[" + [...root.querySelectorAll(tag)].indexOf(e) + ']';
    };
    let way = typeof el.click === 'function' ? '.click()' : ".dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))";
    for (let e = el; e; ) {
      const root = e.getRootNode();
      way = step(e, root) + way;
      // nodeType 11: a document answers .host with any element named "host" (a form, an image).
      if (root.nodeType === 11 && root.host) { way = '.shadowRoot' + way; e = root.host; }
      else if (root !== document && root.defaultView?.frameElement) { way = '.contentDocument' + way; e = root.defaultView.frameElement; }
      else e = null;
    }
    throw new Error('click covered by <' + top.tagName.toLowerCase() + cls + '>' + (txt ? ' "' + txt + '"' : '') + ' — close the overlay or click that element first'
      + "; if it can't be closed (a sticky bar, a menu a hover left open), click from the page: eval <match> " + '"document' + way + '"; a reload (nav <match> <its url>) also clears a stuck menu, and loses unsaved input');
  }
`;

// Modal-opened detection (#51): a click whose real result is a blocking
// dialog (LinkedIn InMail's 'Share your contact info?') reads as success —
// the app even clears its composer, and a later reload loses the draft for
// good. If a modal OPENED because of the click, say so before the agent
// assumes the action completed. Shadow-piercing via deepAll (LinkedIn modals
// live in shadow roots). Requires DEEPQ in scope; shared by the synthetic
// click and the --trusted path.
const MODAL_FUNCS = `
  const bridgeVisModals = () => deepAll('dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]', document)
    .filter((m) => { const r = m.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
  const bridgeModalNote = (before) => {
    const mods = bridgeVisModals();
    if (mods.length <= before) return '';
    const txt = (mods[mods.length - 1].innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 60);
    return ' — a modal dialog opened as a result' + (txt ? ' ("' + txt + '")' : '') + ' — resolve it before assuming the action completed';
  };
`;
const MODAL_COUNT_SRC = `(() => { ${DEEPQ} ${MODAL_FUNCS} return bridgeVisModals().length; })()`;
const modalNoteSrc = (before) => `(async () => {
  ${DEEPQ}
  ${MODAL_FUNCS}
  // Give the dialog a beat to animate in (the synthetic path's effect wait
  // covers this there).
  await new Promise((r) => setTimeout(r, 400));
  return bridgeModalNote(${before});
})()`;

// What a synthetic click or key press changed (#23, #50), shared by both.
// Requires el; sets mutated. Two rules, by when the change comes:
// - While the event's own handlers run (the dispatch, then the microtasks
//   they queued: React 19, Vue and Svelte render there), nothing else on the
//   page can run, so a node or text change anywhere is theirs (P78: a handler
//   that wrote a counter elsewhere on the page, or into the page around its
//   frame, answered 'no observable page effect … retry with --trusted' for a
//   control that had worked). afterDispatch() ends that time.
// - After it the page's own life goes on (a clock, a poll), so only a change
//   around or inside el counts, or one at the top of a document (a portal).
// Attributes count only ON/INSIDE el, in both: ancestor class/style churn is
// ambient on SPA shells (Gmail's app container mutates constantly, masking
// the no-op), and a menu that closes on the press must not read as its dead
// item's effect. Ceiling: a click whose SOLE effect is a class toggle
// elsewhere (a theme switch on <html>) warns. Bridge UI traffic (cursor
// ripple teardown, pill ticker) is excluded.
// el in a same-origin frame or an open shadow root: an observer sees one
// tree and stops at a frame and at a shadow root (and only this document was
// watched). Each tree on the way from el up to this document is watched, and
// in the outer ones the frame element or the shadow host stands for el.
// Not seen: a change inside a frame or a shadow root that el is not in.
// The page's timers of 1 ms or more that it sets while an action runs (P98
// for paste, P110 for click and press). In a background tab, where the bridge
// works, Chrome runs such a timer once a second: an action waits for the
// page's clock only when the page set one. Counted on each window given (an
// editor whose box is in a same-origin frame may have its code in the page
// around it), setInterval too (RxJS delays and debounces with it). The count
// is a strict function that passes "this" on as it came: a plain
// setTimeout(f) in a frame's code has none, and a function of this window
// that filled it in set the frame's timer on this window, where the frame's
// clearTimeout no longer found it. back() gives each window its functions
// again: with two actions on one tab at once the second wraps the first
// one's count, so what goes back is the first function down the line that is
// nobody's count. own: each window's setTimeout from before, for the
// action's own waits. wait(el, ms): one on el's window (wins[0]), behind the
// page's own timers there. A handler that takes el's frame out of the page
// drops that frame's timers, ours too (the action then had no answer): one
// on this script's window, a second later, ends the wait then.
const PAGE_TIMERS_SRC = `
  const pageTimers = (wins) => {
    const t = { later: 0, own: wins.map((win) => win.setTimeout) };
    const undo = [...new Set(wins)].flatMap((win) => ['setTimeout', 'setInterval'].map((name) => {
      const real = win[name];
      const counting = function (fn, ms) { 'use strict'; if (ms >= 1) t.later++; return real.apply(this, arguments); };
      try { win[name] = counting; } catch {}
      return () => {
        counting.over = real;
        if (win[name] !== counting) return;
        let back = real;
        while (back?.over) back = back.over;
        win[name] = back;
      };
    }));
    t.back = () => { for (const b of undo) b(); };
    t.wait = (el, ms) => new Promise((r) => {
      const there = wins[0] !== window && el.ownerDocument?.defaultView === wins[0];
      if (there) t.own[0].call(wins[0], r, ms);
      t.own[t.own.length - 1].call(window, r, there ? ms + 1000 : ms);
    });
    return t;
  };
`;

const EFFECT_SRC = `
  let mutated = false, ownTime = true;
  const chain = [el];
  for (let n = el, r; (r = n.getRootNode()) && (n = r.nodeType === 11 ? r.host : r !== document ? r.defaultView?.frameElement : null); ) chain.push(n);
  const bridgeUi = (n) => !!(n.nodeType === 1 ? n : n.parentElement)?.closest?.('#bridge-banner, #bridge-cursor, #bridge-grid');
  const seen = (ms) => {
    for (const m of ms) {
      const moved = [...m.addedNodes, ...m.removedNodes];
      if (moved.some((n) => n.nodeType === 1 && /^(bridge-banner|bridge-cursor|bridge-grid)$/.test(n.id || ''))) continue;
      const t = m.target;
      if (m.type === 'attributes' && !el.contains(t)) continue;
      if (ownTime && !bridgeUi(t)) { mutated = true; break; }
      // A handler that re-rendered el's container took el out of the page before
      // this callback ran (t no longer contains it): the removal is the effect.
      if (el.contains(t) || t === t.ownerDocument.body || t === t.ownerDocument.documentElement
        || chain.some((n) => t.contains?.(n) || [...m.removedNodes].some((r) => r === n || r.contains?.(n)))) { mutated = true; break; }
    }
  };
  const mo = new MutationObserver(seen);
  for (const r of new Set(chain.map((n) => n.getRootNode()))) mo.observe(r.nodeType === 9 ? r.documentElement : r, { childList: true, subtree: true, attributes: true, characterData: true });
  const afterDispatch = async () => {
    for (let i = 0; i < 4; i++) await null;
    seen(mo.takeRecords());
    ownTime = false;
  };
`;

const clickSrc = (target, dbl, right, tick) => `(async () => {
  ${DEEPQ}
  ${FRAME_SRC}
  ${MODAL_FUNCS}
  // dblNote as a string: spliced in bare, the answer read sel (double) — a
  // call — and every synthetic double-click threw 'double is not defined'
  // AFTER it had clicked twice.
  const sel = ${JSON.stringify(target)}, dblNote = ${JSON.stringify(dbl ? ' (double)' : right ? ' (right)' : '')};
  const el = mustQuery(sel);
  ${FILE_INPUT_GUARD}
  const { at, cx, cy, x: covX, y: covY } = aim(el, sel);
  ${COVERAGE_SRC}
  ${CURSOR_SRC}
  // the cursor overlay lives in the TOP document — a frame child's center
  // must be translated or the ping shows in the wrong place
  showCursor(covX, covY, true);
  // One turn for the page's own observers to answer the cursor's nodes: what
  // they write for it is not the click's effect, and the watch starts below.
  await null;
  // Effect observation (#23): a synthetic click an app ignores is
  // indistinguishable from success AT DISPATCH (LinkedIn rows take --trusted
  // only) — but a real click almost always moves SOMETHING: the page's nodes
  // or text (EFFECT_SRC), focus, value/checked, the URL.
  // Watch briefly and say when nothing did, naming the --trusted remedy.
  // Focus left on an element that is no longer shown (the last click hid it)
  // is Chrome's to move back to <body>, at the next frame — which a
  // background tab may not get for minutes. Read it as <body> already, or
  // that late move counts as THIS action's effect and a dead control reads clean.
  // Through open shadow roots (P97): document.activeElement stops at the host,
  // so a focus that moved between two fields of one component read as no move.
  const focusNow = () => { let a = document.activeElement; while (a && shadowOf(a)?.activeElement) a = shadowOf(a).activeElement; return a && a !== document.body && a.checkVisibility && !a.checkVisibility({ checkVisibilityCSS: true }) ? document.body : a; };
  const f0 = focusNow(), u0 = location.href, c0 = el.checked, v0 = el.value, m0 = bridgeVisModals().length;
  const shown = () => !el.checkVisibility || el.checkVisibility({ checkVisibilityCSS: true });
  let shownAtClick = false, cancelled = false, anyMoved = false;
  let navigating = false;
  ${EFFECT_SRC}
  const watchTick = ${JSON.stringify(tick || '')};
  ${WATCH_END_SRC}
  // A right click the page cancels took it only if something in the page then
  // changed: its menu often unhides a node beside el (which mo skips), and a
  // page that blocks every right click cancels it and changes nothing (review).
  const pageMoved = (ms) => ms.some((m) => !bridgeUi(m.target) && !(m.type === 'childList' && [...m.addedNodes, ...m.removedNodes].every((n) => n.nodeType === 1 && /^bridge-/.test(n.id || ''))));
  const anyObs = new MutationObserver((ms) => { if (pageMoved(ms)) anyMoved = true; });
  if (${!!right}) anyObs.observe(el.ownerDocument.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
  // A navigating click tears this context down mid-wait — answer first.
  // pagehide fires only at COMMIT: a form POST or link whose server answers
  // slowly (an OAuth consent → localhost callback) stays provisional far past
  // 350ms, and the old page read as 'no observable page effect … retry with
  // --trusted' — a double submit. The Navigation API's navigate event fires
  // when the navigation STARTS — synchronously inside a link's click dispatch,
  // so both listeners are armed BEFORE dispatching.
  let settle;
  const navSeen = new Promise((r) => { settle = r; });
  const nav = window.navigation;
  const started = (e) => { if (!e.destination?.sameDocument && !e.downloadRequest) gone(); };
  const unarm = () => { removeEventListener('pagehide', gone); nav?.removeEventListener('navigate', started); settle(); };
  const gone = () => { navigating = true; unarm(); };
  addEventListener('pagehide', gone, { once: true });
  nav?.addEventListener('navigate', started);
  const o = { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, button: ${right ? '2, buttons: 2' : '0'} };
  const pair = (detail) => {
    el.dispatchEvent(new PointerEvent('pointerover', o));
    el.dispatchEvent(new PointerEvent('pointerdown', o));
    el.dispatchEvent(new MouseEvent('mousedown', o));
    el.focus?.();
    el.dispatchEvent(new PointerEvent('pointerup', o));
    el.dispatchEvent(new MouseEvent('mouseup', o));
    if (detail === 1) shownAtClick = shown();
    // A right click ends in contextmenu, not click (backlog 26).
    if (!el.dispatchEvent(new MouseEvent(${right ? "'contextmenu'" : "'click'"}, { ...o, detail })) && ${!!right}) cancelled = true; // detail 2 = the second half of a double-click
  };
  pair(1);
  ${dbl ? `pair(2);
  el.dispatchEvent(new MouseEvent('dblclick', { ...o, detail: 2 }));` : ''}
  await afterDispatch();
  endWatch(unarm);
  await navSeen;
  mo.disconnect();
  if (pageMoved(anyObs.takeRecords())) anyMoved = true;
  anyObs.disconnect();
  const tookMenu = cancelled && anyMoved;
  if (navigating) return 'clicked ' + sel + dblNote + ' — page navigating';
  // The dispatch's own el.focus() must not count as the page effect — a dead
  // button read as clean 'clicked' purely because focus moved onto it (#50,
  // Gmail's Search button). Focus still counts when it lands ELSEWHERE (an
  // app handler ran) or when el takes text: there focus IS the click's job.
  // On el is also inside el's own shadow tree: focus() on a component that
  // delegates focus lands on the button inside it.
  const ae = focusNow();
  const onEl = (a) => { for (; a; a = a.getRootNode?.().host) if (a === el) return true; return false; };
  const focusEffect = ae !== f0 && (!onEl(ae) || el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);
  // A handler that swaps views hides the one el sits in: the mutations are
  // attributes on an ancestor and a sibling, which the filter above skips,
  // and focus falls back to <body>, where it was. The target no longer being
  // shown is the effect. Read right before the click event, not before the
  // whole dispatch: a menu that closes on the press or on the focus move
  // (and whose item then ignores the synthetic click) must keep its warning.
  const hid = shownAtClick && !shown();
  const effect = tookMenu || mutated || hid || focusEffect || location.href !== u0 || el.checked !== c0 || el.value !== v0;
  // A frame from another website is one element here: the click event stays
  // on this page, and nothing inside that frame can be watched from it.
  const otherSite = (el.tagName === 'IFRAME' || el.tagName === 'FRAME') && !el.contentDocument;
  const noEffect = otherSite
    ? " — <" + el.tagName.toLowerCase() + "> holds a page from another website: a synthetic click stays on this page, and what changes inside the frame can't be seen from here — click inside it with --trusted"
    : ' — no observable page effect: the app may ignore synthetic clicks — retry with --trusted';
  return 'clicked ' + sel + dblNote + (effect ? '' : noEffect) + bridgeModalNote(m0);
})()`;

const NO_FORM = ' — ⚠ no <form> around this field: if the app autosaves, confirm a save fired (net) before nav/close';
const fillSrc = (target, value) => `(() => {
  ${DEEPQ}
  const sel = ${JSON.stringify(target)}, value = ${JSON.stringify(value)};
  const el = mustQuery(sel);
  ${FILE_INPUT_GUARD}
  ${CHECK_RADIO_GUARD}
  el.scrollIntoView({ block: 'center' });
  el.focus?.();
  if (el.isContentEditable) {
    el.innerText = value;
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
  } else if (el.tagName === 'SELECT') {
    // el.value = <no matching option> silently selects NOTHING and the old code
    // still returned 'filled'. Match by value or visible label first, and fail
    // loudly with the available choices instead of reporting fake success.
    const hit = [...el.options].find((o) => o.value === value || o.label === value || o.text === value);
    // The value the agent sent can be a secret (server.mjs keeps values out of
    // logs on purpose) — don't echo it back through the error into server.log
    // and the watch feed; the agent knows what it sent.
    if (!hit) throw new Error('no option matching (as sent) — options: ' + [...el.options].slice(0, 8).map((o) => '"' + (o.label || o.text) + '" (value ' + JSON.stringify(o.value) + ')').join(', ') + ' — match a label or value');
    el.value = hit.value;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  } else {
    // Native setter + events, so React's value tracker sees a real change.
    nativeSet(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  // #36: a fill can land in the DOM yet never enter the app's persistence
  // pipeline — Habr's autosave tracks its own input path, the draft looked
  // filled and died silently on reload. Flag the risky targets in the reply
  // so the agent knows to verify a save before leaving the page.
  const persistHint = el.isContentEditable
    ? ' — ⚠ rich-editor field: its autosave pipeline may not track a programmatic fill — confirm a save fired (net) before nav/close'
    : (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') && !el.closest('form')
      ? ${JSON.stringify(NO_FORM)}
      : '';
  return 'filled ' + sel + persistHint;
})()`;

// Empty a field (#34). Synthetic keys can't: select-all is a browser default
// they skip, and editor-owned models (Editor.js & co) decline synthetic
// Backspace and even execCommand('delete'). Order of attempts for
// contenteditable: real Selection + execCommand (the browser's editing
// pipeline — plain CE and cooperative editors take it); if the editor blocks
// it, DOM removal + an input event (mutation-observing editors — ProseMirror,
// Slate, Editor.js — reconcile their model from that).
const clearSrc = (target) => `(() => {
  ${DEEPQ}
  const sel = ${JSON.stringify(target)};
  const el = mustQuery(sel);
  el.scrollIntoView({ block: 'center' });
  el.focus?.();
  if (el.isContentEditable) {
    getSelection().selectAllChildren(el);
    let native = false;
    try { native = document.execCommand('delete') && !el.textContent; } catch (e) {}
    if (!native) el.replaceChildren();
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
    return 'cleared ' + sel + (native ? '' : ' — the editor blocked the native delete; used DOM removal + input event (mutation-observing editors reconcile — verify with snap before trusting the model)');
  }
  if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
    if (['checkbox', 'radio', 'file'].includes(el.type)) throw new Error('clear doesn\\'t apply to ' + el.type + ' inputs — click toggles, upload sets files');
    nativeSet(el, '');
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return 'cleared ' + sel;
  }
  throw new Error('clear needs an input, textarea, or contenteditable — got <' + el.tagName.toLowerCase() + '>');
})()`;

// select (backlog 27): an element's text, or the first place a text shows in
// it, becomes the page's selection, as a person's drag or double click makes
// it — then the page's own Bold, Copy or Link acts on it. A field gets its
// own selection range; an editor is focused first, so its toolbar acts on it.
const selectSrc = (target, text) => `(() => {
  ${DEEPQ}
  const sel = ${JSON.stringify(target)}, want = ${JSON.stringify(text ?? null)};
  const el = mustQuery(sel);
  if (el.tagName === 'SELECT') throw new Error(sel + ' is a <select>: choose an option with fill <match> ' + sel + ' <option text>');
  const quote = (t) => JSON.stringify(t.length > 60 ? t.slice(0, 60) + '…' : t);
  if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
    const v = el.value, i = want === null ? 0 : v.indexOf(want);
    if (i < 0) throw new Error(JSON.stringify(want) + ' is not in the value of ' + sel + ' (' + quote(v) + ')');
    const end = want === null ? v.length : i + want.length;
    // An email or number field takes no range (setSelectionRange throws a raw
    // DOM error there: Part 3 review), only select() of the whole value; a
    // checkbox, a date and the like hold no text to select.
    const ranged = el.selectionStart !== null;
    if (!ranged && !/^(email|number)$/.test(el.type)) throw new Error(sel + ' is an input of type ' + el.type + ': it holds no text to select');
    if (!ranged && (i > 0 || end < v.length)) throw new Error('part of ' + sel + ' cannot be selected: in a field of type ' + el.type + ' Chrome selects only the whole value — select <match> ' + sel + ' (no text) selects all of it');
    el.focus({ preventScroll: true });
    if (ranged) el.setSelectionRange(i, end);
    else el.select();
    return 'selected ' + quote(v.slice(i, end)) + ' in ' + sel;
  }
  let host = el;
  while (host.parentElement && host.parentElement.isContentEditable) host = host.parentElement;
  if (el.isContentEditable) host.focus({ preventScroll: true });
  const range = document.createRange();
  if (want === null) range.selectNodeContents(el);
  else {
    // The text as a person reads it may run across several nodes ("re<b>ady</b>").
    const nodes = [];
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let all = '';
    for (let n; (n = walk.nextNode()); ) { nodes.push([n, all.length]); all += n.data; }
    const i = all.indexOf(want);
    if (i < 0) throw new Error(JSON.stringify(want) + ' is not in the text of ' + sel + ' (it reads ' + quote(all.trim()) + ')');
    const at = (pos, isEnd) => {
      for (const [n, from] of nodes) if (pos < from + n.data.length || (isEnd && pos === from + n.data.length)) return [n, pos - from];
      const [n] = nodes[nodes.length - 1];
      return [n, n.data.length];
    };
    range.setStart(...at(i, false));
    range.setEnd(...at(i + want.length, true));
  }
  const s = getSelection();
  s.removeAllRanges();
  s.addRange(range);
  return 'selected ' + quote(s.toString()) + ' in ' + sel + (el.isContentEditable ? ' (the editor has focus: its toolbar acts on it)' : '');
})()`;

// Per-char typing: real keydown/input/keyup per character, so autocomplete and
// keystroke-driven UIs react (fill sets the value in one shot and they don't).
const typeSrc = (target, text) => `(async () => {
  ${DEEPQ}
  const sel = ${JSON.stringify(target)}, text = ${JSON.stringify(text)};
  // In-flight guard (#32): a type whose reply was lost to a timeout KEEPS
  // RUNNING page-side — a retried second loop interleaves keystrokes with it
  // and both garble the payload. Refuse the overlap loudly.
  if (window.__bridgeTyping) throw new Error('another type is still running on this page (its reply was likely lost to a timeout) — readback with eval, wait for it to finish, then type only the remainder');
  window.__bridgeTyping = true;
  try {
  let el = mustQuery(sel);
  ${FILE_INPUT_GUARD}
  el.scrollIntoView({ block: 'center' });
  el.focus?.();
  // An editor takes the text at its caret, anywhere in it: the readback counts the text, so a copy it held before (a quoted
  // mail's "Thanks") never passes for it (review). Spaces compared as one: an editor keeps a typed space as U+00A0.
  const norm = (s) => String(s).replace(/[\\s\\u00a0]+/g, ' ');
  const seen = (s) => norm(s).split(norm(text)).length - 1;
  const had = el.isContentEditable ? seen(el.innerText) : 0;
  for (const ch of text) {
    if (!el.isConnected) {
      // Frameworks swap the node under the caret mid-typing (Wikipedia Codex
      // on first keystroke; block editors rewrite the caret's block after
      // edits — #30). Follow the LIVE focus first, then the caret: on the
      // contenteditable path chars land at the selection wherever it sits
      // (execCommand inserts there), so a caret that survived the rewrite in
      // a fresh sibling node beats aborting and dropping the rest of the
      // payload.
      let a = document.activeElement;
      while (a && shadowOf(a)?.activeElement) a = shadowOf(a).activeElement; // the field may live in a component's shadow root (P97)
      if ((a && /^(INPUT|TEXTAREA)$/.test(a.tagName)) || a?.isContentEditable) el = a;
      else {
        const an = window.getSelection()?.anchorNode;
        const ce = an && (an.nodeType === 1 ? an : an.parentElement)?.closest?.('[contenteditable]');
        if (ce) el = ce;
        else throw new Error('element detached mid-typing and neither focus nor the caret is in a text field — re-snap and retry the remaining text');
      }
    }
    const o = { bubbles: true, cancelable: true, composed: true, key: ch, code: /[a-z]/i.test(ch) ? 'Key' + ch.toUpperCase() : 'Digit' + ch,
      keyCode: /[a-z]/i.test(ch) ? ch.toUpperCase().charCodeAt(0) : ch.charCodeAt(0) }; // legacy e.which readers (old jQuery)
    el.dispatchEvent(new KeyboardEvent('keydown', o));
    if (el.isContentEditable) {
      document.execCommand('insertText', false, ch); // deprecated, and still the one way to put text in at the caret as typing does: the page gets an input event (inputType insertText), no beforeinput (measured, Chrome 158)
    } else {
      nativeSet(el, el.value + ch);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ch }));
    }
    el.dispatchEvent(new KeyboardEvent('keyup', o));
    // The 25ms cadence is for autocomplete/keystroke UIs (short interactive
    // text). Cap the total sleep budget at ~15s — a flat 25ms × 1200 chars is
    // 30s of pure sleep before the page's own per-keystroke cost, which is
    // what blew the 70s cap on heavy composers. Long-form text is paste's job.
    // HIDDEN tabs need neither the pacing (nobody's watching) nor EITHER
    // naive yield: chained setTimeout clamps to ~1s/char under background
    // throttling (a 300-char type runs 5 minutes — the amplifier behind
    // #29/#32), and a pure-microtask loop starves every other injection for
    // the whole payload. A MessageChannel hop is an unthrottled macrotask.
    await (document.visibilityState === 'hidden'
      ? new Promise((r) => { const mc = new MessageChannel(); mc.port1.onmessage = r; mc.port2.postMessage(0); })
      : new Promise((r) => setTimeout(r, Math.min(25, 15000 / text.length))));
  }
  el.dispatchEvent(new Event('change', { bubbles: true }));
  const got = el.isContentEditable ? el.innerText : el.value;
  // An editor's text need not end with it: a selection the text replaced sits mid-text (review LOW).
  const warn = text && got !== undefined && !(el.isContentEditable ? seen(got) > had : String(got).endsWith(text)) ? ' — WARNING readback is ' + JSON.stringify(String(got).slice(0, 40)) + ' (framework rewrote the value; consider fill)' : '';
  return 'typed ' + text.length + ' chars into ' + sel + warn;
  } finally {
    window.__bridgeTyping = false;
  }
})()`;

// The end of click's and press's effect watch, 350 ms after the handlers'
// own time. It was a timer of the page's, which a background tab runs once a
// second: each click and key there took 0.7 to 1 s (P110, measured on 20
// clicks of a plain button). The worker, whose timers Chrome does not hold
// back, now sends an event of the action's own name (watchTick) to the
// page's document from 360 ms after it sent the action, every 100 ms, until
// the answer comes (watchTicks); the first that comes 340 ms or more after
// the watch began ends it. The page's own timer of 350 ms ends it too, as
// before (a tab in front, or no tick). A shared-memory wait (Atomics) also
// kept time there, and filed a report with the page (a deprecation, which
// its error tracker may collect) the first time it ran. A page that set a
// timer of 1 ms or more while the watch ran (a debounced search on a key, a
// list drawn a moment after the click) is then waited for on its own clock,
// behind its own timers, which run first in the same turn of that clock, as
// before; one set with a setTimeout the page kept from before is not seen.
// Started after the dispatches' watch is set up, put back in the end.
const WATCH_END_SRC = `
  ${PAGE_TIMERS_SRC}
  const watchTimers = pageTimers([el.ownerDocument?.defaultView || window, window]);
  const endWatch = async (done) => {
    const t0 = performance.now();
    let heard = null;
    try {
      await new Promise((r) => {
        heard = () => { if (performance.now() - t0 >= 340) r(); };
        if (watchTick) document.addEventListener(watchTick, heard);
        watchTimers.wait(el, 350).then(r);
      });
      if (watchTimers.later) await watchTimers.wait(el, 1);
    } finally {
      if (watchTick) document.removeEventListener(watchTick, heard);
      watchTimers.back();
      done();
    }
  };
`;

// The worker's half of WATCH_END_SRC: an event named tick on the tab's
// document from 360 ms after the action was sent, every 100 ms, until run
// settles. In the extension's own world: the page's code sees no script of
// ours run, only an event that no listener of its own has the name of.
function watchTicks(tabId, tick, run) {
  if (!tick) return run;
  let timer = setTimeout(function poke() {
    chrome.scripting.executeScript({ target: { tabId }, func: (name) => { document.dispatchEvent(new Event(name)); }, args: [tick] }).catch(() => {});
    timer = setTimeout(poke, 100);
  }, 360);
  return run.finally(() => clearTimeout(timer));
}

// Real-paste semantics: editors that own their content model (Quill,
// ProseMirror, Reddit/LinkedIn rich composers) revert fill writes but accept
// pastes — they install 'paste' handlers that read clipboardData and convert.
// The event is a real ClipboardEvent that carries a real DataTransfer (P94,
// measured on Chrome 158: the constructor keeps the clipboardData it is
// given), so a handler finds what a person's paste has: items, files, ''
// for a flavor that is not there. It used to be a plain Event with an object
// that had types and getData only: a composer that looks for pictures
// (clipboardData.files.length) after it put the text in threw there, never
// cancelled the event, and the fallback below put the text in a second time.
// No handler claiming it (no preventDefault, and the field did not gain the
// text while the event ran) → land the text the way a native paste would, at
// once, as Chrome's own default action does: caret insertion for fields,
// execCommand for contentEditable. Quill 1.3.7 counts on that order (measured
// 2026-12-03): its handler cancels nothing, moves the focus to a hidden
// contenteditable, and reads what the paste left there 1 ms later.
// The answer is checked against the field: a text that is in twice says so.
const pasteSrc = (target, value, html) => `(async () => {
  ${DEEPQ}
  const sel = ${JSON.stringify(target || '')}, text = ${JSON.stringify(value)};
  const asHtml = ${html ? 'true' : 'false'};
  let el = document.activeElement;
  if (sel) {
    el = mustQuery(sel);
    el.scrollIntoView({ block: 'center' });
  }
  // Same descent as trusted focus (#53): the caret can live in a same-origin
  // editor iframe while top-frame activeElement is the <iframe>, or in a
  // component's open shadow root while it is the host (P97: every paste at
  // the caret there said "no text field focused"). Before any focus():
  // focusing the frame element resets its document's activeElement to <body>.
  try { for (let inner; el && (inner = shadowOf(el)?.activeElement || (el.tagName === 'IFRAME' && el.contentDocument?.activeElement)); ) el = inner; } catch {}
  if (sel) el.focus?.();
  if (!el || !(el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable))
    throw new Error('no text field focused — pass an @ref|css target or click the field first');
  if (el.tagName === 'INPUT' && ['checkbox', 'radio', 'file'].includes(el.type))
    throw new Error('not a text field: <input type=' + el.type + '>');
  // --html (#31): real web copy-paste carries BOTH flavors and block editors
  // (Notion/vc.ru-style, Quill, ProseMirror) parse text/html into native
  // blocks — a whole article in one event instead of type-per-paragraph.
  // Plain fallback for handlers that read only text/plain: tag-stripped via
  // a scratch div (detached — scripts in the payload never run).
  const plain = asHtml ? (() => { const d = document.createElement('div'); d.innerHTML = text; return d.innerText; })() : text;
  // How many more times the field holds the text than before the paste: the
  // field's text is read before it, while its event runs and after it.
  // Without white space, because an editor makes paragraphs of line breaks
  // and keeps a caret mark of no width. textContent, not innerText: that one
  // is the text as drawn, and a box styled in capitals never matched.
  const W = el.ownerDocument.defaultView || window; // the field's own window: a handler in a frame asks instanceof ClipboardEvent
  const ce = el.isContentEditable;
  let host = el;
  while (ce && host.parentElement?.isContentEditable) host = host.parentElement;
  const squeeze = (s) => String(s || '').replace(/[\\s\\u200b-\\u200d]+/g, '');
  const needle = squeeze(plain);
  const count = (s) => {
    let n = 0;
    for (let i = needle ? s.indexOf(needle) : -1; i !== -1; i = s.indexOf(needle, i + needle.length)) n++;
    return n;
  };
  const read = () => squeeze(ce ? host.textContent : el.value);
  const before = read();
  // What the paste replaces is gone after it, so the selection is counted
  // out of "before": a text put in twice over a selected draft made the field
  // shorter, and read as one.
  const picked = ce ? W.getSelection?.() : null;
  const cut = squeeze(ce ? (picked?.rangeCount && host.contains(picked.anchorNode) ? picked.getRangeAt(0) : '') : el.value.slice(el.selectionStart ?? 0, el.selectionEnd ?? 0));
  const n0 = Math.max(0, count(before) - count(cut)), len0 = before.length - cut.length;
  // Copies gained: found that many more times, and longer by that many. Both,
  // so that one insert that completes the same letters on both of its sides,
  // or a page that rewrites a digit, is not counted as the text.
  const gained = (s) => (needle ? Math.min(count(s) - n0, Math.floor((s.length - len0) / needle.length)) : 0);
  const dt = new W.DataTransfer();
  if (asHtml) dt.setData('text/html', text);
  dt.setData('text/plain', plain);
  const ev = new W.ClipboardEvent('paste', { bubbles: true, cancelable: true, composed: true, clipboardData: dt });
  // An editor may put the text in a moment later, by a timer (Quill 1: 1 ms),
  // and the field is read again after it. In a background tab, where the
  // bridge works, Chrome runs a timer of 1 ms or more once a second: waiting
  // for one after every paste cost half a second at the median, up to a
  // whole one (P98, measured; 1 ms on 1.36.55). So the timers the page sets
  // while the paste runs are counted, and only a page that set one is waited
  // for. A timer of 0 runs at once in a background tab too (measured, Chrome
  // 158), and two turns of those are always waited: a handler that gets to
  // its timer of 0 through a promise or a MutationObserver sets it after the
  // first of them. A page that kept its own setTimeout from before, or adds
  // the text some other way later, is not seen.
  // Counted on the field's window and on this script's own (PAGE_TIMERS_SRC).
  ${PAGE_TIMERS_SRC}
  // The waits are on the field's window, behind the page's own timers there.
  const timers = pageTimers([W, window]);
  const turn = (ms) => timers.wait(el, ms);
  // A paste handler that took the field out of the page (a dialog that
  // closes as it uploads what was pasted, its frame with it): "pasted" said
  // nothing of the box being gone, and the bridge's own insert went to
  // whatever field had the focus then (a dialog that closes gives it back to
  // the field that opened it). A frame taken out has no window any more.
  let handled = false, left = false;
  try {
    // A handler that put the text in itself and cancelled nothing has still
    // taken the paste: a second insert would double it.
    const cancelled = !el.dispatchEvent(ev);
    left = el.isConnected === false || !el.ownerDocument.defaultView;
    const during = read();
    handled = cancelled || (during !== before && gained(during) >= 1);
    if (!handled && !left) {
      if (ce) {
        el.ownerDocument.execCommand(asHtml ? 'insertHTML' : 'insertText', false, text); // deprecated, and still the one way to put text in at the caret as typing does: the page gets an input event (inputType insertText; none named for insertHTML), no beforeinput (measured, Chrome 158)
      } else {
        const start = el.selectionStart ?? el.value.length, end = el.selectionEnd ?? start;
        nativeSet(el, el.value.slice(0, start) + plain + el.value.slice(end));
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste', data: plain }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }
    // What the handlers left for the next turn (a promise, a timer of 0, a timer of 0 set after a promise) runs before the second of these.
    if (ce && !handled) for (let i = 0; i < 2; i++) await turn(0);
  } finally {
    timers.back();
  }
  if (ce && !handled && timers.later) await turn(30);
  const copies = gained(read());
  // The step is what worked in the chat box this was found in. It names what
  // type --trusted does with a line break, and type's own limit: a doubled
  // text is often long, and the step must not end in a refusal or a send.
  const at = sel || '<@ref|css>';
  const twice = copies >= 2 ? " — ⚠ the field now holds this text " + copies + " times: the page's own paste handler put it in as well. Before you send or save it: clear <match> " + at + ", then type <match> " + at + " --trusted -- <text>, a line at a time (--trusted sends a line break as the Enter key, and a chat box sends on Enter) and 2000 characters at most each time" : '';
  const gone = " — ⚠ the field is no longer in the page: the page's own paste handler took it out while the paste ran, and the bridge put the text nowhere else. Before you paste again, snap to see where the text went";
  return 'pasted ' + text.length + ' chars' + (asHtml ? ' (html)' : '') + ' into ' + (sel || '<' + el.tagName.toLowerCase() + '>') + (handled ? ' (editor paste handler)' : '') + (left ? gone : twice);
})()`;

// snap --find: Nano-picked shortlist.
// The agent asks in natural language ("the cancel button"); Nano picks
// matching lines from a fresh tree. Comes back as a shortlist to VERIFY, not
// ground truth — prototype accuracy was ~2/3 on a 227-element page, with a
// confident wrong pick, so --find never acts and the matched lines are shown
// verbatim for the agent to confirm. Refs-only output keeps the call ~2s
// (a JSON-array-output variant measured 11s).
// ponytail: 48KB candidate cap — probed Nano's quota at ~60-80KB, so 48KB
// covers whole trees on typical pages with margin; chunk + pick-per-chunk
// is the upgrade path for true monsters.
// Picks cap at 8: uncapped, Nano listed 160-220 lines of a page in live logs — an 8KB "shortlist" that took 30s+.
const FIND_SRC = (scope, find) => `(async () => {
  ${NANO_GUARD}
  const tree = ${SNAP_SRC(scope, false, false)};
  const lines = tree.split('\\n').filter((l) => /@e\\d+/.test(l));
  let listing = '';
  let listed = 0;
  for (const l of lines) {
    if (listing.length + l.length > 48000) break;
    listing += l + '\\n';
    listed++;
  }
  const session = await LanguageModel.create();
  try {
    const out = await session.prompt(
      'The UI elements of a page, one per line:\\n' + listing +
      '\\nWhich lines match: ' + ${JSON.stringify(find)} +
      '? Reply with ONLY the refs (@eN) of at most 8 best matches, best first, comma-separated. If none match, reply none.'
    );
    const picked = [];
    for (const m of out.matchAll(/e(\\d+)/g)) {
      const ref = '@e' + m[1];
      const line = lines.find((l) => l.includes(ref + ' ') || l.trimEnd().endsWith(ref));
      if (line && !picked.includes(line)) picked.push(line);
    }
    let tail = listed < lines.length ? ' (tree capped at 48KB — scope the snap to reach the rest)' : '';
    if (picked.length > 8) tail += ' (' + (picked.length - 8) + ' weaker picks dropped — narrow the query or scope the snap)';
    // The 300-node snap cap drops the tail of big pages before Nano ever sees
    // them — without this note, 'no matches' reads as 'not on the page' when
    // the truth is 'not reached'. (The truncation line itself has no @eN ref,
    // so the lines filter above already removed it from the listing.)
    if (tree.includes('truncated at')) tail += ' (tree truncated at 300 nodes — the target may be past the cut; scope: snap <match> <css>)';
    if (!picked.length) return 'no matches in ' + listed + ' ref lines — nano said: ' + out.slice(0, 120) + tail;
    return picked.slice(0, 8).map((l) => l.trim()).join('\\n') +
      '\\n(' + listed + ' ref lines scanned · nano pre-filter — verify before acting)' + tail;
  } finally {
    session.destroy();
  }
})()`;

// measure/grid: small evals that used to live in the CLI as page-JS strings
// with a `label` back-channel for the pill — they're commands, so the source
// lives here with every other page script and ACT_VERBS carries the label.
// x and y are the window's, also for an element inside a same-origin frame
// (toTop): what shot --crop takes. They were the frame's own until P76.
const measureSrc = (sel) =>
  `JSON.stringify((()=>{${DEEPQ}${FRAME_SRC}const s=${JSON.stringify(sel)};return (s.startsWith('@') ? [mustQuery(s)] : deepAll(s, document)).map(e=>{const r=e.getBoundingClientRect();const [x,y]=toTop(e,r.x,r.y);const c=getComputedStyle(e);return{text:(e.textContent||'').trim().slice(0,30),x:Math.round(x),y:Math.round(y),w:Math.round(r.width),h:Math.round(r.height),display:c.display,alignItems:c.alignItems,justifyContent:c.justifyContent,textAlign:c.textAlign,gap:c.gap,padding:c.padding,margin:c.margin,border:c.border||(c.borderWidth+' '+c.borderStyle+' '+c.borderColor),radius:c.borderRadius,bg:c.backgroundColor,color:c.color,font:c.fontSize+'/'+c.fontWeight,family:c.fontFamily}});})())`;
const GRID_SRC = `(()=>{const g=document.getElementById('bridge-grid');if(g){g.remove();return 'grid off'}const d=document.createElement('div');d.id='bridge-grid';d.style.cssText='position:fixed;inset:0;z-index:2147483647;pointer-events:none;background-image:repeating-linear-gradient(0deg,rgba(255,0,0,.25) 0 1px,transparent 1px 8px),repeating-linear-gradient(90deg,rgba(255,0,0,.25) 0 1px,transparent 1px 8px)';document.body.appendChild(d);return 'grid on'})()`;

// perf: running animations grouped by what they animate. Anything but
// transform/opacity/filter re-runs style+layout+paint on the main thread every
// frame — the usual answer to "idle page, busy CPU". The bridge's own UI
// (#bridge-*) is left out so the pill's fade doesn't show up as a finding.
const PERF_PAGE_SRC = `JSON.stringify((() => {
  const COMPOSITED = new Set(['transform', 'opacity', 'filter', 'translate', 'scale', 'rotate']);
  const SKIP = new Set(['offset', 'computedOffset', 'easing', 'composite']);
  const kebab = (p) => p.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
  const groups = {};
  for (const a of document.getAnimations()) {
    if (a.playState !== 'running') continue;
    const t = a.effect && a.effect.target;
    if (t && t.closest && t.closest('[id^="bridge-"]')) continue;
    const props = [...new Set(a.effect.getKeyframes().flatMap((k) => Object.keys(k)).filter((p) => !SKIP.has(p)).map(kebab))];
    const key = props.join(',') || '(none)';
    const g = (groups[key] ||= { n: 0, onScreen: 0, composited: props.every((p) => COMPOSITED.has(p)) });
    g.n++;
    const r = t && t.getBoundingClientRect();
    if (r && r.width && r.height && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth) g.onScreen++;
  }
  return { visibility: document.visibilityState, groups };
})())`;

// Measured 2026-12-02 under xvfb (Chromium 156, and CI's Chrome 158): a
// background tab with a running animation drew 1 to 4 frames a second under
// focus emulation, and 60 with nothing changing on the page. Not measured: a
// Linux desktop with a real display.
const PERF_LINUX_BG = "On Linux, Chrome draws a background tab only a few times a second, also under emulate <match> focus (measured under xvfb: 1 to 4 frames a second with an animation running), so a page that animates reads low here. Run activate <match>, then this command again (it takes the person's tab, and brings Chrome's window forward if the tab still reads hidden after that).";

const fmtBytes = (b) => (b >= 1e9 ? (b / 1e9).toFixed(1) + ' GB' : Math.round(b / 1e6) + ' MB');

// CDP Performance counters diffed over a window + the animation audit above.
// ProcessTime/ThreadTime are CPU seconds (whole renderer process / main
// thread); the *Duration counters are main-thread seconds per category, so
// "other" is mostly paint, GC and compile. The GPU process is out of CDP's
// reach — a compositor-heavy page reads low here.
async function capturePerf(tabId, duration) {
  const ms = Math.min(duration || 5000, 30000);
  const metrics = async () =>
    Object.fromEntries((await chrome.debugger.sendCommand({ tabId }, 'Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
  const [a, b] = await withDbg(tabId, async () => {
    await chrome.debugger.sendCommand({ tabId }, 'Performance.enable');
    try {
      const first = await metrics();
      await new Promise((r) => setTimeout(r, ms));
      return [first, await metrics()];
    } finally {
      await chrome.debugger.sendCommand({ tabId }, 'Performance.disable').catch(() => {});
    }
  });
  const page = JSON.parse(await runEval(tabId, PERF_PAGE_SRC));
  const secs = b.Timestamp - a.Timestamp;
  const d = (k) => (k in a && k in b ? b[k] - a[k] : null);
  const pct = (k) => (d(k) == null ? '?' : Math.round((100 * d(k)) / secs) + '%');
  const rate = (k) => (d(k) == null ? '?' : Math.round(d(k) / secs) + '/s');
  const other = d('TaskDuration') - d('ScriptDuration') - d('RecalcStyleDuration') - d('LayoutDuration');
  const anims = Object.entries(page.groups).sort((x, y) => y[1].n - x[1].n);
  const total = anims.reduce((s, [, g]) => s + g.n, 0);
  const lines = [];
  // Linux draws a background tab only a few times a second, focus emulation
  // or not, while the page reads "visible" under it: perf says so itself and
  // names activate (P74; macOS drew 120 frames a second there, see setEmulation).
  const [os, front] = await Promise.all([
    chrome.runtime.getPlatformInfo().then((i) => i.os, () => ''),
    chrome.tabs.get(tabId).then((t) => t.active, () => true),
  ]);
  const linuxBg = os === 'linux' && !front;
  if (page.visibility !== 'visible')
    lines.push("⚠ tab is hidden — Chrome throttles hidden tabs, so these numbers don't describe the visible page. " + (linuxBg ? PERF_LINUX_BG : QUIET_FRONT));
  else if (linuxBg) lines.push('⚠ tab is in the background — ' + PERF_LINUX_BG);
  lines.push(
    `perf ${secs.toFixed(1)}s · ${page.visibility}`,
    `cpu     renderer ${pct('ProcessTime')} · main thread ${pct('ThreadTime')}  (% of one core)`,
    `main    busy ${pct('TaskDuration')} — script ${pct('ScriptDuration')} · style ${pct('RecalcStyleDuration')} · layout ${pct('LayoutDuration')} · other ${Math.round((100 * other) / secs)}%`,
    `rate    style recalcs ${rate('RecalcStyleCount')} · layouts ${rate('LayoutCount')}`,
    `mem     heap ${fmtBytes(b.JSHeapUsedSize)} · nodes ${b.Nodes}`,
    `anims   ${total} running${total ? ' — ' : ''}${anims
      .map(([k, g]) => `${k} ×${g.n} (${g.onScreen} on screen)${g.composited ? '' : ' ⚠ not composited'}`)
      .join(' · ')}`
  );
  return lines.join('\n');
}

// --- page-error tap ----------------------------------------------------------
// Every driven tab carries a light MAIN-world tap (console.error + uncaught
// errors/rejections) so each command's reply names the errors that are NEW
// since the previous command — the eval → console --clear → eval loop was 20%
// of all real traffic. Injected as a func (not eval'd source): strict-CSP pages
// must not drag every command onto the CDP fallback. drain=false only installs.
function pageErrorTap(drain) {
  let s = window.__bridgeErrs;
  if (!s || typeof s !== 'object') {
    // all: every console line in order (errors, warnings, logs), for console's
    // first call — it printed only the errors from before it, and an agent
    // told the person "there were no warnings" (backlog 1, 2026-12-04).
    s = window.__bridgeErrs = { n: 0, seen: 0, ring: [], all: [] };
    // An argument as JSON-like text that stops after about 300 characters and
    // reads own data properties only: no getter or toJSON of the page runs.
    // JSON.stringify of every logged object, on every driven page, cost a
    // whole walk of big state objects and ran the page's own code (review L4).
    // ponytail: Object.keys still lists all of an object's own keys (a Proxy's
    // ownKeys trap runs); an array is read by index, as far as the text goes.
    const fmt = (a) => {
      if (typeof a === 'string') return a;
      let out = '';
      const seen = [];
      const walk = (v) => {
        if (typeof v === 'string') return void (out += JSON.stringify(v.slice(0, 300)));
        if (v === null || (typeof v !== 'object' && typeof v !== 'function')) return void (out += String(v));
        if (typeof v === 'function') return void (out += 'function');
        if (seen.includes(v)) return void (out += '[Circular]');
        if (v instanceof Date) return void (out += Number.isNaN(Date.prototype.getTime.call(v)) ? 'Invalid Date' : JSON.stringify(Date.prototype.toISOString.call(v)));
        if (typeof Node === 'function' && v instanceof Node) return void (out += '<' + String(v.nodeName).toLowerCase() + '>');
        seen.push(v);
        // A typed array by index too: Object.keys listed every one of its millions of items.
        const arr = Array.isArray(v) || ArrayBuffer.isView(v);
        const keys = arr ? null : Object.keys(v);
        const n = !arr ? keys.length : Array.isArray(v) ? Object.getOwnPropertyDescriptor(v, 'length').value : v.length;
        out += arr ? '[' : '{';
        for (let i = 0; i < n && out.length < 300; i++) {
          const k = arr ? String(i) : keys[i];
          const d = Object.getOwnPropertyDescriptor(v, k);
          out += (i ? ',' : '') + (arr ? '' : JSON.stringify(k) + ':');
          if (!d) out += 'null';
          else if ('value' in d) walk(d.value);
          else out += '(getter)';
        }
        out += out.length < 300 ? (arr ? ']' : '}') : '…';
        seen.pop();
      };
      try {
        // In the try: a Proxy's getPrototypeOf, an Error's own toString, run page code (review).
        if (a instanceof Error) return String(a);
        walk(a);
      } catch {
        return '(' + typeof a + ')';
      }
      return out;
    };
    s.fmt = fmt; // console's own hook (consoleSrc) writes its lines with it too
    const line = (kind, args) => (kind + ' ' + args.map(fmt).join(' ')).replace(/\s+/g, ' ').slice(0, 300);
    const keep = (l) => {
      s.all.push(l);
      if (s.all.length > 100) s.all.shift();
    };
    const push = (kind, args) => {
      const l = line(kind, args);
      s.n++;
      s.ring.push(l);
      if (s.ring.length > 20) s.ring.shift();
      keep(l);
    };
    // Never in the page's way: whatever the record does (a page that replaced
    // __bridgeErrs.all), the page's own line still prints (review).
    for (const k of ['warn', 'info', 'log']) {
      const was = console[k];
      console[k] = function (...a) {
        try { keep(line(k, a)); } catch {}
        return was.apply(this, a);
      };
    }
    const orig = console.error;
    console.error = function (...a) {
      try { push('error', a); } catch {}
      return orig.apply(this, a);
    };
    addEventListener('error', (e) => { try { if (e.message) push('pageerror', [e.message]); } catch {} });
    addEventListener('unhandledrejection', (e) => { try { push('unhandledrejection', [e.reason]); } catch {} });
    return null;
  }
  if (!drain) return null;
  const fresh = Number(s.n) - Number(s.seen);
  s.seen = s.n;
  if (!(fresh > 0)) return null;
  return { count: fresh, lines: Array.from(s.ring || []).slice(-Math.min(fresh, 5)).map((l) => String(l).slice(0, 300)) };
}

// Commands that read the log themselves, give the tab up, or only narrate.
const NO_ERROR_TAP = new Set(['console', 'close', 'release', 'mark', 'note']);
async function pageErrorsFor(msg) {
  const tabId = msg._tabId;
  if (tabId == null || NO_ERROR_TAP.has(msg.type) || !drivenTabs.has(tabId)) return null;
  // Bounded: a dialog the command opened (or a mid-navigation document) pends
  // executeScript indefinitely — the reply must not wait on it.
  const read = chrome.scripting
    .executeScript({ target: { tabId }, world: 'MAIN', func: pageErrorTap, args: [true] })
    .then((r) => r?.[0]?.result || null, () => null);
  return Promise.race([read, new Promise((r) => setTimeout(() => r(null), 300))]);
}

// Console hook must run in the MAIN world — isolated worlds get their own console.
// Its first install seeds the buffer with what the error tap already caught,
// so the '⚠ N new page errors … console <match>' pointer never lands on an
// empty log; reading the console counts as seeing those errors.
const consoleSrc = (clear) => `(() => {
  let first = false;
  if (!window.__bridgeLog) {
    first = true;
    const buf = (window.__bridgeLog = []);
    const e = window.__bridgeErrs;
    if (e && Array.isArray(e.all || e.ring)) for (const l of e.all || e.ring) buf.push(String(l));
    // The error tap's bounded writer (pageErrorTap): no getter or toJSON of the page runs.
    const fmt = (a) => { const t = window.__bridgeErrs; return t && typeof t.fmt === 'function' ? t.fmt(a) : typeof a === 'string' ? a : '(' + typeof a + ')'; };
    const push = (kind, args) => { buf.push(kind + ' ' + Array.from(args).map(fmt).join(' ').slice(0, 300)); if (buf.length > 300) buf.shift(); };
    for (const k of ['error', 'warn', 'info', 'log']) {
      const orig = console[k];
      console[k] = function (...a) { push(k, a); return orig.apply(this, a); };
    }
    window.addEventListener('error', (e) => push('pageerror', [e.message]));
    window.addEventListener('unhandledrejection', (e) => push('unhandledrejection', [String(e.reason)]));
  }
  if (window.__bridgeErrs && typeof window.__bridgeErrs === 'object') window.__bridgeErrs.seen = window.__bridgeErrs.n;
  const out = window.__bridgeLog.join('\\n');
  if (${clear ? 'true' : 'false'}) window.__bridgeLog.length = 0;
  if (!out) return '(empty — hook installed; captures console + page errors from now on, re-run after navigation)';
  // What came before the bridge's first command on this page is not in it: say so once.
  return first ? out + '\\n(errors, warnings and logs are kept from the bridge\\'s first command on this page on: what the page wrote before that is not here)' : out;
})()`;

// Bot-wall / login-wall detection (#8, folded into the verdict pipeline): a
// short scan of iframe srcs, URL, title and page text. Captcha walls →
// needs_human (the human solves them — wait --human); rate-limit patterns →
// blocked (retrying blindly or waiting for a human won't help); login walls →
// needs_human. Signatures are deliberately cheap substring matches — naming
// the wall is worth far more than classifying it perfectly.
const WALL_SRC = `(() => {
  const hay = (
    [...document.querySelectorAll('iframe')].map((f) => f.src || '').join(' ') + ' ' + location.href + ' ' + (document.title || '') + ' ' +
    (document.body?.innerText || '').slice(0, 3000)
  ).toLowerCase();
  const out = {};
  const walls = [
    [/recaptcha/, 'reCAPTCHA'],
    [/challenges\\.cloudflare\\.com|turnstile/, 'Cloudflare Turnstile'],
    [/datadome/, 'DataDome'],
    [/perimeterx|humansecurity|px-captcha/, 'PerimeterX'],
    [/arkose|funcaptcha/, 'Arkose'],
  ];
  const hit = walls.filter(([re]) => re.test(hay)).map(([, n]) => n);
  if (hit.length) out.captcha = hit.join(', ');
  if (/unusual traffic|too many requests|rate.?limit|access denied|request blocked/.test(hay)) out.block = 'rate limit / bot wall';
  if (/(\\/|^)log[-_]?in|\\/sign[-_]?in|accounts\\.google\\.com/.test(location.href.toLowerCase())) out.login = true;
  return out;
})()`;

// --- pixel diff: decode PNGs in the service worker (OffscreenCanvas) ---------
// The a11y tree can't see canvas or plain-text changes (bklapholz's
// salesforce pilot watched the screen at 1 FPS for exactly this reason).
// Zero-dep: createImageBitmap + OffscreenCanvas run in the SW — no page round
// trip, no permission. shotBaselines holds the last --diff capture per tab
// (memory-only: an SW restart re-baselines, like the rest of the SW state).
const shotBaselines = new Map(); // tabId -> { b64, clip } of the last --diff shot
const navSeq = new Map(); // tabId -> navigation counter — an in-flight shot --diff detects a mid-capture/diff navigation at COMMIT time (onUpdated deletes the baseline, but the diff may be past its identity check by then)

async function pngBitmap(b64) {
  const raw = atob(b64);
  const buf = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) buf[i] = raw.charCodeAt(i);
  return await createImageBitmap(new Blob([buf], { type: 'image/png' }));
}

// Compare two captures (channel-sum tolerance 24 ≈ antialiasing jitter).
// Returns stats in CAPTURE pixel coordinates plus the second bitmap, for
// cropping the changed region without a re-capture. Bitmap ownership: the
// caller owns bmpB on success (close it when done); the error path closes
// bmpB here, and pixelDiff's wrapper always closes bmpA.
async function diffBmp(bmpA, bmpB) {
  if (bmpA.width !== bmpB.width || bmpA.height !== bmpB.height) {
    bmpB.close();
    return { error: 'viewport size changed between shots — no pixel diff; the new shot is now the baseline' };
  }
  const read = (bmp) => {
    const oc = new OffscreenCanvas(bmp.width, bmp.height);
    const ctx = oc.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bmp, 0, 0);
    return ctx.getImageData(0, 0, bmp.width, bmp.height).data;
  };
  const A = read(bmpA);
  const B = read(bmpB);
  let changed = 0;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -1;
  let maxY = -1;
  for (let i = 0, px = 0; i < A.length; i += 4, px++) {
    if (Math.abs(A[i] - B[i]) + Math.abs(A[i + 1] - B[i + 1]) + Math.abs(A[i + 2] - B[i + 2]) <= 24) continue;
    changed++;
    const x = px % bmpB.width;
    const y = (px / bmpB.width) | 0;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  if (!changed) return { changed: 0, pct: '0.0', bmp: bmpB };
  return { changed, pct: ((changed / (A.length / 4)) * 100).toFixed(1), minX, minY, maxX, maxY, bmp: bmpB };
}

// b64 convenience wrapper — the waitPixel poll loop decodes its baseline ONCE
// and calls diffBmp directly instead of re-decoding a multi-MB png per poll.
async function pixelDiff(b64A, b64B) {
  const bmpA = await pngBitmap(b64A);
  try {
    return await diffBmp(bmpA, await pngBitmap(b64B));
  } finally {
    bmpA.close(); // fully copied into ImageData by diffBmp — release the handle
  }
}

async function cropDataUrl(bmp, x, y, w, h) {
  const oc = new OffscreenCanvas(w, h);
  oc.getContext('2d').drawImage(bmp, x, y, w, h, 0, 0, w, h);
  const blob = await oc.convertToBlob({ type: 'image/png' });
  const buf = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
  return 'data:image/png;base64,' + btoa(bin);
}

// The changed region with padding, clamped to the capture — a 1px crop is
// useless to look at.
const PAD = 12;
const changedBox = (cmp, bmp) => ({
  x: Math.max(0, cmp.minX - PAD),
  y: Math.max(0, cmp.minY - PAD),
  w: Math.min(bmp.width, cmp.maxX + PAD) - Math.max(0, cmp.minX - PAD),
  h: Math.min(bmp.height, cmp.maxY + PAD) - Math.max(0, cmp.minY - PAD),
});

// Changed-box capture px → viewport-relative CSS coords. measure and --crop
// both speak viewport-relative, and box.x is an offset into cap's bitmap
// whose page origin is cap.clip.x. Viewport captures always frame the CURRENT
// viewport origin (clip.x === round(v.pageX), so the subtraction is ~0); the
// formula stays for capture modes with a real origin offset.
const cssBox = (cap, box) => {
  const k = cap.s * cap.dpr; // capture px → CSS px
  return {
    x: Math.round(cap.clip.x - cap.v.pageX + box.x / k),
    y: Math.round(cap.clip.y - cap.v.pageY + box.y / k),
  };
};

// Remove the pill+viewport-frame banner for the duration of captures. It is
// page DOM at inset:0 (z-index max) and poisons captures three ways, all found
// live: the pill's elapsed-seconds label changes pixels every second (a
// wait --pixel-change on a marked static tab self-triggered from its own
// pill); the ACTIVE gradient border renders as a phantom full-width band in
// captureBeyondViewport frames whose clip starts below the viewport top
// (crop/full/diff — a 1280×24 strip on a static page); and visibility:hidden
// does NOT keep it out of those frames (the wait fired with the banner
// 'hidden' — some cached/compositor path still paints it). Only DOM removal
// is invisible to every render path. Cost: the pill is absent while a shot
// runs (sub-second) and for the length of a pixel-change wait — the tab
// group's ⏳ still shows driven-ness; a pill that fabricates the
// very change being watched is worse.
// Tabs whose banner is currently removed for a capture window. The
// tabs.onUpdated re-banner hook fires status 'complete' ~0.5-1s after the
// debugger attaches (not just on loads — caught live via a page-side
// MutationObserver mid-wait --pixel-change) and would re-inject the banner
// straight into the diff frame, re-poisoning the very capture the removal
// was for. The hook checks this set.
const bannerSuppressed = new Set();
const removeBannerForCapture = async (tabId) => {
  bannerSuppressed.add(tabId); // BEFORE the removal — the onUpdated race is async
  try {
    const r = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const b = document.getElementById('bridge-banner');
        if (!b) return false;
        b.remove();
        return true;
      },
    });
    return !!r?.[0]?.result;
  } catch {
    return false; // chrome:// page etc. — no banner to worry about
  }
};
const restoreBanner = async (tabId, existed, respectHide) => {
  // Re-inject only if the banner existed before the capture window AND the
  // tab is still driven: the ✕ promise ("hidden until the next navigation")
  // must survive a shot, a chrome:// tab never had one, and a release that
  // landed mid-capture (release takes no CDP lock; parallel agent calls are
  // a supported pattern) must stick — restoring onto a released tab
  // resurrects the pill with no cleanup path left (found by the flow review).
  // The suppression flag ALWAYS clears — a stuck flag would silence the
  // onUpdated re-banner forever after.
  // respectHide: wait --pixel-change re-restores BETWEEN polls, while the
  // human can actually see (and ✕) the pill — honor a mid-watch hide.
  if (existed && drivenTabs.has(tabId)) {
    // A sibling command is still running (parallel calls are supported):
    // repaint its in-flight label, not a lying 'AI idle'.
    const busy = (inflight.get(tabId) || 0) > 0;
    await chrome.scripting.executeScript({ target: { tabId }, func: injectBanner, args: [!!respectHide] }).catch(() => {});
    pillWrite(tabId, [busy ? pillBusy.get(tabId) || idleLabel(tabId) : idleLabel(tabId), tabActivity.get(tabId) || [], null, busy]);
  }
  bannerSuppressed.delete(tabId);
};

// Shared capture budget helpers — captureViewport and shot's --full/--crop
// paths must agree on dpr and the --max scale budget, one derivation each.
const dprOf = (m) => (m.visualViewport?.clientWidth && m.cssVisualViewport?.clientWidth ? m.visualViewport.clientWidth / m.cssVisualViewport.clientWidth : 1);
const maxOf = (msg) => {
  const n = Number(msg.max);
  return msg.max == null || Number.isNaN(n) ? 1280 : n === 0 ? Infinity : Math.abs(n);
};

// Whole-viewport capture shared by shot's viewport path and the pixel-diff
// machinery. Caller owns the debugger session (withCdp + attachDbg).
// A capture fired right after a navigation/redirect can read a
// half-composited surface (#25: a 2x2-tiled duplicate of the page). Two rAFs
// hand the compositor a full frame before we read it; the 300ms race covers
// background/occluded tabs where rAF never fires (CDP captures those fine).
// The eval can fail on non-HTML tabs (chrome://) — capture anyway.
const settleFrames = (tabId) =>
  runEval(tabId, 'new Promise((r) => { const t = setTimeout(r, 300); requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(t); r(); })); })').catch(() => {});

// Downscale a capture in the SW. Page.captureScreenshot only scales via a
// captureBeyondViewport clip, and beyond-viewport emulation fires a spurious
// window resize ON THE PAGE — even at an unchanged, viewport-sized clip
// (found live: a default shot on a hidden tab resized 1456x844→1456x844;
// --max 0's plain capture did not). A resize-listening SPA remounts and loses
// its state (#52). Plain capture + canvas scale perturbs nothing, and
// waitPixel already proved the plain path byte-stable (5 captures, 1s apart,
// identical md5).
async function scaleCapture(b64, s, format, quality) {
  const bmp = await pngBitmap(b64);
  try {
    const oc = new OffscreenCanvas(Math.max(1, Math.round(bmp.width * s)), Math.max(1, Math.round(bmp.height * s)));
    oc.getContext('2d').drawImage(bmp, 0, 0, oc.width, oc.height);
    return await canvasB64(oc, format, quality);
  } finally {
    bmp.close();
  }
}
async function canvasB64(oc, format, quality) {
  const blob = await oc.convertToBlob({ type: format === 'jpeg' ? 'image/jpeg' : 'image/png', ...(quality != null ? { quality: quality / 100 } : {}) });
  const buf = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
  return btoa(bin);
}

// --- shot --box: numbered red boxes on the saved picture (P56) -----------------
// The boxes are drawn on the capture, in the worker: the page is measured and
// never changed, so there is no overlay to leave behind, no page style or
// stacking order to fight, and a strict CSP has nothing to refuse. The look is
// the one people's own box scripts settled on: a red outline with 6 px of air
// around the element (an icon under 16 px still gets a 16 px box), a number
// in a red disc on the box's top-left corner, and under the picture, on
// white, the title. A box's label is a red tag beside the box, with no number
// (P121: a reader matched numbers to lines); --legend puts it back as one
// numbered line under the picture.
// A shot error that is the caller's to fix: cmdShot's catch must not read it
// as "the CDP capture failed" and fall back to a picture without boxes.
const shotErr = (text) => Object.assign(new Error(text), { noFallback: true });
// --box x,y,w,h: numbers and commas only, which no selector is.
const BOX_RECT = /^[-\d.,\s]+$/;
// Where each box's element is, in CSS px of the top window's viewport, and
// that viewport's size: the first match of a selector that shows (how many
// matched, and whether a hidden one came before it), the node behind an @ref.
// Shows = has a size and is not display:none or visibility:hidden. An element
// that is covered, clipped by a scrolling parent or fully transparent still
// counts: the box is then drawn around where it is.
// Two more targets (P111), for what has no selector and no ref. text=words:
// the smallest elements whose text holds the words as a person reads them
// (capitals and the run of white space do not count, and the words may run
// through inline tags: "Saved <b>today</b>") — snap lists no static text, so
// the owner's notes marked such an element by hand first. x,y,w,h: a
// rectangle the caller worked out, in CSS px of the viewport like the rest.
// ponytail: a text match boxes its element, not the words' own run; a Range
// over the text nodes is the tighter box if one is asked for.
const boxRectsSrc = (targets) => `JSON.stringify((() => {
  ${DEEPQ}
  ${FRAME_SRC}
  const targets = ${JSON.stringify(targets)};
  const shows = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && (!el.checkVisibility || el.checkVisibility({ checkVisibilityCSS: true })); };
  const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
  // The words as the page shows them: innerText, which leaves out a script's
  // source and what is hidden inside, and puts a space where a line breaks.
  // SVG has none: its text nodes then, without a <title> or <desc> (a
  // tooltip, never drawn).
  const textOf = (el) => el.innerText ?? [...el.childNodes].map((n) => (n.nodeType === 3 ? n.data : n.nodeType === 1 && !/^(title|desc)$/i.test(n.tagName) ? textOf(n) : '')).join('');
  // textContent with no white space at all is asked first: it is cheap, and
  // innerText costs a look at the layout. It misses words with something
  // hidden between them ("Saved <span hidden>not</span> today"), so a search
  // that finds nothing runs once more without it.
  // A frame's own body is looked at too: deepAll starts below it, and words
  // that run over its top-level children are held by nothing else.
  // ponytail: words that run over a shadow root's top-level children are not
  // found (the root is no element to box); box the host by its selector.
  const byText = (words) => {
    const low = words.toLowerCase(), tight = low.replace(/ /g, '');
    const all = deepAll('*', document);
    for (const f of deepAll('iframe,frame', document)) { try { if (f.contentDocument?.body) all.push(f.contentDocument.body); } catch {} }
    const find = (quick) => {
      const seen = new Map();
      const has = (el) => {
        if (!seen.has(el)) seen.set(el, !/^(HEAD|TITLE|DESC|SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/i.test(el.tagName) && (!quick || String(el.textContent).replace(/\\s+/g, '').toLowerCase().includes(tight)) && norm(textOf(el)).toLowerCase().includes(low));
        return seen.get(el);
      };
      return all.filter((el) => !(el.getRootNode().host || el).closest('#bridge-banner') && has(el) && ![...el.children].some(has));
    };
    const found = find(true);
    return found.length ? found : find(false);
  };
  // The words as scroll --until can find them, or nothing: it looks for them
  // in the top page's text as shown and then in one text node, capitals as
  // they are. Words that run through tags, a line break or cells, that CSS
  // puts in capitals, or that are in a frame or a component get no scroll
  // step named (review of P111: the step answered "brought it into view" and
  // had not moved).
  const saidIn = (el, words) => {
    if (el.getRootNode() !== document) return;
    const shown = textOf(el), walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      const lower = n.data.toLowerCase(), at = lower.indexOf(words.toLowerCase());
      // a letter whose lower case is longer (İ) moves the index: no step then
      const said = at >= 0 && lower.length === n.data.length ? n.data.substr(at, words.length) : '';
      if (said && shown.includes(said)) return said;
    }
  };
  return { w: innerWidth, h: innerHeight, rects: targets.map((sel) => {
    const box = /^[-\\d.,\\s]+$/.test(sel) ? sel.split(',').map(Number) : null;
    if (box) return { x: box[0], y: box[1], w: box[2], h: box[3], shows: true, n: 1, past: 0, name: 'a rectangle ' + box[2] + '×' + box[3] };
    const words = sel.startsWith('text=') ? norm(sel.slice(5)) : null;
    const all = words != null ? byText(words) : sel.startsWith('@') ? [mustQuery(sel)] : deepAll(sel, document);
    if (!all.length) throw new Error(words != null ? 'no text ' + JSON.stringify(words) + ' on the page — give part of the text as the page shows it (snap <match> --text reads it; capitals do not count)' : queryErr(sel));
    const el = all.find(shows) || all[0];
    const r = el.getBoundingClientRect();
    const [x, y] = toTop(el, r.left, r.top);
    const role = roleOf(el);
    const name = nameOf(el, role);
    const said = words != null ? saidIn(el, words) : undefined;
    return { x, y, w: r.width, h: r.height, shows: shows(el), n: all.length, past: all.indexOf(el), said, name: (role || '<' + el.tagName.toLowerCase() + '>') + (name ? ' ' + JSON.stringify(name) : '') };
  }) };
})())`;
// → { rects, view }: view is the viewport, { w, h } in CSS px, scrollbars included.
// flag: whose targets these are, for the errors (--crop <element> looks its one up here too).
async function boxRects(tabId, boxes, flag = '--box') {
  let page;
  try {
    page = JSON.parse(await runEval(tabId, boxRectsSrc(boxes.map((b) => b.target))));
  } catch (e) {
    throw shotErr(flag + ': ' + errText(e).replace(/^(Error: )?(async: )?/, ''));
  }
  const rects = page.rects.map((r, i) => {
    if (!r.shows) throw shotErr(`${flag} ${boxes[i].target} (${r.name}) does not show on the page: it is hidden or empty${r.n > 1 ? `, and so are the other ${r.n - 1} that match` : ''} — ${flag === '--box' ? 'box' : 'crop to'} an element that shows`);
    return { ...r, target: boxes[i].target, label: boxes[i].label };
  });
  return { rects, view: { w: page.w, h: page.h } };
}
// One line of text in `room` px of canvas c, in its current font: text that is
// wider ends in an ellipsis (a legend line here, a clip's caption for record).
function fitText(c, text, room) {
  let t = String(text).replace(/\s+/g, ' ').trim();
  if (c.measureText(t).width <= room) return t;
  while (t.length > 1 && c.measureText(t + '…').width > room) t = t.slice(0, -1);
  return t + '…';
}
// P121: where each label's tag goes, in picture px. items: { box, el, w, h }:
// the outline and the element as [x, y, w, h], and the tag's size; marks:
// what no tag may cover, as [x, y, w, h] (every boxed element, each number
// disc). A tag sits on the outline's edge: above it, below it, right of it,
// left of it, or above it pushed into the picture: the first that fits in
// the picture and covers no mark and no other tag; else the first on no other
// tag and not on its own element; else on no other tag; else not on its own
// element; else the last (covers: it is on a mark or a tag, said in the answer).
function labelSpots(W, H, items, marks) {
  const hit = (a, b) => a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];
  const inPic = (t) => t[0] >= 0 && t[1] >= 0 && t[0] + t[2] <= W && t[1] + t[3] <= H;
  const fitX = (x, w) => Math.min(Math.max(x, 0), Math.max(W - w, 0));
  const fitY = (y, h) => Math.min(Math.max(y, 0), Math.max(H - h, 0));
  const placed = [];
  return items.map(({ box: [x, y, bw, bh], el, w, h }) => {
    const spots = [[fitX(x, w), y - h], [fitX(x, w), y + bh], [x + bw, fitY(y, h)], [x - w, fitY(y, h)], [fitX(x, w), fitY(y - h, h)]].map(([tx, ty]) => [tx, ty, w, h]);
    const onTag = (t) => placed.some((p) => hit(t, p));
    const tiers = [(t) => !marks.some((m) => hit(t, m)) && !onTag(t), (t) => !onTag(t) && !hit(t, el), (t) => !onTag(t), (t) => !hit(t, el)];
    const t = tiers.reduce((got, ok) => got || spots.find((t) => inPic(t) && ok(t)), null) || spots[4];
    const covers = marks.some((m) => hit(t, m)) || onTag(t);
    placed.push(t);
    return { x: t[0], y: t[1], covers };
  });
}
// area: the part of the page the picture holds, in the rects' coordinates
// (CSS px of the viewport); the picture's width over the area's is its scale.
// how: what to do about a box that is not in it. capped: the default --max
// made this picture smaller.
async function drawBoxes(b64, msg, rects, area, how, capped) {
  for (const r of rects) {
    if (r.x >= area.x + area.w || r.x + r.w <= area.x || r.y >= area.y + area.h || r.y + r.h <= area.y)
      throw shotErr(`--box ${r.target} (${r.name}) is outside the capture — ${BOX_RECT.test(r.target) ? 'its numbers are CSS px from the top-left corner of what is on screen now, as measure prints them: measure again, then give the rectangle' : how(r)}`);
  }
  const format = msg.format === 'jpeg' ? 'jpeg' : 'png';
  const title = msg.title;
  const bmp = await pngBitmap(b64);
  try {
    const k = bmp.width / area.w;
    // Sizes of the marks never go below 1 picture px per CSS px: on a picture
    // scaled down hard (a tall --full under the default --max) a 2.5 px line
    // and a 13 px number would vanish; positions follow the picture's scale.
    const u = Math.max(k, 1);
    const rows = msg.legend ? rects.map((r, i) => [i + 1, r.label]).filter(([, label]) => label) : [];
    const legend = title || rows.length ? Math.round(((title ? 37 : 12) + 22 * rows.length) * u) : 0;
    const W = bmp.width, H = bmp.height;
    if (H + legend > 32767) throw shotErr(`this picture is ${H} px tall, too tall to add a legend to — take a smaller one: a lower --max, or --crop`);
    const oc = new OffscreenCanvas(W, H + legend);
    const c = oc.getContext('2d');
    c.fillStyle = '#fff';
    c.fillRect(0, 0, W, H + legend);
    c.drawImage(bmp, 0, 0);
    const RED = 'rgb(220, 38, 38)';
    const font = (px, bold) => (bold ? 'bold ' : '') + Math.round(px * u) + 'px Arial, Helvetica, sans-serif';
    const disc = (cx, cy, r, n, px) => {
      c.fillStyle = RED;
      c.beginPath();
      c.arc(cx, cy, r, 0, 2 * Math.PI);
      c.fill();
      c.fillStyle = '#fff';
      c.font = font(px, true);
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      c.fillText(String(n), cx, cy);
    };
    const corners = rects.map((r) => {
      const w = Math.max(r.w, 16), h = Math.max(r.h, 16);
      return [(r.x + r.w / 2 - w / 2 - 6 - area.x) * k, (r.y + r.h / 2 - h / 2 - 6 - area.y) * k, (w + 12) * k, (h + 12) * k];
    });
    c.save();
    c.beginPath();
    c.rect(0, 0, W, H); // a box that runs past the picture's edge stays out of the legend
    c.clip();
    c.strokeStyle = RED;
    c.lineWidth = 2.5 * u;
    for (const [x, y, w, h] of corners) c.strokeRect(x, y, w, h);
    // numbers after every outline, so no line crosses one; kept inside the picture
    const R = 10 * u;
    const clamp = (v, max) => Math.min(Math.max(v, Math.min(R, max / 2)), Math.max(max - R, max / 2));
    const tagged = (r) => !msg.legend && r.label;
    const discs = corners.map(([x, y], i) => (tagged(rects[i]) ? null : [clamp(x, W), clamp(y, H)]));
    discs.forEach((d, i) => d && disc(d[0], d[1], R, i + 1, 13));
    // P121: each label in a red tag on its box's edge, one line, cut with an ellipsis to the picture's width
    const pad = 6 * u, th = 22 * u;
    c.font = font(13, true);
    const tags = rects.map((r, i) => (tagged(r) ? { i, text: fitText(c, r.label, W - 2 * pad) } : null)).filter(Boolean);
    const els = rects.map((r) => [(r.x - area.x) * k, (r.y - area.y) * k, r.w * k, r.h * k]);
    const marks = [...els, ...discs.filter(Boolean).map(([cx, cy]) => [cx - R, cy - R, 2 * R, 2 * R])];
    const spots = labelSpots(W, H, tags.map(({ i, text }) => ({ box: corners[i], el: els[i], w: Math.min(c.measureText(text).width + 2 * pad, W), h: th })), marks);
    tags.forEach(({ text }, n) => {
      const { x, y } = spots[n];
      c.fillStyle = RED;
      c.fillRect(x, y, Math.min(c.measureText(text).width + 2 * pad, W), th);
      c.fillStyle = '#fff';
      c.font = font(13, true);
      c.textAlign = 'left';
      c.textBaseline = 'middle';
      c.fillText(text, x + pad, y + th / 2);
    });
    c.restore();
    // a tag with no free room beside its box: the agent's next step is a wider picture, or the legend
    const covered = tags.filter((_, n) => spots[n].covers).map(({ i }) => i + 1);
    if (legend) {
      const left = 12 * u;
      const fit = (text, room) => fitText(c, text, room);
      let y = H + 12 * u;
      c.textBaseline = 'middle';
      if (title) {
        c.fillStyle = 'rgb(17, 24, 39)';
        c.font = font(13, true);
        c.textAlign = 'left';
        c.fillText(fit(title, W - 2 * left), left, y + 7 * u);
        y += 25 * u;
      }
      for (const [n, label] of rows) {
        const r = 7 * u;
        disc(left + r, y + r, r, n, 10);
        c.fillStyle = 'rgb(17, 24, 39)';
        c.font = font(12, false);
        c.textAlign = 'left';
        c.fillText(fit(label, W - (2 * left + 2 * r + 8 * u)), left + 2 * r + 8 * u, y + r);
        y += 22 * u;
      }
    }
    return { note: boxNote(rects, capped) + (covered.length ? ` — the label of ${covered.join(', ')} covers a boxed element, a number or another label: no free room beside its box in the picture; ${msg.crop || msg.cropTo ? 'crop wider, or ' : ''}--legend puts the labels under the picture` : ''), data: `data:image/${format};base64,` + (await canvasB64(oc, format, format === 'jpeg' ? msg.quality ?? 80 : undefined)) };
  } finally {
    bmp.close();
  }
}
// What the answer says about a boxed shot: which element each number is on,
// so the agent checks it boxed what it meant. capped: the reminder the CLI
// gives a plain capped shot, which a note hides.
const named = (r) => r.name + (r.n > 1 ? ' (the first of ' + r.n + ' matches' + (r.past ? ' that shows' : '') + ')' : '');
const CAPPED_NOTE = ' — long edge capped at the 1280px default (sized for agent reading): for a PR, an issue or docs re-run with --max 0';
const boxNote = (rects, capped) => 'boxed: ' + rects.map((r, i) => `${i + 1} ${named(r)}`).join(' · ') + (capped ? CAPPED_NOTE : '');
// --crop <element>: what the picture was cropped to, and where that is, so
// the agent checks it is the element it meant.
const cropNote = (r, crop) => 'cropped to ' + named(r) + ': ' + crop[2] + '×' + crop[3] + ' at x=' + crop[0] + ', y=' + crop[1];

// Page.captureScreenshot answers with the tab's next frame, and a background
// tab whose page is not changing never draws one on Linux: the call hung to the
// 65 s timeout, with and without focus emulation (measured 2026-12-02 under
// xvfb, Chromium 156 and CI's Chrome 158; a page with a running animation
// answered, and macOS answers in about 0.1 s). A screencast makes Chrome draw
// the tab: started 1.5 s into a stuck capture it freed it in 30 ms, with the
// pixels of a change made a moment before. Started 1.5 s in, so a capture
// that answers sooner is not touched; one 16 px frame arrives as an event
// nobody reads. A healthy capture that takes longer gets it too (a --full of
// a 16384 px page at 2x took 3 to 7 s on macOS, measured 2026-12-02: two runs
// gave the same bytes, and the page saw only the resize events a capture
// beyond the viewport fires anyway). If Chrome drops the capture's answer
// (a detach), the timer still fires once, at a tab with no debugger.
// ponytail: a fixed 1.5 s; a platform check would save it on Linux and miss
// whatever else stalls a capture.
async function captureScreenshot(tabId, params) {
  let cast = false;
  const nudge = setTimeout(() => {
    cast = true;
    chrome.debugger.sendCommand({ tabId }, 'Page.startScreencast', { format: 'jpeg', quality: 1, maxWidth: 16, maxHeight: 16 }).catch(() => {});
  }, 1500);
  try {
    return await chrome.debugger.sendCommand({ tabId }, 'Page.captureScreenshot', params);
  } finally {
    clearTimeout(nudge);
    if (cast) await chrome.debugger.sendCommand({ tabId }, 'Page.stopScreencast').catch(() => {});
  }
}

async function captureViewport(tabId, msg) {
  const params = { format: msg.format === 'jpeg' ? 'jpeg' : 'png' };
  if (params.format === 'jpeg') params.quality = msg.quality ?? 80;
  const m = await chrome.debugger.sendCommand({ tabId }, 'Page.getLayoutMetrics');
  const v = m.cssVisualViewport;
  const dpr = emulatedDsf.get(tabId) || dprOf(m);
  const max = maxOf(msg);
  // Captures render at devicePixelRatio, so budget max/dpr CSS px to keep
  // the OUTPUT long edge <= max.
  const s = Math.min(msg.scale || 1, max / (Math.max(v.clientWidth, v.clientHeight) * dpr));
  // Remove the banner again RIGHT AT the capture: the markTab/banner
  // executeScripts are fire-and-forget and can land mid-capture (a first-ever
  // shot fires markTab from findTab and its injection queues behind grouping
  // round trips) — a caller's single removal at the start leaves a
  // several-round-trip window for the pill to sneak into the saved shot and
  // false-fire --diff. Enforcement at the capture is the only timing-proof
  // invariant (found live by the flow review; waitPixel used to do this at
  // every poll — now every capture does).
  await settleFrames(tabId);
  await removeBannerForCapture(tabId);
  // Plain capture ONLY (scale happens SW-side, see scaleCapture). A window
  // resize between diff shots surfaces as diffBmp's size-mismatch re-baseline
  // — the way waitPixel already handles it — instead of the old size pin,
  // which only a beyond-viewport clip could honor.
  const res = await captureScreenshot(tabId, params);
  const b64 = s !== 1 ? await scaleCapture(res.data, s, params.format, params.quality) : res.data;
  return { b64, format: params.format, v, dpr, s, clip: { x: Math.round(v.pageX), y: Math.round(v.pageY), width: v.clientWidth, height: v.clientHeight, scale: s } };
}

// --- trusted input (--trusted): CDP Input.dispatch* ---------------------------
// isTrusted=true events — the one thing synthetic dispatchEvent can't fake
// (canvas tools, Figma, browser defaults like Enter submitting a form).
// Opt-in: this path attaches the debugger, which the synthetic path never
// does (see the detectability gotcha) — the caller decides when a trusted
// event is worth the infobar.

// Page-side prep: resolve the target, scroll it into view, run the coverage
// preflight (click/drag), show the cursor, hand viewport coordinates back
// for CDP dispatch.
// again: the second look, right before the dispatch, which must not move the
// page (no scroll, no cursor). The worker makes several round trips between
// the first look and the mouse events, and a page that moves meanwhile (an
// image loading above the target, a label changing width) used to take the
// click somewhere else behind 'clicked'. Given the first look's point, it
// throws unless that point is still inside the target's box and uncovered;
// given true (drag: scrolling to the drop target can move the source), it
// only reads the point again.
const trustedPointSrc = (target, coverage, ripple, again) => `(() => {
  ${DEEPQ}
  ${FRAME_SRC}
  const sel = ${JSON.stringify(target)}, again = ${JSON.stringify(again || null)};
  const el = mustQuery(sel);
  // CDP Input speaks TOP-viewport coords — a frame child's rect is its own
  // frame's viewport; without the hop --trusted clicks inside iframes land
  // at the wrong point (aim's x/y are the translated ones)
  const { at, r, cx, cy, x, y } = aim(el, sel, !!again);
  const was = again && again !== true ? again : null;
  // 1px of slack: the first look's point was rounded, and a line has no height
  if (was && (Math.abs(was.cx - x) > r.width / 2 + 1 || Math.abs(was.cy - y) > r.height / 2 + 1))
    throw new Error('the page moved under ' + sel + ' after it was aimed at (the point was ' + was.cx + ',' + was.cy + ', its middle is now ' + Math.round(x) + ',' + Math.round(y) + '), so nothing was clicked — run the command again');
  const covX = was ? was.cx : x, covY = was ? was.cy : y;
  ${coverage ? COVERAGE_SRC : ''}
  ${CURSOR_SRC}
  if (!again) showCursor(x, y, ${ripple ? 'true' : 'false'});
  // inBanner must see THROUGH the pill's shadow root (closest() stops at the
  // boundary): a trusted click ON ⏏/✕ is the sanctioned escape hatch — if the
  // suppression window removed the banner it would remove the target (#57).
  return JSON.stringify({ cx: Math.round(x), cy: Math.round(y), inBanner: !!(el.closest('#bridge-banner') || el.getRootNode()?.host?.id === 'bridge-banner') });
})()`;

// Page-side focus for press/type: the key events go to whatever holds focus.
// The field requirement is key-aware (#46): type (no key) and text-editing
// keys (chars, Backspace/Delete/Insert) are a silent noop without a field —
// refuse. Dismissal/navigation keys (Escape closes a dialog, Enter activates
// the focused control, Tab moves focus) are meaningful on ANY focused
// element — dispatch to document.activeElement whatever it is.
const trustedFocusSrc = (target, key) => `(() => {
  ${DEEPQ}
  const sel = ${JSON.stringify(target || '')}, keyIn = ${JSON.stringify(key || '')};
  let el = sel ? deepQuery(sel) : (document.activeElement || document.body);
  if (sel) {
    if (!el) throw new Error(queryErr(sel));
    el.scrollIntoView({ block: 'center' });
  }
  // Apps like Slides/Docs keep the real caret inside a same-origin iframe's
  // contenteditable while top-frame activeElement is the <iframe> itself —
  // descend or text keys refuse a field that IS focused (CDP keys already
  // reach the focused frame; only this guard was wrong, #53). The descent
  // must come BEFORE any focus(): focusing an <iframe> whose document
  // already holds the caret resets its activeElement to <body> (verified
  // live), so the focus lands on the descended field, not the frame element.
  // Cross-origin frames throw on contentDocument — keep the iframe and let
  // the check fail. The same for a component's open shadow root, whose host is
  // all that activeElement names (P97).
  try { for (let inner; (inner = shadowOf(el)?.activeElement || (el.tagName === 'IFRAME' && el.contentDocument?.activeElement)); ) el = inner; } catch {}
  // Not again when it holds the focus: a frame from another website that a
  // click put the caret in would lose it to its <body> (review of backlog 19).
  if (sel && el !== document.activeElement) el.focus?.();
  const parts = keyIn.includes('+') && keyIn !== '+' ? keyIn.split('+') : [];
  const base = parts.length ? parts.pop() : keyIn;
  // A ctrl/alt/meta combo is a shortcut, never text entry — no field needed
  // (Shift alone still types: Shift+a = 'A').
  const shortcut = parts.some((m) => ['Control', 'Ctrl', 'Alt', 'Meta', 'Cmd', 'Command'].includes(m));
  const needsField = !keyIn || (!shortcut && (base.length === 1 || ['Backspace', 'Delete', 'Insert'].includes(base)));
  // Another website's frame (backlog 19): the page cannot look into it, and
  // real keys go to whatever field is focused in it — a person's click puts
  // the focus there (click <match> --at x,y --trusted, or Tab presses).
  let otherSite = false;
  try { otherSite = (el.tagName === 'IFRAME' || el.tagName === 'FRAME') && !el.contentDocument; } catch { otherSite = true; }
  if (otherSite) return '<' + el.tagName.toLowerCase() + '> from another website (the keys go to the field focused in it: snap cannot read it, so check with shot)';
  // A closed component (backlog 28): the focus in its root shows as the host
  // alone, and the page's world cannot look in — a real click put it there.
  if (el.localName?.includes('-') && !el.shadowRoot && el === document.activeElement) return '<' + el.localName + '> with the focus in its closed shadow root (the keys go to the field focused in it: snap cannot read it, so check with shot)';
  // el.editContext: a code editor's input today (Monaco 0.55 on Chrome is a <div> with an EditContext, no textarea).
  if (needsField && !(el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable || el.editContext))
    throw new Error('no text field focused — pass an @ref|css target or click the field first' + (keyIn ? ' (only text-editing keys need a field; Escape/Enter/Tab/arrows dispatch to whatever holds focus)' : ''));
  return '<' + el.tagName.toLowerCase() + (el.isContentEditable ? ' contenteditable' : '') + '>';
})()`;

// SW-side CDP dispatch. Modifier combos keep press semantics: 'Control+k'
// sets the modifier bits on the k event, which is what app handlers match.
const CDP_KEYCODE = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, Insert: 45, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, Home: 36, End: 35, PageUp: 33, PageDown: 34, ' ': 32, Shift: 16, Control: 17, Alt: 18, Meta: 91, CapsLock: 20 };
// US-layout [VK, code, shiftBit] for printable punctuation: charCodeAt is NOT
// a Windows VK ('.' = 46 = VK_DELETE — a keyCode-filtering numeric input ate
// '.' as Delete and turned 1.62 into 162, #54). Shifted glyphs ride their
// base key with the shift bit, the way Puppeteer's layout table does.
const CDP_CHAR = {
  ' ': [32, 'Space'], '.': [190, 'Period'], ',': [188, 'Comma'], '-': [189, 'Minus'], '/': [191, 'Slash'],
  ';': [186, 'Semicolon'], '=': [187, 'Equal'], '[': [219, 'BracketLeft'], ']': [221, 'BracketRight'],
  "'": [222, 'Quote'], '`': [192, 'Backquote'], '\\': [220, 'Backslash'],
  '!': [49, 'Digit1', 8], '@': [50, 'Digit2', 8], '#': [51, 'Digit3', 8], '$': [52, 'Digit4', 8], '%': [53, 'Digit5', 8],
  '^': [54, 'Digit6', 8], '&': [55, 'Digit7', 8], '*': [56, 'Digit8', 8], '(': [57, 'Digit9', 8], ')': [48, 'Digit0', 8],
  '_': [189, 'Minus', 8], '+': [187, 'Equal', 8], ':': [186, 'Semicolon', 8], '<': [188, 'Comma', 8], '>': [190, 'Period', 8],
  '?': [191, 'Slash', 8], '~': [192, 'Backquote', 8], '{': [219, 'BracketLeft', 8], '}': [221, 'BracketRight', 8],
  '|': [220, 'Backslash', 8], '"': [222, 'Quote', 8],
};
async function cdpKeyEvent(tabId, keyIn) {
  const BITS = { alt: 1, control: 2, meta: 4, shift: 8 };
  const MODS = { Control: 'control', Ctrl: 'control', Shift: 'shift', Alt: 'alt', Meta: 'meta', Cmd: 'meta', Command: 'meta' };
  let key = keyIn;
  let bits = 0;
  if (keyIn.includes('+') && keyIn !== '+') {
    const parts = keyIn.split('+');
    key = parts.pop();
    for (const m of parts) {
      if (!MODS[m]) throw new Error('unknown modifier ' + JSON.stringify(m) + ' in ' + JSON.stringify(keyIn) + ' — use Control/Ctrl, Shift, Alt, Meta/Cmd');
      bits |= BITS[MODS[m]];
    }
  }
  const isChar = key.length === 1;
  // Same typo guard as the synthetic path — a keyCode-0 noop reads as success.
  if (!isChar && !CDP_KEYCODE[key]) throw new Error('unknown key ' + JSON.stringify(key) + ' — named keys: Enter, Tab, Escape, Backspace, Delete, Insert, ArrowUp/Down/Left/Right, Home, End, PageUp, PageDown, or a single character (space = " ")');
  // Chars no US key produces (accented, CJK, emoji) get vk 0 — IME-style; the
  // text field still inserts them, and an invented keyCode is the #54 lie again.
  const chr = isChar ? CDP_CHAR[key] : null;
  const vk = isChar ? (chr ? chr[0] : /[a-z0-9]/i.test(key) ? key.toUpperCase().charCodeAt(0) : 0) : CDP_KEYCODE[key] || 0;
  if (chr && chr[2]) bits |= chr[2];
  const base = {
    key,
    code: isChar ? (chr ? chr[1] : /[a-z]/i.test(key) ? 'Key' + key.toUpperCase() : /[0-9]/.test(key) ? 'Digit' + key : '') : key,
    windowsVirtualKeyCode: vk,
    nativeVirtualKeyCode: vk,
    modifiers: bits,
  };
  // keyDown with `text` is what inserts the character (DevTools does the same).
  // With Ctrl/Meta held it is NOT text entry — it's an accelerator
  // (Cmd+V paste, Cmd+A select all): send rawKeyDown without text, or Chrome
  // treats it as modified typing and the command never fires (Cmd+V inserted
  // nothing). Alt-ONLY chords stay text entry: Option+letter is glyph entry
  // on macOS and Alt+letter a menu mnemonic on Windows — and the EDIT commands
  // below would fire destructively on them (Alt+x cutting the selection).
  const accel = isChar && (bits & (BITS.control | BITS.meta)) !== 0;
  if (accel) {
    // Accelerators need the MODIFIER KEYS themselves held, not just the bits
    // on the char event — Blink matches editing commands (paste, select all)
    // from the accumulated modifier state. Wrap the char event in real
    // modifier down/up events (Puppeteer does the same), and drop the char's
    // nativeVirtualKeyCode: vk is a WINDOWS keycode, and a wrong mac keycode
    // breaks the binding lookup.
    const MODKEYS = [];
    if (bits & BITS.meta) MODKEYS.push({ bit: BITS.meta, key: 'Meta', code: 'MetaLeft', windowsVirtualKeyCode: CDP_KEYCODE.Meta, nativeVirtualKeyCode: 55 }); // 55 = kVK_Command
    if (bits & BITS.control) MODKEYS.push({ bit: BITS.control, key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: CDP_KEYCODE.Control, nativeVirtualKeyCode: 59 }); // kVK_Control
    if (bits & BITS.alt) MODKEYS.push({ bit: BITS.alt, key: 'Alt', code: 'AltLeft', windowsVirtualKeyCode: CDP_KEYCODE.Alt, nativeVirtualKeyCode: 58 }); // kVK_Option
    // Modifier state accumulates like a physical keyboard — each down adds its
    // bit, each up drops it. Claiming every bit on every event hands the page
    // modifier states no keyboard produces (altKey set on the Meta keydown).
    let held = 0;
    for (const { bit, ...ev } of MODKEYS) await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchKeyEvent', { ...ev, modifiers: (held |= bit), type: 'rawKeyDown' });
    const { nativeVirtualKeyCode, ...noNative } = base;
    // Modifier events alone still don't fire Blink's editing commands — name
    // the command explicitly via CDP's `commands` field (Chrome ≥ 94). Never
    // with Alt held (Ctrl+Alt = AltGr text entry on Windows): no platform
    // binds Alt+letter to these edits.
    const EDIT = { a: 'selectAll', c: 'copy', v: 'paste', x: 'cut', z: bits & BITS.shift ? 'redo' : 'undo' };
    const editCmd = bits & BITS.alt ? undefined : EDIT[key.toLowerCase()];
    await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchKeyEvent', { ...noNative, type: 'rawKeyDown', ...(editCmd ? { commands: [editCmd] } : {}) });
    await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchKeyEvent', { ...noNative, type: 'keyUp' });
    for (const { bit, ...ev } of MODKEYS.reverse()) await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchKeyEvent', { ...ev, modifiers: (held &= ~bit), type: 'keyUp' });
    return;
  }
  // Enter also needs `text` (DevTools/Puppeteer send '\r'): without it Blink
  // fires keydown/keyup but NO keypress and runs no default activation — an
  // implicit form submit (Gmail search) never happens and the app silently
  // ignores a 'real' Enter its keypress handler never saw (#50). Not with
  // Ctrl/Meta held: modified Enter is an accelerator, not text entry.
  const enterText = key === 'Enter' && (bits & (BITS.control | BITS.meta)) === 0;
  await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchKeyEvent', { ...base, type: 'keyDown', ...(isChar ? { text: key, unmodifiedText: key } : enterText ? { text: '\r', unmodifiedText: '\r' } : {}) });
  await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
}

// Window-level, bubble phase, added last: every handler of the page runs first
// and sees the event untouched; one that opened its own menu has prevented it.
// Same-origin frames too: the event fires in the frame the point is in. A
// capture listener only notes the event: a menu library that stops it before
// the window still shows in its defaultPrevented after (review of backlog 26).
const RIGHT_GUARD_SRC = `(() => {
  const wins = [window];
  for (const f of document.querySelectorAll('iframe,frame')) { try { if (f.contentDocument) wins.push(f.contentWindow); } catch {} }
  const k = '__bridgeRightClick';
  const fn = (e) => { window[k].took = e.defaultPrevented ? 'page' : 'kept'; if (!e.defaultPrevented) e.preventDefault(); };
  const seen = (e) => { window[k].ev = e; };
  window[k] = { took: 'none', wins, fn, seen };
  for (const w of wins) { w.addEventListener('contextmenu', fn); w.addEventListener('contextmenu', seen, true); }
  return true;
})()`;
const RIGHT_READ_SRC = `(() => {
  const g = window.__bridgeRightClick;
  if (!g) return null;
  for (const w of g.wins) { try { w.removeEventListener('contextmenu', g.fn); w.removeEventListener('contextmenu', g.seen, true); } catch {} }
  delete window.__bridgeRightClick;
  return g.took !== 'none' || !g.ev ? g.took : g.ev.defaultPrevented ? 'page' : 'stopped';
})()`;

const rightTook = (took) =>
  took === 'page' ? ' — the page took the right click (its own menu or action): snap to see it'
  : took === 'kept' ? " — the page has no menu of its own there: Chrome's own menu was kept closed"
  : took === 'stopped' ? " — the page stopped the right click without a menu of its own, so Chrome's own menu may be open: press <match> Escape --trusted"
  : " — the right click reached no part of this page the bridge can watch (a frame from another website?): if Chrome's own menu opened, press <match> Escape --trusted";

// The guard comes off however the click ends: left on, it kept Chrome's own
// menu closed for every right click of the person's until a reload (review).
async function rightClickGuarded(tabId, msg, click) {
  if (!msg.right) return (await click(), '');
  await runEval(tabId, RIGHT_GUARD_SRC).catch(() => {});
  let took = null;
  try { await click(); } finally { took = await runEval(tabId, RIGHT_READ_SRC).catch(() => null); }
  return rightTook(took);
}

async function cdpMouseClick(tabId, x, y, dbl, button = 'left') {
  const pair = async (count) => {
    await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, buttons: button === 'right' ? 2 : 1, clickCount: count });
    await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, buttons: 0, clickCount: count });
  };
  await pair(1);
  if (dbl) await pair(2);
}

// Trusted drag: pressed → interpolated moves (buttons held) → released. Real
// pointer input, so legacy HTML5 dragstart/drop fire too — the synthetic
// drag never did (constructed DataTransfer stayed an eval recipe).
async function cdpDrag(tabId, x1, y1, x2, y2) {
  await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: x1, y: y1, button: 'left', clickCount: 1 });
  for (let i = 1; i <= 8; i++) {
    const x = Math.round(x1 + ((x2 - x1) * i) / 8), y = Math.round(y1 + ((y2 - y1) * i) / 8);
    await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 });
  }
  await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: x2, y: y2, button: 'left', clickCount: 1 });
}

// What perf's warning, a wait that ran out of time and measure name as the next
// step on a hidden tab. Focus emulation first: measured live 2026-12-02 on
// Chrome 158 on macOS (P69, the stress suite's `focus` section), a tab that is
// not in front takes trusted input, the chooser, perf and shots under it, in a
// background tab and in a covered window alike, and no tab or window moves.
// activate takes the person's tab, and the screen when the window was covered,
// so it comes second. For
// these the bridge does not switch the emulation on by itself (the page then
// believes it is seen: read receipts, autoplay). Trusted input and the chooser
// do, for their one command, and say so (inFront, P112).
const QUIET_FRONT = "Run emulate <match> focus, then this command again (the page then counts as in front while no tab or window comes forward; Chrome's debugging bar stays until unemulate <match>). Only if that changes nothing: activate <match> (it takes the person's tab, and brings Chrome's window forward if the tab still reads hidden after that).";

// What a hidden tab does to a page, for the two reads that answer as if
// nothing were wrong (P59): a wait that ran out of time, and measure. Chrome
// draws no frames for a hidden page, so what waits for one never happens.
// Measured 2026-12-02 on Chrome 158, macOS, in a background tab: no
// IntersectionObserver or ResizeObserver callback, no animation frame, no
// scroll event, no <dialog> close event, smooth scrolling moved nothing, CSS
// animations and transitions stayed at their first frame (a popover that
// opens from scale 0.8 measured 160 px of its 200), and a 50 ms timer ran
// about once a second. Said only: for a read the bridge does not switch the
// emulation on by itself (QUIET_FRONT).
const HIDDEN_PAUSED = 'a hidden page pauses lazy loading and animations and slows its timers';
// '' for a page that counts as in front (or one that can't be asked); for a
// hidden one 'hidden', or 'moving' when it holds an animation of its own (the
// pill's are the bridge's: every driven tab has one). A function, not a string
// for runEval: a strict-CSP page would attach the debugger for it.
const hiddenTab = (tabId) =>
  injectMain(tabId, () => {
    if (document.visibilityState !== 'hidden') return '';
    const ours = (t) => !t || !!t.closest?.('[id^="bridge-"]') || /^bridge-/.test(t.getRootNode?.().host?.id || '');
    return document.getAnimations().some((a) => !ours(a.effect?.target)) ? 'moving' : 'hidden';
  }).then((r) => r?.[0]?.result || '', () => '');
// wait's three page waits (not --human: that one is the person's).
async function waitOnPage(tab, msg) {
  try {
    if (msg.pixel) return await waitPixel(tab, msg);
    if (typeof msg.js === 'string' && msg.js) return await runEval(tab.id, waitJsSrc(msg), msg.world);
    return await runEval(tab.id, waitSrc(msg));
  } catch (e) {
    if (!/timeout after \d+ms/.test(errText(e)) || !(await hiddenTab(tab.id))) throw e;
    // On the first line: a strict-CSP page's error carries a stack under it.
    const [head, ...stack] = errText(e).split('\n');
    throw new Error([`${head}. This tab is hidden, and ${HIDDEN_PAUSED}, so what this waits for may never come here. ${QUIET_FRONT}`, ...stack].join('\n'));
  }
}
// The sizes stay the answer; the line goes beside it (msg._aside, see
// runCommand), and only with a reason to doubt them: nothing matched, a size
// of 0, or an animation on the page. Background tabs are the usual place to
// work, and a line on every measure there would send agents to attach the
// debugger for sizes that are right.
async function cmdMeasure(tab, msg) {
  const out = await runEval(tab.id, measureSrc(msg.selector));
  const state = await hiddenTab(tab.id);
  let doubt = state === 'moving';
  if (state === 'hidden') {
    try {
      const rects = JSON.parse(out);
      doubt = !rects.length || rects.some((r) => !r.w || !r.h);
    } catch {}
  }
  if (doubt) msg._aside = `tab is hidden — ${HIDDEN_PAUSED}, so a size here can be 0, or the one an animation starts from, not what a person would see. ${QUIET_FRONT}`;
  return out;
}

// activate: make a tab its window's front tab; the window comes forward only
// when the page still reads hidden after that. Before 1.36.68 it always raised
// Chrome over the person's other apps (issue #33's "select the tab AND focus
// the window"), which is what a person at the keyboard felt. Measured
// 2026-12-03 on macOS 26 (P112; Chrome for Testing 156, another app in front):
//   window on screen, partly covered → visible 22 to 31 ms after the tab was
//     selected (12 runs), a trusted click landed, the other app stayed in front
//   window fully under another app, under another Chrome window, minimized, or
//     full screen on another desktop → still hidden 900 ms after; raised, it
//     read visible 61 to 163 ms later (a minimized window came back, the
//     screen moved to the other desktop)
// So: 300 ms for the page to say visible, then the raise. A page that can't
// be asked (chrome://, a PDF) is raised as before.
// The answer says what was taken, so it can be given back: `was` is the tab
// the person had in front of that window (activate id:<was> selects it
// again), and `raised` says the window came forward too. Nothing gives a
// raised window's place back: the bridge can't see the other apps or another
// profile's windows.
async function cmdActivate(tab) {
  const front = (await chrome.tabs.query({ active: true, windowId: tab.windowId }).catch(() => []))[0];
  await chrome.tabs.update(tab.id, { active: true });
  const seen = async (polls) => {
    let vis = null;
    for (let i = 0; i < polls && vis !== 'visible'; i++) {
      if (i) await new Promise((r) => setTimeout(r, 50));
      vis = await runEval(tab.id, 'document.visibilityState').catch(() => null);
    }
    return vis;
  };
  let vis = await seen(6);
  const raised = vis !== 'visible';
  if (raised) {
    await chrome.windows.update(tab.windowId, { focused: true });
    vis = await seen(18);
  }
  const was = front?.id ?? tab.id;
  return {
    id: tab.id,
    was,
    ...(raised ? { raised: true } : {}),
    ...(was !== tab.id ? { next: `when the step that needed this tab in front is done, give the person's tab back: activate id:${was}` } : {}),
    // Seen with the screen locked and with the display asleep (the stress
    // suite's runs of 2026-12-02): the window is in front and the page still
    // reads hidden. Trusted input needs nothing more there: it lends itself
    // focus emulation (inFront).
    ...(vis === 'hidden' ? { warning: "tab is still hidden — Chrome's window was brought forward and the page still reads hidden (a locked screen or a sleeping display does that). --trusted input and upload --chooser bring focus emulation with them, so run them as they are; if one answers that the emulation did not bring the page in front, ask the person to unlock or wake the screen. For perf or anything else that needs the page in front: emulate <match> focus" } : {}),
  };
}

// A trusted step on a tab that is not in front (P112). CDP input on a hidden
// page fires ZERO page events while the command would still report success,
// and the point it aims at comes from a layout the page stopped updating
// (#33). Before 1.36.70 the answer was a refusal that named emulate <match>
// focus; now the command lends itself that emulation: on before it, off after
// it, and the answer says so (msg._aside, also beside an error). No tab is
// selected and no window raised. The cost is the page's: it is told it is in
// front and seen, so it may mark things read or start playing, as it would
// under activate. Measured 2026-12-02 on Chrome 158, macOS (P69, test T1):
// under the emulation a background tab and a window Chrome reported hidden
// took a trusted click, Enter, typing, a drag and the file chooser.
// What is NOT taken back (measured 2026-12-03, Chrome 158, macOS): CDP input
// gives the page the keyboard, and nothing in CDP takes it away, so after any
// trusted step (click, key, hover, drag, the chooser) the page is hidden
// again and document.hasFocus() stays true. The same after emulate focus …
// unemulate, and a visit to the tab in a window that was not the front app's
// did not clear it. The answer says so.
// It wraps the whole action, so --diff's baseline is read from a page that
// is awake. What the page does a moment later for being seen (a list that
// loads, rows marked read) still lands in the diff.
// Through Cloud Bridge the command's own rule governs, not emulate's or
// activate's: the settings page offers those as "Act as a phone or another
// screen size" and "Bring a tab to the front", and this is neither. With
// emulate off the old refusal left activate as the only way, which takes
// the person's tab.
const LENT_FOCUS = 'this tab is not in front, so focus emulation was switched on for this one command and off again after it: the page was told it is in front and seen (it may mark things read or start playing), and no tab or window came forward. The page is hidden again, but real input leaves it reading as focused (document.hasFocus() stays true), and a page that checks only that may go on acting as if the person were there. For several such steps in a row, run emulate <match> focus before them and unemulate <match> after';
// The long warnings an agent needs once per tab: after that a few words
// (backlog 15: the same 110 words up to three times a run, and agents cut
// answers with tail -1, losing the lines that mattered with them).
// Once per tab and per agent: a release, a new mark or another link starts the
// count again (review: the next agent on the tab got only "as said above").
const saidOnce = new Map(); // tabId -> { who, said: Set of warnings said in full }
const onceFor = (tabId, kind, full, short) => {
  const who = (ownershipSeq.get(tabId) || 0) + ' ' + (tabOwner.get(tabId) || '');
  const was = saidOnce.get(tabId);
  const said = was?.who === who ? was.said : new Set();
  saidOnce.set(tabId, { who, said });
  if (said.has(kind)) return short;
  said.add(kind);
  return full;
};
const LENT_FOCUS_AGAIN = 'focus emulation was on for this command only, as said above for this tab (emulate <match> focus keeps it on for several steps)';
const focusLent = new Map(); // tabId -> commands running under it now: the last one out switches it off
// or: what to do instead, for a page the emulation does not bring in front.
async function inFront(tab, msg, or, fn) {
  if (!focusLent.has(tab.id) && (await runEval(tab.id, 'document.visibilityState').catch(() => null)) !== 'hidden') return await fn();
  focusLent.set(tab.id, (focusLent.get(tab.id) || 0) + 1);
  let attached = false;
  try {
    await attachDbg(tab.id);
    attached = true;
    await chrome.debugger.sendCommand({ tabId: tab.id }, 'Emulation.setFocusEmulationEnabled', { enabled: true });
    msg._aside = onceFor(tab.id, 'lent', LENT_FOCUS, LENT_FOCUS_AGAIN);
    let vis = null;
    for (let i = 0; i < 20 && vis !== 'visible'; i++) {
      if (i) await new Promise((r) => setTimeout(r, 50));
      vis = await runEval(tab.id, 'document.visibilityState').catch(() => null);
    }
    // unsent: why, in a sentence that names no flag (a drag the bridge made real input by itself falls back on it).
    if (vis === 'hidden') throw Object.assign(new Error(`tab is hidden, and focus emulation did not make the page count as in front, so trusted input would fire nothing there. Run activate <match>, then this command again (it takes the person's tab, and brings Chrome's window forward if the tab still reads hidden after that). Or ${or}`), { unsent: "the tab is hidden, and focus emulation did not make the page count as in front (activate <match> brings it in front: it takes the person's tab)." });
    return await fn();
  } finally {
    try {
      if (attached) {
        // ponytail: an `emulate <match> focus` that arrives while this runs is
        // switched off here with it, and an unemulate or release of a tab
        // under device emulation switches this one off under a running step
        // (two commands on one tab within milliseconds). A record of who
        // asked for the emulation, if agents start doing that.
        if (focusLent.get(tab.id) === 1) await chrome.debugger.sendCommand({ tabId: tab.id }, 'Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => {});
        await detachDbg(tab.id);
      }
    } finally {
      // Counted until the switch-off is through: a command that arrives
      // meanwhile still reads visible, and must know it is on borrowed focus
      // (it switches the emulation on again, behind this switch-off).
      const left = focusLent.get(tab.id) - 1;
      if (left > 0) focusLent.set(tab.id, left);
      else focusLent.delete(tab.id);
    }
  }
}

async function trustedInput(tab, msg, beforeDispatch = () => {}) {
  // Its reads before a dispatch: held behind a question, nothing was sent (notActed).
  const point = (target, coverage, ripple, again) => runEval(tab.id, trustedPointSrc(target, coverage, ripple, again)).then((s) => JSON.parse(s), notActed);
  // Right before each dispatch, so a frame that arrived while aiming counts (cloud links only).
  const noFrame = () => refuseOffLimitsFrame(tab.id, msg, FRAME_UNDER_INPUT).catch((e) => {
    throw Object.assign(e, { unsent: e.message.slice(0, -FRAME_UNDER_INPUT.length).trim() });
  });
  let res;
  // First-ever command on a fresh tab: let the in-flight auto-mark land
  // BEFORE the suppression window below, or its injectBanner can arrive
  // mid-dispatch and put the pill back under the coords.
  await awaitMark(tab.id);
  await withDbg(tab.id, async () => {
    beforeDispatch();
    // CDP input hits whatever is topmost at the coords, and the pill is
    // pointer-events:auto with live ✕/⏏ — a trusted click landing on it can
    // self-release the tab behind a false 'clicked' success (the coverage
    // preflight exempts #bridge-banner, so it would not warn). So: resolve
    // the target FIRST, then suppress the banner between resolution and
    // dispatch — unless the target IS inside the pill (clicking ⏏/✕ is a
    // legitimate escape hatch; removing the banner would remove the target
    // mid-command — the stress suite drives exactly that click). Keyboard
    // paths (press/type) have no coords — no suppression needed.
    // null = window never opened (inBanner target). Otherwise
    // removeBannerForCapture's return — and it sets bannerSuppressed
    // UNCONDITIONALLY, so restoreBanner (the only clearer of that flag) must
    // run whenever the window opened, even when no banner existed: skipping
    // it on a ✕-hidden tab wedges the flag and kills the pill for the tab's
    // lifetime (found by the verify fleet).
    let suppression = null;
    let typing = false; // this command set the page's __bridgeTyping flag
    try {
      if ((msg.type === 'click' || msg.type === 'hover') && msg.at) {
        const [x, y] = msg.at;
        const what = await runEval(tab.id, pointAtSrc(x, y, 'look')).catch(notActed);
        suppression = await removeBannerForCapture(tab.id);
        await noFrame();
        beforeDispatch();
        if (msg.type === 'hover') {
          await chrome.debugger.sendCommand({ tabId: tab.id }, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
          res = `hovered at (${x}, ${y}) on ${what} (trusted)`;
        } else {
          const took = await rightClickGuarded(tab.id, msg, () => cdpMouseClick(tab.id, x, y, msg.dbl, msg.right ? 'right' : 'left'));
          res = `clicked at (${x}, ${y}) on ${what} (trusted${msg.dbl ? ', double' : msg.right ? ', right' : ''})` + took;
        }
      } else if (msg.type === 'click') {
        let p = await point(msg.target, true, true);
        if (!p.inBanner) suppression = await removeBannerForCapture(tab.id);
        const m0 = await runEval(tab.id, MODAL_COUNT_SRC).catch(() => 0);
        p = await aimedStill(p, (again) => point(msg.target, true, false, again)); // throws when the page keeps moving
        await noFrame();
        beforeDispatch();
        // A real right click where the page has no menu of its own opens
        // Chrome's: a menu on the person's screen. A listener that runs after
        // the page's keeps it closed and says which it was (backlog 26).
        const took = await rightClickGuarded(tab.id, msg, () => cdpMouseClick(tab.id, p.cx, p.cy, msg.dbl, msg.right ? 'right' : 'left'));
        res = `clicked ${msg.target} (trusted${msg.dbl ? ', double' : msg.right ? ', right' : ''})` + took;
        // A failed check is not "no modal opened": say so and leave a trace
        // (a stress run once missed this note and nothing showed why).
        res += await runEval(tab.id, modalNoteSrc(m0)).catch((e) => {
          logLine('trusted click: modal check failed — ' + errText(e));
          return " — couldn't check whether a modal dialog opened (" + errText(e) + '): snap before assuming the click completed';
        });
      } else if (msg.type === 'hover') {
        const p = await point(msg.target, false, false);
        if (!p.inBanner) suppression = await removeBannerForCapture(tab.id);
        await noFrame();
        beforeDispatch();
        await chrome.debugger.sendCommand({ tabId: tab.id }, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.cx, y: p.cy });
        res = `hovered ${msg.target} (trusted)`;
      } else if (msg.type === 'drag') {
        let p1 = await point(msg.from, true, false);
        const p2 = await point(msg.to, false, false);
        p1 = await point(msg.from, false, false, true); // scrolling to the drop target can move the source: read it again, without scrolling
        if (!p1.inBanner && !p2.inBanner) suppression = await removeBannerForCapture(tab.id);
        await noFrame();
        beforeDispatch();
        await cdpDrag(tab.id, p1.cx, p1.cy, p2.cx, p2.cy);
        res = `dragged ${msg.from} onto ${msg.to} (trusted)`;
      } else if (msg.type === 'press') {
        const what = await runEval(tab.id, trustedFocusSrc(msg.target, msg.key)).catch(notActed);
        await noFrame();
        beforeDispatch();
        await cdpKeyEvent(tab.id, msg.key);
        res = `pressed ${msg.key} on ${what} (trusted)`;
      } else if (msg.type === 'type') {
        // The synthetic loop's overlap guard (#32) must cover this path too:
        // a synthetic type whose reply was lost is STILL RUNNING page-side —
        // feeding CDP keys into it garbles both payloads, and both halves
        // would report success. Same flag, same world (both go via runEval).
        if (await runEval(tab.id, '!!window.__bridgeTyping').catch(() => false))
          throw new Error('another type is still running on this page (its reply was likely lost to a timeout) — readback with eval, wait for it to finish, then type only the remainder');
        await runEval(tab.id, 'window.__bridgeTyping = true').catch(() => {});
        typing = true;
        const what = await runEval(tab.id, trustedFocusSrc(msg.target)).catch(notActed);
        const delay = Math.min(25, 15000 / (msg.value.length || 1));
        // A line break is the Enter key (P61; Puppeteer and Playwright type it
        // the same way). Sent as a character it has no key and Chrome inserts
        // nothing for it: "one\ntwo" arrived as "onetwo" in a textarea and as
        // one long line in a code editor, behind "typed 7 chars".
        const chars = [...msg.value.replace(/\r\n?/g, '\n')];
        const breaks = chars.filter((c) => c === '\n').length;
        const tabs = chars.filter((c) => c === '\t').length;
        // A single-line field can't hold one: Enter there sends its form, and
        // the rest of the text would be typed into whatever page comes next.
        if (breaks && (what === '<input>' || what.includes('snap cannot read it')))
          throw new Error('the text has a line break, which --trusted sends as the Enter key, and ' + (what === '<input>' ? '<input> is a single-line field' : 'the field in ' + what.split(' (')[0] + ' may be one') + ': Enter there sends its form, and the rest of the text would go to whatever comes next. Nothing was typed — type one line, then press <match> Enter --trusted');
        await noFrame();
        let checked = Date.now();
        beforeDispatch();
        for (let i = 0; i < chars.length; i++) {
          // Typing can take 15 s: long enough for the page to load a frame and focus it.
          // An Enter can take the tab itself somewhere else (a chat that
          // opens a page, a script that follows a link): looked at after each
          // one. runCommand's catch names where the tab is now.
          if (cloudLink(msg._link) && (Date.now() - checked > 1000 || chars[i - 1] === '\n')) {
            if (await offLimitsNow(msg)) throw new Error(`typing stopped after ${i} of ${chars.length} chars`);
            await refuseOffLimitsFrame(tab.id, msg, `Typing stopped after ${i} of ${chars.length} chars: the rest could have gone into such a frame. Read the field back before deciding`);
            checked = Date.now();
          }
          // Released (⏏ or `release`) mid-type: stop feeding CDP keys into a
          // tab the human took back — say where it stopped so the agent can
          // readback instead of retrying the whole payload.
          if (!drivenTabs.has(tab.id))
            throw new Error('released mid-type — the tab was released (⏏?) after ' + i + '/' + chars.length + ' chars; readback with eval before deciding');
          // A tab character is put in as text (P77; Puppeteer and Playwright
          // do the same). As a key event Chrome reads it as the Tab key, which
          // moves the focus: "a<tab>b" left "a" in the field and typed "b"
          // into the next one, behind "typed 3 chars".
          if (chars[i] === '\t') await chrome.debugger.sendCommand({ tabId: tab.id }, 'Input.insertText', { text: '\t' });
          else await cdpKeyEvent(tab.id, chars[i] === '\n' ? 'Enter' : chars[i]);
          await new Promise((r) => setTimeout(r, delay));
        }
        const said = [];
        if (breaks) said.push(`${breaks} line break${breaks === 1 ? '' : 's'} sent as the Enter key`);
        if (tabs) said.push(`${tabs} tab${tabs === 1 ? '' : 's'} put in as ${tabs === 1 ? 'a character' : 'characters'}, not the Tab key`);
        res = `typed ${chars.length} chars into ${what} (trusted)` + (said.length ? ' — ' + said.join('; ') : '');
      }
    } finally {
      if (typing) await runEval(tab.id, 'window.__bridgeTyping = false').catch(() => {});
      if (suppression !== null) await restoreBanner(tab.id, suppression);
    }
  });
  return res;
}

// The second look, right before a click is sent, and what follows when the
// page moved since the point was read: a moment's wait and a new aim, three
// times at most, then the second look's own refusal. One move is common and
// is not the page's doing. Chrome's "started debugging this browser" bar
// comes in with the first debugger session after a pause (it stays up about
// 5 s behind the last one) and makes the page 56 px shorter over about
// 120 ms, so whatever is fixed to the bottom of the page moves up under a
// click that is on its way (P105: measured on Chrome 158, macOS, where the
// click was sent 1 to 3 ms after its aim and the bar began to move 10 to
// 20 ms later; on CI's slower machine the bar came between the two looks,
// and the click on the pill's ⏏ was refused). Waiting for the bar itself was
// tried and dropped: the page sees it only as resize events, and with the
// computer busy their steps were far enough apart to read as "the bar is in".
// look(): the first look again, with no ripple. look(p): the second look.
async function aimedStill(p, look) {
  for (let again = 0; ; again++) {
    try {
      await look(p);
      return p;
    } catch (e) {
      if (again === 3 || !String(e?.message || e).includes('the page moved under ')) throw e;
      await new Promise((r) => setTimeout(r, 100));
      p = await look();
    }
  }
}

// Key press on the focused element (or a target). Synthetic keys are untrusted:
// they reach JS listeners but don't trigger browser defaults (form submit).
// Modifier combos: 'Control+k' splits into ctrlKey + key 'k' — 'press Control+k'
// dispatches key='k' with the flag set, which is what app handlers match.
const pressSrc = (keyIn, target, tick) => `(async () => {
  ${DEEPQ}
  const sel = ${JSON.stringify(target || '')}, keyIn = ${JSON.stringify(keyIn)};
  // A key goes to the field that holds the focus, also inside a component's
  // open shadow root (P97) or a same-origin frame (P110): sent to the host or
  // to the <iframe>, the field's own listeners never saw it. The same descent
  // as paste's, before the target's focus() (focusing an <iframe> resets its
  // document's caret to <body>) and after it (a component that delegates
  // focus puts it on the field inside). A frame with nothing focused inside
  // leads to its <body>, which takes no focus: the frame itself does, and the
  // key then goes where a person's would.
  const into = (el) => { try { for (let inner; (inner = shadowOf(el)?.activeElement || (el.tagName === 'IFRAME' && el.contentDocument?.activeElement)); ) el = inner; } catch {} return el; };
  const named = sel ? mustQuery(sel) : null;
  let el = into(named || document.activeElement || document.body);
  if (named) {
    if (el !== named && el.tagName === 'BODY') el = named;
    el.focus?.();
    el = into(el);
  }
  // The field's own window: a handler in a frame asks instanceof KeyboardEvent (as paste's does).
  const KE = el.ownerDocument.defaultView?.KeyboardEvent || KeyboardEvent;
  const MODS = { Control:'ctrlKey', Ctrl:'ctrlKey', Shift:'shiftKey', Alt:'altKey', Meta:'metaKey', Cmd:'metaKey', Command:'metaKey' };
  const o = { bubbles: true, cancelable: true, composed: true };
  let key = keyIn;
  if (keyIn.includes('+') && keyIn !== '+') {
    const parts = keyIn.split('+');
    key = parts.pop();
    for (const m of parts) if (!MODS[m]) throw new Error('unknown modifier ' + JSON.stringify(m) + ' in ' + JSON.stringify(keyIn) + ' — use Control/Ctrl, Shift, Alt, Meta/Cmd');
    for (const m of parts) o[MODS[m]] = true;
  }
  o.key = key;
  o.code = key.length === 1 ? (/[a-z]/i.test(key) ? 'Key' + key.toUpperCase() : 'Digit' + key) : key;
  // Legacy listeners (old jQuery keymaps etc.) read e.which/e.keyCode — the
  // constructor leaves them 0. Chrome derives which from keyCode in the dict;
  // on keypress, which is the charCode.
  const KEYCODE = { Enter:13, Tab:9, Escape:27, Backspace:8, Delete:46, Insert:45, ArrowUp:38, ArrowDown:40, ArrowLeft:37, ArrowRight:39, Home:36, End:35, PageUp:33, PageDown:34, ' ':32, Shift:16, Control:17, Alt:18, Meta:91, CapsLock:20 };
  // A typoed key name ('Entr') would dispatch a keyCode-0 noop and read as
  // success — fail loud, the error doubles as the accepted-keys list.
  if (key.length > 1 && !KEYCODE[key]) throw new Error('unknown key ' + JSON.stringify(key) + ' — named keys: Enter, Tab, Escape, Backspace, Delete, Insert, ArrowUp/Down/Left/Right, Home, End, PageUp, PageDown, or a single character (space = " ")');
  o.keyCode = key.length === 1 ? (/[a-z]/i.test(key) ? key.toUpperCase().charCodeAt(0) : key.charCodeAt(0)) : (KEYCODE[key] || 0);
  // Effect observation (#50, same trap as #23 clicks): Gmail's search box
  // ignores synthetic Enter — no hashchange, no render — while 'pressed'
  // reads as success. Synthetic keys also never trigger browser defaults
  // (text insertion, form submit), so a noop is common. Watch briefly and
  // name the --trusted remedy when nothing moved. Scroll counts: ArrowDown /
  // PageDown on a scroller is a real effect with no DOM mutation.
  // Focus left on an element that is no longer shown (the last click hid it)
  // is Chrome's to move back to <body>, at the next frame — which a
  // background tab may not get for minutes. Read it as <body> already, or
  // that late move counts as THIS action's effect and a dead control reads clean.
  // Through open shadow roots (P97) and same-origin frames (P110):
  // document.activeElement stops at the host and at the <iframe>, so a focus
  // that moved between two fields of one component or one frame read as no
  // move. The scroll of the field's own window too.
  const focusNow = () => { const a = into(document.activeElement); return a && a !== document.body && a.checkVisibility && !a.checkVisibility({ checkVisibilityCSS: true }) ? document.body : a; };
  const scrolled = () => window.scrollY + ',' + el.ownerDocument.defaultView?.scrollY;
  const f0 = focusNow(), u0 = location.href, v0 = el.value, s0 = scrolled();
  // Same as click: a key handler that hides the panel el sits in (Escape)
  // mutates only an ancestor, and focus was never on a non-focusable el.
  const shown = () => !el.checkVisibility || el.checkVisibility({ checkVisibilityCSS: true });
  const shown0 = shown();
  // The same watch as click's: what the key's own handlers change counts
  // wherever it lands, later changes only around el.
  ${EFFECT_SRC}
  const watchTick = ${JSON.stringify(tick || '')};
  ${WATCH_END_SRC}
  // An app handler that submits on Enter starts a navigation that can stay
  // provisional past the window (slow server) — the navigate event marks it
  // at start, same as click; armed before dispatch (it can fire inside it).
  let navigating = false, settle;
  const navSeen = new Promise((r) => { settle = r; });
  const nav = window.navigation;
  const started = (e) => { if (!e.destination?.sameDocument && !e.downloadRequest) gone(); };
  const unarm = () => { removeEventListener('pagehide', gone); nav?.removeEventListener('navigate', started); settle(); };
  const gone = () => { navigating = true; unarm(); };
  addEventListener('pagehide', gone, { once: true });
  nav?.addEventListener('navigate', started);
  el.dispatchEvent(new KE('keydown', o));
  el.dispatchEvent(new KE('keypress', { ...o, charCode: key.length === 1 ? key.charCodeAt(0) : 0 }));
  el.dispatchEvent(new KE('keyup', o));
  await afterDispatch();
  endWatch(unarm);
  await navSeen;
  mo.disconnect();
  if (navigating) return 'pressed ' + keyIn + ' on <' + el.tagName.toLowerCase() + '> — page navigating';
  const effect = mutated || (shown0 && !shown()) || focusNow() !== f0 || location.href !== u0 || el.value !== v0 || scrolled() !== s0;
  return 'pressed ' + keyIn + ' on <' + el.tagName.toLowerCase() + '>' + (effect ? '' : ' — no observable page effect: the app may ignore synthetic keys — retry with --trusted');
})()`;

// click/hover --at x,y (backlog 20): a point of the window in CSS px, as
// measure and shot --crop give them — a canvas, a map or a chart has no
// element under the point to aim at. how 'look' only names what is there (the
// trusted path sends the real input itself); otherwise the page gets made-up
// events at the point, in the frame and the web component that hold it.
const pointAtSrc = (x, y, how) => `(async () => {
  ${DEEPQ}
  ${FRAME_SRC}
  const how = ${JSON.stringify(how)};
  let px = ${Number(x)}, py = ${Number(y)};
  if (!(px >= 0 && py >= 0 && px < innerWidth && py < innerHeight)) throw new Error('(' + px + ', ' + py + ') is outside the window, which is ' + innerWidth + 'x' + innerHeight + ' CSS px: take the point from measure, or from a shot divided by its scale');
  let el = document.elementFromPoint(px, py);
  let otherSite = false;
  for (;;) {
    if (el && (el.tagName === 'IFRAME' || el.tagName === 'FRAME')) {
      let doc = null;
      try { doc = el.contentDocument; } catch {}
      if (!doc?.body) { otherSite = true; break; }
      const [fx, fy] = frameCorner(el);
      px -= fx; py -= fy;
      el = doc.elementFromPoint(px, py);
      continue;
    }
    const inner = el && shadowOf(el)?.elementFromPoint(px, py);
    if (inner && inner !== el) { el = inner; continue; }
    break;
  }
  if (!el) throw new Error('nothing at (' + ${Number(x)} + ', ' + ${Number(y)} + ')');
  const what = '<' + el.localName + (el.id ? '#' + el.id : '') + '>' + (otherSite ? ' from another website' : '');
  if (how === 'look') return what;
  if (otherSite) throw new Error('(' + ${Number(x)} + ', ' + ${Number(y)} + ') is inside ' + what + ': a made-up event stays outside such a frame — add --trusted for a real ' + (how === 'hover' ? 'pointer' : 'click'));
  const right = how === 'right';
  const o = { bubbles: true, cancelable: true, composed: true, clientX: px, clientY: py, button: right ? 2 : 0, buttons: right ? 2 : 1 };
  if (how === 'hover') {
    for (const t of ['pointerover', 'mouseover', 'pointermove', 'mousemove']) el.dispatchEvent(new (t.startsWith('pointer') ? PointerEvent : MouseEvent)(t, { ...o, buttons: 0 }));
    return 'hovered at (' + ${Number(x)} + ', ' + ${Number(y)} + ') on ' + what;
  }
  const pair = (detail) => {
    el.dispatchEvent(new PointerEvent('pointerdown', o));
    el.dispatchEvent(new MouseEvent('mousedown', { ...o, detail }));
    el.dispatchEvent(new PointerEvent('pointerup', { ...o, buttons: 0 }));
    el.dispatchEvent(new MouseEvent('mouseup', { ...o, buttons: 0, detail }));
    el.dispatchEvent(new MouseEvent(right ? 'contextmenu' : 'click', { ...o, buttons: 0, detail }));
  };
  pair(1);
  if (how === 'dbl') { pair(2); el.dispatchEvent(new MouseEvent('dblclick', { ...o, buttons: 0, detail: 2 })); }
  return 'clicked at (' + ${Number(x)} + ', ' + ${Number(y)} + ') on ' + what + (how === 'dbl' ? ' (double)' : right ? ' (right)' : '');
})()`;

const hoverSrc = (target) => `(async () => {
  ${DEEPQ}
  ${FRAME_SRC}
  const sel = ${JSON.stringify(target)};
  const el = mustQuery(sel);
  const { cx, cy, x, y } = aim(el, sel);
  ${CURSOR_SRC}
  showCursor(x, y, false);
  const o = { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy };
  // Nothing moved after it (backlog 4): a menu that opens on CSS :hover
  // can't be opened by events, and the answer read as if it had.
  let moved = false;
  const ours = (n) => !!(n?.nodeType === 1 ? n : n?.parentElement)?.closest?.('[id^="bridge-"]');
  const mo = new MutationObserver((ms) => { if (ms.some((m) => !ours(m.target))) moved = true; });
  // Each root the element sits in (a web component's shadow root, a frame's
  // document, the page): a change inside a root is not seen from outside it (review).
  const rootsOf = (e) => { const out = []; for (let n = e, r; n && (r = n.getRootNode()); n = r.nodeType === 11 ? r.host : r !== document ? r.defaultView?.frameElement : null) out.push(r); return out; };
  const watchRoots = (mo, els) => { for (const r of new Set(els.flatMap(rootsOf))) mo.observe(r.nodeType === 9 ? r.documentElement : r, { childList: true, subtree: true, attributes: true, characterData: true }); };
  watchRoots(mo, [el]);
  el.dispatchEvent(new PointerEvent('pointerover', o));
  el.dispatchEvent(new MouseEvent('mouseover', o));
  el.dispatchEvent(new MouseEvent('mouseenter', { ...o, bubbles: false }));
  el.dispatchEvent(new PointerEvent('pointermove', o));
  el.dispatchEvent(new MouseEvent('mousemove', o));
  await new Promise((r) => setTimeout(r, 350));
  if (!moved) moved = mo.takeRecords().some((m) => !ours(m.target));
  mo.disconnect();
  return 'hovered ' + sel + (moved ? '' : ' — no observable page effect: the app may ignore synthetic hovers — retry with --trusted');
})()`;

// The browser's own drag and drop (draggable="true"): only real input starts
// it, so a synthetic drag there is never right (backlog 4).
const nativeDragSrc = (from) => `(() => {
  ${DEEPQ}
  const el = mustQuery(${JSON.stringify(from)});
  return !!el.closest('[draggable="true"]');
})()`;
const NATIVE_DRAG = "the page uses the browser's own drag and drop, which only real input starts, so this drag was sent as real input (--trusted)";
// Real input the agent never asked for, refused with nothing sent (a cloud
// link's page holds an off-limits frame; a hidden tab focus emulation can't
// bring in front): the refusal's "run it again without --trusted" named a flag
// the agent never gave, and every retry ended the same (review L5).
const NATIVE_DRAG_UNSENT = "the page uses the browser's own drag and drop, which only real input starts, and real input was refused here with nothing sent, so this drag went as synthetic input, which such a page may ignore. Real input was refused: ";

// Drag one element onto another: a real pointerdown, interpolated pointermove
// steps dispatched on the element under the pointer (dnd-kit/Sortable hit-test
// that way), pointerup at the destination. Synthetic — legacy HTML5 DnD needs
// a constructed DataTransfer (an eval recipe), and isTrusted-checking apps
// (canvas tools) ignore this entirely.
const dragSrc = (from, to) => `(async () => {
  ${DEEPQ}
  ${FRAME_SRC}
  const sel = ${JSON.stringify(from)}, sel2 = ${JSON.stringify(to)};
  const el = mustQuery(sel);
  const el2 = mustQuery(sel2);
  // top-document coords (aim's x/y), so the interpolated path, the cursor and
  // the move targets are all in one coordinate system. Scrolling to el2 can
  // move el, so el is read again last, without scrolling.
  aim(el, sel);
  const { x: x2, y: y2 } = aim(el2, sel2);
  const { x: x1, y: y1 } = aim(el, sel, true);
  ${CURSOR_SRC}
  showCursor(x1, y1, false);
  const mk = (type, x, y) => new PointerEvent(type, { bubbles: true, cancelable: true, composed: true, pointerId: 1, isPrimary: true, clientX: x, clientY: y });
  let moved = false;
  const ours = (n) => !!(n?.nodeType === 1 ? n : n?.parentElement)?.closest?.('[id^="bridge-"]');
  const mo = new MutationObserver((ms) => { if (ms.some((m) => !ours(m.target))) moved = true; });
  // Each root the element sits in (a web component's shadow root, a frame's
  // document, the page): a change inside a root is not seen from outside it (review).
  const rootsOf = (e) => { const out = []; for (let n = e, r; n && (r = n.getRootNode()); n = r.nodeType === 11 ? r.host : r !== document ? r.defaultView?.frameElement : null) out.push(r); return out; };
  const watchRoots = (mo, els) => { for (const r of new Set(els.flatMap(rootsOf))) mo.observe(r.nodeType === 9 ? r.documentElement : r, { childList: true, subtree: true, attributes: true, characterData: true }); };
  watchRoots(mo, [el, el2]);
  el.dispatchEvent(mk('pointerdown', x1, y1));
  el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: x1, clientY: y1 }));
  for (let i = 1; i <= 8; i++) {
    const x = x1 + ((x2 - x1) * i) / 8, y = y1 + ((y2 - y1) * i) / 8;
    showCursor(x, y, false);
    // pierceFromPoint: a path across an iframe must move inside the frame
    // (its own listeners), not stop at the <iframe> element in the top doc
    pierceFromPoint(x, y)?.dispatchEvent(mk('pointermove', x, y));
    await new Promise((res) => setTimeout(res, 16));
  }
  // a cross-document drop goes to the element the agent named — the top doc's
  // elementFromPoint can't reach inside the frame
  const dst = el2.ownerDocument === document ? (document.elementFromPoint(x2, y2) || el2) : el2;
  dst.dispatchEvent(mk('pointerup', x2, y2));
  dst.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: x2, clientY: y2 }));
  // A drop nothing reacted to answered "dragged" (backlog 4: a sorted list
  // stayed as it was, and the agent found out at its next snap).
  await new Promise((r) => setTimeout(r, 350));
  if (!moved) moved = mo.takeRecords().some((m) => !ours(m.target));
  mo.disconnect();
  return 'dragged ' + sel + ' onto ' + sel2 + (moved ? '' : ' — no observable page effect: the app may ignore synthetic drags — retry with --trusted');
})()`;

// Instant (not CSS-smooth) scrolling, so the position readback is true even on
// pages with scroll-behavior: smooth. up/down page by 85% of the scroller.
// App shells (Linear, Gmail) scroll an inner panel, not the window — when the
// document itself can't move, scroll the tallest visible overflow panel instead.
const MAIN_SCROLLER = `
  const mainScroller = () => {
    let scroller = document.scrollingElement || document.documentElement;
    if (scroller.scrollHeight <= scroller.clientHeight + 8) {
      let best = null;
      for (const el of document.querySelectorAll('*')) {
        const cs = getComputedStyle(el);
        if ((cs.overflowY === 'auto' || cs.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 8 && el.clientHeight > 100) {
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.height > 0 && (!best || el.clientHeight > best.clientHeight)) best = el;
        }
      }
      if (best) scroller = best;
    }
    return scroller;
  };
  const scrollerName = (s) => s === document.scrollingElement || s === document.documentElement || s === document.body ? 'window' : '<' + s.tagName.toLowerCase() + (s.id ? '#' + s.id : '') + '>';
`;
const scrollSrc = (what) => `(() => {
  ${DEEPQ}
  ${MAIN_SCROLLER}
  const what = ${JSON.stringify(what)};
  const o = { behavior: 'instant' };
  if (!['top', 'bottom', 'up', 'down'].includes(what)) {
    const el = mustQuery(what);
    el.scrollIntoView({ ...o, block: 'center' });
    return 'scrolled ' + what + ' into view';
  }
  const scroller = mainScroller();
  const isWin = scroller === document.scrollingElement || scroller === document.documentElement || scroller === document.body;
  const y0 = Math.round(scroller.scrollTop);
  const d = Math.round((isWin ? innerHeight : scroller.clientHeight) * 0.85);
  if (what === 'top') scroller.scrollTo({ ...o, top: 0 });
  else if (what === 'bottom') scroller.scrollTo({ ...o, top: scroller.scrollHeight });
  else scroller.scrollTo({ ...o, top: scroller.scrollTop + (what === 'up' ? -d : d) });
  const y1 = Math.round(scroller.scrollTop);
  const name = scrollerName(scroller);
  return 'scrolled ' + what + ' ' + name + ' (' + y0 + ' → ' + y1 + ')' + (y1 !== y0 ? '' : ' — nothing moved (at the end, or no scrollable content)');
})()`;

// scroll --until (backlog 14): the page (down|bottom) or a box (@ref|css) to
// its end, again and again, until the text is on the page; then the text into
// view. A list that loads 30 rows a scroll cost a scroll and a look for every
// 30 rows. Ends when the text shows, when the box stopped growing twice, or
// after 20 s (run it again to go on). It goes a screen at a time and looks
// after each step: a list that draws only the rows on screen never shows the
// rows a jump to its end passes (review). down|bottom pick the scroller again
// when theirs did not grow: a background tab's list fills only once the page
// draws, so at the first look the window was the only thing that scrolled.
const scrollUntilSrc = (what, until) => `(async () => {
  ${DEEPQ}
  ${MAIN_SCROLLER}
  const what = ${JSON.stringify(what)}, until = ${JSON.stringify(until)};
  const text = () => { const b = document.getElementById('bridge-banner'); const t = document.body?.innerText || ''; return b ? t.replace(b.innerText, '') : t; };
  const page = what === 'down' || what === 'bottom';
  let box = page ? mainScroller() : mustQuery(what);
  let name = page ? scrollerName(box) : what;
  const t0 = Date.now();
  // rounds counts the scrolls of the scroller in use; a scroller left for
  // another one (the window, at the first look of a background tab: it did
  // not grow) is said apart, so each count is of what it names (review).
  let rounds = 0, still = 0, nb, before = '', grewHere = false;
  const scrolls = (r) => r + ' scroll' + (r === 1 ? '' : 's');
  // A page sees its list's end come into view only on a drawn frame: where
  // few are drawn (a background tab on Linux, 1 to 4 a second) the end left
  // the view and came back between two of them, and nothing loaded. Each wait
  // ends at the next frame, or at its time when no frame comes.
  const frame = (ms) => new Promise((r) => { setTimeout(r, ms); if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => r()); });
  while (!text().includes(until)) {
    if (Date.now() - t0 > 20000) throw new Error('"' + until + '" is not on the page after ' + scrolls(rounds) + ' of ' + name + ' in 20 s' + (still || !rounds ? '' : ', and it was still growing') + before + ' — run the same command again to go on');
    const h0 = box.scrollHeight, y0 = box.scrollTop, view = box.clientHeight || innerHeight;
    box.scrollTo({ top: y0 + Math.round(view * 0.85), behavior: 'instant' });
    rounds++;
    if (box.scrollTop > y0 + 1 && box.scrollTop + view < box.scrollHeight - 2) { await frame(100); continue; }
    const grew = await new Promise((done) => {
      const t1 = Date.now();
      const tick = () => (box.scrollHeight > h0 || text().includes(until) ? done(true) : Date.now() - t1 > 1500 ? done(false) : frame(100).then(tick));
      tick();
    });
    if (grew) { still = 0; grewHere = true; await frame(1000); }
    else if (page && (nb = mainScroller()) !== box) { before += '; before it, ' + name + (grewHere ? ' stopped growing after ' : ' did not grow in ') + scrolls(rounds); box = nb; name = scrollerName(box); rounds = 0; still = 0; grewHere = false; }
    else if (++still < 2) { box.scrollTo({ top: Math.max(0, box.scrollTop - view), behavior: 'instant' }); await frame(1000); }
    else throw new Error('"' + until + '" is not on the page: ' + name + ' stopped growing after ' + scrolls(rounds) + ' (its end, or the page loads no more)' + before + ' — check the text against snap <match> --text');
  }
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode(); n; n = walk.nextNode())
    if (n.nodeValue.includes(until) && !n.parentElement?.closest('#bridge-banner')) { n.parentElement?.scrollIntoView({ behavior: 'instant', block: 'center' }); break; }
  return 'scrolled ' + name + ' ' + rounds + ' time' + (rounds === 1 ? '' : 's') + ' until "' + until + '" showed, and brought it into view' + before;
})()`;

// A hidden tab's page holds back what loads as it is scrolled (backlog 14:
// four scrolls of an empty list before the agent found emulate focus). Said
// once per tab, under the first scroll there.
const ASLEEP = 'this tab is in the background, where pages often hold back what loads as you scroll (long lists, images, animations): if nothing new shows, scroll <match> <down|@box> --until "<text>" runs under focus emulation, or run emulate <match> focus once for several steps';

// Mutation-driven wait (puppeteer `polling: 'mutation'` style): the predicate
// re-runs on every mutation batch (microtask latency) instead of a fixed
// 150ms sleep; a slow interval backstops changes that mutate nothing.
// Page text minus the pill: the banner narrates commands ('waiting for X'),
// so a naive body.innerText read self-matches 'wait --text X' instantly and
// feeds Nano bridge UI instead of page content. String subtraction is
// bulletproof-enough here — worst case is a no-op replace (old behavior).
const PAGE_TEXT = `(()=>{const b=document.getElementById('bridge-banner');const t=document.body?.innerText||'';return b?t.replace(b.innerText,''):t})()`;

const waitSrc = ({ selector, text, timeout }) => `(async () => {
  ${DEEPQ}
  const sel = ${JSON.stringify(selector || null)}, text = ${JSON.stringify(text || null)}, timeout = ${Number(timeout) || 10000};
  const t0 = Date.now();
  const check = () => {
    if (sel) {
      const el = deepQuery(sel);
      if (el) { const r = el.getBoundingClientRect(); if (r.width > 0 && r.height > 0) return 'found ' + sel; }
    }
    if (text && (${PAGE_TEXT}).includes(text)) return 'found text ' + JSON.stringify(text);
    return null;
  };
  const first = check();
  if (first) return first;
  await new Promise((resolve) => {
    const done = () => { try { mo.disconnect(); } catch {} clearInterval(iv); resolve(); };
    const tryDone = () => { if (check() || Date.now() - t0 >= timeout) done(); };
    const mo = new MutationObserver(tryDone);
    mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
    const iv = setInterval(tryDone, 200);
  });
  const r = check();
  if (r) return r;
  throw new Error('timeout after ' + timeout + 'ms waiting for ' + (sel || JSON.stringify(text)) + ' — if the page is still loading, wait again; otherwise snap the tab to see what it shows instead');
})()`;

// wait --js: poll a page expression until truthy and return its value — the
// in-page replacement for agents' sleep-inside-eval and shell polling loops.
// Same mutation-driven cadence as waitSrc; an async predicate never overlaps
// itself, and a throwing one counts as falsy (its last error names a timeout).
const waitJsSrc = ({ js, timeout }) => `(async () => {
  const pred = async () => (
${js}
  );
  const timeout = ${Number(timeout) || 10000}, t0 = Date.now();
  let last = null, lastErr = null, busy = false;
  const check = async () => {
    if (busy) return false;
    busy = true;
    try { last = await pred(); lastErr = null; } catch (e) { last = null; lastErr = e; } finally { busy = false; }
    return !!last;
  };
  const shape = (v) => (typeof Element !== 'undefined' && v instanceof Element ? 'found <' + v.tagName.toLowerCase() + '>' : v === true ? 'condition met' : v);
  if (await check()) return shape(last);
  const met = await new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (settled) return; settled = true; try { mo.disconnect(); } catch {} clearInterval(iv); clearTimeout(to); resolve(v); };
    const tick = async () => { if (await check()) done(true); };
    const mo = new MutationObserver(tick);
    mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
    const iv = setInterval(tick, 200);
    const to = setTimeout(() => done(false), Math.max(0, timeout - (Date.now() - t0)));
  });
  if (met) return shape(last);
  let lastV;
  try { lastV = JSON.stringify(last); } catch { lastV = String(last); }
  throw new Error('timeout after ' + timeout + 'ms waiting for the --js condition' + (lastErr ? ' — it last threw: ' + (lastErr.message || String(lastErr)) : ' (last value: ' + String(lastV).slice(0, 100) + ')'));
})()`;

// Post-action settle (chrome-devtools-mcp style): resolves once the DOM has
// been quiet for 100ms, capped at 3s — a --diff observation then reads the
// finished state instead of a half-updated page.
const SETTLE_SRC = `(async () => {
  // The bridge's own UI mutates the DOM on a schedule (pill ticker every 5s,
  // cursor ripple, grid) — a settle that counts it can never reach 100ms of
  // quiet on a driven tab and every --diff observation eats the full 3s cap.
  const BRIDGE_SEL = '#bridge-banner, #bridge-grid, #bridge-cursor, link[data-bridge-made]';
  const inBridge = (n) => {
    const el = n.nodeType === 1 ? n : n.parentElement; // characterData mutations target text nodes
    return !!el?.closest?.(BRIDGE_SEL);
  };
  const t0 = Date.now();
  await new Promise((resolve) => {
    const done = () => { try { mo.disconnect(); } catch {} clearTimeout(t); clearInterval(iv); resolve(); };
    let t = null;
    const mo = new MutationObserver((muts) => {
      if (Date.now() - t0 >= 3000) return done();
      if (muts.some((m) => !inBridge(m.target) || [...m.addedNodes, ...m.removedNodes].some((n) => !inBridge(n)))) {
        clearTimeout(t);
        t = setTimeout(done, 100);
      }
    });
    mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
    t = setTimeout(done, 100);
    const iv = setInterval(() => { if (Date.now() - t0 >= 3000) done(); }, 500);
  });
  return 'settled ' + Math.round(Date.now() - t0) + 'ms';
})()`;

// Experimental: answer a question about the page with Chrome's built-in
// Gemini Nano (Prompt API) — local, so page text never leaves the machine and
// costs no cloud tokens. Quality ceiling is a small on-device model: use as a
// pre-filter ("does this page mention X?"), never as ground truth.
// ponytail: 3000-char page cap stays under Nano's default input quota; if real
// use needs whole-page Q&A, chunk + map-reduce is the upgrade path.
const NANO_GUARD = `if (typeof LanguageModel === 'undefined') throw new Error('no Prompt API in this Chrome (needs 148+) — developer.chrome.com/docs/ai/get-started');
  const avail = await LanguageModel.availability();
  if (avail !== 'available') throw new Error('Gemini Nano not ready (availability: ' + avail + ') — the first LanguageModel.create() downloads it (several GB), then ask works. No bridge command starts that download: the user runs await LanguageModel.create() once in the DevTools console of any page. Chrome offers the model only on a desktop computer with at least 22 GB free on the disk that holds the Chrome profile, and more than 4 GB of video memory or 16 GB of RAM with 4 CPU cores; "unavailable" means this computer is not one: developer.chrome.com/docs/ai/prompt-api');`;

const askSrc = (question) => `(async () => {
  ${NANO_GUARD}
  const text = (${PAGE_TEXT}).replace(/\\s+/g, ' ').trim().slice(0, 3000);
  const session = await LanguageModel.create();
  try {
    return await session.prompt('Answer from this page text. Page ' + location.href + ':\\n' + text + '\\n\\nQuestion: ' + ${JSON.stringify(question)});
  } finally {
    session.destroy();
  }
})()`;

// Nano over text the service worker already holds (console logs) — the page
// only lends its LanguageModel; the content rides in as a string literal.
const nanoSrc = (context, question) => `(async () => {
  ${NANO_GUARD}
  const session = await LanguageModel.create();
  try {
    return await session.prompt(${JSON.stringify(context + '\n\nQuestion: ' + question)});
  } finally {
    session.destroy();
  }
})()`;

// In-page fetch riding the logged-in session: the request runs in the page
// (credentials: include), so the cookies ride it. Body capped at 512KB — a
// bigger body belongs in --out, and an unbounded one would ride the WS frame
// regardless. Binary comes back base64 (a JS string can't hold the bytes
// honestly); the CLI decodes it into --out. headers = --header/--csrf extras
// (#43): session APIs like LinkedIn Voyager reject a bare fetch on its CSRF
// check — the session cookie rides, but the csrf-token header must too.
const fetchSrc = (url, headers) => `(async () => {
  const res = await fetch(${JSON.stringify(url)}, { credentials: 'include', headers: ${JSON.stringify(headers || {})} });
  const ct = res.headers.get('content-type') || '';
  if (!/text|json|xml|javascript|csv/i.test(ct)) {
    const buf = new Uint8Array(await res.arrayBuffer());
    let bin = '';
    for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    return { url: res.url, status: res.status, ct, binary: true, body: btoa(bin).slice(0, 700_000), truncated: buf.length > ${BODY_CAP} };
  }
  const body = await res.text();
  return { url: res.url, status: res.status, ct, binary: false, body: body.slice(0, ${BODY_CAP}), truncated: body.length > ${BODY_CAP} };
})()`;

// One function injected into the page's MAIN world (where snap's refs live).
// A function, unlike a string of code, needs no eval, so a page's CSP can't
// refuse it.
// patient: waits as long as the page takes, a page's own question box too (a
// step's last read, which takes its wrappers down once the page runs again).
async function injectMain(tabId, func, args, patient) {
  try {
    const run = chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func, args });
    return await (patient ? run : notBehindQuestion(tabId, run));
  } catch (e) {
    // After a debugger session dies EXTERNALLY (infobar cancel, DevTools
    // opening, a debugger-hostile page like console.cloud.google.com),
    // Chrome leaves the tab reporting its http(s) URL while injection fails
    // as if the document were another extension's page — every command then
    // dies with Chrome's misleading error (a reload may not clear it; a new
    // tab does). Name it and the remedy instead (STUCK_TAB). A tab genuinely ON another extension's page keeps the
    // original error (its URL is chrome-extension://).
    if (/Cannot access a chrome-extension:\/\/ URL/.test(String(e))) {
      const url = (await chrome.tabs.get(tabId).catch(() => null))?.url || '';
      if (/^https?:/.test(url)) throw new Error(STUCK_TAB);
    }
    throw e;
  }
}

// A page that shows its own question box (alert, confirm, prompt) runs no
// script until someone answers it: every command that runs one waited out the
// server's 70 s and failed (found by hand: snap behind an alert a timer
// opened). The normal path costs one timer. A script that has not answered
// within QUESTION_LOOK_MS is looked into: a page still loading is waited for
// as before (a command's script runs once the page is parsed); otherwise a tiny
// script in the extension's own world, run at once (injectImmediately: not at
// the page's document_idle, which a loading page read as "runs no script" and
// sent the agent to nav away from a POST in flight: review), tells a page that
// is only slow (an await: it runs it) from one that runs none. A question a
// debugger session saw open is named at the first such look; one it did not
// see, after two. No debugger here: dialog attaches its own, and says when
// Chrome lets it answer only through nav.
// The command's own script stays queued in the page and runs once it is free.
const QUESTION_LOOK_MS = 3000;
async function notBehindQuestion(tabId, run) {
  const LOOK = Symbol('look');
  const t0 = Date.now();
  run.catch(() => {}); // given up on below: its own end is no unhandled rejection
  for (let blocked = 0; ; ) {
    let t;
    const r = await Promise.race([run, new Promise((done) => (t = setTimeout(done, QUESTION_LOOK_MS, LOOK)))]);
    clearTimeout(t);
    if (r !== LOOK) return r;
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    const alive = tab?.status === 'loading' || !!tab?.pendingUrl || (await Promise.race([chrome.scripting.executeScript({ target: { tabId }, injectImmediately: true, func: () => true }).then(() => true, () => true), new Promise((done) => setTimeout(done, 1000, false))]));
    if (alive) {
      blocked = 0;
      continue;
    }
    // Known only while a session is on the tab: it hears the question close too.
    const seen = (cdpRefs.get(tabId) || 0) > 0 && dialogShowing.get(tabId);
    if (!seen && ++blocked < 2) continue;
    const e = new Error();
    e.held = { seen, s: Math.round((Date.now() - t0) / 1000) };
    e.message = heldSays(e.held, true);
    // What a step that made the page ask says beside its answer (watchedRun).
    e.question = seen ? `the page asked ${quoteQ(seen.message)} (${seen.type})` : 'the page opened what looks like a pop-up question (it has run no script since the step)';
    throw e;
  }
}
// acted: the held script is the command's own work (an action, an eval, a
// read): it still runs once the page is free. Not: a read an action makes
// before it acts (the --diff baseline, --trusted's aim), so the action itself
// was never sent and "it then runs" was false (review).
function heldSays({ seen, s }, acted) {
  const runs = acted ? 'so this command has not finished: it runs once the page is free (snap <match> before running it again)' : 'so this command stopped before it acted: nothing was done (run it again once the page is free)';
  return seen
    ? `the page shows a pop-up question ${quoteQ(seen.message)} (${seen.type}) and runs no script until it is answered, ${runs} — ${DIALOG_NEXT(seen.type)}`
    : `the page has run no script for ${s} s, ${runs}. Most likely the page shows a pop-up question (alert, confirm, prompt) — ${DIALOG_NEXT()} — or a script is busy there (the page's own, or this command's): wait, or reload the page: nav <match> <its url>`;
}
const notActed = (e) => {
  if (e?.held) {
    e.message = heldSays(e.held, false);
    e.notActed = true;
  }
  throw e;
};

// --- snap --text ---------------------------------------------------------------
// The page's visible text, for what the tree leaves out (paragraphs, messages,
// table cells). pageText runs in the page as a FUNCTION (injectMain), never
// through runEval: on a strict-CSP page (GitHub, HN, MDN) runEval falls back to
// the debugger, and reading an article must not show Chrome's debugger bar.
// So it can't embed DEEPQ (a string) and resolves its scope itself.
// ponytail: an @ref is checked for gone/hidden, not for a changed role+name as
// deepQuery does (roleOf/nameOf live in the string scripts); a node reused for
// another row reads that row's text. Move REFKEY_SRC to functions if it bites.
const TEXT_PART = 20000;
function pageText(scope, miss) {
  try {
    const deep = (sel, root) => {
      const hit = root.querySelector(sel);
      if (hit) return hit;
      for (const el of root.querySelectorAll('*')) {
        let inner = null;
        if (el.shadowRoot) inner = deep(sel, el.shadowRoot);
        else if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
          try {
            if (el.contentDocument?.body) inner = deep(sel, el.contentDocument.body);
          } catch {} // cross-origin
        }
        if (inner) return inner;
      }
      return null;
    };
    let root = document.body;
    if (scope && scope.startsWith('@')) {
      root = window.__bridgeRefs?.[scope.slice(1)] || null;
      if (root && (!root.isConnected || (root.checkVisibility && !root.checkVisibility({ checkVisibilityCSS: true })))) root = null;
      if (!root) return { error: 'scope not found: ' + scope + (window.__bridgeRefs ? miss.rerender : miss.nav) };
    } else if (scope) {
      root = deep(scope, document);
      // #68, as in the tree's scope: [role=dialog] can't match a native <dialog>
      const m = !root && scope.match(/^\[role=([\w-]+)\]$/);
      if (m) root = deep(m[1] + ', ' + scope, document);
      if (!root) return { error: 'scope not found: ' + scope + miss.css };
      // Inside something that is not shown (a closed modal's inner node): the
      // walk below sees only the scope's own style, not its ancestors'.
      // display: contents has no box of its own, so the test can't judge it.
      if (getComputedStyle(root).display !== 'contents' && root.checkVisibility && !root.checkVisibility()) return { text: '' };
    }
    if (!root) return { text: '' };

    const out = [];
    let last = '\n'; // the last character written
    let owed = 0; // line breaks owed before the next text: 1 after a block, 2 after a paragraph
    let cells = 0; // table cells ended on this line: the next text follows one tab for each, so an empty cell keeps its column
    const brk = (n) => {
      if (!n) return;
      if (n > owed) owed = n;
      cells = 0;
    };
    const put = (s, keep) => {
      if (!keep) {
        s = s.replace(/\s+/g, ' ');
        if (s[0] === ' ' && (owed || cells || /\s/.test(last))) s = s.slice(1);
      }
      if (!s) return;
      if (out.length && owed) out.push('\n'.repeat(owed));
      if (cells) out.push('\t'.repeat(cells));
      owed = 0;
      cells = 0;
      out.push(s);
      last = s[s.length - 1];
    };
    // Not text a person reads on the page: code, field values (snap shows a
    // field's value), fallback content, an icon's title.
    const SKIP = /^(script|style|noscript|template|textarea|select|canvas|video|audio|title|desc)$/i;
    const walk = (node, shown, keep) => {
      if (node.nodeType === 3) {
        if (shown) put(node.data, keep);
        return;
      }
      if (node.nodeType !== 1) return;
      const el = node;
      const tag = el.tagName;
      if (SKIP.test(tag) || el.id === 'bridge-banner' || el.id === 'bridge-grid' || el.id === 'bridge-cursor') return;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.contentVisibility === 'hidden') return;
      // visibility is per element: a visible child of a hidden parent shows
      const vis = cs.visibility === 'visible';
      if (tag === 'BR') {
        if (vis) {
          owed = Math.min(owed + 1, 2);
          cells = 0;
        }
        return;
      }
      if (tag === 'IFRAME' || tag === 'FRAME') {
        if (!vis) return;
        let doc = null;
        try {
          doc = el.contentDocument;
        } catch {} // cross-origin
        const src = (el.getAttribute('src') || '').slice(0, 100);
        brk(1);
        if (doc?.body) {
          put('[frame' + (src ? ' ' + src : '') + ']', true);
          brk(1);
          walk(doc.body, true, false);
        } else put('[frame' + (src ? ' ' + src : '') + " — another website's frame, not read; open its address in a tab to read it]", true);
        brk(1);
        return;
      }
      const isCell = cs.display === 'table-cell';
      const lines = isCell || /^(inline|contents|ruby)/.test(cs.display) ? 0 : /^(P|H[1-6])$/.test(tag) ? 2 : 1;
      brk(lines);
      const pre = /^(pre|break-spaces)/.test(cs.whiteSpace);
      let kids = el.childNodes;
      if (tag === 'DETAILS' && !el.open) kids = [...el.children].filter((c) => c.tagName === 'SUMMARY').slice(0, 1);
      else if (tag === 'SLOT') {
        const given = el.assignedNodes({ flatten: true });
        if (given.length) kids = given;
      } else if (el.shadowRoot) kids = el.shadowRoot.childNodes;
      for (const c of kids) walk(c, vis, pre);
      brk(lines);
      if (isCell) cells++;
    };
    walk(root, true, false);
    return { text: out.join('').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim() };
  } catch (e) {
    return { error: String(e?.message || e) };
  }
}

// A PDF in a tab is Chrome's viewer: no page text, no elements (backlog 18:
// "no visible text — the page may still be loading", and the agent spent 20
// calls on screenshots). Asked only when a read came back empty.
async function pdfIn(tabId) {
  if ((await injectMain(tabId, () => document.contentType).catch(() => null))?.[0]?.result !== 'application/pdf') return null;
  const url = (await chrome.tabs.get(tabId).catch(() => null))?.url || '<its url>';
  const q = (u) => JSON.stringify(u); // always quoted: zsh reads a bare ? as a pattern
  return `this tab shows a PDF, which has no page text or elements to read. Save it: fetch <match> ${q(url)} --out file.pdf, then read the file (pdftotext file.pdf -, or your own PDF reader). To look at page N: open ${q(url.split('#')[0] + '#page=N')} (a new tab), then shot`;
}

async function snapText(tabId, msg) {
  const scope = typeof msg.scope === 'string' && msg.scope ? msg.scope : null;
  const r = (await injectMain(tabId, pageText, [scope, { rerender: STALE_RERENDER, nav: STALE_NAV, css: SCOPE_MISS }]))?.[0]?.result;
  if (!r) throw new Error('no injection result');
  if (r.error) throw new Error(r.error);
  const total = r.text.length;
  // quoted as a command line needs it: the next call must parse (a scope like "main .post")
  const where = scope ? ' ' + globalThis.BridgeCommands.shellq(scope) : '';
  if (!total && !scope) {
    const pdf = await pdfIn(tabId);
    if (pdf) throw new Error(pdf);
  }
  if (!total) throw new Error(`no visible text${scope ? ' in ' + scope : ''} — the page may still be loading, or it draws what it shows as images or canvas. Retry shortly (wait <match> --text <something>), or look at it with shot`);
  const from = Number.isInteger(msg.from) && msg.from > 0 ? msg.from : 0;
  if (from >= total) throw new Error(`--from ${from} is past the end: this text has ${total} chars now (a page can change between two parts) — start again: snap <match>${where} --text`);
  let end = Math.min(total, from + TEXT_PART);
  // never half of a two-unit character (an emoji) at the cut
  if (end < total && (r.text.charCodeAt(end - 1) & 0xfc00) === 0xd800) end--;
  const part = r.text.slice(from, end);
  if (end >= total) return part;
  return `${part}\n… cut at ${end} of ${total} chars — next part: snap <match>${where} --text --from ${end}${scope ? '' : ', or scope it: snap <match> <css|@ref> --text'}`;
}

// --- eval machinery -----------------------------------------------------------
// Errors are caught in-page and returned as data so the caller sees the real
// failure (e.g. CSP EvalError) instead of a null result.
async function runEval(tabId, code, world) {
  // /cmd is a public entry point that bypasses the grammar's refusal — a raw
  // {world:'ISOLATED'} must not silently get page-world execution.
  if (world !== undefined && world !== 'auto' && world !== 'MAIN')
    throw new Error(`world ${JSON.stringify(world)} is not supported: caller code runs in the page's main world (Chrome MV3 can't eval in an extension's isolated world) — drop --world / the world field`);
  const injected = (src) => {
    try {
      eval('');
    } catch (e) {
      if (e instanceof EvalError) return { blocked: true };
      return { ok: false, error: String(e) };
    }
    try {
      const value = eval(src);
      if (value && typeof value.then === 'function') {
        return value.then(
          (v) => ({ ok: true, value: v === undefined ? null : v }),
          // e.message, not String(e): String(Error) re-includes 'Error:', so
          // wait timeouts read 'async: Error: timeout after…' (stress-finding)
          (e) => ({ ok: false, error: `async: ${e?.message || String(e)}` })
        );
      }
      return { ok: true, value: value === undefined ? null : value };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  };
  // Caller code runs in the page's MAIN world. Never the ISOLATED world: MV3
  // pins content scripts to the extension's own CSP (no unsafe-eval) on every
  // page, so an eval there always failed — the ladder used to try it first
  // anyway (one wasted injection per tab) and `--world isolated` could only
  // error; both are gone. On page-CSP failure fall through to CDP.
  const r = (await injectMain(tabId, injected, [code]))?.[0]?.result;
  if (r?.blocked !== true) {
    if (!r) throw new Error('no injection result');
    if (r.ok === false) throw new Error(r.error);
    return r.value;
  }

  // Page CSP blocks eval() in the MAIN world; CDP Runtime.evaluate is exempt.
  await attachDbg(tabId);
  try {
    // A strict-CSP page (HN, MDN, GitHub) routes every action here, and a
    // link click tears the context down before CDP's reply lands: Chrome
    // rejects with 'Inspected target navigated or closed' although the code
    // ran — a raw error an agent reads as "retry" (double click). Tag it.
    const res = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
      // Block-wrapped (#48): bare Runtime.evaluate runs at GLOBAL scope, so a
      // snippet's top-level const/let leak into the global lexical environment
      // and re-running the same snippet dies on 'Identifier already declared'.
      // A block's completion value is still its last statement's, so results
      // are unchanged; var and window.* assignments still set globals — only
      // let/const are scoped to the call (the scripting-world paths never
      // leaked: their eval runs inside the injected function).
      expression: '{\n' + code + '\n}',
      awaitPromise: true,
      returnByValue: true,
    }).catch((e) => {
      if (!/Inspected target navigated or closed/.test(String(e?.message || e))) throw e;
      const err = new Error('the page navigated while the command ran (after dispatch) — inspect the tab (tabs <match> / snap) before retrying');
      err.navigated = true;
      throw err;
    });
    if (res.exceptionDetails) {
      const ex = res.exceptionDetails;
      // ex.text already carries the message for uncaught errors ('Uncaught
      // (in promise) Error: <msg>') and description repeats it before the
      // stack — append only the stack tail in that case, not the message
      // twice. CRs normalized: a bare \r overwrites earlier lines in a
      // terminal and the error reads as its own last stack frame (#27).
      const desc = (ex.exception?.description || '').replace(/\r\n?/g, '\n');
      const head = desc.split('\n')[0];
      const tail = desc && ex.text.endsWith(head) ? desc.slice(head.length) : desc ? ' ' + desc : '';
      throw new Error(`cdp: ${ex.text}${tail}`.trim());
    }
    return res.result.value === undefined ? null : res.result.value;
  } finally {
    await detachDbg(tabId);
  }
}

// --- --diff on actions: observe in the same round trip ----------------------
// The core agent loop collapses from click → wait → snap --diff (3 shell
// calls, ~1s harness round trip each) to `click <match> @e3 --diff` (1 call):
// settle, then diff-snap, appended to the action result. playwright-mcp and
// BrowserMCP return a post-action snapshot with every action for the same
// reason; a diff costs fewer tokens than the full snap it replaces.
// sawChange: the page-side watch of a synthetic click or press saw the page change (its line carries no "no observable page effect").
async function observeDiff(tabId, actionResult, url0, doc0, wall0, sawChange = false) {
  try {
    const url = () => chrome.tabs.get(tabId).then((t) => t.url).catch(() => null);
    const acted = () => actionResult.replace(/ — no observable page effect: the app may ignore synthetic \w+ — retry with --trusted/, '');
    // The walls the action brought: what the scan reads now, less what it read
    // before the action (wall0). A wall that was already on the page is not
    // the action's result: a reCAPTCHA badge frame, or an article that says
    // "rate limit", answered needs_human or blocked to every action that
    // worked, and the agent handed the tab to a person with nothing to do
    // (P46). No reading from before: every wall counts as new.
    const brought = (wall) => {
      const had = wall0?.captcha ? wall0.captcha.split(', ') : [];
      return { captcha: !!wall.captcha && wall.captcha.split(', ').some((name) => !had.includes(name)), block: !!wall.block && !wall0?.block };
    };
    // Navigation verdict: an executeScript on an uncommitted navigation pends
    // FOREVER (open()'s lesson) — wait for the load, then read the NEW page.
    const navVerdict = async (u1) => {
      // Navigation IS the observable effect: the page-side observer's window
      // can close before the commit lands (pagehide fires late), leaving its
      // 'no observable page effect … retry with --trusted' warning on the
      // result right next to 'navigated to' — an agent following it re-clicks
      // a link that worked (#55). The URL change proves the action did
      // something; strip the stale warning.
      await waitForLoad(tabId, 8000, true);
      const offLimits = await offLimitsLanding(tabId);
      if (offLimits) return `succeeded · ${acted()} — navigated to ${offLimits}`;
      const wall = await runEval(tabId, WALL_SRC).catch((e) => { if (e?.held) throw e; return {}; });
      // A pushState route or a #hash link changes the address and keeps the
      // document, with the badge frame it had: only a new document's walls
      // are all new.
      const now = doc0 && (await docId(tabId)) === doc0 ? brought(wall) : { captcha: !!wall.captcha, block: !!wall.block };
      if (now.captcha) return `needs_human · ${acted()} — bot wall: ${wall.captcha} — ${HAND_OFF_BOT}`;
      if (now.block) return `blocked · ${acted()} — ${wall.block}`;
      if (wall.login) return `needs_human · ${acted()} — login/2FA wall — ${HAND_OFF_LOGIN}`;
      const snap = await runEval(tabId, SNAP_SRC(null, false, false));
      return `succeeded · ${acted()} — navigated to ${u1.slice(0, 60)} — fresh snap (refs are new):\n${snap}`;
    };
    // A navigation the action STARTED but the server hasn't answered yet
    // (form POST / link to a slow endpoint — an OAuth consent whose callback
    // does a token exchange) leaves tab.url on the old page: settling and
    // snapping read the unchanged old document as 'uncertain … act again',
    // and acting again double-submits. Wait for the commit instead.
    const navigation = async () => {
      const c = await waitForCommit(tabId, url0, doc0);
      if (c?.committed) return await navVerdict(c.url);
      if (c?.pending) return `succeeded · ${acted()} — navigation to ${c.pending.slice(0, 60)} started, server still hasn't answered after 8s (refs expired) — don't repeat the action; wait <match> --text "<expected>" or snap <match> once it lands`;
      return null; // nothing ever moved (an aborted navigation, a 204) — observe the page as usual
    };
    const t0 = await chrome.tabs.get(tabId).catch(() => null);
    if (/ — page navigating\b/.test(actionResult) || t0?.pendingUrl) {
      const v = await navigation();
      if (v) return v;
      // The navigation was dropped without a new page (204, attachment) — the
      // page-side claim is void; judge the page as usual.
      actionResult = actionResult.replace(/ — page navigating\b/, '');
    }
    let url1 = await url();
    if (url1 && url0 && url1 !== url0) return await navVerdict(url1);
    // Bound the settle: a click that starts a navigation mid-settle leaves the
    // eval pending on the dying document — race it, then re-check the URL.
    // 4s: the settle itself caps at 3s, so anything past that is a pend.
    await Promise.race([runEval(tabId, SETTLE_SRC).catch(() => null), new Promise((r) => setTimeout(r, 4_000))]);
    if ((await chrome.tabs.get(tabId).catch(() => null))?.pendingUrl) {
      const v = await navigation();
      if (v) return v;
    }
    url1 = await url();
    if (url1 && url0 && url1 !== url0) return await navVerdict(url1);
    const wall = await runEval(tabId, WALL_SRC);
    const snap = await runEval(tabId, SNAP_SRC(null, true, false));
    // Verdict (neobrowser VERIFIED-ACTIONS style): the first word of the
    // result. Order matters — a wall the action brought overrides anything the
    // diff says, and uncertain is never promoted to succeeded: a bare return
    // must never be readable as "ok". A wall from before the action never
    // decides: it is a note on what the diff says (succeeded, or uncertain
    // when nothing changed), with the hand-off in it.
    const same = /^\(no changes since last snap\)/.test(snap);
    // The diff proves an effect the page-side observer missed (a change beside the target, an async render): its
    // retry hint would contradict any verdict that shows the diff ("blocked · clicked — … retry with --trusted — rate limit").
    if (!same) actionResult = acted();
    const now = brought(wall);
    const old = wall.captcha
      ? `the page embeds ${wall.captcha}, as it did before this step: if a challenge stands in the way, wait <match> --human`
      : wall.block
      ? "the page's text names a rate limit or a block, as it did before this step: if this step was refused too, repeating it will not help"
      : '';
    let status, why;
    if (now.captcha) {
      status = 'needs_human';
      why = 'bot wall: ' + wall.captcha + ' — ' + HAND_OFF_BOT;
    } else if (now.block) {
      status = 'blocked';
      why = wall.block;
    } else if (same) {
      status = 'uncertain';
      // The step's own watch saw the page change, or its line says the page sent a request: "act again" here repeated a
      // step that worked (comparison steps-bridge-1: "Step 2 of 3" is plain text, the diff was empty, and a second
      // click skipped a step). Never succeeded either: the watch also counts a focus move alone (a form its own
      // validation stopped), so the page is read first.
      why = (sawChange || /the page sent \d+ requests?[^—]*, and then changed/.test(actionResult)
        ? 'the page changed outside the elements snap lists (a text, a format, or only the focus): read it (snap <match> --text, or shot <match>) before running this step again'
        : /the page sent \d+ request/.test(actionResult) ? 'nothing in the snap changed yet'
        // No snap lists a selection, so this diff is always empty: acting again changed nothing (review LOW). Its line names what
        // was asked, not a reading after the settle (a field's handler may move it later): the next step shows whether it held.
        : /^selected "/.test(actionResult) ? 'a selection shows in no snap, so this diff is always empty: go on with the step that uses it (the page\'s Bold, Link or Copy)'
        : 'no observable change after the action — the event dispatched; verify via console/net/shot, or act again with a different target') + (old ? ' — ' + old : '');
    } else {
      status = 'succeeded';
      why = old;
    }
    return `${status} · ${actionResult}${why ? ' — ' + why : ''}${same ? '' : '\n' + snap}`;
  } catch (e) {
    // The action worked; only the observation failed. Don't turn a success
    // into an error — but never claim the verdict either.
    // A question holds the page after the step: the step ran, and its read
    // waits (it said "has not finished", cut at 120 characters: review).
    if (e?.held) return `uncertain · ${actionResult.replace(NO_EFFECT, '')} — ${e.question} and waits for an answer, so what the step did can't be read yet — ${DIALOG_NEXT(e.held.seen?.type)}, then snap <match>`;
    return 'uncertain · ' + actionResult + ' — observation unavailable: ' + String(e).slice(0, 120) + ' — re-snap; refs expired on navigation';
  }
}

// --diff sequences (baseline snap → act → observe) share the in-page snap
// store (window.__bridgeSnapLines) with every other snap on the tab — a plain
// snap (or a second --diff action) landing between baseline and observe
// rewrites the store, and the action diffs against the WRONG baseline: false
// 'uncertain', or A's effects showing in B's diff (stress-review finding).
// The snap family serializes per tab; non-snap commands keep full parallelism.
// What the page does while an action runs that its own answer can't see
// (backlog 2, 5, 25): a pop-up question and what it got, a copy to the
// clipboard that Chrome refused, and requests it started. The page's own
// functions are wrapped for the action's time only, and put back after it
// (a page that replaced one meanwhile keeps its own). A function, run through
// injectMain: a strict CSP can't refuse it, so no debugger.
// on: install, null. off: read and put back, { dialogs, copy, reqs, late,
// pending, changed } — changed: the page's nodes moved after the action's own check.
// settle: ms to wait for the requests to answer and the page to change.
// W: a name the worker makes for each step, kept off the page's own property
// lists: a page that set __bridgeWatch before the step made the install a
// no-op and chose what the read said, a new tab's address included (review).
function actionWatch(on, settle, W) {
  if (on) {
    const w = { dialogs: [], copy: [], reqs: 0, late: 0, pending: 0, muts: 0, undo: [] };
    Object.defineProperty(window, W, { value: w, configurable: true, enumerable: false });
    const wrap = (obj, key, make) => {
      if (!obj || typeof obj[key] !== 'function') return;
      const own = Object.prototype.hasOwnProperty.call(obj, key), was = obj[key], fn = make(was);
      try { obj[key] = fn; } catch { return; }
      w.undo.push(() => { if (obj[key] === fn) { if (own) obj[key] = was; else delete obj[key]; } });
    };
    for (const k of ['alert', 'confirm', 'prompt'])
      wrap(window, k, (was) => function (...a) {
        const t = performance.now(), r = was.apply(this, a);
        w.dialogs.push({ type: k, message: String(a[0] ?? '').slice(0, 200), answer: r === undefined ? null : r, ms: Math.round(performance.now() - t) });
        return r;
      });
    // A request is the step's when it starts within about 100 ms of an input
    // event (a handler's own fetch starts in it or right after): a page's
    // polling, telemetry and beacons in those seconds turned a dead control's
    // "retry with --trusted" into "don't run this step again" (review L11).
    // late: one in the 1.5 s after it, counted apart. A hidden tab runs timers
    // at most once a second, so a handler's setTimeout, debounce, lazy import()
    // or IndexedDB read sends its request late there, and the rule alone told a
    // control that worked to retry (review).
    // ponytail: a page-wide click listener's own fetch still counts.
    let at = -Infinity;
    const mark = () => { at = performance.now(); };
    for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu', 'keydown', 'keypress', 'keyup', 'input', 'change', 'submit', 'pointerover', 'mouseover', 'dragstart', 'drop', 'dragend']) {
      addEventListener(t, mark, true);
      w.undo.push(() => removeEventListener(t, mark, true));
    }
    const sent = (p) => {
      const ms = performance.now() - at;
      if (ms > 100) return void (ms <= 1500 && w.late++);
      w.reqs++;
      w.pending++;
      Promise.resolve(p).catch(() => {}).finally(() => { w.pending--; });
    };
    wrap(window, 'fetch', (was) => function (...a) { const p = was.apply(this, a); sent(p); return p; });
    if (window.XMLHttpRequest) wrap(XMLHttpRequest.prototype, 'send', (was) => function (...a) { sent(new Promise((r) => this.addEventListener('loadend', r, { once: true }))); return was.apply(this, a); });
    if (navigator.clipboard) for (const k of ['writeText', 'write']) wrap(navigator.clipboard, k, (was) => function (...a) { const p = was.apply(this, a); p.then(() => w.copy.push('ok'), (e) => w.copy.push(e?.name || 'refused')); return p; });
    wrap(document, 'execCommand', (was) => function (c, ...a) { const r = was.call(this, c, ...a); if (/^(copy|cut)$/i.test(String(c))) w.copy.push(r ? 'ok' : 'refused'); return r; });
    // A link that opens a new tab (backlog 4, 11): Chrome blocks that for a
    // synthetic click, and a real one put the new tab in front of the person.
    // Read last, after the page's own handlers: one that cancelled it opens nothing.
    const link = (e) => {
      const a = e.composedPath?.().find((n) => n?.tagName === 'A' && n.href);
      // A web address only; a download, and a target that names a frame of this page, open no tab.
      const frame = (t) => [...document.querySelectorAll('iframe[name], frame[name]')].some((f) => f.name === t);
      if (a && a.target && !/^_(self|top|parent)$/i.test(a.target) && !e.defaultPrevented && !a.hasAttribute('download') && /^https?:$/.test(a.protocol) && !frame(a.target)) w.newTab = { href: a.href, trusted: e.isTrusted };
    };
    addEventListener('click', link);
    w.undo.push(() => removeEventListener('click', link));
    const ours = (n) => !!(n?.nodeType === 1 ? n : n?.parentElement)?.closest?.('[id^="bridge-"]');
    const mo = new MutationObserver((ms) => { for (const m of ms) if (!ours(m.target) && ![...m.addedNodes, ...m.removedNodes].every(ours)) w.muts++; });
    mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
    w.undo.push(() => mo.disconnect());
    w.stop = setTimeout(() => { for (const u of w.undo) u(); delete window[W]; }, 75000); // a read that never came
    return null;
  }
  const w = Object.prototype.hasOwnProperty.call(window, W) ? window[W] : null;
  if (!w) return null;
  const muts0 = w.muts;
  const out = () => {
    clearTimeout(w.stop);
    for (const u of w.undo) u();
    delete window[W];
    return { dialogs: w.dialogs, copy: w.copy, reqs: w.reqs, late: w.late, pending: w.pending, changed: w.muts > muts0, newTab: w.newTab || null };
  };
  if (!settle || !w.reqs) return out();
  return new Promise((r) => {
    const t0 = Date.now();
    const look = () => (w.muts > muts0 || Date.now() - t0 > settle ? r(out()) : setTimeout(look, w.pending ? 50 : 150));
    look();
  });
}
const bounded = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(() => r(undefined), ms))]);
const NO_EFFECT = / — no observable page effect: the app may ignore synthetic (\w+) — retry with --trusted/;
// A synthetic click or press by selector watches the page: its line without "no observable page effect" is a change
// the watch saw (observeDiff's sawChange). A point (--at) is not watched, a frame from another website can't be, and a
// hover's watch counts any change anywhere (a ticking clock), so it says nothing about the hover.
const watchSaw = (msg, r) => !msg.at && ['click', 'press'].includes(msg.type) && typeof r === 'string' && !NO_EFFECT.test(r) && !/holds a page from another website/.test(r);
async function watched(tabId, msg, run) {
  const key = '__bridgeWatch' + crypto.randomUUID().replace(/-/g, '');
  const on = await bounded(injectMain(tabId, actionWatch, [true, 0, key]).then(() => true, () => false), 300);
  // A kept answer (dialog before the step) is for this step's question only:
  // after it, a question on another page or a later step must not be answered
  // by it (review: a missed click left "accept" for any question for 60 s).
  // One still being set up is not this step's (its dialog call has not
  // answered): ended by the step, it was lost and its attach never let go (review).
  const ahead = dialogAhead.get(tabId)?.setting ? null : dialogAhead.get(tabId);
  if (ahead) ahead.step = true; // used up during the step, it still ends with it (below)
  // Tabs this step opens: the tab that was in front of the window stays in front (backlog 11).
  const opens = msg.type === 'click' || msg.type === 'press';
  const created = [];
  let front = null;
  // A real click on a target=_blank link opens its tab with no opener, and
  // its onCreated did not reach the step (seen by hand, logged): the tabs
  // before the step are kept, and newTabs finds a new one by its address.
  const onCreated = (t) => { if (t.openerTabId === tabId) created.push(t); };
  if (opens) {
    const t = await chrome.tabs.get(tabId).catch(() => null);
    const all = await chrome.tabs.query({}).catch(() => []);
    created.before = new Set(all.map((x) => x.id));
    created.actives = new Map(all.filter((x) => x.active).map((x) => [x.windowId, x.id]));
    front = t && { windowId: t.windowId, index: t.index, id: created.actives.get(t.windowId) };
    chrome.tabs.onCreated.addListener(onCreated);
  }
  const step = { read: false };
  let refused = null;
  try {
    return await watchedRun(tabId, msg, run, on, created, front, key, step);
  } catch (e) {
    refused = e;
    throw e;
  } finally {
    if (opens) chrome.tabs.onCreated.removeListener(onCreated);
    // Not read (the step failed, or a question holds the page): take the page's
    // wrappers down anyway, or the next step reads this one's counts (review).
    if (!step.read) injectMain(tabId, actionWatch, [false, 0, key], true).catch(() => {});
    // Kept when the bridge's own real-input drag was refused with nothing
    // sent: the synthetic drag runs next (handle), and the answer is its (review).
    if (ahead && dialogAhead.get(tabId) === ahead && !(refused?.unsent && msg._found)) endDialogAhead(tabId).catch(() => {});
  }
}
async function watchedRun(tabId, msg, run, on, created, front, key, step) {
  // A question no session saw open: the page's own scripts stopped after the
  // step began (on: it ran the watch's install just before), so it is the step's.
  let result = await raceDialog(tabId, on ? run().catch((e) => { if (e?.question && !e.notActed) return { waitingDialog: e.question }; throw e; }) : run());
  if (result?.waitingDialog) {
    // The page waits for an answer: no script runs in it until then.
    (msg._notes ||= []).push(`${result.waitingDialog} and waits for an answer, so the step may not be finished — ${DIALOG_NEXT(dialogShowing.get(tabId)?.type)}`);
    msg._dialogWaits = true; // nothing reads the page until it is answered (observeDiff would hang)
    const did = { click: 'clicked', press: 'pressed', hover: 'hovered', drag: 'dragged', fill: 'filled', type: 'typed into', paste: 'pasted into', clear: 'cleared', scroll: 'scrolled' }[msg.type] || msg.type;
    return `${did} ${msg.type === 'press' ? msg.key : msg.target || msg.from || ''} — the page opened a pop-up question and waits for an answer`;
  }
  const said = dialogSaid.get(tabId);
  dialogSaid.delete(tabId);
  if (said) (msg._notes ||= []).push(...said);
  // A tab the step opened is handled without the page's word too: the watch
  // can miss its 300 ms on a real click, and the new tab kept the front of
  // the person's window (seen by hand, backlog 11).
  // With no word from the page, a tab that appeared in the same window during
  // the step is taken as the step's (a real click's target=_blank tab has no
  // opener). ponytail: a tab the person opened there in those same moments
  // would be taken too; the page's word (newTab) is the exact path.
  const sameWindow = async () => (await freshTabs(created)).filter((t) => t.windowId === front.windowId);
  const tabsOnly = async () => {
    if (!front) return result;
    if (!created.length) await new Promise((r) => setTimeout(r, 150));
    const tabs = created.length ? created : await sameWindow();
    return tabs.length ? await newTabs(tabId, msg, result, null, tabs, front) : result;
  };
  if (!on) logLine(`watch ${tabId}: the page's watch did not start within 300 ms`);
  if (!on) return await tabsOnly();
  const noEffect = typeof result === 'string' && NO_EFFECT.test(result);
  // The read waits up to 2.5 s in the page; with the debugger busy (a net
  // capture) 3 s was too short, and the old "retry" came back (seen by hand).
  // A tab the step opened took the front: the page's renderer went to the
  // background, and 300 ms was too short for it to answer (seen by hand).
  const opened = created.length || (front && (await freshTabs(created)).length);
  const seen = await bounded(injectMain(tabId, actionWatch, [false, noEffect ? 2500 : 0, key]).then((r) => r?.[0]?.result, () => null), noEffect ? 5000 : opened ? 2000 : 300);
  if (!seen && opened) logLine(`watch ${tabId}: no answer from the page after a step that opened ${opened} tab(s), ${created.length} by this tab`);
  if (!seen) return await tabsOnly();
  step.read = true;
  const hidden = seen.dialogs.length && (await injectMain(tabId, () => document.visibilityState).then((r) => r?.[0]?.result, () => null)) === 'hidden';
  for (const d of seen.dialogs) {
    if (said) break; // the debugger answered it, and said so above
    const asked = `the page asked ${quoteQ(d.message)} (${d.type})`;
    if (d.type !== 'alert' && d.ms < 50 && hidden) (msg._notes ||= []).push(`${asked} and Chrome answered ${d.answer === false || d.answer === null ? 'no' : JSON.stringify(d.answer)} by itself, because this tab is not in front. To answer it yourself: dialog <match> accept (or dismiss; --text "…" for a prompt) before this step, then run it again`);
    else if (d.ms < 50 && hidden) (msg._notes ||= []).push(`${asked} (an alert), and Chrome closed it by itself, because this tab is not in front`);
  }
  if (seen.copy.length && !seen.copy.includes('ok')) (msg._notes ||= []).push(`the page tried to copy to the clipboard and Chrome refused it (${seen.copy[0]}): ${msg.trusted ? 'it needs the page in front and focused' : 'a synthetic click is not a person\'s gesture — run this step with --trusted'}`);
  // The page named no link (a real click it did not see as one): an opener-less tab of the step is still the step's.
  if (!seen.newTab && !created.length && front) created.push(...(await sameWindow()));
  if (front && (seen.newTab || created.length)) logLine(`watch ${tabId}: link ${seen.newTab ? 'named' : 'not named'}, ${created.length} new tab(s)`);
  if (seen.newTab || created.length) result = await newTabs(tabId, msg, result, seen.newTab, created, front);
  if (noEffect && seen.reqs) {
    const pending = seen.pending ? `, ${seen.pending} still waiting for an answer` : '';
    result = result.replace(NO_EFFECT, seen.changed ? ` — the page sent ${seen.reqs} request${seen.reqs === 1 ? '' : 's'}${pending}, and then changed` : ` — the page sent ${seen.reqs} request${seen.reqs === 1 ? '' : 's'}${pending} and has not changed yet: wait for its result (wait <match> --text "…"), and don't run this step again`);
  } else if (noEffect && seen.late) {
    // Its own or the page's: never "retry" alone, which sends a working control's request twice.
    result = result.replace(NO_EFFECT, (_, what) => ` — the page sent ${seen.late} request${seen.late === 1 ? '' : 's'} in the second after the step (the step's own, or the page's polling): read the page before running this step again — if nothing came of it, the app may ignore synthetic ${what} (--trusted)`);
  }
  return result;
}

const snapQ = new Map(); // tabId -> chain (self-pruning, groupChain-style)
function withSnap(tabId, fn) {
  const run = (snapQ.get(tabId) || Promise.resolve()).then(fn);
  const tail = run.catch(() => {});
  snapQ.set(tabId, tail);
  tail.then(() => snapQ.get(tabId) === tail && snapQ.delete(tabId));
  return run;
}

// --diff actions run baseline → act → observe: the diff then reads exactly the
// ACTION's effects. It used to diff against "whatever the agent last snapped"
// — click A, then click B --diff showed A's effects in B's diff, and with no
// prior snap it returned a full tree labeled as a diff.
// The tabs a step opened: each is marked as this link's and named beside the
// answer, and the tab that was in front of the window is put back in front
// (a real click made the new tab the person's shown tab: backlog 11). A link
// that Chrome kept from opening (a synthetic click is not a person's gesture)
// is opened in the background instead (backlog 4: the agent read "clicked"
// and no tab came).
// Tabs that were not there before the step (created.before), at one address or any.
const freshTabs = async (created, href) => (created.before ? (await chrome.tabs.query({}).catch(() => [])).filter((t) => !created.before.has(t.id) && (!href || (t.pendingUrl || t.url) === href)) : []);
async function newTabs(tabId, msg, result, link, created, front) {
  if (link && !/^https?:\/\//i.test(String(link.href))) link = null; // the page reported it: a web address only
  // A site whose pop-ups the person allowed opens it for a synthetic click too: wait for that one first.
  let byLink = [];
  if (link && !created.length) for (let i = 0; i < (link.trusted ? 14 : 6) && !created.length && !(byLink = await freshTabs(created, link.href)).length; i++) await new Promise((r) => setTimeout(r, 50));
  const tabs = created.length || !link ? [...created] : byLink;
  if (link && !tabs.length && !link.trusted) {
    if (cloudLink(msg._link) && offLimitsUrl(link.href)) {
      (msg._notes ||= []).push('the link opens a new tab, which Chrome blocks for a synthetic click, and its address is off-limits to Cloud AI apps, so it was not opened');
      return result;
    }
    const t = await chrome.tabs.create({ url: link.href, active: false, openerTabId: tabId, ...(front ? { windowId: front.windowId, index: front.index + 1 } : {}) }).catch(() => null);
    if (t) tabs.push({ ...t, opened: true });
  }
  for (const t of tabs) {
    const was = created.actives?.get(t.windowId) ?? (t.windowId === front?.windowId ? front.id : null); // the tab in front of the window it opened in
    if (was != null && t.id !== was && (await chrome.tabs.get(t.id).catch(() => null))?.active) await chrome.tabs.update(was, { active: true }).catch(() => {});
    const url = t.pendingUrl || t.url || (await chrome.tabs.get(t.id).catch(() => null))?.pendingUrl || '';
    // A tab a cloud link may not use (a real click opened it on a LAN or
    // blocked address): neither its address, which tabs withholds too, nor
    // the tab itself go to the link (review L6). It stays the person's.
    const where = cloudLink(msg._link) && (offLimitsUrl(url) || tabOffLimits(t));
    if (where) {
      (msg._notes ||= []).push(`this opened a new tab on an address off-limits to Cloud AI apps (${whyHidden(where)} can't read or use it): id:${t.id}, in the background, left to the person and not marked as yours`);
      continue;
    }
    tabOwner.set(t.id, msg._link);
    if (msg._link === 'local' && msg.session) tabSession.set(t.id, msg.session); // the caller's: markTab persists it
    markTab(t.id).catch(() => {});
    (msg._notes ||= []).push(`${t.opened ? 'the link opens a new tab, which Chrome blocks for a synthetic click, so the bridge opened it' : 'this opened a new tab'}: id:${t.id} ${url} — in the background (the tab that was in front still is), marked as yours: close id:${t.id} when done`);
  }
  if (tabs.some((t) => t.opened) && typeof result === 'string') result = result.replace(NO_EFFECT, '');
  return result;
}

async function actAndVerify(tabId, msg, run0) {
  const run = (check) => watched(tabId, msg, () => run0(check));
  if (!msg.diff) {
    const url0 = (await chrome.tabs.get(tabId).catch(() => null))?.url;
    const result = await run();
    // The navigate event answers at navigation START, while tab.url still
    // shows the old page: a follow-up command matching the destination URL
    // missed the tab (stress: nav "x=cspnav" right after a CSP-page link
    // click). pagehide used to answer at about the commit — wait for it,
    // bounded, so slow servers still answer promptly.
    if (url0 && typeof result === 'string' && / — page navigating$/.test(result)) await waitForCommit(tabId, url0, null, 3000);
    return result;
  }
  const ownership = ownershipSeq.get(tabId) || 0;
  const check = () => {
    if (!Number.isFinite(msg.deadlineAt) || Date.now() >= msg.deadlineAt)
      throw new Error('queued action expired before execution — the command did not run');
    if (!drivenTabs.has(tabId) || humanReclaimed.has(tabId) || (ownershipSeq.get(tabId) || 0) !== ownership)
      throw new Error('queued action cancelled after tab release — the command did not run');
  };
  return await withSnap(tabId, async () => {
    check();
    const url0 = (await chrome.tabs.get(tabId)).url;
    // Bounded: a page held by a question answers no script, this one included (the read below then says so).
    const doc0 = await bounded(docId(tabId), QUESTION_LOOK_MS); // tells a same-URL commit from a dropped navigation
    const wall0 = await runEval(tabId, WALL_SRC).catch((e) => (e?.held ? notActed(e) : {})); // the walls already there: only one the action brings decides its verdict (observeDiff)
    await runEval(tabId, SNAP_SRC(null, false, false)).catch(notActed); // pre-action baseline, read last: what the page does by itself after it shows as the action's diff
    check();
    const result = await run(check);
    if (msg._dialogWaits) return result;
    return await observeDiff(tabId, result, url0, doc0, wall0, msg._sawChange);
  });
}

// Commit wait for a navigation an action started: chrome.tabs.get polled, never
// executeScript while a pendingUrl shows (it pends forever on an uncommitted
// navigation). A changed committed URL is a commit (navVerdict then waits for
// the load). A pendingUrl that clears with the URL unchanged is a commit only
// if the document changed (POST/reload to the same URL) — Chrome also drops
// the pending entry WITHOUT committing (204, Content-Disposition: attachment,
// abort), and that must not read as 'navigated'. Returns {committed, url},
// {pending} if still uncommitted at the timeout, or null when nothing moved —
// the browser registers a navigation within ms of its start, so 1s with no
// pendingUrl means there is none.
async function docId(tabId) {
  try {
    // injectImmediately: only the document identity is needed — never wait for a slow page's document_idle.
    const [r] = await chrome.scripting.executeScript({ target: { tabId }, world: 'ISOLATED', injectImmediately: true, func: () => 0 });
    return r?.documentId || null;
  } catch {
    return null;
  }
}
async function waitForCommit(tabId, url0, doc0, timeout = 8000) {
  const t0 = Date.now();
  let moving = false;
  for (;;) {
    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (!t) return null;
    if (!t.pendingUrl && t.url && t.url !== url0) return { committed: true, url: t.url };
    if (t.pendingUrl) moving = true;
    else if (moving) {
      if (!doc0) return null; // no baseline to compare (plain-click wait): it landed or was dropped — either way, done
      const d = await docId(tabId);
      return doc0 && d && d !== doc0 ? { committed: true, url: t.url } : null;
    }
    if (!moving && Date.now() - t0 >= 1000) return null;
    if (Date.now() - t0 >= timeout) return { pending: t.pendingUrl || t.url };
    await new Promise((r) => setTimeout(r, 100));
  }
}

// open's answer once the load wait is over: the tab's URL, or why there is no
// tab. A URL that only downloads a file never gets a page and Chrome closes
// its tab, so the generic "No tab with id" mapping ("closed mid-command — run
// tabs to re-find it") sent agents looking for a tab that can't exist (found
// live opening a Cloud Bridge file link).
async function openedTabUrl(tabId, requested) {
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    throw new Error(`the new tab closed before a page loaded — ${requested} most likely started a download (Chrome closes a tab that only downloads a file; the file is in the browser's downloads), or someone closed the tab. There is no tab to drive`);
  }
  return tab.url || requested; // "" while pending: the requested URL is still a usable <match>
}

// Bounded wait for a tab to reach status 'complete' — nav/open then read as
// loaded instead of the agent paying a separate `wait` round trip (playwright
// caps goto the same way). 8s ceiling; `loaded: false` means still loading.
// sameDoc (nav --back/--forward): a step back to a page the app made with
// pushState is a new address and no load — the tab stays 'complete', and the
// wait ended only at its 8 s cap, as "still loading" (review of backlog 21).
function waitForLoad(tabId, timeout = 8000, recheck = false, sameDoc = false) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => { chrome.tabs.onUpdated.removeListener(onUpd); resolve(false); }, timeout);
    const done = () => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpd);
      resolve(true);
    };
    const onUpd = (tid, info) => {
      if (tid !== tabId) return;
      if (info.status === 'complete') return done();
      if (sameDoc && info.url && !info.status) chrome.tabs.get(tabId).then((t) => t.status === 'complete' && done()).catch(() => {});
    };
    chrome.tabs.onUpdated.addListener(onUpd);
    // open(): a fresh tab can commit before this listener attaches (about:blank,
    // cached data:/file: URLs) — re-check status so the event isn't missed and
    // paid for with the full 8s timeout. Never for nav: there the tab's OLD
    // page is already complete, so a pre-nav recheck would resolve instantly.
    if (recheck) chrome.tabs.get(tabId).then((t) => onUpd(tabId, { status: t.status })).catch(() => {});
  });
}

// What a needs_human verdict tells the agent to do. The hand-off returns at the
// person's FIRST trusted input (or a navigation), not when they finish — the
// strings said only "hand off", and an agent resumed on a page where the
// person was still typing a password.
const HAND_OFF = 'hand off: wait <match> --human (it returns at the person\'s FIRST click, key or scroll, or a navigation';
const HAND_OFF_BOT = HAND_OFF + ': if the wall is still there, hand off again)';
const HAND_OFF_LOGIN = HAND_OFF + ': then wait <match> --text "<signed-in text>")';

// --- wait --human: hand the tab to the human, watch what they do -------------
// CAPTCHA/2FA/login walls are THE failure mode of real-logged-in automation:
// synthetic events can't answer them (and shouldn't — the human's password
// belongs to the human). The command blocks in the SERVICE WORKER, not an
// in-page promise: a login navigation tears the page down mid-await, and
// navigation is exactly one of the things being waited for. Completion is
// trusted input — e.isTrusted on a listener armed in the ISOLATED world
// (page JS can forge neither the event nor the flag) — or the tab navigating.
const humanWaits = new Set(); // tabId — ONE handoff per tab: a second wait --human re-arms the acted flag under the first waiter (it then times out lying "the human did not act" while the second returns the success)
// tabId -> { cmd, end }: while it is the person's turn — from the arm to their first act, not the snap after it.
// The tabs row says "handoff" from it (P118); end(how) stops the poll (the command line stopped waiting).
const humanTurn = new Map();
async function waitHuman(tab, msg) {
  if (humanWaits.has(tab.id)) throw new Error('another wait --human is already in flight on this tab — one handoff at a time (let it finish or release the tab first)');
  humanWaits.add(tab.id);
  try {
    return await waitHumanRun(tab, msg);
  } finally {
    humanWaits.delete(tab.id);
  }
}
async function waitHumanRun(tab, msg) {
  const timeout = msg.timeout || 120_000;
  const t0 = Date.now();
  // The turn of a hand-off nobody acted in goes on (P114): its address, its
  // baseline and its armed flag stand, so a click or a navigation in the
  // seconds between the two hand-offs ends this one at its first look. Each
  // hand-off started anew, and the person who had just acted was waited for
  // again, for another 50 seconds through Cloud Bridge.
  const still = stillTurn.get(tab.id);
  const url0 = still?.url ?? tab.url;
  // Baseline snap for the after-diff (a full snap stores the lines the --diff
  // pass reads back; both sides go through runEval, so the world matches).
  // A turn that goes on has it, unless the page is another one by now.
  if (!still || (navSeq.get(tab.id) || 0) !== still.nav) await runEval(tab.id, SNAP_SRC(null, false, false));
  // Arm the trusted-input flag: dedicated func injection (not the eval ladder
  // — page CSP can't block a scripting-API func) into the ISOLATED world.
  await chrome.scripting
    .executeScript({
      target: { tabId: tab.id },
      world: 'ISOLATED',
      args: [!!still],
      func: (still) => {
        if (!still) window.__bridgeHumanActed = false; // a new handoff re-arms — a repeat wait on the same page must not auto-pass on the previous one's flag
        if (window.__bridgeHumanArmed) return;
        window.__bridgeHumanArmed = true;
        const mark = (e) => {
          if (e.isTrusted) window.__bridgeHumanActed = true;
        };
        for (const t of ['pointerdown', 'keydown', 'wheel']) addEventListener(t, mark, { capture: true, passive: true });
      },
    })
    .catch(() => {}); // injection failed (chrome:// page) — navigation is still a signal
  const how = await new Promise((done) => {
    const resolve = (how) => {
      clearInterval(iv);
      humanTurn.delete(tab.id);
      done(how);
    };
    humanTurn.set(tab.id, { cmd: msg.id, end: resolve });
    const iv = setInterval(async () => {
      try {
        const t = await chrome.tabs.get(tab.id);
        // The human ⏏'d mid-handoff: they ended the handoff themselves — stop
        // waiting, and tell the agent (their wait errors instead of hanging to
        // its 285s budget on a tab nobody is acting in).
        if (!drivenTabs.has(tab.id)) { clearInterval(iv); resolve('released'); return; }
        if (t.url !== url0) { clearInterval(iv); resolve('nav'); return; }
        const r = await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: 'ISOLATED', func: () => !!window.__bridgeHumanActed });
        if (r?.[0]?.result) { clearInterval(iv); resolve('input'); return; }
      } catch {
        // The tick's executeScript pends across a just-started navigation and
        // rejects when the old frame dies ('frame removed') — that IS the human
        // acting (a login redirect), not a closed tab. Re-check before 'gone'.
        const t = await chrome.tabs.get(tab.id).catch(() => null);
        if (!t) {
          clearInterval(iv);
          resolve('gone'); // tab really closed mid-handoff
          return;
        }
        if (t.url !== url0) {
          clearInterval(iv);
          resolve('nav');
          return;
        }
        // Same URL, transient injection failure — the next tick decides.
      }
      if (Date.now() - t0 >= timeout) { clearInterval(iv); resolve('timeout'); }
    }, 1000);
  });
  // Nobody acted and the AI is expected back: the pill says so (stillTurn), and runCommand reads the mark on the error.
  const quiet = (text) => {
    if (drivenTabs.has(tab.id)) stillTurnStart(tab.id, url0, still?.t0 ?? t0); // not on a tab released in this same second
    return Object.assign(new Error(text), { stillTurn: true });
  };
  if (how === 'timeout') throw quiet('timeout after ' + timeout + 'ms — ' + HUMAN_QUIET);
  if (how === 'gone') throw new Error('the tab was closed while waiting for the human');
  if (how === 'released') throw new Error('the human released the tab (⏏) mid-handoff — they took it back while it was theirs to act in');
  if (how === 'abandoned') throw quiet('the command stopped waiting (its tool ended it) before the person acted — run wait <match> --human again, with your tool\'s timeout longer than --timeout');
  stillTurnEnd(tab.id);
  pushActivity(tab.id, '🙋 the AI is back on this tab — ⏏ to keep it');
  // A login usually navigates: the whole page (and every ref, and the diff
  // baseline) died with the old document. Fresh full snap instead of a diff.
  if (how === 'nav' || (await chrome.tabs.get(tab.id).catch(() => null))?.url !== url0) {
    await waitForLoad(tab.id, 8000, true);
    const offLimits = await offLimitsLanding(tab.id);
    if (offLimits) return 'the human navigated to ' + offLimits;
    const snap = await runEval(tab.id, SNAP_SRC(null, false, false));
    return 'the human navigated to ' + (await chrome.tabs.get(tab.id)).url + ' — fresh snap (refs are new):\n' + snap;
  }
  // In-page action (checkbox, puzzle): settle, then diff against the baseline.
  await runEval(tab.id, SETTLE_SRC);
  return 'the human acted:\n' + (await runEval(tab.id, SNAP_SRC(null, true, false)));
}

// wait --pixel-change: the canvas watcher — polls the viewport until pixels
// move (the a11y tree can't see canvas; bklapholz's salesforce pilot watched
// at 1 FPS for exactly this). Attaches CDP for the duration (infobar +
// detectability gotcha). Text-only result: the region is reported, shot
// --crop shows it — wait stays image-free.
async function waitPixel(tab, msg) {
  const timeout = msg.timeout || 10000;
  // First-ever command on a fresh tab: the auto-mark's injectBanner must land
  // BEFORE the suppression window — else it can paint the pill into the
  // baseline frame (every banner-free poll then diffs nonzero against it: a
  // static page self-fires) or flicker against each poll's at-capture removal.
  await awaitMark(tab.id);
  const t0 = Date.now(); // after the mark await: a slow first mark must not burn the watch budget
  return await withDbg(tab.id, async () => {
    // PLAIN native captures, not the pinned clip: captureBeyondViewport
    // renders are not pixel-stable on background windows (found live — the
    // AA of a fixed header's edge flipped once, persistently, 0.9-7.1s after
    // attach, surviving origin-rounding, settling, and confirmation). The
    // live-compositor plain path is byte-stable (verified: 5 captures, 1s
    // apart, identical md5). A viewport resize mid-wait — the thing the clip
    // pin was invented for — is handled as re-baseline-and-continue below.
    const pngMsg = { ...msg, format: 'png', max: 0 };
    const bannered = await removeBannerForCapture(tab.id); // the pill ticks pixels — keep it out of the baseline AND the polls
    let bmp0 = null;
    try {
      const cap0 = await captureViewport(tab.id, pngMsg);
      // The pill is down only for each capture's own removal window
      // (captureViewport re-removes at every frame) — NOT for the whole
      // watch: a minutes-long pixel wait with no visible marking broke the
      // "any tab the agent is looking at wears the pill" contract at the
      // most surveillance-like moment. respectHide: a mid-watch ✕ sticks.
      await restoreBanner(tab.id, bannered, true);
      // Decode the baseline ONCE — re-decoding a multi-MB png every 800ms poll
      // was pure waste (found by review).
      bmp0 = await pngBitmap(cap0.b64);
      for (;;) {
        // Released (⏏ or `release`) mid-watch: stop polling and drop the CDP
        // session — the tab is the human's again; a watch on it has no client.
        if (!drivenTabs.has(tab.id)) throw new Error('released mid-watch — the tab was released (⏏?) while waiting for pixels; re-mark deliberately if the human meant to hand it back');
        if (Date.now() - t0 >= timeout) throw new Error('timeout after ' + timeout + 'ms — no pixel change detected');
        await new Promise((r) => setTimeout(r, 800));
        // Plain capture: the frame is whatever the viewport is NOW — scroll
        // and resize follow natively, no pin to maintain.
        const cap = await captureViewport(tab.id, pngMsg);
        await restoreBanner(tab.id, bannered, true); // pill back between polls
        const cmp = await diffBmp(bmp0, await pngBitmap(cap.b64));
        if (cmp.error) {
          // Viewport resized mid-wait (window resize / infobar settle where
          // Chrome resizes): a diff across geometries is meaningless — adopt
          // the new frame as baseline and keep watching, instead of dying
          // the way the old pinned path did.
          bmp0.close();
          bmp0 = await pngBitmap(cap.b64);
          continue;
        }
        if (cmp.changed) {
          // Confirm before firing: background-window raster state is not
          // pixel-stable over time — a focus/occlusion change re-AA's
          // high-contrast edges ONCE (found live: a fixed header's 1px
          // bottom edge, 1280px row, 0.2% false fire — and whole-px clip
          // origins did NOT prevent it). A real change persists; a transient
          // raster flip is gone by the next capture. One confirmation
          // capture (~200ms) instead of chasing render determinism.
          const cap2 = await captureViewport(tab.id, pngMsg);
          await restoreBanner(tab.id, bannered, true); // pill back between polls
          const cmp2 = await diffBmp(bmp0, await pngBitmap(cap2.b64));
          if (!cmp2.error && !cmp2.changed) {
            cmp2.bmp.close();
            cmp.bmp.close();
            continue; // transient render flip — keep watching
          }
          if (cmp2.changed) cmp2.bmp.close(); // confirmed; region reported from the first detection
          const box = changedBox(cmp, cmp.bmp);
          const { x: cssX, y: cssY } = cssBox(cap, box);
          const k = cap.s * cap.dpr; // capture px → CSS px
          cmp.bmp.close();
          return `pixels changed after ${((Date.now() - t0) / 1000).toFixed(1)}s: ${cmp.pct}% of the viewport — region ${box.w}×${box.h}px at CSS x=${cssX}, y=${cssY} (see it: shot <match> out.png --crop ${cssX},${cssY},${Math.max(1, Math.round(box.w / k))},${Math.max(1, Math.round(box.h / k))})`;
        }
        cmp.bmp.close();
      }
    } finally {
      bmp0?.close();
      await restoreBanner(tab.id, bannered, true);
    }
  });
}

// --- Ask: the person's yes or no before a Cloud Bridge step (D3b) -----------
// A command set to Ask on the hub's settings page runs only after the person
// allows it in a small chrome-bridge window (decision d3-design): no page can
// draw over or click an extension window, and cloud AI apps mostly drive
// background tabs, where a pill goes unseen. One question shows at a time; the
// rest wait their turn, each with its own 45 seconds. No answer in that time, a
// closed window or the hub connection dropping counts as no. 45, not a minute:
// AI apps give a call about 60 seconds (the MCP SDK's default request timeout),
// and the step itself still has to run after a yes — a question that waited a
// minute left the AI app a transport timeout instead of the answer (found live).
const ASK_MS = 45_000;
// Questions waiting at once: an AI app firing calls in parallel can't stack windows.
const ASK_WAITING_MAX = 5;
// Less time than this left in a call: no question (nobody could read and answer it).
const ASK_MIN_MS = 5_000;
const ASK_PAGE = chrome.runtime.getURL('ask.html');
const ASK_SIZE = { width: 460, height: 460 };
// { id, q, expires, settle, timer, shown: Promise<windowId | null> | null, windowId }
const askQueue = [];

// q: { app, command, title, site, line, note, settingsUrl, socket, deadline } — site
// null when the step acts on no single website; socket: the hub connection its
// call came on; deadline: when the call's time for questions runs out (askFor).
// askGate's own (refs, after) never reach the window.
// Answers 'once' | 'deny' | 'timeout' | 'closed' | 'busy' | 'failed' | 'gone' | 'late'.
function askUser(q) {
  // Closed: the hub already told the AI app the call failed — a yes would run unseen.
  if (q.socket && q.socket.readyState !== 1 /* WebSocket.OPEN */) return Promise.resolve('gone');
  const ms = Math.min(ASK_MS, (q.deadline ?? Infinity) - Date.now());
  if (ms < ASK_MIN_MS) return Promise.resolve('late');
  if (askQueue.length >= ASK_WAITING_MAX) return Promise.resolve('busy');
  return new Promise((resolve) => {
    const entry = { id: crypto.randomUUID(), q, expires: Date.now() + ms, shown: null, windowId: null };
    entry.settle = (answer) => {
      const at = askQueue.indexOf(entry);
      if (at < 0) return; // answered already
      askQueue.splice(at, 1);
      clearTimeout(entry.timer);
      resolve(answer);
      entry.shown?.then((windowId) => windowId != null && chrome.windows.remove(windowId).catch(() => {}));
      if (at === 0) askNext();
    };
    entry.timer = setTimeout(() => entry.settle('timeout'), ms);
    askQueue.push(entry);
    askNext();
  });
}

// Shows the oldest waiting question, in front, over the window last used.
function askNext() {
  const entry = askQueue[0];
  if (!entry || entry.shown) return;
  entry.shown = (async () => {
    const last = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
    const place = last?.width ? { left: Math.round(last.left + (last.width - ASK_SIZE.width) / 2), top: Math.round(last.top + Math.max(0, (last.height - ASK_SIZE.height) / 3)) } : {};
    const win = await chrome.windows.create({ url: `${ASK_PAGE}#${entry.id}`, type: 'popup', focused: true, ...ASK_SIZE, ...place });
    // Chrome in the background: its Dock/taskbar icon calls the person over.
    chrome.windows.update(win.id, { drawAttention: true }).catch(() => {});
    entry.windowId = win.id;
    return win.id;
  })().catch((err) => {
    logLine('ask: the question window did not open — ' + errMsg(err));
    entry.settle('failed');
    return null;
  });
}

// What the window shows: nothing it doesn't need (never the hub socket).
function askView(entry) {
  const { app, title, command, site, line, note, settingsUrl } = entry.q;
  return { app, title, command, site: site || null, line, note: note || '', settingsUrl: settingsUrl || '', expires: entry.expires };
}

// The hub connection a call came on dropped: its AI app already got an error,
// so a yes can't reach anyone — and must not run the step unseen. From the
// last one back: the shown one goes last, so none of its siblings flashes up.
function askCancel(socket) {
  for (const entry of [...askQueue].reverse()) if (entry.q.socket === socket) entry.settle('gone');
}

chrome.windows.onRemoved.addListener((windowId) => {
  askQueue.find((e) => e.windowId === windowId)?.settle('closed');
});

// Only the window shown for a question may read or answer it: its own page, in
// that very window. Pages and content scripts can't reach this (no
// externally_connectable; a content script's sender.url is its page's).
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type !== 'ask-get' && msg?.type !== 'ask-answer') return;
  const entry = askQueue.find((e) => e.id === msg.id);
  const own = sender?.id === chrome.runtime.id && String(sender.url || '').split('#')[0] === ASK_PAGE && sender.tab?.windowId != null;
  if (!entry?.shown || !own) {
    sendResponse({ ok: false });
    return;
  }
  entry.shown
    .then((windowId) => {
      if (windowId == null || sender.tab.windowId !== windowId || !askQueue.includes(entry)) return { ok: false };
      if (msg.type === 'ask-get') return { ok: true, ...askView(entry) };
      if (msg.answer !== 'once' && msg.answer !== 'deny') return { ok: false };
      entry.settle(msg.answer);
      return { ok: true };
    })
    .then(sendResponse);
  return true;
});

// A worker that restarted lost its questions: their windows can't answer anything.
chrome.tabs
  .query({})
  .then((tabs) => {
    for (const t of tabs) if (String(t.url || '').startsWith(ASK_PAGE)) chrome.tabs.remove(t.id).catch(() => {});
  })
  .catch(() => {});

// A name that isn't this window's own words — the AI app's, a button's from
// the page — as a question shows it: one line, with no control characters or
// direction marks (they reorder or reword the sentence around it), and in
// quotes — its own, of any shape, made plain — so it can't pass for the
// window's words. Cut by character, so the cut never leaves half of one. ''
// when nothing visible is left.
function askQuote(raw) {
  const line = typeof raw === 'string' ? raw.replace(/\p{Cf}/gu, '').replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, ' ').replace(/[“”„‟″‶〝〞〟＂«»]/g, '"').trim() : '';
  const name = [...line].slice(0, 60).join('').trim();
  return name ? `“${name}”` : '';
}
// Runs in the page, in the world where snap keeps its refs; self-contained.
// What snap called each ref ("button Send"), or null for one that is gone.
function askRefKeys(refs) {
  return refs.map((r) => {
    const el = window.__bridgeRefs?.[r.slice(1)];
    return el?.isConnected && typeof el.__bridgeRefKey === 'string' ? el.__bridgeRefKey.slice(0, 300) : null;
  });
}
// What a question says about the refs in its line: each one's own words on the
// page, as the last snap gave them to the AI app. The page chose those words,
// so they show in quotes after the window's own; what kind of thing it is shows
// only when it is one of ASK_ROLES (a page's role="safe" is not the window's
// word). A ref the page can't name — gone, nameless, or a page that doesn't
// answer in ASK_REF_MS — keeps the sentence that says so.
const ASK_REF_MS = 1500;
const ASK_ROLES = new Set(['button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'switch', 'combobox', 'option', 'slider', 'file', 'tab', 'menuitem', 'heading', 'img', 'list', 'listitem', 'table', 'form', 'dialog', 'frame', 'label', 'container']);
async function askRefNote(tabId, refs) {
  if (!refs?.length) return '';
  const read = (async () => (await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: askRefKeys, args: [refs] }))?.[0]?.result)().catch(() => null);
  const keys = (await Promise.race([read, new Promise((r) => setTimeout(r, ASK_REF_MS))])) || [];
  const said = refs.map((ref, i) => {
    const [role, ...words] = typeof keys[i] === 'string' ? keys[i].split(' ') : [];
    const name = askQuote(words.join(' '));
    return name ? `${ref} is ${name}${ASK_ROLES.has(role) ? ` (${role})` : ''}.` : null;
  });
  const rest = refs.filter((_, i) => !said[i]);
  return [
    ...said.filter(Boolean),
    rest.length === 1 && `${rest[0]} points at one button, link or field on that page. Its name isn't shown here.`,
    rest.length > 1 && `${rest.join(', ')} each point at one button, link or field on that page. Their names aren't shown here.`,
  ].filter(Boolean).join(' ');
}

// What the AI app is told when the answer isn't yes.
function askRefusal(q, answer) {
  const what = q.command + (q.site ? ' on ' + q.site : '');
  const set = `${q.command} is set to Ask in the user's Cloud Bridge settings`;
  if (answer === 'deny') return `The user said no when Chrome asked them to allow ${what}, so nothing ran. Don't run it again; do the task another way, or ask the user in the chat.`;
  if (answer === 'timeout') return `${set}: Chrome asked the user to allow ${what}, and no answer came in time (Chrome waits up to 45 seconds), so nothing ran. Ask the user in the chat to watch for the chrome-bridge window in Chrome and answer it, then try again.`;
  if (answer === 'late') return `${set}, and this call has too little time left for Chrome to ask the user, so ${what} didn't run. Run it, and anything after it, in a new call.`;
  if (answer === 'closed') return `The user closed Chrome's question about ${what} without answering, so nothing ran. Ask the user in the chat before trying again.`;
  if (answer === 'busy') return `${ASK_WAITING_MAX} questions are already waiting for the user's answer in Chrome, so nothing ran. Wait for those answers, call one step at a time, then try again.`;
  if (answer === 'gone') return `Cloud Bridge disconnected while Chrome asked the user to allow ${what}, so nothing ran.`;
  return `${set}, but Chrome couldn't show the user its question, so nothing ran. Ask the user to try again, or to allow ${q.command} there${q.settingsUrl ? ` (${q.settingsUrl})` : ''}.`;
}

// --- Commands ---------------------------------------------------------------

// Commands that act as the user or run code in the page. Auto-MARKING is no
// longer this set's job — findTab marks on every command it resolves, reads
// included (owner's call: the pill shows on any tab the agent looks at, not
// just the ones it changes). What the set still decides (onmessage): a
// successful MUTATING command clears the pill's "failed since last ok"
// counter — a read must not (a failed click followed by a passing snap is
// still a failure the human needs to see). fetch is in the set for the same
// reason it used to auto-mark: it issues a request in the user's name (a GET
// can be a mutation on some servers).
// Adding a command? EIGHT registries stay in sync (a missing one fails SILENTLY):
// cli.mjs USAGE · extension/commands.js REGISTRY + parse() (or cli.mjs run() for the
// commands the CLI handles itself) · extension/commands.js REPLAY · server.mjs route() (only if it
// needs special routing) · background.js handle() · ACT_VERBS (pill narration) · MUTATING.
const MUTATING = new Set(['click', 'fill', 'clear', 'select', 'paste', 'type', 'press', 'upload', 'eval', 'hover', 'scroll', 'grid', 'emulate', 'resize', 'drag', 'dialog', 'fetch']);
// What a link may run on a tab ANOTHER link drives: pure reads (selftest:
// readOnly in the commands.js registry, never MUTATING; perf and net are not
// readOnly for --load and --reload, which assertLinkMayDrive refuses here). Everything else —
// actions, nav/close, page code, waits, note, mark/release — belongs to the
// owner.
const CROSS_LINK_READS = new Set(['snap', 'shot', 'measure', 'console', 'ask', 'perf', 'net']);

// <match> is a URL/title substring — or id:<tabId>, the exact reference the
// toolbar popup copies (also shown in tabs/open output). ONE predicate for
// findTab / probe / close --all — the three copies this replaced had to be
// kept in sync by comment.
// A cloud link matches a tab it may not read only by its exact id: its URL and
// title are hidden from it (tabRowFor), and a substring test on them answered
// yes/no about them — a localhost OAuth code, one character a call (review).
const tabMatches = (t, m, link) => {
  const id = /^id:(\d+)$/.exec(m || '');
  if (id) return t.id === Number(id[1]) || t.id === tabAlias.get(Number(id[1])); // an old id of a tab Chrome replaced names it too
  if (hiddenFrom(link, t)) return false;
  return (t.url || '').includes(m) || (t.title || '').includes(m);
};

// Takes the whole msg: records _tabId so the onmessage finally can flip a
// driven tab's status to ✅, and marks a driven tab busy (⏳) for the command
// about to run. `open` sets msg._tabId itself — it creates rather than finds.
function assertNotReclaimed(tabId, msg) {
  const reclaimed = humanReclaimed.get(tabId);
  if (reclaimed && !['mark', 'release'].includes(msg.type))
    throw new Error(
      `⚠ the human released this tab via ⏏ at ${new Date(reclaimed).toTimeString().slice(0, 8)} — they took it back. Every command on it is refused until a deliberate re-claim: ask the human, and only if they hand it back — mark <match>`
    );
}

// Tab ownership per link: a tab belongs to the link whose command marked it.
// Another link may read it (CROSS_LINK_READS) but not act on, claim or
// release it — two agents on two links must not fight over one page, and a
// prompt-injected remote agent must not drive the tab a local session is
// filling. Driven tabs with no recorded owner (state from a build before
// links) are local's. With only the local link, nothing is ever refused.
const ownerOf = (tabId) => (drivenTabs.has(tabId) ? tabOwner.get(tabId) || 'local' : null);
// A local command still in flight when the human switched Local AI agents off
// must not claim a tab after the switch handed them all back; nor one in
// flight when they switched Ask me first on.
function assertLinkOn(msg) {
  if (msg._link !== 'local') return;
  const why = localOn ? askFirstRefusal(msg) : LOCAL_OFF_ERROR;
  if (why) throw new Error(why);
}
const linkLabel = (id) => links.get(id)?.label || id;
function assertLinkMayDrive(tabId, msg) {
  const owner = ownerOf(tabId);
  // perf --load and net --reload reload the page: an act, not a read (backlog 32, P111).
  if (!owner || owner === msg._link || (CROSS_LINK_READS.has(msg.type) && !(msg.type === 'perf' && msg.load) && !(msg.type === 'net' && msg.reload))) return;
  throw new Error(
    `⚠ this tab is driven through the ${linkLabel(owner)} link — from ${linkLabel(msg._link)} you can only read it (${[...CROSS_LINK_READS].join(', ')}), nothing ran. To act on that page, open your own tab (open <url>), or ask the user to have the other agent release this one`
  );
}

// What follows "no tab with id:…" (server.mjs has the same sentence for several
// profiles; the docs quote only its start). `tabs` first: an agent that opened
// the tab has no popup. Before 1.36.72 it read "tab ids die on browser restart
// and change on prerender; re-copy it from the toolbar popup": an id Chrome
// changes goes on working now (tabAlias).
const DEAD_ID = 'the tab was closed, or the id is from before a Chrome restart; run tabs to find the tab again (a person can re-copy its id from the toolbar popup)';

// What a swap changed for the agent (Chrome replaced the tab: remapTabId),
// said beside the answer or the error, never inside it (msg._swap rides the
// envelope's `warn` like msg._aside). The old id goes on working, so the
// first line comes with every command that still uses it. The emulation line
// comes once, to the link that owns the tab (only it can have set one: another
// link's read, or its refused command, must not take the line away). `emulate`
// is told that only what it sets is on now (emulate <match> focus does not
// bring a screen size back); unemulate and release need no line.
function swapNotes(tab, msg) {
  if (msg.type === 'close') return; // no id to use and nothing to emulate after it
  const notes = [];
  const used = Number(/^id:(\d+)$/.exec(msg.urlMatch || '')?.[1]);
  if (used && used !== tab.id) notes.push(`Chrome replaced this tab and gave it a new id: use id:${tab.id} from now on. id:${used} still names it until the extension is reloaded or updated, or Chrome restarts`);
  if ([null, msg._link].includes(ownerOf(tab.id)) && emulationLost.delete(tab.id)) {
    persist();
    if (msg.type === 'emulate') notes.push('the emulation this tab had before ended when Chrome replaced the tab: only what this command sets is on now');
    else if (!['unemulate', 'release'].includes(msg.type)) notes.push("this tab's emulation ended when Chrome replaced the tab: run emulate again if you still need it");
  }
  if (notes.length) msg._swap = notes;
}

// The one tab a <match> names, from all tabs — or the error that says why not
// (none, or several: never choose one from an ambiguous match). findTab and
// askGate pick with it, so a question is asked about exactly the tab the command
// will run on.
function pickTab(msg, tabs) {
  // A flag where <match> belongs can never match a URL — say so instead of
  // 'no tab matching "--max"'. One guard here covers every command.
  if (msg.urlMatch?.startsWith('--')) throw new Error(`"${msg.urlMatch}" is a flag, not a tab match — <match> goes first (check the command's usage)`);
  // URL or title substring (or an exact id:<tabId> reference) — the same
  // predicate `cli tabs <match>` filters with, so the list the agent picked
  // from and the resolver never disagree.
  const matches = tabs.filter((t) => tabMatches(t, msg.urlMatch, msg._link));
  if (!matches.length) {
    if (/^id:\d+$/.test(msg.urlMatch || ''))
      throw new Error(`no tab with ${msg.urlMatch} — ${DEAD_ID}`);
    // A bare number is a URL/title substring, but it's usually an id copied
    // from open/tabs output: "the tab may have navigated" sent agents to re-find a live tab.
    if (/^\d+$/.test(msg.urlMatch || '') && tabs.some((t) => tabMatches(t, 'id:' + msg.urlMatch, msg._link))) // an old id of a replaced tab too
      throw new Error(`no tab's URL or title contains "${msg.urlMatch}", but a tab has that id — an id goes as id:${msg.urlMatch}; nothing ran`);
    throw new Error(`no tab matching "${msg.urlMatch}" — the tab may have navigated (the match is a URL/title substring); run tabs to re-find it`);
  }
  // Never choose one tab from an ambiguous substring match. The old
  // driven-then-most-recently-active tie-breaker was only a heuristic: a
  // newly opened lookalike, a navigation race, or stale lastAccessed metadata
  // could make a normal command act on the wrong tab before its warning was
  // returned. Refuse before marking, recording activity, or dispatching any
  // page/CDP operation; the caller must provide a narrower match.
  if (matches.length > 1) {
    const host = (t) => {
      try {
        const u = new URL(t.url);
        // file:// (and friends) parse fine but have an EMPTY host — the
        // warning used to read 'acting on ; also matched: .'. Name the
        // last path segment instead (stress: two file:// tabs).
        return u.host || u.pathname.split('/').pop() || String(t.url).slice(0, 40);
      } catch {
        return String(t.url).slice(0, 40);
      }
    };
    // id + title per match, not just the host: the documented ambiguous case
    // is two tabs on the SAME site (identical-URL dupes), where a hosts-only
    // list reads 'github.com, github.com' and the agent pays a `tabs` round
    // trip to learn what this line could have said. id:<tabId> is the exact
    // reference every command accepts — re-run with it, no guessing.
    const row = (t) => `id:${t.id} ${host(t)}` + (t.title ? ` "${t.title.slice(0, 30)}"` : '');
    throw new Error(
      `⚠ ${matches.length} tabs match "${msg.urlMatch}" — refusing to choose one; matched: ` +
        matches.slice(0, 4).map(row).join(', ') +
        (matches.length > 4 ? ` (+${matches.length - 4} more)` : '') +
        '. Re-run with a longer <match>, or target one exactly: id:<tabId>.'
    );
  }
  return matches[0];
}

// Cloud Bridge's Ask rule (D3b; the cloud arm sets msg._ask for a command set to
// Ask): the person allows it in a chrome-bridge window before it runs. The
// question names the website it would act on — the address it opens, goes to or
// fetches, else its tab's. The tab is picked and refused here exactly as findTab
// will, so nobody is asked about a command that can't run, then pinned: after
// the answer findTab refuses another tab, or this one on another website.
// close --all closes only the tabs it asked about.
async function askGate(msg) {
  if (!msg._ask) return;
  let site = ['open', 'navigate', 'fetch'].includes(msg.type) ? hostOf(msg.url) : null;
  let refNote = '';
  if (msg.type === 'close' && msg.all) {
    const mine = (await chrome.tabs.query({})).filter((t) => tabMatches(t, msg.urlMatch, msg._link) && [null, msg._link].includes(ownerOf(t.id)));
    msg._askTabs = mine.map((t) => t.id);
    if (!mine.length) return; // close --all says why: nothing of this link's matches
    for (const t of mine) refuseOffLimitsTab(t, msg);
    const hosts = new Set(mine.map((t) => hostOf(t.url)));
    site = hosts.size === 1 ? [...hosts][0] : null;
  } else if (msg.type !== 'open' && typeof msg.urlMatch === 'string') {
    const tab = pickTab(msg, await chrome.tabs.query({}));
    assertNotReclaimed(tab.id, msg);
    assertLinkMayDrive(tab.id, msg);
    refuseOffLimitsTab(tab, msg);
    msg._askAt = { tabId: tab.id, host: hostOf(tab.url) };
    if (!['navigate', 'fetch'].includes(msg.type)) site = msg._askAt.host;
    refNote = await askRefNote(tab.id, msg._ask.refs);
  }
  const q = { ...msg._ask, site, note: [msg._ask.note, refNote].filter(Boolean).join(' ') };
  const answer = await askUser(q);
  if (answer !== 'once') throw new Error(askRefusal(q, answer));
  // What the yes still has to fetch (an upload's links: askFor).
  await q.after?.(msg);
  // The answer took part of the call's time, and a wait's was set before the
  // question: it gets what is left now (ends: when the AI app stops waiting).
  if (msg.type === 'wait' && Number.isFinite(q.ends)) msg.timeout = Math.max(1000, Math.min(Number(msg.timeout) || Infinity, q.ends - Date.now()));
}

// tabId -> the clip `record` is taking of that tab (see "record <match>" below).
const recordings = new Map();

async function findTab(msg) {
  let tab = pickTab(msg, await chrome.tabs.query({}));
  // A clip's picture of the step before is still being taken: wait for it (5 s
  // at most), so it shows that step and not this one (a batch sends the next
  // line at once). Then the tab as it is now: that step may have navigated it,
  // and the checks below judge its page.
  const rec = recordings.get(tab.id);
  if (rec) {
    await Promise.race([rec.q, new Promise((r) => setTimeout(r, 5000))]);
    tab = pickTab(msg, await chrome.tabs.query({}));
  }
  // Allowed for one tab on one website (askGate): the person said yes to that.
  if (msg._askAt && (tab.id !== msg._askAt.tabId || hostOf(tab.url) !== msg._askAt.host)) {
    const now = tab.id !== msg._askAt.tabId ? `"${msg.urlMatch}" now matches another tab` : `the tab went to ${hostOf(tab.url) || 'a page with no website'}`;
    throw new Error(`while the user was answering Chrome's question, ${now}, so nothing ran: they allowed it for ${msg._askAt.host || 'the tab it was asked about'}. Run the command again; the user is asked again.`);
  }
  msg._tabId = tab.id;
  msg._ownership = ownershipSeq.get(tab.id) || 0; // a release (and a new claim) while it runs: its session name is not recorded
  swapNotes(tab, msg);
  // Where it was when picked: a cloud command reports that site to the hub's
  // Activity page (cloudSite), and a close or a navigating click leaves none after.
  msg._tabAt = { url: tab.url, pendingUrl: tab.pendingUrl };
  // The ⏏ reclaim gate: the human took this tab back (pill ⏏) and findTab's
  // auto-mark would hand it to the next command in the agent's loop within
  // seconds — refuse everything for the window. `mark` is the deliberate
  // re-claim (passes and clears the flag); `release` passes and KEEPS it (a
  // stray agent release must not launder the tab back). `tabs`/`probe` never
  // reach findTab — listing and routing stay possible while gated.
  assertNotReclaimed(tab.id, msg);
  // Another link's tab: reads pass, everything else is refused here — before
  // mark's reclaim-clear, the auto-mark and any activity record.
  assertLinkMayDrive(tab.id, msg);
  refuseOffLimitsTab(tab, msg);
  if (msg.type === 'mark') {
    humanReclaimed.delete(tab.id);
    persist(); // the re-claim must survive an SW restart too — a resurrected veto would refuse commands on a tab the human handed back
  }
  // Every command resolving here marks the tab, reads included (owner's
  // call: the pill must show on any tab the agent is LOOKING at, not just
  // the ones it changes — a read-only session used to leave the browser
  // looking untouched). Cleanup exceptions: release (removing the pill is
  // its whole job), mark (explicit), unemulate (only meaningful on an
  // already-driven tab). Fire-and-forget like open(): the banner injection
  // can hang on an uncommitted navigation, and drivenTabs updates
  // synchronously, so the block below already sees the tab as driven. The
  // mark is tracked per-tab in markInflight — handlers that must not beat
  // the banner in (note's probe; shot / wait --pixel-change / trusted
  // input's suppression windows) awaitMark() it, which also sees a SIBLING
  // command's mark that a per-message handle would miss.
  if (!['release', 'mark', 'unemulate', 'activate'].includes(msg.type) && !drivenTabs.has(tab.id)) {
    // This command created the claim — if it then hits Chrome's permanent
    // "nothing here is drivable" wall, onmessage undoes THIS mark (#37).
    assertLinkOn(msg);
    msg._markedByMe = true;
    tabOwner.set(tab.id, msg._link); // markTab persists it
    markTab(tab.id).catch(() => {});
  }
  // Not `release`: it would flash ⏳ on the still-driven tab right before
  // releaseTab clears its status. Fire-and-forget for the same
  // uncommitted-nav reason as open() — an awaited executeScript there can
  // pend forever and eat the whole command timeout.
  if (msg.type !== 'release' && drivenTabs.has(tab.id)) {
    setStatus(tab.id, '⏳').catch(() => {});
    recordActivity(tab.id, msg);
  }
  return tab;
}

async function cmdFetch(tab, msg) {
  // --csrf (#43): session APIs (LinkedIn Voyager) check a csrf-token header
  // whose value is the JSESSIONID cookie — httpOnly, so no page-side read can
  // reach it. The debugger already holds the permission: Network.getCookies
  // answers httpOnly cookies for the URL. Brief attach, header attached to
  // the in-page fetch below.
  const headers = { ...(msg.headers || {}) };
  if (msg.csrf) {
    const origin = new URL(msg.url).origin;
    if (!/^https?:/.test(msg.url) || new URL(tab.url).origin !== origin)
      throw new Error('--csrf: request and tab must have the same HTTP(S) origin');
    const document = (await chrome.scripting.executeScript({
      target: { tabId: tab.id, frameIds: [0] },
      world: 'ISOLATED',
      func: () => location.origin,
    }))?.[0];
    if (!document?.documentId || document.result !== origin)
      throw new Error('--csrf: tab document origin changed before cookie access');
    const cookies = await withDbg(tab.id, () => chrome.debugger.sendCommand({ tabId: tab.id }, 'Network.getCookies', { urls: [msg.url] }));
    const j = (cookies?.cookies || []).find((c) => c.name === 'JSESSIONID');
    if (!j) throw new Error('--csrf: no JSESSIONID cookie reaches ' + new URL(msg.url).host + ' — wrong origin, or the profile is not logged in');
    headers['csrf-token'] = j.value.replace(/^"|"$/g, ''); // the cookie stores the value quoted
    const result = (await chrome.scripting.executeScript({
      target: { tabId: tab.id, documentIds: [document.documentId] },
      world: 'ISOLATED',
      func: async (url, headers, origin, cap) => {
        try {
          if (location.origin !== origin || new URL(url).origin !== origin)
            throw new Error('--csrf: document and request origin must match');
          const response = await fetch(url, { credentials: 'include', headers, redirect: 'error' });
          const ct = response.headers.get('content-type') || '';
          const bytes = new Uint8Array(await response.arrayBuffer());
          const truncated = bytes.length > cap;
          const kept = bytes.subarray(0, cap);
          const binary = !/text|json|xml|javascript|csv/i.test(ct);
          let body = '';
          if (binary) {
            for (let offset = 0; offset < kept.length; offset += 0x8000)
              body += String.fromCharCode.apply(null, kept.subarray(offset, offset + 0x8000));
            body = btoa(body);
          } else body = new TextDecoder().decode(kept, { stream: truncated });
          return { ok: true, value: { status: response.status, ct, binary, body, truncated } };
        } catch (error) {
          return { ok: false, error: String(error) };
        }
      },
      args: [msg.url, headers, origin, BODY_CAP],
    }))?.[0]?.result;
    if (!result?.ok) throw new Error(result?.error || '--csrf: no isolated document result');
    return result.value;
  }
  const hasHeaders = Object.keys(headers).length > 0;
  // In-page fetch first — the page's session rides it. A page CSP
  // (connect-src) or a cross-origin CORS refusal falls back to the
  // browser-network read: Network.loadNetworkResource fetches outside the
  // page's JS walls with the profile's credentials — the same wall
  // net --body reads bodies through. Shape handled defensively; a Chrome
  // version that answers differently fails loudly here, not silently.
  try {
    const out = await runEval(tab.id, fetchSrc(msg.url, headers));
    // Where a redirect landed (url) is checked for cloud links, then dropped from
    // the reply. (A public name pointing into the LAN stays out of reach of this check.)
    const { url: landed, ...reply } = out || {};
    const where = cloudLink(msg._link) && landed ? offLimitsUrl(landed) : null;
    if (where) throw offLimitsError(`the request was redirected to ${where}, which`, 'its answer is withheld', where);
    return out ? reply : out;
  } catch (e) {
    if (e?.offLimits) throw e;
    // The fallback can't carry custom headers (Network.loadNetworkResource
    // has no headers param) — a headerless retry of a CSRF-checked API is a
    // 403 that misreads as "the API broke". Fail with the real error instead.
    if (hasHeaders)
      throw new Error(
        String(e).replace(/^(Error:\s*)+/, '') + ' — custom headers ride only the in-page fetch; the browser-network fallback cannot carry them'
      );
    // That fallback follows redirects where nothing can see them: a redirector
    // would hand a cloud link the answer of a blocked website, of the hub's own
    // pages or of an address on this computer or its network, cookies included
    // (review). Cloud fetches stay in the page, always.
    if (cloudLink(msg._link)) {
      const origin = new URL(msg.url).origin;
      throw new Error(
        `${String(e).replace(/^(Error:\s*)+/, '')} — the page refused the request, and Cloud AI apps get no retry outside the page (nothing there can see where a redirect lands). Fetch it from a tab on ${origin}: open ${origin}/, then fetch that tab`
      );
    }
    const read = await withDbg(tab.id, async () => {
      // Chrome 152 tightened loadNetworkResource: options.disableCache is
      // mandatory AND frameId must be provided (stress: the fallback died
      // on both — 'Failed to deserialize options.disableCache', then
      // 'Parameter frameId must be provided for frame targets').
      const tree = await chrome.debugger.sendCommand({ tabId: tab.id }, 'Page.getFrameTree');
      const frameId = tree?.frameTree?.frame?.id;
      const out = await chrome.debugger.sendCommand({ tabId: tab.id }, 'Network.loadNetworkResource', { url: msg.url, frameId, options: { includeCredentials: true, disableCache: false } });
      const rec = out?.resource || {};
      if (!rec.success) {
        // #66: name each layer instead of concatenating them. 'Failed to
        // fetch' is the PAGE's wall (CSP connect-src, or cross-origin with no
        // CORS — the page never saw a status); ERR_HTTP_RESPONSE_CODE_FAILURE
        // is the server ANSWERING with a 4xx/5xx. One failure can be both:
        // cross-origin, the page can not read the error status it caused.
        const inpage = String(e).replace(/^(Error:\s*)+/, '').slice(0, 120);
        const netErr = rec.netErrorName || rec.netError || 'unknown';
        throw new Error(
          'fetch failed — in-page: ' + inpage + (/failed to fetch/i.test(inpage) ? ' (blocked cross-origin or by CSP — the page never saw a status)' : '') +
          '; browser read: ' + netErr + (/HTTP_RESPONSE_CODE_FAILURE/.test(netErr) ? ' (the server answered an HTTP error status — a 4xx/5xx)' : '')
        );
      }
      // The body now STREAMS (rec.stream, Chrome 152) instead of riding
      // rec.content — read it via IO.read or the CLI writes a 0-byte
      // --out (stress: 200 application/json, 0 KB file).
      let binary = !!rec.base64Encoded;
      let truncated = false;
      const bytes = new Uint8Array(BODY_CAP);
      let length = 0;
      const append = (data, encoded) => {
        const chunk = encoded ? Uint8Array.from(atob(data || ''), (char) => char.charCodeAt(0)) : new TextEncoder().encode(data || '');
        const kept = chunk.subarray(0, BODY_CAP - length);
        bytes.set(kept, length);
        length += kept.length;
        truncated ||= kept.length < chunk.length;
        binary ||= !!encoded;
      };
      if (rec.stream) {
        const t0 = Date.now();
        try {
          for (;;) {
            const chunk = await chrome.debugger.sendCommand({ tabId: tab.id }, 'IO.read', { handle: rec.stream, size: BODY_CAP });
            append(chunk.data, chunk.base64Encoded);
            if (chunk.eof || truncated) break;
            if (Date.now() - t0 > 60_000) {
              truncated = true;
              break;
            }
          }
        } finally {
          await chrome.debugger.sendCommand({ tabId: tab.id }, 'IO.close', { handle: rec.stream }).catch(() => {});
        }
      } else append(rec.content, rec.base64Encoded);
      let body = '';
      if (binary) {
        for (let offset = 0; offset < length; offset += 0x8000)
          body += String.fromCharCode.apply(null, bytes.subarray(offset, Math.min(offset + 0x8000, length)));
        body = btoa(body);
      } else {
        body = new TextDecoder().decode(bytes.subarray(0, length), { stream: truncated });
      }
      return {
        status: rec.httpStatusCode ?? rec.statusCode ?? 200,
        ct: rec.mime || rec.headers?.['Content-Type'] || '',
        binary,
        body,
        truncated,
      };
    });
    return read;
  }
}

// A JS dialog (alert/confirm/prompt) blocks the renderer: every eval and
// synthetic key wedges to the server's 70s timeout, so the agent cannot
// rescue itself without CDP — the one channel that answers a dialog.
// Pop-up questions (alert, confirm, prompt) seen through a debugger session
// (attachDbg switches Page events on): the one showing now, per tab, and the
// answers given ahead of time (dialog <match> accept|dismiss with no question
// showing). An answer given ahead holds a session on the tab, with focus
// emulation on a hidden tab, so the question opens there instead of Chrome
// answering it "no" by itself; it is used by the next question or lapses.
const dialogShowing = new Map(); // tabId -> { type, message }
const dialogAhead = new Map(); // tabId -> { answers: [{ accept, text }], timer, focus }
const dialogSaid = new Map(); // tabId -> lines for the next answer (what was asked, what it got)
const dialogWaiters = new Map(); // tabId -> Set of resolvers: a command racing a question that waits
const DIALOG_AHEAD_MS = 60_000;
const quoteQ = (s) => JSON.stringify(String(s ?? '').replace(/\s+/g, ' ').slice(0, 120));
chrome.debugger.onEvent.addListener((src, method, params) => {
  const tabId = src.tabId;
  if (method === 'Page.javascriptDialogClosed') return void dialogShowing.delete(tabId);
  if (method !== 'Page.javascriptDialogOpening' || params?.type === 'beforeunload') return;
  const ahead = dialogAhead.get(tabId);
  const answer = ahead?.answers.shift();
  const asked = `the page asked ${quoteQ(params.message)} (${params.type})`;
  if (!answer) {
    dialogShowing.set(tabId, { type: params.type, message: params.message });
    for (const r of dialogWaiters.get(tabId) || []) r(asked);
    return;
  }
  const said = answer.accept ? (params.type === 'prompt' && answer.text ? `accept with ${quoteQ(answer.text)}` : 'accept') : 'dismiss';
  // Said before it is sent: the step that made the page ask can end before this call's own answer comes back.
  dialogSaid.set(tabId, [...(dialogSaid.get(tabId) || []), `${asked}: answered ${said}, as dialog gave ahead`]);
  chrome.debugger
    .sendCommand({ tabId }, 'Page.handleJavaScriptDialog', { accept: answer.accept, ...(answer.text ? { promptText: answer.text } : {}) })
    .catch((e) => logLine('dialog answer failed: ' + errText(e)));
  // A step that holds it ends it when the step ends (watched): ended here, its
  // focus emulation went off under a --trusted step that was still typing (review L3).
  if (!ahead.answers.length && !ahead.step) endDialogAhead(tabId);
});
async function endDialogAhead(tabId) {
  const ahead = dialogAhead.get(tabId);
  if (!ahead) return;
  dialogAhead.delete(tabId);
  clearTimeout(ahead.timer);
  // A trusted step that lent focus switches it off itself, when it ends.
  if (ahead.focus && !focusLent.has(tabId)) await chrome.debugger.sendCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => {});
  await detachDbg(tabId);
}
// A command that waits on the page (a click whose handler asks a question)
// answers when a question opens with none given ahead: the page is blocked
// until someone answers, and every command on the tab waited its 70 s.
function raceDialog(tabId, work) {
  if (dialogShowing.has(tabId)) return work;
  let done;
  const asked = new Promise((r) => {
    done = r;
    if (!dialogWaiters.has(tabId)) dialogWaiters.set(tabId, new Set());
    dialogWaiters.get(tabId).add(r);
  });
  const off = () => {
    dialogWaiters.get(tabId)?.delete(done);
    if (!dialogWaiters.get(tabId)?.size) dialogWaiters.delete(tabId);
  };
  return Promise.race([work, asked.then((q) => ({ waitingDialog: q }))]).finally(off);
}
const DIALOG_NEXT = (type) => 'answer it: dialog <match> accept' + (type === 'prompt' ? ' --text "…"' : '') + ' or dialog <match> dismiss';

async function cmdDialog(tab, msg) {
  // Ground truth (live, Chrome 152): handleJavaScriptDialog only answers a
  // dialog when the session's Page domain was enabled BEFORE the dialog
  // opened. After the fact, Page.enable wedges on the dialog-blocked
  // renderer, and a no-enable handle answers "No dialog is showing" while
  // the box sits on screen. CDP cannot rescue a stuck tab — but NAVIGATION
  // drops the dialog and revives the renderer (verified against a real
  // 40-minute-stuck alert: nav <match> <url> unwedged it instantly).
  // attachDbg switches them on at every attach since backlog 3.
  const showing = dialogShowing.get(tab.id);
  const said = () => (msg.accept === false ? 'dismissed' : 'accepted') + (showing ? ` ${quoteQ(showing.message)} (${showing.type})` : ' dialog') + ' on tab ' + tab.id;
  // A question a running step raised (a --trusted click whose handler asks):
  // that step holds the tab's CDP queue until the question is answered, so
  // withDbg would wait out its 65 s (review). The session is attached and the
  // answer is a browser-side command: send it at once.
  if (showing && (cdpRefs.get(tab.id) || 0) > 0) {
    const sent = await chrome.debugger
      .sendCommand({ tabId: tab.id }, 'Page.handleJavaScriptDialog', { accept: msg.accept !== false, ...(msg.text ? { promptText: msg.text } : {}) })
      .then(() => true, () => false);
    if (sent) {
      dialogShowing.delete(tab.id);
      return said();
    }
  }
  return await withDbg(tab.id, async () => {
    try {
      await chrome.debugger.sendCommand({ tabId: tab.id }, 'Page.handleJavaScriptDialog', {
        accept: msg.accept !== false,
        ...(msg.text ? { promptText: msg.text } : {}),
      });
      dialogShowing.delete(tab.id);
    } catch (e) {
      if (!/No dialog is showing/.test(errText(e))) throw e;
      dialogShowing.delete(tab.id);
      // "No dialog is showing" + a BLOCKED renderer = a native dialog CDP
      // can't touch. Distinguish it from the honest no-dialog case with a
      // short probe: a blocked renderer can't run any script. Run at once: at
      // the page's document_idle, a page still loading read as a question
      // showing, and nav dropped a form it was sending (review).
      const alive = await Promise.race([
        chrome.scripting.executeScript({ target: { tabId: tab.id }, injectImmediately: true, func: () => true }).then((r) => !!r?.[0]?.result?.value, () => false),
        new Promise((r) => setTimeout(() => r(null), 1500)),
      ]);
      if (alive === null)
        throw new Error(
          'a dialog IS showing but cannot be answered over CDP on this Chrome (the debugger must have attached before the dialog opened). ' +
            'Dismiss it by navigating — nav <match> <any url> drops the dialog and revives the tab — or: close <match>'
        );
      return null; // renderer alive → no question showing: this answer is for the next one
    }
    return said();
  }).then((done) => done ?? dialogAheadFor(tab, msg));
}
// No question showing: keep this answer for the next one (several calls queue,
// in order: a confirm, then a prompt). The session and its focus emulation
// stay until the last one is used or a minute passes.
async function dialogAheadFor(tab, msg) {
  let ahead = dialogAhead.get(tab.id);
  if (!ahead) {
    // In the map before the first await: a second dialog at the same moment
    // joins this one. Set after the attach, it attached again and replaced it:
    // the first answer was lost and one debugger share never let go (review L1).
    ahead = { answers: [], timer: null, focus: false, setting: true }; // setting: no step takes it before its answer is in (watched)
    dialogAhead.set(tab.id, ahead);
    ahead.ready = (async () => {
      try {
        await attachDbg(tab.id);
      } catch (e) {
        if (dialogAhead.get(tab.id) === ahead) dialogAhead.delete(tab.id);
        throw e;
      }
      try {
        // A hidden tab: Chrome answers a question "no" by itself unless the page counts as in front.
        if ((await runEval(tab.id, 'document.visibilityState').catch(() => null)) === 'hidden') {
          await chrome.debugger.sendCommand({ tabId: tab.id }, 'Emulation.setFocusEmulationEnabled', { enabled: true });
          ahead.focus = true;
        }
      } catch (e) {
        await endDialogAhead(tab.id);
        throw e;
      }
    })();
  }
  await ahead.ready;
  ahead.setting = false;
  // Dropped while it was set up (the session ended, the tab closed): "kept" would be false.
  if (dialogAhead.get(tab.id) !== ahead) throw new Error(`this answer was not kept: the debugger session on tab ${tab.id} ended while it was set up — run dialog again`);
  clearTimeout(ahead.timer);
  // Its own entry only: one an external detach or a closed tab dropped left its
  // timer running, and it ended the next answer given within the minute (review L2).
  ahead.timer = setTimeout(() => dialogAhead.get(tab.id) === ahead && endDialogAhead(tab.id), DIALOG_AHEAD_MS);
  ahead.answers.push({ accept: msg.accept !== false, ...(msg.text ? { text: msg.text } : {}) });
  const n = ahead.answers.length;
  return `no question is showing on tab ${tab.id}, so this answer (${msg.accept === false ? 'dismiss' : 'accept'}${msg.text ? ' with ' + quoteQ(msg.text) : ''}) is kept for the ${n === 1 ? 'next one' : 'question after the ' + (n - 1) + ' answer' + (n === 2 ? '' : 's') + ' given before it'} the page asks during your next step (within ${DIALOG_AHEAD_MS / 1000} s; the step ends it, used or not): now run the step that makes it ask (click <match> …)${ahead.focus ? ". The tab is hidden, so focus emulation is on until then (the page counts as in front and seen, and Chrome's debugging bar shows)" : ''}`;
}

// File upload: eval can't touch <input type=file> (JS-set values are ignored
// for security), but CDP DOM.setFileInputFiles is the DevTools path and fires
// real input/change events, so frameworks see a genuine selection. The target
// is tagged page-side (refs live in whatever world snap ran in, but the DOM
// is shared), found via CDP querySelector, then untagged. Hidden inputs work
// — the common "pretty label wrapping a display:none input" pattern is
// exactly why the descendant search below exists.
// --chooser: the app creates its input DETACHED and opens the OS picker from
// a trigger click (Slides' 'Upload from computer') — there is no input in the
// DOM to target. Intercept the chooser instead: Page.fileChooserOpened hands
// over the input's backendNodeId, no native dialog ever shown (#56).
const chooserWaiters = new Map(); // tabId -> { resolve } while an upload --chooser waits
chrome.debugger.onEvent.addListener((src, method, params) => {
  if (method !== 'Page.fileChooserOpened') return;
  const w = chooserWaiters.get(src.tabId);
  if (!w) return;
  chooserWaiters.delete(src.tabId);
  w.resolve(params);
});
// Files are local paths (the CLI) or { name, mimeType, data: base64 } (Cloud
// Bridge, which has no disk): paths go through DOM.setFileInputFiles, bytes
// become File objects set through a DataTransfer — then input + change fire,
// as setFileInputFiles does.
const uploadNames = (files) => files.map((f) => (typeof f === 'string' ? f.split('/').pop() : f.name)).join(', ');
const SET_FILE_BYTES = `function (files) {
  const dt = new DataTransfer();
  for (const f of files) {
    const bin = atob(f.data);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    dt.items.add(new File([bytes], f.name, { type: f.mimeType || '' }));
  }
  this.files = dt.files;
  this.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  this.dispatchEvent(new Event('change', { bubbles: true }));
}`;
const byteFile = (f) => f && typeof f === 'object' && typeof f.name === 'string' && typeof f.data === 'string';
function checkUploadFiles(files, word = 'upload') {
  if (!Array.isArray(files) || !files.length || !(files.every((f) => typeof f === 'string') || files.every(byteFile)))
    throw new Error(word + ' files must all be paths, or all { name, mimeType, data (base64) }');
}
async function setInputFiles(tabId, node, files) {
  if (files.every((f) => typeof f === 'string')) return chrome.debugger.sendCommand({ tabId }, 'DOM.setFileInputFiles', { ...node, files });
  if (node.backendNodeId) await chrome.debugger.sendCommand({ tabId }, 'DOM.getDocument', { depth: 0 });
  const { object } = await chrome.debugger.sendCommand({ tabId }, 'DOM.resolveNode', node);
  try {
    const r = await chrome.debugger.sendCommand({ tabId }, 'Runtime.callFunctionOn', {
      objectId: object.objectId, functionDeclaration: SET_FILE_BYTES, arguments: [{ value: files.map(({ name, mimeType, data }) => ({ name, mimeType, data })) }],
    });
    if (r?.exceptionDetails) throw new Error('setting the files failed in the page: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  } finally {
    await chrome.debugger.sendCommand({ tabId }, 'Runtime.releaseObject', { objectId: object.objectId }).catch(() => {});
  }
}
// paste --file (P111): the files reach the page the way a pasted screenshot
// does, in a paste event on the focused (or given) element whose
// clipboardData holds them. That is the only way in for a composer that has
// no file input an agent can aim at (a comment box that takes images, a chat
// box, an editor): the owner's notes sent the file as base64 inside eval,
// under a command's size limit. Here the files are Chrome's own File objects
// for the paths: DOM.setFileInputFiles on an <input type=file> that is made
// in the page's world and never put into the page (measured 2026-12-08,
// Chrome for Testing 1248: it takes a detached input by objectId, a 5 MB file
// arrives whole, and a handler reads clipboardData.types ['Files'], .files
// and .items[i].getAsFile() as on a person's paste). Bytes (Cloud Bridge,
// which has no disk) become Files in the page, as for upload.
// The event is not trusted, so Chrome does nothing with it by itself: a
// field with no paste handler for files shows nothing, and the answer says
// that the page did not claim it.
// pasteAimSrc → the input, with the element the paste goes to kept on it:
// the given one or the focused one, down into a same-origin frame or an open
// shadow root as for a text paste. Nothing focused is the page's body, where
// a page that listens on the document takes a paste too.
const pasteAimSrc = (target) => `(() => {
  ${DEEPQ}
  const sel = ${JSON.stringify(target || '')};
  let el = document.activeElement || document.body;
  if (sel) {
    el = mustQuery(sel);
    el.scrollIntoView({ block: 'center' });
  }
  try { for (let inner; el && (inner = shadowOf(el)?.activeElement || (el.tagName === 'IFRAME' && el.contentDocument?.activeElement)); ) el = inner; } catch {}
  if (sel) el.focus?.();
  const input = el.ownerDocument.createElement('input');
  input.type = 'file';
  input.multiple = true;
  input.bridgeTarget = el;
  return input;
})()`;
// this: that input. A path Chrome could not read comes as a file of no bytes,
// with no error (measured), so that one is refused before the event.
const PASTE_FILES = `function (files) {
  const el = this.bridgeTarget, W = el.ownerDocument.defaultView || window;
  const dt = new W.DataTransfer();
  for (const f of files) {
    const bin = atob(f.data);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    dt.items.add(new W.File([bytes], f.name, { type: f.mimeType || '' }));
  }
  for (const f of this.files) {
    if (!f.size) throw new Error('Chrome read no bytes from ' + f.name + ': the file is empty, or Chrome may not read that folder (macOS asks for Desktop, Documents and Downloads) — nothing was pasted');
    dt.items.add(f);
  }
  const taken = !el.dispatchEvent(new W.ClipboardEvent('paste', { bubbles: true, cancelable: true, composed: true, clipboardData: dt }));
  return { taken, at: '<' + el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + '>' };
}`;
const PASTE_NOT_TAKEN = ' — ⚠ the page did not claim this paste (nothing cancelled the event), so the file may not be there: look with snap or shot. A field with a file input takes a file with upload <match> <@ref|css> <file...>';
async function cmdPasteFiles(tab, msg) {
  checkUploadFiles(msg.files, 'paste');
  const paths = typeof msg.files[0] === 'string';
  return await actAndVerify(tab.id, msg, async (beforeDispatch = () => {}) => {
    let said;
    await withDbg(tab.id, async () => {
      beforeDispatch();
      const send = (method, params) => chrome.debugger.sendCommand({ tabId: tab.id }, method, params);
      // The page's own words (element not found: …), without the stack.
      const thrown = (r) => {
        if (r?.exceptionDetails) throw new Error(String(r.exceptionDetails.exception?.description || r.exceptionDetails.text).split('\n')[0].replace(/^(Uncaught )?(Error: )?/, ''));
        return r.result;
      };
      const { objectId } = thrown(await send('Runtime.evaluate', { expression: pasteAimSrc(msg.target) }));
      try {
        if (paths) await send('DOM.setFileInputFiles', { objectId, files: msg.files });
        beforeDispatch();
        said = thrown(await send('Runtime.callFunctionOn', { objectId, functionDeclaration: PASTE_FILES, returnByValue: true, arguments: [{ value: paths ? [] : msg.files.map(({ name, mimeType, data }) => ({ name, mimeType, data })) }] })).value;
      } finally {
        await send('Runtime.releaseObject', { objectId }).catch(() => {});
      }
    });
    return `pasted ${msg.files.length} file(s) into ${msg.target || said.at}: ${uploadNames(msg.files)}${said.taken ? '' : PASTE_NOT_TAKEN}`;
  });
}
async function cmdUpload(tab, msg) {
  checkUploadFiles(msg.files);
  if (msg.chooser) {
    // The OS picker only opens from a real user gesture — a synthetic
    // el.click() on the trigger is ignored (verified live), so the trigger
    // click goes through CDP Input like any --trusted click, and like one it
    // lends a tab that is not in front focus emulation for the command (inFront).
    return await inFront(tab, msg, 'target the file input directly without --chooser (works on hidden tabs)', async () => {
      await awaitMark(tab.id);
      return await actAndVerify(tab.id, msg, async (beforeDispatch = () => {}) => {
        let suppression = null;
        await withDbg(tab.id, async () => {
          beforeDispatch();
          await chrome.debugger.sendCommand({ tabId: tab.id }, 'Page.enable');
          await chrome.debugger.sendCommand({ tabId: tab.id }, 'Page.setInterceptFileChooserDialog', { enabled: true });
          let chooserTimer;
          try {
            const look = (again) => runEval(tab.id, trustedPointSrc(msg.target, true, false, again)).then((s) => JSON.parse(s), notActed);
            let point = await look();
            if (!point.inBanner) suppression = await removeBannerForCapture(tab.id);
            point = await aimedStill(point, look); // throws when the page keeps moving
            await refuseOffLimitsFrame(tab.id, msg, FRAME_UNDER_CHOOSER);
            beforeDispatch();
            const opened = new Promise((resolve, reject) => {
              chooserTimer = setTimeout(() => {
                chooserWaiters.delete(tab.id);
                reject(new Error('no file chooser opened within 5s of clicking ' + msg.target + ' — is that the element that opens the picker?'));
              }, 5000);
              chooserWaiters.set(tab.id, { resolve: (event) => { clearTimeout(chooserTimer); resolve(event); } });
            });
            await cdpMouseClick(tab.id, point.cx, point.cy);
            const ev = await opened;
            if (msg.files.length > 1 && ev.mode !== 'selectMultiple') throw new Error('this file chooser takes a single file — pass one');
            await setInputFiles(tab.id, { backendNodeId: ev.backendNodeId }, msg.files);
          } finally {
            clearTimeout(chooserTimer);
            chooserWaiters.delete(tab.id);
            await chrome.debugger.sendCommand({ tabId: tab.id }, 'Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {});
            if (suppression !== null) await restoreBanner(tab.id, suppression);
          }
        });
        const names = uploadNames(msg.files);
        return `uploaded ${msg.files.length} file(s) via the file chooser on ${msg.target}: ${names}`;
      });
    });
  }
  const TAG = 'data-bridge-upload';
  // The whole body rides actAndVerify so the verdict baseline precedes the
  // CDP mutation (setFileInputFiles fires real input/change events).
  return await actAndVerify(tab.id, msg, async (beforeDispatch = () => {}) => {
    const picked = await runEval(
      tab.id,
      `(() => {
      ${DEEPQ}
      const sel = ${JSON.stringify(msg.target)};
      const el = mustQuery(sel);
      // A label ties a box to its input elsewhere: the box is the label, sits
      // in it, or holds it (label for=).
      const byLabel = (l) => (l?.control?.type === 'file' ? l.control : null);
      let input = el.tagName === 'INPUT' && el.type === 'file' ? el : el.querySelector?.('input[type=file]') || byLabel(el.closest?.('label')) || [...(el.querySelectorAll?.('label') || [])].map(byLabel).find(Boolean);
      let note = '';
      // No parent-subtree fallback: from a stray target (a heading) it would
      // pick some unrelated input. A drop box keeps its input elsewhere
      // (backlog 17: "no file input at or inside @e2", and the agent had to
      // find --chooser in the help): the page's only file input is used and
      // named, with its label, and said to be outside the box, since it may
      // be another one (an avatar picker: Part 2 review); several are listed;
      // none names --chooser.
      if (!input) {
        const all = [...document.querySelectorAll('input[type=file]')];
        const name = (i) => {
          const l = (i.labels?.[0]?.textContent || i.getAttribute('aria-label') || '').trim().replace(/\\s+/g, ' ').slice(0, 40);
          return 'input' + (i.id ? '#' + i.id : '') + (i.name ? '[name="' + i.name + '"]' : '') + (l ? ' "' + l + '"' : '') + (i.accept ? ' (accepts ' + i.accept + ')' : '');
        };
        const miss = 'no file input at or inside ' + sel;
        if (!all.length) throw new Error(miss + ', and the page has none: it opens the file picker from a button — upload <match> <that button> <file...> --chooser');
        if (all.length > 1) throw new Error(miss + ' — the page has ' + all.length + ': ' + all.slice(0, 6).map(name).join(', ') + '. Target one of them (a css selector), or the button that opens the picker with --chooser');
        input = all[0];
        note = " (no file input at or inside " + sel + ", so the page's only one took the file: " + name(input) + ', which is outside ' + sel + ' — check the page shows the file where you meant; if not, upload to the button that opens the picker with --chooser)';
      }
      input.setAttribute(${JSON.stringify(TAG)}, '');
      return { mode: input.multiple ? 'multiple' : 'single', note };
    })()`
    );
    const { mode, note } = picked;
    if (mode === 'single' && msg.files.length > 1) {
      await runEval(tab.id, `document.querySelector('[${TAG}]')?.removeAttribute('${TAG}')`).catch(() => {});
      throw new Error('input has no "multiple" attribute — pass one file');
    }
    try {
      await withDbg(tab.id, async () => {
        beforeDispatch();
        const { root } = await chrome.debugger.sendCommand({ tabId: tab.id }, 'DOM.getDocument', { depth: 1 });
        const { nodeId } = await chrome.debugger.sendCommand({ tabId: tab.id }, 'DOM.querySelector', {
          nodeId: root.nodeId,
          selector: `[${TAG}]`,
        });
        if (!nodeId) throw new Error('tagged input vanished mid-upload — re-snap and retry');
        beforeDispatch();
        await setInputFiles(tab.id, { nodeId }, msg.files);
      });
    } finally {
      await runEval(tab.id, `document.querySelector('[${TAG}]')?.removeAttribute('${TAG}')`).catch(() => {});
    }
    const names = uploadNames(msg.files);
    return `uploaded ${msg.files.length} file(s) to ${msg.target}: ${names}${note}`;
  });
}

const shotFallbackQ = new Map(); // windowId -> captureVisibleTab fallback chain (see cmdShot's catch)
// perf --load (backlog 32): reload the tab and read the browser's own timing
// of that load — first paint, the largest paint and what it was, every layout
// shift, the slowest files. A page loaded where it is not seen paints
// nothing, so the reload runs in front: under focus emulation of its own on a
// hidden tab. Buffered entries: they were recorded while the page loaded.
const LOAD_TIMING_SRC = `(() => new Promise((done) => {
  const ms = (t) => Math.round(t) + ' ms';
  const what = (el, url) => el ? '<' + el.localName + (el.id ? '#' + el.id : '') + (url ? ' ' + url.split('?')[0].split('/').pop() : '') + '>' : url ? url.split('?')[0].split('/').pop() : '?';
  let lcp = null, cls = 0;
  const shifts = [];
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) lcp = e; }).observe({ type: 'largest-contentful-paint', buffered: true }); } catch {}
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) if (!e.hadRecentInput) { cls += e.value; shifts.push(e); } }).observe({ type: 'layout-shift', buffered: true }); } catch {}
  setTimeout(() => {
    const nav = performance.getEntriesByType('navigation')[0];
    const paint = Object.fromEntries(performance.getEntriesByType('paint').map((p) => [p.name, p.startTime]));
    const lines = [];
    lines.push('load ' + location.host + location.pathname + ' · ' + (nav ? ms(nav.loadEventEnd || nav.duration) + ' to load, the page readable (DOMContentLoaded) at ' + ms(nav.domContentLoadedEventEnd) : 'no navigation timing'));
    lines.push('first paint ' + (paint['first-paint'] != null ? ms(paint['first-paint']) : 'none') + ' · first contentful paint ' + (paint['first-contentful-paint'] != null ? ms(paint['first-contentful-paint']) : 'none') + ' · largest contentful paint ' + (lcp ? ms(lcp.startTime) + ' ' + what(lcp.element, lcp.url) : 'none'));
    lines.push('layout shift ' + cls.toFixed(3) + (shifts.length ? ' (' + shifts.length + ': ' + shifts.slice(0, 5).map((s) => 'at ' + ms(s.startTime) + ' ' + s.value.toFixed(3) + ' ' + (s.sources || []).slice(0, 2).map((x) => what(x.node)).join(' ')).join(', ') + ')' : ' (none)'));
    const slow = performance.getEntriesByType('resource').sort((a, b) => b.duration - a.duration).slice(0, 5);
    if (slow.length) lines.push('slowest files: ' + slow.map((r) => ms(r.duration) + ' ' + r.name.split('?')[0].replace(location.origin, '') + (r.transferSize ? ' (' + Math.round(r.transferSize / 1024) + ' KB)' : '')).join(' · '));
    done(lines.join('\\n'));
  }, 100);
}))()`;
async function perfLoad(tab, msg) {
  return await inFront(tab, msg, 'run perf without --load (it needs no reload)', async () => {
    const loaded = waitForLoad(tab.id, 20000);
    await chrome.tabs.reload(tab.id);
    const complete = await loaded;
    // The largest paint and late shifts can come after the load event.
    await new Promise((r) => setTimeout(r, 1500));
    const text = await runEval(tab.id, LOAD_TIMING_SRC);
    return (complete ? '' : 'the page did not finish loading in 20 s — what it had then:\n') + text;
  });
}

// cookies <match> [name] (backlog 31): the tab's cookies through its debugger
// session (no cookies permission), HttpOnly ones included. A cookie can be a
// login, so a list cuts every value short and hides the ones scripts cannot
// read; only a cookie asked for by name is printed whole. The command line only.
const COOKIE_CUT = 8;
function cookieLines(cookies, name) {
  const when = (c) => (c.session || !(c.expires > 0) ? 'session' : 'expires ' + new Date(c.expires * 1000).toISOString().slice(0, 10));
  const about = (c) => `${c.domain}${c.path}${c.httpOnly ? ' HttpOnly' : ''}${c.secure ? ' Secure' : ''}${c.sameSite ? ' SameSite=' + c.sameSite : ''} · ${when(c)}`;
  if (name !== undefined) {
    const hits = cookies.filter((c) => c.name === name);
    if (!hits.length) throw new Error(`no cookie named "${name}" for this tab's address — it has: ${cookies.map((c) => c.name).join(', ') || 'none'}`);
    return hits.map((c) => `${c.name}=${c.value}\n  ${about(c)}`).join('\n');
  }
  if (!cookies.length) return "no cookies for this tab's address";
  const lines = cookies.map((c) => {
    const v = c.httpOnly ? `(hidden: HttpOnly, ${c.value.length} chars)` : c.value.length > COOKIE_CUT ? c.value.slice(0, COOKIE_CUT) + `… (${c.value.length} chars)` : c.value;
    return `${c.name}=${v} · ${about(c)}`;
  });
  return lines.join('\n') + `\n(values are cut, and hidden where scripts cannot read them: cookies <match> <name> prints one whole)`;
}
async function cmdCookies(msg) {
  if (cloudLink(msg._link)) throw new Error('cookies is for the command line only: a cookie can be a login');
  const tab = await findTab(msg);
  const { cookies = [] } = await withDbg(tab.id, () => chrome.debugger.sendCommand({ tabId: tab.id }, 'Network.getCookies', { urls: [tab.url] }));
  return cookieLines(cookies, msg.name);
}

// shot <match> out.pdf (backlog 23): Chrome's own print of the page as it is
// now (what was typed, opened or changed in the tab), background graphics on.
async function shotPdf(tab, msg) {
  if (cloudLink(msg._link)) throw new Error('a PDF of a page is saved by the command line only: through Cloud Bridge, take a picture (a .png name)');
  await awaitMark(tab.id);
  const bannered = await withDbg(tab.id, async () => {
    const hidden = await removeBannerForCapture(tab.id);
    try {
      const { data } = await chrome.debugger.sendCommand({ tabId: tab.id }, 'Page.printToPDF', { printBackground: true, preferCSSPageSize: true });
      return data;
    } finally {
      await restoreBanner(tab.id, hidden);
    }
  });
  return 'data:application/pdf;base64,' + bannered;
}

// The scroll that brings a boxed element into view, in brackets: its own
// target, or for text=words the scroll that goes on until the words show
// (said: as one text node spells them; with none no step is named).
const scrollTo = (r) => (!r.target.startsWith('text=') ? ` (scroll <match> ${r.target})` : r.said ? ` (scroll <match> down --until ${JSON.stringify(r.said)})` : '');
// The page's own scroll bar taken away, as a user style: no page CSP refuses it and no page rule wins over it.
const NO_BAR = (tabId) => ({ target: { tabId }, css: 'html { scrollbar-width: none !important; }', origin: 'USER' });
async function cmdShot(tab, msg) {
  if (msg.format === 'pdf') return shotPdf(tab, msg);
  const format = msg.format === 'jpeg' ? 'jpeg' : 'png';
  // First-ever shot on a fresh tab: let the in-flight auto-mark LAND before
  // the banner-free capture window — its injectBanner queues behind groupTab's
  // round trips and could otherwise arrive between removeBannerForCapture and
  // captureScreenshot, baking the pill into the PNG (and, for --diff, into
  // the baseline every later shot compares against).
  await awaitMark(tab.id);
  // One try covers the CDP capture AND its attach: a failed attach (chrome://,
  // Web Store) routes to the same captureVisibleTab fallback as a failed
  // capture — and withDbg's detach then correctly never runs (a detach after a
  // failed attach was the phantom-doctor-row bug).
  try {
    return await withDbg(tab.id, async () => {
      // Every CDP capture below (viewport/crop/full/diff) and even the
      // cdp-less fallback runs banner-free: the pill and its active gradient
      // frame border are bridge UI and must not be in the shot (the band
      // artifact, the self-triggering pill — see removeBannerForCapture).
      const bannered = await removeBannerForCapture(tab.id);
      let noBar = false; // the page's scroll bar is taken away (--crop <element>): put back in the finally
      try {
        // --box: measured now, so an element that is not there is refused
        // before any capture, and again right after the capture, which is what
        // the boxes are drawn from: attaching the debugger and a capture
        // beyond the viewport can both resize the page (the debugging bar, the
        // spurious resize in cropDataUrl's note), and a transition may still
        // run. The capture itself is a png then, so a jpeg is encoded once,
        // with the boxes on it.
        const boxed = Array.isArray(msg.boxes) && msg.boxes.length > 0;
        if (boxed) await boxRects(tab.id, msg.boxes);
        // Did the default --max make the picture smaller (the CLI's reminder)?
        const capped = (s) => msg.max == null && s < (msg.scale || 1);
        const params = { format: boxed ? 'png' : format };
        if (params.format === 'jpeg') params.quality = msg.quality ?? 80;
        let area, how, aim, cropTo;
        // Downscale to a long edge of `max` px (0 = native). Claude resizes
        // anything past ~1568px on read anyway, so a native-res capture of a big
        // window buys file size, never detail — smaller capture, same answer.
        const max = maxOf(msg);
        // Captures render at devicePixelRatio, so budget max/dpr CSS px to keep
        // the OUTPUT long edge <= max (visualViewport is in device px).
        let dpr = 1;
        const cap = (w, h) => Math.min(msg.scale || 1, max / (Math.max(w, h) * dpr));
        if (msg.full) {
          // Full page: render beyond the viewport, clip to the CSS content size.
          const m = await chrome.debugger.sendCommand({ tabId: tab.id }, 'Page.getLayoutMetrics');
          const c = m.cssContentSize;
          dpr = emulatedDsf.get(tab.id) || dprOf(m);
          params.captureBeyondViewport = true;
          // Floor at the viewport: a transient/mid-load metrics read can report
          // content narrower than the visible page (#24 captured a 127px-wide
          // strip of a 1280px page) — a full-page shot is never smaller than
          // what the user sees.
          const w = Math.max(Math.ceil(c.width), Math.ceil(m.cssVisualViewport.clientWidth));
          const h = Math.min(Math.max(Math.ceil(c.height), Math.ceil(m.cssVisualViewport.clientHeight)), 16384);
          params.clip = { x: 0, y: 0, width: w, height: h, scale: cap(w, h) };
          area = { x: -m.cssVisualViewport.pageX, y: -m.cssVisualViewport.pageY, w, h };
          // Past the cap is one cause. The other: the page's own scroll area
          // does not hold it (an app shell that scrolls a panel, a drawer
          // parked off the left edge), and --crop would not reach it either.
          how = (r) => r.y - area.y >= 16384
            ? 'it is past the 16384 px of height a --full shot holds: take that part with --crop'
            : `it is not in the page's own scroll area (inside a panel that scrolls, or off the page's edge): scroll it into view${scrollTo(r)} and take the shot without --full`;
        } else if (msg.crop || msg.cropTo) {
          aim = async () => {
            let crop = msg.crop;
            // --crop <element> (P111): its place is read here, with the
            // debugger attached. A rect from measure is from before the
            // debugging bar opened: the window's page is shorter by the bar
            // during the capture, so whatever is anchored to the bottom or
            // centred has moved (the owner's notes: 831 against 887 px).
            // Whole px outward, so the element's own edge pixels are in.
            if (msg.cropTo) {
              cropTo = (await boxRects(tab.id, [{ target: msg.cropTo }], '--crop')).rects[0];
              crop = [Math.floor(cropTo.x), Math.floor(cropTo.y), Math.ceil(cropTo.x + cropTo.w) - Math.floor(cropTo.x), Math.ceil(cropTo.y + cropTo.h) - Math.floor(cropTo.y)];
            }
            // --crop x,y are viewport-relative (measure output); clip is page-absolute.
            // Same whole-px rounding as captureViewport — fractional viewport
            // offsets (infobar settle) would otherwise re-AA high-contrast edges
            // between captures.
            const m = await chrome.debugger.sendCommand({ tabId: tab.id }, 'Page.getLayoutMetrics');
            const v = m.cssVisualViewport;
            if (cropTo) {
              // The part of it that is on the page: a clip that starts left of
              // the page or above it comes back blank, all of it (measured
              // 2026-12-08, Chrome for Testing 1248: a drawer parked at -60 px).
              const x0 = Math.max(crop[0], -Math.round(v.pageX)), y0 = Math.max(crop[1], -Math.round(v.pageY));
              crop = [x0, y0, crop[0] + crop[2] - x0, crop[1] + crop[3] - y0];
              if (crop[2] < 1 || crop[3] < 1) throw shotErr(`--crop ${msg.cropTo} (${cropTo.name}) is off the page's edge, at x=${Math.round(cropTo.x)}, y=${Math.round(cropTo.y)}: no scroll reaches it, so no picture can hold it — crop to an element on the page`);
            }
            dpr = emulatedDsf.get(tab.id) || dprOf(m);
            params.captureBeyondViewport = true;
            params.clip = { x: Math.round(crop[0] + v.pageX), y: Math.round(crop[1] + v.pageY), width: crop[2], height: crop[3], scale: cap(crop[2], crop[3]) };
            area = { x: crop[0], y: crop[1], w: crop[2], h: crop[3] };
            how = (r) => `the --crop ${msg.cropTo ? `element ${msg.cropTo} (${cropTo.name}, at ${crop.join(',')})` : `rect ${crop.join(',')}`} does not reach it: the element is at x=${Math.round(r.x)}, y=${Math.round(r.y)}, ${Math.round(r.w)}×${Math.round(r.h)} — ${msg.cropTo ? 'crop to an element that holds both' : 'widen the crop to hold it'}`;
          };
          // An element is looked up after the frames below have settled.
          if (!msg.cropTo) await aim();
        } else {
          // Viewport: cssVisualViewport fields are pageX/pageY/clientWidth/
          // clientHeight (no x/y/width/height — that's what broke --scale).
          if (msg.diff) {
            // --diff: whole-viewport png compared against the previous --diff
            // shot of this tab (baseline updates every call, like snap --diff).
            // On change the saved file is the CHANGED REGION only — the one
            // thing a canvas-watcher actually wants to look at.
            const prev = shotBaselines.get(tab.id);
            const nav0 = navSeq.get(tab.id) || 0; // commit-time guard below: a mid-capture/diff navigation must not let the OLD document's frame become the NEW one's baseline
            const cap = await captureViewport(tab.id, { ...msg, format: 'png' });
            const full = 'data:image/png;base64,' + cap.b64;
            // Commit guards: a release mid-capture (it takes no CDP lock — a
            // supported interleaving) cleared the baselines, a navigation
            // bumped navSeq — either way re-adding pins OLD-document pixels
            // as the next session's baseline. Returns whether it committed;
            // the notes must not claim a save that didn't happen.
            const setBase = () => {
              if (!drivenTabs.has(tab.id) || (navSeq.get(tab.id) || 0) !== nav0) return false;
              shotBaselines.set(tab.id, { b64: cap.b64, clip: cap.clip });
              return true;
            };
            if (!prev) {
              const kept = setBase();
              return { note: kept ? 'diff: baseline saved — run the action, then shot <match> <out> --diff again; this file is the full capture' : 'diff: page navigated or tab released mid-capture — no baseline kept; this file is the full capture', data: full };
            }
            // A navigation (or release) that landed mid-capture already
            // deleted the baseline (onUpdated / releaseTab) — prev is the OLD
            // document's pixels and diffing against them is the cross-document
            // garbage diff the delete exists to prevent. Bail; the next
            // --diff re-baselines. (setBase can't help here: navSeq moved.)
            if (shotBaselines.get(tab.id) !== prev) {
              return { note: 'diff: page navigated or tab released mid-capture — no baseline kept; run the action, then shot <match> <out> --diff again', data: full };
            }
            // Commit the baseline only once the comparison (and the crop) has
            // actually run — a throw mid-diff must not swallow the observed
            // change into the baseline, or the retry would report 'no change'
            // (found by review).
            const cmp = await pixelDiff(prev.b64, cap.b64);
            if (cmp.error) {
              const kept = setBase();
              return { note: 'diff: ' + cmp.error + (kept ? '' : ' — but the baseline was NOT saved (page navigated or tab released mid-diff)'), data: full };
            }
            if (!cmp.changed) {
              cmp.bmp.close();
              const kept = setBase();
              return { note: 'diff: no pixel change since the previous shot' + (kept ? ' (baseline updated)' : ' (page navigated or tab released mid-diff — baseline NOT updated)'), data: full };
            }
            const box = changedBox(cmp, cmp.bmp);
            const data = await cropDataUrl(cmp.bmp, box.x, box.y, box.w, box.h);
            cmp.bmp.close();
            const kept = setBase();
            const { x: cssX, y: cssY } = cssBox(cap, box);
            return {
              note: `diff: ${cmp.pct}% of pixels changed — the saved file is the changed region (${box.w}×${box.h}px; CSS offset x=${cssX}, y=${cssY} for measure/crop). ` + (kept ? 'Baseline is now THIS shot.' : 'Page navigated or tab released mid-diff — baseline NOT updated.'),
              data,
            };
          }
          const cap = await captureViewport(tab.id, boxed ? { ...msg, format: 'png' } : msg);
          if (boxed) {
            // The picture is the whole viewport, scrollbars included: innerWidth wide.
            const { rects, view } = await boxRects(tab.id, msg.boxes);
            return await drawBoxes(cap.b64, msg, rects, { x: 0, y: 0, w: view.w, h: view.h }, (r) => `it is not on screen: scroll it into view first${scrollTo(r)}, or take the whole page with --full`, capped(cap.s));
          }
          return `data:image/${cap.format};base64,${cap.b64}`;
        }
        // Raw path (full/crop): captureViewport re-removes at its own capture;
        // this sendCommand doesn't go through it — same timing-proof removal.
        await settleFrames(tab.id);
        await removeBannerForCapture(tab.id);
        // --crop <element>: a capture beyond the viewport is drawn with the
        // page's scroll bar gone. Where the bar takes room (Linux, Windows, a
        // page with its own ::-webkit-scrollbar) the page is that much wider
        // in the picture than it was when measured, and whatever is placed
        // from the right edge, centred or sized in % has moved: a dock at
        // right:0 came out 15 px off (review of P111; measured 2026-12-08,
        // Chrome for Testing 1248). So the bar is gone for the measure too,
        // until the boxes are drawn. Emulation.setScrollbarsHidden does not
        // do it: the bar's room stays.
        // ponytail: the page's own bar only; a panel that scrolls inside the
        // page keeps its bar's room (measure what a capture does to it first).
        if (msg.cropTo) {
          noBar = await chrome.scripting.insertCSS(NO_BAR(tab.id)).then(() => true, () => false);
          await aim();
        }
        let res = await captureScreenshot(tab.id, params);
        // --crop <element>: look where it is now, and take the picture again
        // if it moved while the first was taken (the debugging bar still
        // opening, the resize a capture beyond the viewport fires on the
        // page). Twice at most: a page that never rests gets the last one.
        for (let again = 0; cropTo && again < 2; again++) {
          const was = cropTo;
          await aim();
          if (['x', 'y', 'w', 'h'].every((k) => Math.abs(was[k] - cropTo[k]) < 0.5)) break;
          res = await captureScreenshot(tab.id, params);
        }
        const cropped = cropTo ? cropNote(cropTo, [area.x, area.y, area.w, area.h]) : '';
        if (boxed) {
          const drawn = await drawBoxes(res.data, msg, (await boxRects(tab.id, msg.boxes)).rects, area, how, capped(params.clip.scale));
          return cropped ? { ...drawn, note: cropped + ' · ' + drawn.note } : drawn;
        }
        const data = `data:image/${format};base64,${res.data}`;
        return cropped ? { note: cropped + (capped(params.clip.scale) ? CAPPED_NOTE : ''), data } : data;
      } finally {
        if (noBar) await chrome.scripting.removeCSS(NO_BAR(tab.id)).catch(() => {});
        await restoreBanner(tab.id, bannered);
      }
    });
  } catch (e) {
    if (e?.noFallback || /another debugger holds|Cannot access a chrome|Cannot attach|extensions gallery/i.test(errText(e))) throw e;
    // The fallback's picture could not carry the boxes: none is saved without them.
    if (msg.boxes?.length) throw new Error('CDP screenshot failed: ' + errText(e) + ' — the boxes are drawn on that capture, so no picture was saved. Retry, or take the shot without --box');
    const run = (shotFallbackQ.get(tab.windowId) || Promise.resolve()).then(async () => {
      const active = () => chrome.tabs.query({ active: true, windowId: tab.windowId }).then(([current]) => current?.id === tab.id);
      if (!await active()) throw new Error('CDP screenshot failed: ' + errText(e) + ' — fallback needs the target tab active; no focus changed. Use activate <match> explicitly, then retry shot');
      const png = await chrome.tabs.captureVisibleTab(tab.windowId, { format, ...(format === 'jpeg' ? { quality: msg.quality ?? 80 } : {}) });
      if (!await active()) throw new Error('active tab changed during screenshot fallback — capture discarded; no focus changed');
      const note = 'fallback shot — CDP unavailable; viewport only, crop/max/scale ignored';
      return { note: msg.diff ? 'diff skipped — ' + note + '; the baseline is unchanged' : note, data: png };
    });
    const tail = run.catch(() => {});
    shotFallbackQ.set(tab.windowId, tail);
    tail.then(() => shotFallbackQ.get(tab.windowId) === tail && shotFallbackQ.delete(tab.windowId));
    return await run;
  }
}

// --- pick <match>: the person points at an element (P116) ---------------------
// "Not that Save, the one in the dialog": words can't point, a person can. Pick
// mode lays a clear layer over the page, and the person clicks the element they
// mean; the click is stopped before the page's own listeners (all but one kind:
// pickPage says which). The element gets a ref minted the way snap mints one,
// so the agent acts on it as on any ref.
// Two starts: the popup's button (a person's act: the line goes to the
// clipboard, to paste in the agent's chat) and the agent's `pick` (the answer
// goes back to it). While the person looks, nothing holds a tab queue or the
// debugger: the agent can still act on the tab.
// One pick mode per tab: a new start replaces the one before (its agent hears
// so). The person means the newest, and a forgotten layer must never block one.
const picks = new Map(); // tabId -> { nonce, finish }: finish answers the agent's pick, null for the popup's
const PICK_WORDS = {
  popup: 'Click the element you mean · Esc to cancel',
  agent: 'Your agent asks you to click the element you mean · Esc to cancel',
  copied: 'Copied ✓ — paste it to your agent',
  sent: 'Sent ✓ — your agent has it',
  copy: 'Copy this line and paste it to your agent (Esc closes this):',
  failed: 'Not picked: ',
  expired: 'Pick mode timed out — nothing was picked',
};
// How long pick mode waits for the person: the agent's default, and the
// popup's own limit (a forgotten layer must not cover the page for good). It
// fits under the 2 minutes an agent's tool often gives a command.
const PICK_MS = 110_000;
// "off-limits to extensions": the words #37's unmark knows (runCommand).
const PICK_OFF = "this page is off-limits to extensions (Chrome's own pages, the Web Store, other extensions' pages), so there is nothing to point at here — open a website in this tab";
const PICK_PDF = 'this tab shows a PDF, which has no elements to point at';
const PICK_OVER = 'this pick is over (it was cancelled, replaced or timed out) — start it again';
const PICK_ENDS = {
  cancel: () => 'the person cancelled (Esc) without pointing at an element — ask them in words, or snap the page and find it yourself',
  timeout: (ms) => `timeout after ${ms}ms — the person did not point at an element; ask them again (pick <match>), or snap the page and find it yourself`,
  nav: () => 'the tab went to another page before the person pointed at anything — snap it, then pick <match> again if you still need them to point',
  gone: () => 'the tab was closed while waiting for the person to point',
  released: () => 'the person took the tab back (⏏) before pointing at anything — it is theirs now',
  replaced: () => 'pick mode started again on this tab (from the popup or another pick), so this one ended — the newest one gets the element',
  abandoned: () => 'the command stopped waiting (its tool ended it) before the person pointed, so pick mode was taken off the page — run pick <match> again, with your tool\'s timeout longer than --timeout',
};

// The popup's pick outlives a worker that slept while the person looked for
// the element: its nonce is kept in storage.session too. (An agent's pick
// can't: its answer went with the worker.)
const pickKey = (tabId) => 'pick:' + tabId;
function pickForget(tabId) {
  picks.delete(tabId);
  chrome.storage.session.remove(pickKey(tabId)).catch(() => {});
}
async function pickOf(tabId) {
  if (picks.has(tabId)) return picks.get(tabId);
  const nonce = (await chrome.storage.session.get(pickKey(tabId)).catch(() => null))?.[pickKey(tabId)];
  return typeof nonce === 'string' ? { nonce, finish: null } : null;
}

// Runs in the page, in the extension's own world: the page can't see the
// layer (a closed shadow root) or fake its events. Self-contained, as Chrome
// sends the function's text alone. Styles go through the CSSOM, which no page
// CSP refuses. Returns 'pdf' for Chrome's PDF viewer. After ms with no pick it
// ends itself: the popup's pick has no other limit, and an agent's outlives
// a worker that went away.
function pickPage(nonce, words, ms) {
  window.__bridgePickEnd?.();
  if (document.contentType === 'application/pdf') return 'pdf';
  const make = (name, css) => {
    const e = document.createElement(name);
    e.style.cssText = css;
    return e;
  };
  const FONT = 'font:600 14px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif;';
  const host = make('div', 'all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none');
  host.id = 'bridge-pick'; // bridge-: the bridge's own node (snap's and click's page paths skip those)
  const root = host.attachShadow({ mode: 'closed' });
  const layer = make('div', 'position:fixed;inset:0;pointer-events:auto;cursor:crosshair;background:transparent');
  const box = make('div', 'position:fixed;display:none;pointer-events:none;box-sizing:border-box;border:2px solid #6d28d9;border-radius:3px;background:rgba(109,40,217,.12)');
  const tag = make('div', 'position:fixed;display:none;pointer-events:none;max-width:60vw;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:1px 6px;border-radius:4px;color:#fff;background:#4f46e5;' + FONT.replace('14px', '12px'));
  const bar = make('div', 'position:fixed;left:50%;top:12px;transform:translateX(-50%);pointer-events:none;white-space:nowrap;padding:8px 16px;border-radius:999px;color:#fff;background:linear-gradient(90deg,#7c3aed,#4f46e5,#0891b2);box-shadow:0 4px 16px rgba(0,0,0,.3);' + FONT);
  const toast = make('div', 'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);display:none;pointer-events:none;max-width:80vw;padding:10px 16px;border-radius:10px;color:#fff;background:#1e1b4b;box-shadow:0 4px 16px rgba(0,0,0,.3);' + FONT);
  bar.textContent = words.bar;
  root.append(layer, box, tag, bar, toast);
  document.documentElement.append(host);

  // What the person means is the control, not the word inside it: a click on
  // a button's label is the button. Anything else is taken as it is.
  const HIT = 'a[href],button,input,select,textarea,summary,label,img,iframe,h1,h2,h3,h4,h5,h6,[contenteditable=""],[contenteditable=true],[contenteditable=plaintext-only],' +
    ['button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'combobox', 'textbox', 'searchbox', 'slider', 'spinbutton', 'treeitem'].map((r) => '[role=' + r + ']').join(',');
  const ours = (e) => e === host || String(e.id).startsWith('bridge-'); // the layer, the pill
  // Below the layer, into open shadow roots. A closed one answers with its
  // host, and a frame with the frame: what a ref can reach.
  const under = (x, y) => {
    let el = document.elementsFromPoint(x, y).find((e) => !ours(e));
    for (let sr; el && (sr = el.shadowRoot); ) {
      const inner = sr.elementsFromPoint(x, y).find((e) => !ours(e));
      if (!inner || inner === el || inner.getRootNode() !== sr) break;
      el = inner;
    }
    return el ? el.closest(HIT) || el : null;
  };
  // The tag over the box: the kind and the words, a rough guess (the ref's
  // own key is made in the page's world). Never a field's value: it can be a password.
  const ROLE = { A: 'link', BUTTON: 'button', SELECT: 'combobox', TEXTAREA: 'textbox', SUMMARY: 'button', IMG: 'img', IFRAME: 'frame', LABEL: 'label' };
  const INPUT = { checkbox: 'checkbox', radio: 'radio', range: 'slider', button: 'button', submit: 'button', reset: 'button', search: 'searchbox', file: 'file' };
  const label = (e) => {
    const t = e.tagName;
    const role = e.getAttribute('role') || (t === 'INPUT' ? INPUT[e.type] || 'textbox' : ROLE[t] || (/^H[1-6]$/.test(t) ? 'heading' : e.localName));
    const name = (e.getAttribute('aria-label') || e.getAttribute('alt') || e.getAttribute('placeholder') || e.innerText || e.getAttribute('title') || '').replace(/\s+/g, ' ').trim();
    return role + (name ? ' "' + (name.length > 40 ? name.slice(0, 39) + '…' : name) + '"' : '');
  };
  let last = null;
  let shown = null;
  let picking = true; // the person is choosing
  let blocking = true; // the layer takes the pointer (until just after the answer)
  let downAt = null;
  let timer = 0;
  const show = (x, y) => {
    last = [x, y];
    bar.style.top = y < 64 ? 'auto' : '12px'; // out of the way of what is under it
    bar.style.bottom = y < 64 ? '12px' : 'auto';
    const el = under(x, y);
    if (!el) {
      box.style.display = tag.style.display = 'none';
      shown = null;
      return;
    }
    const r = el.getBoundingClientRect();
    Object.assign(box.style, { display: 'block', left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
    if (el !== shown) tag.textContent = label(el);
    shown = el;
    Object.assign(tag.style, { display: 'block', left: Math.max(0, r.left) + 'px', top: (r.top >= 22 ? r.top - 22 : r.bottom + 2) + 'px' });
  };
  const end = () => {
    clearTimeout(timer);
    clearTimeout(limit);
    for (const k of POINTER) removeEventListener(k, onPointer, true);
    removeEventListener('keydown', onKey, true);
    removeEventListener('scroll', onScroll, true);
    host.remove();
    if (window.__bridgePickEnd === end) delete window.__bridgePickEnd;
  };
  const say = (text, ms) => {
    toast.textContent = text;
    toast.style.display = 'block';
    timer = setTimeout(end, ms);
  };
  const copy = async (text) => {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {}
    const t = make('textarea', 'position:fixed;top:0;left:0;opacity:0');
    t.value = text;
    root.append(t);
    t.focus();
    t.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {}
    t.remove();
    return ok;
  };
  // Choosing is over: the box, the tag and the bar go. The layer stays and
  // keeps taking the pointer until free(): a double click's second click, or
  // one more because nothing seemed to happen (a page whose ref is read
  // through the debugger takes a moment), must not press what is under it.
  const still = () => {
    picking = false;
    for (const e of [box, tag, bar]) e.remove();
  };
  const free = () => {
    blocking = false;
    layer.remove();
  };
  // The mark is how the page's own world finds the element (this world's
  // nodes are the same nodes, but its refs live there): one attribute with the
  // nonce, taken off at once.
  const pick = async (el) => {
    still();
    layer.style.cursor = 'progress';
    el.setAttribute('data-bridge-pick', nonce);
    let r;
    try {
      r = await chrome.runtime.sendMessage({ type: 'pick-done', nonce });
    } catch (e) {
      r = { ok: false, error: String(e?.message || e) };
    }
    if (el.getAttribute('data-bridge-pick') === nonce) el.removeAttribute('data-bridge-pick');
    setTimeout(free, 500);
    if (!r?.ok) return say(words.failed + (r?.error || 'chrome-bridge did not answer'), 5000);
    if (!r.line) return say(words.sent, 2000);
    if (await copy(r.line)) return say(words.copied, 2000);
    // No clipboard: the line itself, one click selects all of it.
    const line = make('div', 'margin-top:6px;padding:6px 8px;border-radius:6px;background:#312e81;font:13px/1.4 ui-monospace,Menlo,monospace;white-space:pre-wrap;word-break:break-all;cursor:text;user-select:all;-webkit-user-select:all');
    line.textContent = r.line;
    toast.replaceChildren(words.copy, line);
    toast.style.display = 'block';
    toast.style.pointerEvents = 'auto';
  };
  // The wheel still scrolls what is under the pointer (the layer would take
  // it): the nearest box that can still move that way, else the page.
  const scroll = (e) => {
    const k = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? innerHeight : 1;
    let dx = e.deltaX * k;
    let dy = e.deltaY * k;
    if (e.shiftKey && !dx) [dx, dy] = [dy, 0];
    const room = (n, d, at, size, view) => (d > 0 ? n[at] + n[view] < n[size] - 1 : d < 0 && n[at] > 0);
    let target = document.scrollingElement || document.documentElement;
    for (let n = under(e.clientX, e.clientY); n && n !== document.documentElement && n !== document.body; ) {
      const s = getComputedStyle(n);
      if ((/auto|scroll|overlay/.test(s.overflowY) && room(n, dy, 'scrollTop', 'scrollHeight', 'clientHeight')) || (/auto|scroll|overlay/.test(s.overflowX) && room(n, dx, 'scrollLeft', 'scrollWidth', 'clientWidth'))) {
        target = n;
        break;
      }
      const r = n.getRootNode();
      n = n.parentElement || (r.nodeType === 11 ? r.host : null);
    }
    target.scrollBy(dx, dy);
  };
  // The page hears none of the pointer while the layer is up. Its events are
  // stopped on window, in the capture phase: before every listener the page
  // put on document or on an element (a menu that closes on a press outside
  // it, checked on document, would close as the person points into it). What
  // still hears the press first: a listener the page put on window's capture
  // phase before pick mode began (its event's target is the bridge's host,
  // never what is under it). Inside the closed root every event's target
  // reads as the host.
  const POINTER = ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu', 'pointermove', 'mousemove', 'pointerover', 'pointerout', 'mouseover', 'mouseout', 'wheel', 'touchstart', 'touchmove', 'touchend'];
  const onPointer = (e) => {
    if (e.target !== host) return void (e.type === 'pointerdown' && !picking && end()); // a click away closes the line
    e.stopImmediatePropagation();
    if (!blocking) return; // the line to copy by hand: a click selects it
    if (e.cancelable && /down|context|wheel/.test(e.type)) e.preventDefault(); // no focus move, no text selection, no menu, no page scroll
    if (!e.isTrusted || !picking) return;
    if (e.type === 'pointermove') show(e.clientX, e.clientY);
    else if (e.type === 'pointerdown' && e.button === 0) downAt = under(e.clientX, e.clientY);
    else if (e.type === 'click' && e.button === 0) {
      // What was under the pointer as it went down: a page that changes on
      // the press (a listener before ours) can't swap what the person meant.
      const el = downAt?.isConnected ? downAt : under(e.clientX, e.clientY);
      downAt = null;
      if (el) pick(el);
    } else if (e.type === 'wheel') scroll(e);
  };
  const onScroll = () => picking && last && show(...last);
  const onKey = (e) => {
    if (!e.isTrusted || e.key !== 'Escape') return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (picking) chrome.runtime.sendMessage({ type: 'pick-cancel', nonce }).catch(() => {});
    end();
  };
  const limit = setTimeout(() => {
    if (!picking) return;
    still();
    free();
    say(words.expired, 3000);
  }, ms);
  for (const k of POINTER) addEventListener(k, onPointer, { capture: true, passive: false });
  addEventListener('keydown', onKey, true);
  addEventListener('scroll', onScroll, true);
  window.__bridgePickEnd = end;
  return true;
}

// Runs in the page's own world, where snap keeps its refs: finds the element
// the pick marked, takes the mark off, and gives it a ref the way snap does
// (the same table, counter and role+name key, so a later snap shows the same
// @eN, and an element that already has one keeps it). The css is the fallback
// for a ref that is gone; it is checked with the lookup click uses, across
// open shadow roots too.
const pickMintSrc = (nonce) => `(() => {
  ${DEEPQ}
  const marked = deepAll('[data-bridge-pick=' + ${JSON.stringify(JSON.stringify(String(nonce)))} + ']', document);
  for (const e of marked) e.removeAttribute('data-bridge-pick');
  if (marked.length !== 1) throw new Error(marked.length ? 'the page copied the mark onto other elements, so which one was meant is unclear' : 'the element left the page before it could be read');
  const el = marked[0];
  const refs = (window.__bridgeRefs = window.__bridgeRefs || {});
  let n = (window.__bridgeRefN = window.__bridgeRefN || 0);
  const role = roleOf(el);
  const name = nameOf(el, role);
  const key = (role || 'container') + ' ' + name;
  let ref = el.__bridgeRef;
  if (ref && (refs[ref] !== el || el.__bridgeRefKey !== key)) {
    if (refs[ref] === el) delete refs[ref];
    ref = null;
  }
  if (!ref) {
    ref = 'e' + ++n;
    window.__bridgeRefN = n;
    el.__bridgeRef = ref;
    el.__bridgeRefKey = key;
  }
  refs[ref] = el;
  // One step per element: its id where that is a plain word and the only one
  // in its root, else its tag, and its place among same-tag siblings when it
  // has some. The shortest tail that finds it first.
  const part = (e) => {
    if (e.id && /^[A-Za-z][\\w-]*$/.test(e.id) && e.getRootNode().querySelectorAll('#' + e.id).length === 1) return '#' + e.id;
    if (!/^[a-z][a-z0-9-]*$/.test(e.localName)) return null;
    const same = [...(e.parentElement || e.parentNode).children].filter((s) => s.localName === e.localName);
    return same.length > 1 ? e.localName + ':nth-of-type(' + (same.indexOf(e) + 1) + ')' : e.localName;
  };
  const inRoot = (e) => {
    const root = e.getRootNode();
    const steps = [];
    for (let c = e; c; c = c.parentElement) {
      const p = part(c);
      if (!p) return null;
      steps.unshift(p);
      const s = steps.join(' > ');
      if (root.querySelector(s) === e) return s;
    }
    return null;
  };
  // Inside an open shadow root: the host's selector, a space, then the inside
  // one (the form click's lookup splits at the space).
  const cssOf = (e) => {
    const own = inRoot(e);
    const root = e.getRootNode();
    if (!own || root === document) return own;
    if (root.nodeType !== 11 || !root.host) return null;
    const outer = cssOf(root.host);
    return outer && outer + ' ' + own;
  };
  let css = null;
  try {
    css = cssOf(el);
    if (css && deepQuery(css) !== el) css = null;
  } catch {
    css = null;
  }
  return { ref, role: role || 'container', name, css, shadow: el.getRootNode() !== document };
})()`;

// What the page's own world sends back is the page's to shape: a role is the
// element's role attribute, any text, and a page script can set the props snap
// keeps its ref in. The line goes into the agent's chat as the person's own
// words, so each part is held to what the bridge itself writes: a ref that is
// not one fails the pick, an odd role reads "element", an odd css is left out.
// A name is quoted (pickName), with no line breaks or invisible characters in
// it; a frame's name is its address, without the query and fragment that can
// hold a token.
function pickClean(got) {
  if (typeof got?.ref !== 'string' || !/^e\d{1,9}$/.test(got.ref)) throw new Error("the page answered with a ref that is not the bridge's (a page script can change what the bridge keeps on an element), so nothing was picked — snap the page and find the element there");
  const role = typeof got.role === 'string' && /^[a-z]{1,20}$/.test(got.role) ? got.role : 'element';
  let name = typeof got.name === 'string' ? got.name.replace(/[\p{C}\p{Z}]+/gu, ' ').trim() : '';
  if (role === 'frame') name = name.replace(/[?#].*/, '');
  const css = typeof got.css === 'string' && got.css.length <= 120 && /^[\w#.:()> -]+$/.test(got.css) ? got.css : null;
  return { ref: got.ref, role, name, css, shadow: got.shadow === true };
}
// A name as both answers show it: quoted, at most 80 characters (cut by
// character, never half of one).
const pickName = (name) => (name ? ' ' + JSON.stringify([...name].slice(0, 80).join('')) : '');
// The line the popup copies, for the person to paste in their agent's chat:
// what a command needs first, then what it is in words. The address loses its
// query and fragment: they can hold a token, and the line goes into a chat.
function pickLine(tab, profile, got) {
  let at = '';
  try {
    const u = new URL(tab.url);
    at = u.host + u.pathname;
  } catch {}
  const css = got.css ? '; css: ' + got.css : got.shadow ? '; inside a web component' : '';
  return `id:${tab.id} @${got.ref}${profile ? ' --profile ' + profile : ''} — ${got.role}${pickName(got.name)} (${at}${css})`;
}
// The agent's answer.
function pickSaid(got) {
  return `picked ${got.role}${pickName(got.name)} @${got.ref}${got.css ? ` (css: ${got.css})` : got.shadow ? ' (inside a web component: use the ref)' : ''}`;
}

async function pickStart(tab, finish = null, ms = PICK_MS) {
  let u = null;
  try {
    u = new URL(tab.url || '');
  } catch {}
  if (!u || !/^(https?|file):$/.test(u.protocol) || u.host === 'chromewebstore.google.com' || (u.host === 'chrome.google.com' && u.pathname.startsWith('/webstore'))) throw new Error(PICK_OFF);
  const old = picks.get(tab.id);
  pickForget(tab.id);
  old?.finish?.({ how: 'replaced' });
  const nonce = crypto.randomUUID();
  let r;
  try {
    r = await notBehindQuestion(tab.id, chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [0] }, world: 'ISOLATED', func: pickPage, args: [nonce, { ...PICK_WORDS, bar: finish ? PICK_WORDS.agent : PICK_WORDS.popup }, ms] }));
  } catch (e) {
    throw e?.held ? e : new Error(wrapErr(e));
  }
  if (r?.[0]?.result === 'pdf') throw new Error(PICK_PDF);
  const me = { nonce, finish, doc: r?.[0]?.documentId };
  picks.set(tab.id, me);
  if (!finish) chrome.storage.session.set({ [pickKey(tab.id)]: nonce }).catch(() => {});
  return me;
}
// Takes pick mode off a tab whose pick ended without the person (timeout, a
// tab released): best effort, the page may be gone.
function pickEnd(tabId) {
  chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, world: 'ISOLATED', func: () => window.__bridgePickEnd?.() }).catch(() => {});
}
// The popup's button: a person's act, so no Ask me first and no mark on the tab.
async function pickFromPopup(tabId) {
  if (!Number.isInteger(tabId)) throw new Error('there is no tab here to point in');
  await pickStart(await chrome.tabs.get(tabId));
  return { ok: true };
}
// The server's word that the command line stopped waiting for a pick (the
// agent's tool ended it, a Ctrl-C): the layer comes off, and the person never
// reads "Sent ✓" for an answer no one will get.
function cmdAbandoned(cmd) {
  if (cmd == null) return;
  for (const p of picks.values()) if (p.cmd === cmd) p.finish?.({ how: 'abandoned' });
  for (const w of humanTurn.values()) if (w.cmd === cmd) w.end('abandoned');
}
// The page's pick-done / pick-cancel. Only the top frame of the tab the pick
// runs in, with that pick's nonce: an old layer, another tab or a frame gets
// "over", and nothing is minted.
async function pickMessage(msg, sender) {
  const tabId = sender.tab.id;
  const p = await pickOf(tabId);
  if (!p || sender.frameId !== 0 || typeof msg.nonce !== 'string' || msg.nonce !== p.nonce) return { ok: false, error: PICK_OVER };
  pickForget(tabId);
  if (msg.type === 'pick-cancel') {
    p.finish?.({ how: 'cancel' });
    return { ok: true };
  }
  let got;
  try {
    got = pickClean(await runEval(tabId, pickMintSrc(msg.nonce)));
  } catch (e) {
    const error = errMsg(wrapErr(e));
    p.finish?.({ how: 'error', error });
    return { ok: false, error };
  }
  if (p.finish) return p.finish({ how: 'picked', got }) ? { ok: true } : { ok: false, error: 'your agent stopped waiting before the pick arrived' };
  await idReady;
  return { ok: true, line: pickLine(sender.tab, PROFILE_NAME, got) };
}

// pick <match>: the same pick mode, started by the agent; it waits for the
// person like wait --human (the server gives it the same 285 s).
async function cmdPick(msg) {
  if (cloudLink(msg._link)) throw new Error('pick is for the command line only: it waits for the person at this computer');
  const tab = await findTab(msg);
  const timeout = Math.min(Number.isInteger(msg.timeout) && msg.timeout > 0 ? msg.timeout : PICK_MS, 280_000);
  let answer;
  let settled = false;
  const said = new Promise((r) => (answer = r));
  // The first end wins; a later one (a pick that lands after the timeout) hears false.
  const finish = (r) => {
    if (settled) return false;
    settled = true;
    answer(r);
    return true;
  };
  // The page's own limit comes a little later: this answer is the agent's.
  const me = await pickStart(tab, finish, timeout + 2000);
  me.cmd = msg.id;
  const t = setTimeout(() => finish({ how: 'timeout' }), timeout);
  // Only a new document ends it: a docs page that rewrites its address as the
  // person scrolls (replaceState, a #part) is the same page. A navigation not
  // yet committed is waited out (a script sent then pends until it is).
  let looking = false;
  const iv = setInterval(async () => {
    if (looking) return;
    looking = true;
    try {
      const now = await chrome.tabs.get(tab.id).catch(() => null);
      if (!now) finish({ how: 'gone' });
      else if (!drivenTabs.has(tab.id)) finish({ how: 'released' });
      else if (!now.pendingUrl && (await docId(tab.id)) !== me.doc) finish({ how: 'nav' });
    } finally {
      looking = false;
    }
  }, 1000);
  let r;
  try {
    r = await said;
  } finally {
    clearTimeout(t);
    clearInterval(iv);
    if (picks.get(tab.id) === me) {
      pickForget(tab.id);
      pickEnd(tab.id);
    }
  }
  if (r.how === 'picked') return pickSaid(r.got);
  if (PICK_ENDS[r.how]) throw new Error(PICK_ENDS[r.how](timeout));
  throw new Error(`the pick failed: ${r.error} — run pick <match> again`);
}

// --- record <match> start|stop: a clip of a tab's steps (backlog 33) -----------
// Round 2's steps job: the agent took a screenshot per step and joined them with
// ffmpeg, which happened to be installed. `start` takes a picture of the tab now
// and one after every command on it that can change the page (not readOnly in
// the registry) and succeeded; `stop` takes a last one and answers one animated
// PNG (APNG: Chrome, Firefox and GitHub play it), 1.5 s a picture and 3 s on the
// last, each step written in a bar under its picture. A picture is shot's own
// viewport capture (cmdShot: the debugger, the pill out of it, the 1280 px cap),
// taken after the step's answer went out (recordStep), one at a time per tab and
// in order; the next command on the tab waits for it in findTab. The command
// line only, like cookies: the CLI writes the file.
// ponytail: the worker's memory only — a reload, an update, a release or a
// closed tab ends the clip unsaved (stop says it is gone); storage.session if a
// clip must outlive a worker restart. No video, no timer, no frame diffing, and
// no cap across tabs: 16 MB per recorded tab.
const CLIP_MAX = 100; // pictures: past it the newest takes the last one's place
const CLIP_BYTES = 16 * 1024 * 1024; // stop's answer is one WebSocket frame, and the server takes 32 MB of base64
const CLIP_W = 1280; // px, the widest a clip is
const CLIP_BAR = 32; // px, the caption bar under each picture
const CLIP_WAIT = 8000; // ms a picture may take: a question box the step opened (alert, confirm) blocks the page script shot runs first
const NO_CLIP = "no clip is recording in this tab — a clip lives in the extension's memory only, so it is gone once the extension reloads or updates, its worker restarts, or the tab is closed or released (release, ⏏ or Local AI agents switched off); nothing was saved. Start one: record <match> start";

// The step as the agent wrote it, without the tab's <match> (every picture is of
// the one tab): the replay line history keeps, where typed text, a dialog's
// answer and upload paths are "***". A clip goes into pull requests, so an
// address keeps no query or fragment (a token rides there) and eval / wait --js
// code is "***" too.
function clipStep(msg) {
  const C = globalThis.BridgeCommands;
  const m = { ...msg };
  if (typeof m.url === 'string') m.url = m.url.replace(/[?#][\s\S]*/, '?…');
  if (m.type === 'eval') m.code = '***';
  if (m.type === 'wait' && m.js != null) m.js = '***';
  const line = (C.replayLine(m) ?? m.type).replace(/^# secret · /, '').replace(' ' + C.shellq(m.urlMatch), '');
  return line.length > 90 ? line.slice(0, 89) + '…' : line;
}

// One picture of the tab, captioned, into the clip; one that can't be taken goes
// into rec.missed with why, and stop says so (a step never goes missing silently).
async function clipPicture(tabId, rec, step) {
  const n = ++rec.n;
  let timer;
  try {
    // tabAlias: Chrome may have replaced the tab (a prerendered page) since the step.
    const shot = await Promise.race([
      chrome.tabs.get(tabAlias.get(tabId) ?? tabId).then((tab) => cmdShot(tab, {})),
      new Promise((_, no) => (timer = setTimeout(() => no(new Error('the page did not answer — most likely a pop-up question (alert, confirm) the step opened')), CLIP_WAIT))),
    ]).finally(() => clearTimeout(timer));
    const bmp = await pngBitmap(String(shot?.data ?? shot).split(',').pop());
    let png;
    try {
      // Every picture is the first one's size: scaled to its width, and cut or
      // padded at the bottom (Chrome's debugging bar comes and goes, and takes
      // its height from the viewport).
      if (!rec.w) [rec.w, rec.h] = [Math.min(bmp.width, CLIP_W), Math.round(bmp.height * Math.min(1, CLIP_W / bmp.width))];
      const oc = new OffscreenCanvas(rec.w, rec.h + CLIP_BAR);
      const c = oc.getContext('2d');
      c.fillStyle = '#fff';
      c.fillRect(0, 0, rec.w, rec.h);
      c.drawImage(bmp, 0, 0, rec.w, Math.round((bmp.height * rec.w) / bmp.width));
      c.fillStyle = 'rgb(17, 24, 39)';
      c.fillRect(0, rec.h, rec.w, CLIP_BAR);
      c.fillStyle = '#fff';
      c.font = '15px Arial, Helvetica, sans-serif';
      c.textBaseline = 'middle';
      c.fillText(fitText(c, `${n} · ${step}`, rec.w - 24), 12, rec.h + CLIP_BAR / 2);
      png = new Uint8Array(await (await oc.convertToBlob({ type: 'image/png' })).arrayBuffer());
    } finally {
      bmp.close();
    }
    // Full: the newest picture takes the last one's place, so the clip keeps its start and its end.
    if (rec.frames.length >= CLIP_MAX || (rec.frames.length > 1 && rec.bytes + png.length > CLIP_BYTES)) {
      rec.bytes -= rec.frames.pop().png.length;
      rec.left++;
    }
    rec.frames.push({ png, step: `${n} ${step}` });
    rec.bytes += png.length;
  } catch (e) {
    rec.missed.push(`${n} ${step}: ${errText(e)}`);
  }
}

// After a command's answer went out (the local link's onmessage): the picture of
// that step, queued behind the tab's pictures before it.
function recordStep(msg) {
  const tabId = tabAlias.get(msg._tabId) ?? msg._tabId; // Chrome replaced the tab during the step: the clip moved with it
  const rec = recordings.get(tabId);
  // perf and net are not readOnly only for --load and --reload (a reload); a plain one changes nothing to picture.
  if (!rec || globalThis.BridgeCommands.lookup(msg.type)?.readOnly !== false || (msg.type === 'perf' && !msg.load) || (msg.type === 'net' && !msg.reload)) return;
  const step = clipStep(msg);
  rec.q = rec.q.then(() => clipPicture(tabId, rec, step));
}

async function cmdRecord(msg) {
  if (cloudLink(msg._link)) throw new Error('record is for the command line only: it saves the clip to a file on this computer');
  const tab = await findTab(msg);
  if (msg.action === 'start') {
    const again = recordings.has(tab.id);
    const rec = { frames: [], n: 0, w: 0, h: 0, bytes: 0, left: 0, missed: [] };
    recordings.set(tab.id, rec);
    await (rec.q = clipPicture(tab.id, rec, 'start'));
    if (!rec.frames.length) {
      recordings.delete(tab.id);
      throw new Error('no clip started: the first picture could not be taken — ' + rec.missed[0].slice('1 start: '.length));
    }
    return `${again ? 'started over: the clip this tab was recording is gone. ' : ''}recording id:${tab.id} — a picture now and after every step on this tab that can change the page, each taken as shot takes it (the debugger attaches). Save it: record <match> stop <file.png>`;
  }
  if (msg.action !== 'stop') throw new Error('usage: record <match> <start|stop file.png>');
  const rec = recordings.get(tab.id);
  if (!rec) throw new Error(NO_CLIP);
  await (rec.q = rec.q.then(() => clipPicture(tab.id, rec, 'stop')));
  const delays = rec.frames.map((_, i) => (i === rec.frames.length - 1 ? 3000 : 1500));
  const png = b64FromBytes(apng(rec.frames.map((f) => f.png), delays));
  // Only now, and only this clip: a stop that failed keeps it for the next stop.
  const now = tabAlias.get(tab.id) ?? tab.id;
  if (recordings.get(now) === rec) recordings.delete(now);
  return { png, steps: rec.frames.map((f) => f.step), left: rec.left, missed: rec.missed };
}

// Same-size PNGs → one animated PNG. The first picture's chunks stay as they are,
// with acTL (the number of pictures; plays forever) after IHDR and an fcTL before
// its first IDAT; every other picture adds an fcTL and its IDAT data, unchanged,
// as fdAT chunks. fcTL and fdAT share one sequence. delays: ms each picture shows.
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function apng(pngs, delays) {
  const chunksOf = (png) => {
    const v = new DataView(png.buffer, png.byteOffset, png.byteLength);
    const out = [];
    for (let at = 8; at + 12 <= png.length; at += 12 + v.getUint32(at)) out.push({ type: String.fromCharCode(...png.subarray(at + 4, at + 8)), data: png.subarray(at + 8, at + 8 + v.getUint32(at)) });
    return out;
  };
  const parts = [pngs[0].subarray(0, 8)];
  const chunk = (type, data) => {
    const b = new Uint8Array(12 + data.length);
    const v = new DataView(b.buffer);
    v.setUint32(0, data.length);
    for (let i = 0; i < 4; i++) b[4 + i] = type.charCodeAt(i);
    b.set(data, 8);
    v.setUint32(8 + data.length, crc32(b.subarray(4, 8 + data.length)));
    parts.push(b);
  };
  let seq = 0;
  const numbered = (size) => {
    const d = new Uint8Array(size);
    new DataView(d.buffer).setUint32(0, seq++);
    return d;
  };
  const first = chunksOf(pngs[0]);
  const ihdr = first[0].data;
  const fcTL = (i) => {
    const d = numbered(26);
    d.set(ihdr.subarray(0, 8), 4); // width and height: IHDR's
    new DataView(d.buffer).setUint16(20, delays[i]);
    new DataView(d.buffer).setUint16(22, 1000); // the delay in ms; x, y, dispose and blend stay 0
    chunk('fcTL', d);
  };
  for (const c of first) {
    if (c.type === 'IEND') break;
    if (c.type === 'IDAT' && !seq) fcTL(0);
    chunk(c.type, c.data);
    if (c.type === 'IHDR') {
      const d = new Uint8Array(8);
      new DataView(d.buffer).setUint32(0, pngs.length);
      chunk('acTL', d);
    }
  }
  for (let i = 1; i < pngs.length; i++) {
    const cs = chunksOf(pngs[i]);
    if (cs[0].data.join() !== ihdr.join()) throw new Error(`picture ${i + 1} of the clip is not the size or kind of the first`);
    fcTL(i);
    for (const c of cs) {
      if (c.type !== 'IDAT') continue;
      const d = numbered(4 + c.data.length);
      d.set(c.data, 4);
      chunk('fdAT', d);
    }
  }
  chunk('IEND', new Uint8Array(0));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// Cloud links stay on the public web (decision cloud-private-net, S1): an AI app,
// or a page prompt-injecting it, opened http://127.0.0.1:9333/log (the local
// agent's commands), a router at 192.168.1.1 or file:///. Literal addresses and
// local names only — a public DNS name pointing into the LAN gets through, as it
// would for any web page; the server's Host guard covers its own aliases. Local
// agents are unaffected.
function privateHost(hostname) {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '');
  if (!h || h === 'localhost' || /\.(localhost|local)$/.test(h)) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) {
    const [a, b] = h.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (!h.includes(':')) return false;
  // IPv6 loopback/unspecified, unique-local, link-local, and IPv4 inside it
  // (::a.b.c.d, ::ffff:…, NAT64): the URL parser writes those as hex.
  return h === '::' || h === '::1' || /^f[cd]/.test(h) || /^fe[89ab]/.test(h) || h.startsWith('::ffff:') || /^::[0-9a-f]{1,4}(:[0-9a-f]{1,4})?$/.test(h) || h.startsWith('64:ff9b:');
}

// Where a cloud link may not go, or null: a place on this computer or its
// network, Cloud Bridge's own pages, a website the user blocked for Cloud AI
// apps, or a non-web page. blob: pages count as their http(s) origin.
function offLimitsUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return null; // '' (a tab not committed yet): nothing to judge
  }
  if (u.protocol === 'blob:') {
    try {
      u = new URL(u.origin);
    } catch {
      return 'blob: pages';
    }
  }
  if (u.protocol === 'http:' || u.protocol === 'https:') return privateHost(u.hostname) || hubSite(u.hostname) || blockedSite(u.hostname) ? u.host : null;
  return u.href === 'about:blank' ? null : u.protocol + ' pages';
}

// The websites the user blocked for Cloud AI apps in this profile's Cloud
// Bridge settings (decision d3-design; the hub's arm/policy sets it): treated
// like a place on this computer — no open, read or act — each with its
// subdomains. blockedSite answers with the blocked entry, or null.
let cloudBlocked = [];
const bareHost = (host) => String(host).toLowerCase().replace(/:\d+$/, '').replace(/^\[|\]$/g, '').replace(/\.+$/, '');
function blockedSite(host) {
  const h = bareHost(host);
  return cloudBlocked.find((d) => h === d || h.endsWith('.' + d)) || null;
}

// Cloud Bridge's own pages, on the hub this profile's cloud link dialed (dial
// sets it): the profile is signed in there, because pairing is approved in this
// Chrome, and those pages set the rules, allow AI apps, approve a pairing and
// delete the account. An AI app that could click there could lift its own rules
// (review H1). Off-limits to cloud links always, whatever the user's list says;
// any port, either scheme (the sign-in cookie follows the host). That host
// only: the cookie carries no Domain, so a subdomain is another website.
let cloudHub = '';
const hubSite = (host) => !!cloudHub && bareHost(host) === cloudHub;
const HUB_PAGES = "Cloud Bridge's own website, whose pages are the user's to use (their rules, their Activity, the AI apps they allowed)";

const cloudLink = (link) => !!link && link !== 'local';

// The hostname a web address is on (lowercase), or null for anything else.
function hostOf(url) {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) ? u.hostname.toLowerCase() : null;
  } catch {
    return null;
  }
}

// subject: the address, or a phrase ending in one ("this tab is on 10.0.0.1, which");
// where: the address alone, when the subject is a phrase.
function offLimitsError(subject, outcome = 'nothing ran', where = subject) {
  const err = new Error(
    hubSite(where)
      ? `${subject} is ${HUB_PAGES}; ${outcome}. Ask the user to open it themselves. For a file Cloud Bridge saved, call resources/read on its link`
      : blockedSite(where)
      ? `${subject} is a website the user blocked for Cloud AI apps in their Cloud Bridge settings; ${outcome}. Do the task without it, or ask the user to do this part themselves`
      : `${subject} is on this computer or its local network — Cloud AI apps reach public web pages only (not localhost, private or link-local addresses, *.local, or file:, data: and view-source: pages); ${outcome}. Ask the user to do this with an AI agent on their computer, or to open it themselves`
  );
  err.offLimits = true;
  return err;
}

function refuseOffLimits(msg) {
  if (!cloudLink(msg._link) || !['open', 'navigate', 'fetch'].includes(msg.type)) return;
  try {
    new URL(msg.url);
  } catch {
    return; // a bad URL is worded by the command's own check
  }
  const where = offLimitsUrl(msg.url);
  if (where) throw offLimitsError(where);
}

// The same line wherever a tab ends up: an eval setting location, a click on a
// link, a redirect or the page itself can carry a tab there after the URL check
// (review). Cloud links neither act on such a tab nor read it. The link that
// drives the tab can still back out of it: release, close, unemulate and nav
// (whose target refuseOffLimits checks). A tab it doesn't drive is the person's
// own (their bank, opened by them and never handed over): closing it or sending
// it elsewhere by its id is acting on it (review H5). Both addresses count:
// until a pending navigation commits, every read runs in the page still shown.
const tabOffLimits = (tab) => offLimitsUrl(tab.url) || offLimitsUrl(tab.pendingUrl);
function refuseOffLimitsTab(tab, msg) {
  if (!cloudLink(msg._link)) return;
  const where = tabOffLimits(tab);
  if (!where || (['release', 'close', 'unemulate', 'navigate'].includes(msg.type) && ownerOf(tab.id) === msg._link)) return;
  throw offLimitsError(`this tab is on ${where}, which`, undefined, where);
}

// A page a cloud link may use can hold a frame from a place it may not: a
// picture shows that frame, and trusted input goes to a point on the screen or
// to whatever has the focus, either of which can be inside it (review H5; with
// eval on Allow the AI app can add the frame itself). Every other command stays
// in the documents it names. The frames are every one Chrome lets the extension
// into, another website's and nested ones too; data:, about: and blob: frames
// are the embedding page's own content.
function frameOffLimits(raw) {
  let u;
  try {
    u = new URL(raw);
    if (u.protocol === 'blob:') u = new URL(u.origin);
  } catch {
    return null;
  }
  return /^https?:$/.test(u.protocol) && (privateHost(u.hostname) || hubSite(u.hostname) || blockedSite(u.hostname)) ? u.host : null;
}
const FRAME_IN_SHOT = "A picture would show such a frame, so none comes back. Read the page with snap or snap --text, which stay out of another website's frames";
const FRAME_UNDER_INPUT = 'Trusted input goes to a point on the screen or to whatever has the focus, and either can be inside such a frame, so nothing was sent. Run it again without --trusted: it then acts only on the element you name';
const FRAME_UNDER_CHOOSER = 'upload --chooser clicks a point on the screen, which can be inside such a frame, so nothing was clicked. Name the file input itself, without --chooser';
// ponytail: refused, not blanked — blocking a host that many pages embed
// (accounts.google.com) refuses these on all of them. Hiding the frame for the
// capture (insertCSS into its frameId) is the way out if that hurts.
async function refuseOffLimitsFrame(tabId, msg, outcome) {
  if (!cloudLink(msg._link)) return;
  const frames = await Promise.race([
    chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: () => location.href }),
    new Promise((r) => setTimeout(() => r('slow'), 3000)),
  ]).catch(() => null);
  // No list is no proof: a page Chrome won't run a script in (a PDF, an error
  // page) or one that doesn't answer (busy, behind a dialog) is refused too,
  // like any rule that can't be checked (P37).
  const where = Array.isArray(frames) && frames.length ? frames.map((f) => f.frameId !== 0 && frameOffLimits(f.result)).find(Boolean) : '';
  if (where === undefined) return;
  const err = new Error(
    (where
      ? `this page holds a frame from ${where}, ${hubSite(where) ? HUB_PAGES : blockedSite(where) ? 'a website the user blocked for Cloud AI apps' : "a place on this computer or its local network, where Cloud AI apps don't reach"}. `
      : (frames === 'slow' ? "This page didn't answer within 3 seconds when asked for its frames (it is busy, still loading, or showing a dialog)" : "Chrome didn't list this page's frames (it can't ask a PDF or an error page)") +
        ', so there is no telling whether it holds one from a place Cloud AI apps may not see or use. ') + outcome
  );
  err.offLimits = true;
  throw err;
}

// net's capture runs for seconds after that check: requests to such addresses
// (ws:// too) are left out of what a cloud link gets back (review), and so are
// requests to a blocked website from an allowed page (they carry its cookies).
function netOffLimits(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  return /^(https?|wss?):$/.test(u.protocol) ? privateHost(u.hostname) || hubSite(u.hostname) || !!blockedSite(u.hostname) : u.protocol === 'file:';
}

// After an action navigated a tab: the snapshot that would come back, withheld
// when the tab's driver is a cloud link and it landed off-limits.
async function offLimitsLanding(tabId) {
  if (!cloudLink(ownerOf(tabId))) return null;
  const t = await chrome.tabs.get(tabId).catch(() => null);
  const where = t && tabOffLimits(t);
  if (!where) return null;
  if (hubSite(where)) return `${where} — ${HUB_PAGES}, so Cloud AI apps get no snapshot of it. Go back (nav <match> <another url>) or close it`;
  if (blockedSite(where)) return `${where} — a website the user blocked for Cloud AI apps, so they get no snapshot of it. Go back (nav <match> <another url>) or close it`;
  return `${where} — on this computer or its local network, so Cloud AI apps get no snapshot of it. Go back (nav <match> <public url>) or close it, or ask the user to continue with an AI agent on their computer`;
}
// Where a cloud command's tab is when the command is done: a page can move
// between the gate and the read (a self-navigation mid-shot), and the reply's
// pageErrors come from whatever page is shown — nav or unemulate on a LAN tab
// returned its console errors (review). Null for the local link.
async function offLimitsNow(msg) {
  if (!cloudLink(msg._link) || msg._tabId == null) return null;
  const t = await chrome.tabs.get(msg._tabId).catch(() => null);
  return t ? tabOffLimits(t) : null;
}
// What may still answer from such a tab: backing out of it, and open (its id and
// address, no page content: fetch's scratch tab needs the id to be closed).
const BACK_OUT = new Set(['navigate', 'release', 'close', 'unemulate', 'open']);
const withheld = (where, outcome) =>
  hubSite(where)
    ? `this tab is now on ${where}, ${HUB_PAGES}, so Cloud AI apps get nothing back from it (the command ${outcome}). Go back (nav <match> <another url>) or close it`
    : blockedSite(where)
    ? `this tab is now on ${where}, a website the user blocked for Cloud AI apps, so they get nothing back from it (the command ${outcome}). Go back (nav <match> <another url>) or close it`
    : `this tab is now on ${where}, on this computer or its local network, so Cloud AI apps get nothing back from it (the command ${outcome}). Go back (nav <match> <public url>) or close it, or ask the user to continue with an AI agent on their computer`;
// tabs and doctor list every tab: a cloud link gets the row of a tab it may not
// read without its address and title (a file: path, a localhost URL carrying a
// token — an OAuth code showed up this way, 2026-11-10), only where it is.
function hiddenFrom(link, tab) {
  return (cloudLink(link) && tabOffLimits(tab)) || null;
}
const whyHidden = (where) => (hubSite(where) ? `${HUB_PAGES}, so Cloud AI apps` : blockedSite(where) ? 'a website the user blocked for Cloud AI apps, so they' : 'on this computer or its local network, so Cloud AI apps');
function tabRowFor(link, tab, row) {
  const where = hiddenFrom(link, tab);
  if (!where) return row;
  return { ...row, url: '', title: '', offLimits: `${where}: ${whyHidden(where)} can't read or use this tab` };
}
// open's answer when the new tab landed there (a redirect): the same row, with
// what the link can still do with a tab it drives. The id is what's left to name it by.
function openedRow(link, tab, row) {
  const where = hiddenFrom(link, tab);
  if (!where) return row;
  return { ...row, url: '', offLimits: `the tab landed on ${where}: ${whyHidden(where)} can't read or use it. Send it elsewhere (nav id:${tab.id} <another url>) or close it (close id:${tab.id})` };
}
// --- end off-limits

// Adding a command? EIGHT registries stay in sync (a missing one fails SILENTLY):
// cli.mjs USAGE · extension/commands.js REGISTRY + parse() (or cli.mjs run() for the
// commands the CLI handles itself) · extension/commands.js REPLAY · server.mjs route() (only if it
// needs special routing) · background.js handle() · ACT_VERBS (pill narration) · MUTATING.
async function handle(msg) {
  // State maps hydrate from storage.session — no command may run against
  // half-empty maps (cheap: storage read is sub-ms once warm).
  await ready;
  // open/nav with a non-URL: tabs.create resolves it RELATIVE TO THE EXTENSION
  // (stress: open "::x" created a driven chrome-extension://… tab and reported
  // ok, unmatchable until it committed). Validate before any tab exists — one
  // guard here covers both creators and every caller of them.
  if (msg.type === 'navigate' && msg.history !== undefined && msg.history !== 'back' && msg.history !== 'forward') throw new Error('nav: history is back or forward');
  if (msg.type === 'open' || (msg.type === 'navigate' && !msg.history)) {
    let u;
    try {
      u = new URL(msg.url);
    } catch {}
    if (!u || !/^(https?|file|about|chrome|view-source|data):/i.test(u.protocol))
      throw new Error('invalid URL ' + JSON.stringify(String(msg.url).slice(0, 60)) + ' — give a full URL (http(s)://…)');
    // Pages Chrome hard-blocks from scripting can never be driven — creating
    // or navigating to one through the bridge only leaves a marked tab no
    // command can act on (#37's residue at the creation step). Refuse up
    // front. (PDF tabs and file://-without-permission escape this list by
    // design; the first failing command's #37 unmark cleans those up.)
    if (u.protocol === 'chrome:' || u.protocol === 'chrome-extension:' || u.host === 'chromewebstore.google.com' || (u.host === 'chrome.google.com' && u.pathname.startsWith('/webstore')))
      throw new Error(`"${u.protocol}//${u.host}" can never be driven — Chrome blocks extension scripting on chrome:// pages, other extensions' pages, and the Web Store. Open it by hand for the human instead; the bridge would only leave a marked tab it can't act on`);
  }
  refuseOffLimits(msg);
  // Set to Ask in Cloud Bridge settings: the person says yes first — after every
  // check above, so they're never asked about a command that would be refused.
  await askGate(msg);

  if (msg.type === 'ping') {
    return 'pong';
  }

  if (msg.type === 'swlogs') {
    return swLogs;
  }

  if (msg.type === 'extreload') {
    // Reload from disk — picks up unpacked-extension code changes without the
    // manual chrome://extensions click. Reply FIRST: the reload kills this
    // worker, so the ack must be on the wire before we go. storage.session
    // wipes with the worker — driven-tab memory (marks, pill history) is GONE
    // after reconnect: tabs keep their 🟣 group (Chrome-side) but the bridge
    // forgets they're driven (the group is not a source of truth — the merge
    // was removed on purpose). Chrome clears emulation on debugger detach.
    setTimeout(() => chrome.runtime.reload(), 250);
    journal('extreload', null, 'v' + chrome.runtime.getManifest().version);
    return 'reloading from disk — the extension reconnects in a few seconds. NOT surviving: driven-tab memory (marks, pill history — re-mark tabs you were driving; the restarted extension takes them out of the Bridge group), emulation, in-flight debugger commands';
  }

  if (msg.type === 'tabs') {
    const tabs = await chrome.tabs.query({});
    const gTitles = new Map((await chrome.tabGroups.query({})).map((g) => [g.id, g.title]));
    return tabs.map((t) => tabRowFor(msg._link, t, {
      id: t.id,
      url: t.url, // whole — agents pick their <match> substring from this
      title: (t.title || '').slice(0, 80),
      window: t.windowId, // rows with the same number share a window (P115: a tab moved into another window was seen by nobody); active is per window
      ...(t.groupId !== -1 ? { group: gTitles.get(t.groupId) ?? '' } : {}), // strip visibility: the Bridge group is one of the driven-tab markers
      ...(t.active ? { active: true } : {}),
      ...(drivenTabs.has(t.id) ? { driven: true } : {}),
      // Driven through ANOTHER link: theirs to act on, yours only to read.
      ...(drivenTabs.has(t.id) && ownerOf(t.id) !== msg._link ? { link: linkLabel(ownerOf(t.id)) } : {}),
      // Which local AI session drove it last (BRIDGE_SESSION): a session tells its own tabs from another's.
      ...(drivenTabs.has(t.id) && tabSession.has(t.id) && msg._link === 'local' ? { session: tabSession.get(t.id) } : {}),
      // An agent waits for the person in this tab (wait --human, pick): a terminal app can say "your turn". The popup's own pick is the person's act.
      ...(humanTurn.has(t.id) ? { handoff: 'wait' } : picks.get(t.id)?.finish ? { handoff: 'pick' } : {}),
      // Ids this tab had before Chrome replaced it: id:<old> still names it.
      ...(oldIdsOf(t.id).length ? { oldIds: oldIdsOf(t.id) } : {}),
    }));
  }

  if (msg.type === 'doctor') {
    // Read-only residue report for THIS profile: tabs wearing bridge markers
    // (Bridge group / status / emulation / debugger) and whether the
    // bridge still tracks them, plus tracked ids whose tab is gone. Residue =
    // markers without driven state. fix prunes the dead-id memory here;
    // Chrome-side markers are the cli's job (it releases each residue tab
    // through the normal path). Read-only, no findTab, no marking.
    const tabs = await chrome.tabs.query({});
    const live = new Set(tabs.map((t) => t.id));
    const gTitles = new Map((await chrome.tabGroups.query({})).map((g) => [g.id, g.title]));
    const rows = [];
    for (const t of tabs) {
      const grouped = t.groupId !== -1 && isBridgeGroup({ title: gTitles.get(t.groupId) });
      const driven = drivenTabs.has(t.id);
      const status = tabStatus.get(t.id) || null;
      const emulated = emulatedTabs.has(t.id);
      const dbg = cdpRefs.has(t.id);
      if (grouped || driven || status || emulated || dbg)
        rows.push(tabRowFor(msg._link, t, { id: t.id, url: (t.url || '').slice(0, 80), title: (t.title || '').slice(0, 60), grouped, driven, status, emulated, debugger: dbg }));
    }
    const stale = [...new Set([...drivenTabs, ...tabStatus.keys(), ...tabActivity.keys(), ...emulatedTabs.keys(), ...shotBaselines.keys(), ...failedSinceOk.keys(), ...cdpRefs.keys(), ...tabOwner.keys()])].filter((id) => !live.has(id));
    if (msg.fix && stale.length) {
      for (const id of stale) {
        drivenTabs.delete(id);
        tabOwner.delete(id);
        tabSession.delete(id);
        tabStatus.delete(id);
        tabActivity.delete(id);
        emulatedTabs.delete(id);
        shotBaselines.delete(id);
        failedSinceOk.delete(id);
        cdpRefs.delete(id); // a failed detach's residue entry (debugger died with the tab)
      }
      persist();
      journal('doctor-fix', null, `pruned ${stale.length} stale id(s)`);
    }
    return { rows, stale };
  }

  // Multi-profile routing: does THIS profile have tabs matching? The server
  // probes every connected profile before sending the real command, so an
  // ambiguous cross-profile match can be refused instead of acting blind.
  // Read-only, no findTab, no marking.
  if (msg.type === 'probe') {
    const tabs = await chrome.tabs.query({});
    return tabs
      .filter((t) => tabMatches(t, msg.urlMatch, msg._link))
      .map((t) => ({ id: t.id, url: (t.url || '').slice(0, 80), lastAccessed: t.lastAccessed || 0 }));
  }

  if (msg.type === 'open') {
    // Reuse-beats-fresh nudge: opening the exact URL an existing tab already
    // shows is almost always a skipped `tabs` check — the fresh copy has no
    // state (scroll, forms, SPA position). Warn on the result; the tab still
    // opens — sometimes a clean copy is exactly what's wanted.
    try {
      const want = new URL(msg.url).href;
      const dupe = (await chrome.tabs.query({})).some((t) => {
        try {
          return new URL(t.url || '').href === want;
        } catch {
          return false;
        }
      });
      if (dupe)
        msg._warn = '⚠ another tab already shows this exact URL — drive it directly (tabs → snap/click) to keep its state; this opened a fresh copy anyway';
    } catch {} // URL shape already validated in handle()'s prelude
    // chrome.tabs.create resolves promptly — the HANG is the marking below:
    // executeScript sits pending forever on an uncommitted navigation (an
    // unreachable URL never gets a document), which used to blow the 8s cap
    // to the server's 70s timeout. So: don't await the marking — setStatus
    // and markTab set their SW-side state synchronously, the pill
    // lands when the page commits (onUpdated re-applies it after load),
    // and the 8s waitForLoad below keeps the documented cap by itself.
    const tab = await chrome.tabs.create({ url: msg.url, active: false });
    try {
      assertLinkOn(msg);
    } catch (e) {
      chrome.tabs.remove(tab.id).catch(() => {}); // switched off (or to Ask me first) mid-open: no unclaimed stray
      throw e;
    }
    msg._tabId = tab.id;
    msg._ownership = ownershipSeq.get(tab.id) || 0;
    // Listener before the banner work: those are executeScript
    // round trips, and a fast page can hit 'complete' inside that window
    // (observed with example.com) — the load event would be missed. The
    // recheck covers the tighter race: committed before this listener attached.
    const complete = waitForLoad(tab.id, 8000, true);
    setStatus(tab.id, '⏳').catch(() => {});
    tabOwner.set(tab.id, msg._link); // markTab persists it
    markTab(tab.id).catch(() => {});
    recordActivity(tab.id, msg);
    const loaded = await complete;
    const row = { id: tab.id, url: await openedTabUrl(tab.id, msg.url), loaded };
    const opened = openedRow(msg._link, await chrome.tabs.get(tab.id).catch(() => tab), row);
    if (!msg.snap || opened.offLimits) return opened;
    // The row, then the tree under it, as snap gives it.
    const tree = await withSnap(tab.id, () => runEval(tab.id, SNAP_SRC(null, false, false, false, false))).catch((e) => `(no snap: ${errText(e)} — run snap <match> when it has loaded)`);
    const empty = typeof tree !== 'string' || !tree.trim();
    return JSON.stringify(opened) + '\n' + (empty ? (await pdfIn(tab.id)) || '(empty tree — the page is likely still loading: snap id:' + tab.id + ' in a moment, or wait id:' + tab.id + ' --text <something>)' : tree);
  }

  if (msg.type === 'navigate') {
    const tab = await findTab(msg);
    // nav to the URL the tab ALREADY shows is a reload — SPA state, scroll,
    // form inputs die. Agents do it to "make sure"; name the cost. (The
    // dialog-rescue nav is a deliberate reload — the warning is accurate
    // there too.)
    try {
      const from = new URL(tab.url), to = new URL(msg.url);
      if (from.href === to.href)
        msg._warn =
          '⚠ the tab was already at this URL — nav just reloaded it (state, scroll, form inputs reset). Skip nav to drive the existing page; when you want a refresh, this is it';
      // Hash-only: same document, no reload — the app is SUPPOSED to route on
      // hashchange, but some update location.hash without re-rendering
      // (Gmail search views, #26). loaded:true must not read as "the view
      // you asked for is on screen".
      else if (from.href.split('#')[0] === to.href.split('#')[0])
        msg._warn =
          '⚠ hash-only navigation — the document did not reload; the app routes on hashchange and may not re-render. If the view did not change, drive the app\'s own UI (its search box, in-app links), not the URL bar';
    } catch {} // empty/unparseable url (still-pending tab) — no opinion
    // Listener before update: a fast page can hit 'complete' before
    // tabs.update resolves, and a missed event would mean a wasted 8s wait.
    const loaded = waitForLoad(tab.id, 8000, false, !!msg.history);
    if (msg.history && cloudLink(msg._link)) {
      // A cloud link: the entry it goes to is looked at before going, as nav
      // <url>'s address is (refuseOffLimits), and gone to by its id — Chrome's
      // own Back can skip past it to another (review: the page was only
      // caught after the tab went there). The one way to read a tab's
      // history with its addresses is the debugger.
      await withDbg(tab.id, async () => {
        const { currentIndex, entries } = await chrome.debugger.sendCommand({ tabId: tab.id }, 'Page.getNavigationHistory');
        const to = entries[currentIndex + (msg.history === 'back' ? -1 : 1)];
        if (!to) throw new Error(`this tab has no page to go ${msg.history} to — nothing changed`);
        const where = offLimitsUrl(to.url);
        if (where) throw offLimitsError(`the page ${msg.history === 'back' ? 'before' : 'after'} this one in the tab's history is on ${where}, which`, undefined, where);
        await chrome.debugger.sendCommand({ tabId: tab.id }, 'Page.navigateToHistoryEntry', { entryId: to.id });
      }).catch((e) => {
        // The debugger can't attach (DevTools open, a page that refuses it): no raw attach error (review).
        if (e?.offLimits || /^this tab has no page to go /.test(e?.message)) throw e;
        throw new Error(`this tab's history can't be read here (${errText(e)}), so nothing ran — go to the page by its address instead: nav <match> <url>`);
      });
    } else if (msg.history) {
      // The tab's own history, as the person's Back button: a page kept in
      // Chrome's back/forward cache comes back as it was left.
      await (msg.history === 'back' ? chrome.tabs.goBack(tab.id) : chrome.tabs.goForward(tab.id)).catch(async (e) => {
        if (!/history/i.test(String(e?.message || e))) throw e;
        // Chrome's Back skips a page that was left without a person's click
        // (a synthetic click's link, seen by hand): the page's own history
        // does not skip it.
        const back = msg.history === 'back';
        const went = await runEval(tab.id, `(() => { const n = globalThis.navigation; if (!(${back} ? n?.canGoBack || history.length > 1 : n?.canGoForward)) return false; history.${back ? 'back' : 'forward'}(); return true; })()`).catch(() => false);
        if (!went) throw new Error(`this tab has no page to go ${msg.history} to — nothing changed`);
      });
    } else await chrome.tabs.update(tab.id, { url: msg.url });
    // Fire-and-forget, like every other mark site: markTab's injectBanner can
    // pend on the uncommitted navigation tabs.update just started (the same
    // trap findTab's comment documents) — awaiting it would strand the whole
    // command at the server's 70s cap while waitForLoad's 8s sat unawaited.
    // onUpdated re-banners on 'complete' regardless.
    markTab(tab.id).catch(() => {});
    const complete = await loaded;
    // nav --diff carries the verdict too — no baseline diff (the page is
    // replaced), so: walls first, then a fresh snap as the body.
    if (msg.diff) {
      const offLimits = await offLimitsLanding(tab.id);
      if (offLimits) return `succeeded · navigated to ${offLimits}`;
      const wall = await runEval(tab.id, WALL_SRC).catch(() => ({}));
      if (wall.captcha) return `needs_human · navigated — bot wall: ${wall.captcha} — ${HAND_OFF_BOT}`;
      if (wall.block) return `blocked · navigated — ${wall.block}`;
      if (wall.login) return 'needs_human · navigated to a login/2FA wall — ' + HAND_OFF_LOGIN;
      const snap = await runEval(tab.id, SNAP_SRC(null, false, false));
      return `succeeded · navigated${complete ? '' : ' (still loading)'} — fresh snap (refs are new):\n${snap}`;
    }
    if (msg.history) {
      // Where it went: the agent did not name it. A cloud link gets no
      // address of a page it may not read, only that it is one.
      const off = await offLimitsLanding(tab.id);
      const now = off ? null : await chrome.tabs.get(tab.id).catch(() => null);
      return { id: tab.id, loaded: complete, ...(off ? { note: 'went to ' + off } : { url: now?.url, title: now?.title }) };
    }
    return { id: tab.id, loaded: complete };
  }

  if (msg.type === 'close') {
    // --all drains EVERY same-profile match. findTab's refusal leaves no way
    // to address identical-URL tabs (no longer <match> can tell them apart),
    // and a broad one-at-a-time close loop is exactly the ambiguity the
    // refusal exists to stop — an explicit plural close is not a guess. No
    // marking/recording: the tabs are about to not exist. Tabs another link
    // drives are skipped, not refused: --all cleans up THIS link's matches,
    // and a sibling link's live work is not that.
    if (msg.all) {
      const ts = await chrome.tabs.query({});
      // Asked first (askGate): only the tabs the person said yes to, never one that matched since.
      const found = ts.filter((t) => tabMatches(t, msg.urlMatch, msg._link) && (!msg._askTabs || msg._askTabs.includes(t.id)));
      if (!found.length) throw new Error(`no tab matching "${msg.urlMatch}" — already closed? (the match is a URL/title substring)`);
      const matches = found.filter((t) => [null, msg._link].includes(ownerOf(t.id)));
      const skipped = found.length - matches.length;
      if (!matches.length)
        throw new Error(`all ${skipped} tab(s) matching "${msg.urlMatch}" are driven through another link — close --all only closes this link's tabs; nothing was closed`);
      for (const tab of matches) {
        assertNotReclaimed(tab.id, msg);
        refuseOffLimitsTab(tab, msg); // by id, a tab the person never handed over
      }
      await chrome.tabs.remove(matches.map((t) => t.id));
      return skipped ? { closed: matches.length, skipped, note: `${skipped} matching tab(s) driven through another link were left open` } : { closed: matches.length };
    }
    const tab = await findTab(msg);
    await chrome.tabs.remove(tab.id);
    return { id: tab.id };
  }

  // Agent → human narration: the pill label becomes the note text for its
  // duration, and it lands in the history ring like any action. Driven tabs
  // only — a note nobody can see is wasted agent tokens, so fail loudly.
  if (msg.type === 'note') {
    const tab = await findTab(msg);
    // First-ever command on a fresh tab: the auto-mark (this command's OR a
    // sibling's — the banner lands only after groupTab's Chrome API round
    // trips either way) is still in flight, so an immediate probe would beat
    // it and throw a spurious 'pill not visible'. Await the in-flight mark —
    // NOT a fresh markTab: re-marking a ✕-hidden driven tab would resurrect
    // the pill the human dismissed, and the probe must keep failing loudly.
    await awaitMark(tab.id);
    // The pill the human hid (✕) or a chrome:// page silently swallows the
    // note while the agent believes the human was warned — probe and say so.
    // (Banner lookup is DOM — world-agnostic; no world option needed.)
    let seen = null;
    try {
      seen = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => !!document.getElementById('bridge-banner') });
    } catch {} // injection itself failed — chrome:// page etc.
    if (!seen?.[0]?.result) {
      // A sibling's screenshot/pixel-wait/trusted-input window has the banner
      // down RIGHT NOW — transient, not the durable ✕/chrome:// case; a
      // 'the human hid the pill' misread sends the agent down a wrong path.
      if (bannerSuppressed.has(tab.id)) throw new Error('pill temporarily down — a capture or trusted-input window is in flight on this tab; retry the note in a moment');
      throw new Error("pill not visible on this tab (hidden via ✕ or non-injectable page) — the human won't see this note");
    }
    return { id: tab.id };
  }

  if (msg.type === 'mark') {
    const tab = await findTab(msg);
    assertLinkOn(msg);
    if (!drivenTabs.has(tab.id)) tabOwner.set(tab.id, msg._link); // findTab skips mark's auto-mark — claim here
    await markTab(tab.id);
    return { id: tab.id };
  }

  if (msg.type === 'release') {
    const tab = await findTab(msg);
    await releaseTab(tab.id);
    return { id: tab.id };
  }

  if (msg.type === 'activate') return await cmdActivate(await findTab(msg));

  if (msg.type === 'eval') {
    const tab = await findTab(msg);
    return await runEval(tab.id, msg.code, msg.world);
  }

  if (msg.type === 'fetch') {
    const tab = await findTab(msg);
    return await cmdFetch(tab, msg);
  }

  if (msg.type === 'measure') {
    const tab = await findTab(msg);
    return await cmdMeasure(tab, msg);
  }

  if (msg.type === 'grid') {
    const tab = await findTab(msg);
    return await runEval(tab.id, GRID_SRC);
  }

  if (msg.type === 'snap') {
    const tab = await findTab(msg);
    if (msg.plain) return await snapText(tab.id, msg);
    if (msg.find) return await runEval(tab.id, FIND_SRC(msg.scope, msg.find));
    // Chained: every snap writes the in-page diff store — see withSnap.
    const tree = await withSnap(tab.id, () => runEval(tab.id, SNAP_SRC(msg.scope, msg.diff, msg.href, msg.skeleton, msg.nofold)));
    const pdf = typeof tree === 'string' && !tree.trim() && !msg.scope ? await pdfIn(tab.id) : null;
    if (pdf) throw new Error(pdf);
    return tree;
  }

  if (msg.type === 'drag' && !msg.trusted) {
    const tab = await findTab(msg);
    if (!(await runEval(tab.id, nativeDragSrc(msg.from)).catch(() => false))) return await actAndVerify(tab.id, msg, () => runEval(tab.id, dragSrc(msg.from, msg.to)));
    msg.trusted = true;
    msg._found = tab;
    (msg._notes ||= []).push(NATIVE_DRAG);
  }

  // --trusted: route click/press/type/hover/drag through CDP Input.dispatch*
  // (isTrusted=true events). Before the synthetic group so the flag wins.
  if (msg.trusted && ['click', 'press', 'type', 'hover', 'drag'].includes(msg.type)) {
    const tab = msg._found || (await findTab(msg));
    return await inFront(tab, msg, 'drop --trusted (synthetic input works on hidden tabs)', () => actAndVerify(tab.id, msg, (beforeDispatch) => trustedInput(tab, msg, beforeDispatch))).catch((e) => {
      if (!msg._found || !e?.unsent) throw e; // _found: the drag above, made real input by the bridge itself
      msg.trusted = false;
      msg._notes = msg._notes.map((n) => (n === NATIVE_DRAG ? NATIVE_DRAG_UNSENT + e.unsent : n));
      return actAndVerify(tab.id, msg, () => runEval(tab.id, dragSrc(msg.from, msg.to)));
    });
  }

  if (['click', 'fill', 'clear', 'type', 'press', 'hover', 'select'].includes(msg.type)) {
    const tab = await findTab(msg);
    const tick = (msg.type === 'click' && !msg.at) || msg.type === 'press' ? 'bridge-watch-' + crypto.randomUUID() : '';
    const src =
      msg.at && (msg.type === 'click' || msg.type === 'hover') ? pointAtSrc(msg.at[0], msg.at[1], msg.type === 'hover' ? 'hover' : msg.dbl ? 'dbl' : msg.right ? 'right' : 'click') :
      msg.type === 'click' ? clickSrc(msg.target, msg.dbl, msg.right, tick) :
      msg.type === 'fill' ? fillSrc(msg.target, msg.value) :
      msg.type === 'clear' ? clearSrc(msg.target) :
      msg.type === 'select' ? selectSrc(msg.target, msg.text) :
      msg.type === 'type' ? typeSrc(msg.target, msg.value) :
      msg.type === 'press' ? pressSrc(msg.key, msg.target, tick) :
      hoverSrc(msg.target);
    // A strict-CSP page answers a navigating click/Enter with runEval's
    // navigated error (see its CDP fallback) — the action landed: report it
    // the way the scripting-world path does, so --diff reads the new page.
    const landed = (e) => {
      if (!e?.navigated || (msg.type !== 'click' && msg.type !== 'press')) throw e;
      return (msg.type === 'click' ? `clicked ${msg.at ? `at (${msg.at.join(', ')})` : msg.target}${msg.dbl ? ' (double)' : msg.right ? ' (right)' : ''}` : `pressed ${msg.key}${msg.target ? ' on ' + msg.target : ''}`) + ' — page navigating';
    };
    const once = (r) => (typeof r === 'string' && r.endsWith(NO_FORM) ? r.slice(0, -NO_FORM.length) + onceFor(tab.id, 'noform', NO_FORM, ' — ⚠ no <form> (as above: confirm a save fired with net before nav/close)') : r);
    return await actAndVerify(tab.id, msg, () => watchTicks(tab.id, tick, runEval(tab.id, src)).then((r) => ((msg._sawChange = watchSaw(msg, r)), r)).then(once, landed));
  }

  if (msg.type === 'paste') {
    const tab = await findTab(msg);
    if (msg.files !== undefined) return await cmdPasteFiles(tab, msg);
    return await actAndVerify(tab.id, msg, () => runEval(tab.id, pasteSrc(msg.target, msg.value, msg.html)));
  }

  if (msg.type === 'dialog') {
    const tab = await findTab(msg);
    return await cmdDialog(tab, msg);
  }

  if (msg.type === 'scroll') {
    const tab = await findTab(msg);
    // --diff shines here: lazy-loaded content is DOM mutations, so the
    // settle + snap-diff returns exactly what the scroll revealed.
    if (msg.until != null) return await inFront(tab, msg, 'scroll without --until, step by step', () => actAndVerify(tab.id, msg, () => runEval(tab.id, scrollUntilSrc(msg.target, msg.until))));
    const scrolled = await actAndVerify(tab.id, msg, () => runEval(tab.id, scrollSrc(msg.target)));
    if ((await runEval(tab.id, 'document.visibilityState').catch(() => null)) === 'hidden') msg._aside = onceFor(tab.id, 'asleep', ASLEEP, null);
    return scrolled;
  }

  if (msg.type === 'upload') {
    const tab = await findTab(msg);
    return await cmdUpload(tab, msg);
  }

  if (msg.type === 'ask') {
    const tab = await findTab(msg);
    return await runEval(tab.id, askSrc(msg.question));
  }

  if (msg.type === 'perf') {
    const tab = await findTab(msg);
    if (msg.load) return await perfLoad(tab, msg);
    return await capturePerf(tab.id, msg.duration);
  }

  if (msg.type === 'net') {
    const tab = await findTab(msg);
    return await withCdp(tab.id, () => captureNetwork(tab.id, msg.duration, msg.filter, msg.body, msg.har, msg.ws, cloudLink(msg._link), msg.reload === true));
  }

  if (msg.type === 'wait') {
    const tab = await findTab(msg);
    if (msg.human) return await waitHuman(tab, msg);
    return await waitOnPage(tab, msg);
  }

  if (msg.type === 'console') {
    const tab = await findTab(msg);
    const log = await runEval(tab.id, consoleSrc(msg.clear), 'MAIN');
    if (!msg.ask) return log;
    if (/^\(empty/.test(log)) return log; // nothing to triage
    // --ask: Nano reads the noise locally; only its verdict costs cloud tokens.
    // Newest-last buffer, so the tail is the fresh end — cap from the left.
    const question =
      msg.ask === true
        ? 'Which of these are real problems worth investigating? Most severe first, one line each. If nothing matters, say "all noise".'
        : msg.ask;
    return await runEval(tab.id, nanoSrc('Browser console messages from ' + tab.url + ' (newest last):\n' + log.slice(-3000), question));
  }

  if (msg.type === 'emulate') {
    const tab = await findTab(msg);
    // Nothing emulated on the tab: no session of ours holds network
    // conditions (they end with it), so online has nothing to undo. Said at
    // once: attaching for it showed Chrome's bar for nothing (Part 3 review).
    // Not by emulatedNet, which a restarted worker forgets.
    if (msg.network === 'online' && !emulatedTabs.has(tab.id)) return { id: tab.id, network: 'online', note: "this tab's network was not emulated (no emulate offline or slow is on it), so it is online already: nothing changed" };
    await withCdp(tab.id, () => setEmulation(tab.id, msg));
    if (msg.scheme) {
      // On a background tab the colours changed and the page's own script
      // never knew (seen by hand): one frame under the lent focus emulation
      // tells it (ONE_FRAME).
      await inFront(tab, msg, 'run emulate <match> focus, then this again', () => runEval(tab.id, ONE_FRAME).catch(() => null));
      return { id: tab.id, scheme: msg.scheme };
    }
    if (msg.network)
      return {
        id: tab.id,
        network: msg.network,
        ...(msg.network !== 'online' ? { note: `the page notices on its next request (a reload, or the page's own refresh): emulate <match> online puts the tab back` } : {}),
      };
    if (msg.geo) {
      const allowed = await runEval(tab.id, "navigator.permissions?.query({ name: 'geolocation' }).then((p) => p.state, () => null)").catch(() => null);
      return { id: tab.id, geo: msg.geo, note: GEO_NOTES[allowed] || GEO_NOTES.prompt };
    }
    return {
      id: tab.id,
      // dsf echoes the factor actually pinned (mobile alone = 2, plain = 1).
      ...(msg.focus ? { focus: true } : { width: msg.width, height: msg.height, mobile: !!msg.mobile, dsf: msg.dsf || (msg.mobile ? 2 : 1) }),
    };
  }

  if (msg.type === 'unemulate') {
    const tab = await findTab(msg);
    // The end of dark or light mode needs a drawn frame too, as emulate's
    // start does (seen by hand: the page's own line kept the old mode). One
    // is drawn when the scheme the page reads changed. Nothing is read or
    // drawn on a tab with no scheme emulated, nor on one off-limits to this
    // link (the page would be told it was seen: review).
    const dark = () => runEval(tab.id, "matchMedia('(prefers-color-scheme: dark)').matches").catch(() => null);
    const was = emulatedScheme.has(tab.id) && !(await offLimitsNow(msg)) ? await dark() : null;
    await withCdp(tab.id, () => clearEmulation(tab.id));
    if (was !== null && was !== (await dark())) {
      try {
        await inFront(tab, msg, 'unemulate <match> again', () => runEval(tab.id, ONE_FRAME).catch(() => null));
      } catch {
        return { id: tab.id, note: 'the emulation ended; the page hears that dark or light mode ended when it is next shown' };
      }
    }
    return { id: tab.id };
  }

  if (msg.type === 'resize') {
    const tab = await findTab(msg);
    await chrome.windows.update(tab.windowId, {
      width: msg.width,
      height: msg.height,
      state: 'normal',
    });
    return { id: tab.id, width: msg.width, height: msg.height };
  }

  if (msg.type === 'cookies') return cmdCookies(msg);

  if (msg.type === 'record') return cmdRecord(msg);
  if (msg.type === 'pick') return cmdPick(msg);

  if (msg.type === 'shot') {
    const tab = await findTab(msg);
    await refuseOffLimitsFrame(tab.id, msg, FRAME_IN_SHOT);
    const shot = await cmdShot(tab, msg);
    await refuseOffLimitsFrame(tab.id, msg, FRAME_IN_SHOT); // one that loaded during the capture
    return shot;
  }

  throw new Error(`unknown type "${msg.type}" — this extension (v${chrome.runtime.getManifest().version}) has no such command. A CLI newer than the extension: match them with cli.mjs update (an unpacked extension: cli.mjs extreload)`);
}
