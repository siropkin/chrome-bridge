// chrome-bridge popup. Main view: "Chrome Bridge" + ⚙, a status line that says
// what is true in full words, and ONE card —
//   no AI agent connected → copy the setup prompt for the agent; under it,
//                           the door to Cloud AI apps for someone whose AI is
//                           Claude.ai (it can't run a setup prompt)
//   a cloud code waits    → the code, and the page to confirm it on
//   an agent asks first   → when it asked, Allow, Not now
//                           (Settings → Ask me before an agent starts working here)
//   otherwise             → copy this tab's id:<tabId> reference for the agent
//                           (the exact <match> every cli command understands)
// When this tab is driven, ⏏ Release this tab sits on the status line — the
// pill's own control, and the one way back on pages that can't show the pill
// (chrome://, Web Store, PDF). An amber banner
// asks for an update when the extension and the bridge on disk differ.
// The header names this Chrome profile the way agents do ("poplar"). ⚙ opens
// Settings: the two ways an AI reaches the browser — local AI agents (setup
// prompt) and cloud AI apps (Cloud Bridge) — then diagnostic logs.
// Tabs come from chrome.tabs; stop, cloud and logging ride the service worker
// via runtime messaging. Bridge status comes from GET /health — a GET, so the
// server's drive-by guards don't apply, and <all_urls> covers 127.0.0.1.
// The popup is tested in a vm whose elements are plain objects: no classList,
// document.body or timers here (className/textContent/hidden only).
// NOTE: 9333 is hardcoded in FOUR places — server.mjs, cli.mjs,
// background.js, here. Change all four.
const $ = (id) => document.getElementById(id);

const ownVersion = chrome.runtime.getManifest?.().version;
if (ownVersion) $('version').textContent = 'v' + ownVersion;

// The /health result and the worker's own answer (undefined = not yet; null =
// the worker is dead or mid-reload). Both fetches race; render() redraws the
// main view from whatever has arrived.
let bridgeHealth = null;
// /health answers whoever asks, and whoever holds the port answers it (or
// Chrome's cache, or a connection an earlier program kept open). The popup
// reads two booleans from it, `ok` and `extension`, which only pick a status
// line (test/diagnostics.mjs pins that nothing else is read). What a prompt
// says about the bridge (its folder, its versions: a command the person hands
// to their agent) comes from `about`: the server's answer over the worker's
// own link, the one it proved itself on. null = no such answer (the link is
// down); { old: true } = a server from before 1.36.48, which does not know
// the question.
let about = null;
let bridgeDown = false;
let bridgeState;
let lastKnownState = null;

function setStatus(text, kind) {
  $('status-dot').className = kind ? 'dot ' + kind : 'dot';
  $('bridge-status').className = kind;
  $('status-text').textContent = text;
}

// The tab ID card needs a tab to point at (false once the popup knows it has none),
// and gives way to an agent's question (Ask me first).
let hasTab = true;
// Ask me first, as renderAsk last drew it: null (agents may work), 'closed'
// (they need the person's Allow), 'waiting' (one asked: the card shows) or
// 'unread' (the worker couldn't read the setting: every agent is refused).
let askState = null;
const showIdle = () => {
  $('idle').hidden = !hasTab || askState === 'waiting';
};

function render() {
  // Release first, whatever the status says: the worker's driven tabs don't
  // depend on the local helper (the cloud link drives tabs without it, and a
  // crashed server leaves its tabs marked) — the way back must never hide
  // behind "Not connected" or "Reconnecting…". An unknown state (null: the
  // worker didn't answer) keeps the last known tabs — "unknown" must never
  // read as "nothing to release".
  if (bridgeState) lastKnownState = bridgeState;
  const n = lastKnownState?.count || 0;
  const busy = n > 0;
  renderRelease(n);
  renderAsk();
  $('idle').hidden = true;
  $('off-card').hidden = true;
  $('update').hidden = true; // renderBanner shows it again when it applies
  // Until this profile's own worker answers, nothing about it is known:
  // /health's `extension` is any profile's seat, and the cloud link's state
  // rides the worker's answer. "Checking…" stays — not "Ready" from another
  // profile's seat, nor "Not connected" over a cloud link that is up. (A dead
  // worker doesn't leave it here: its error makes the state null.)
  if (bridgeState === undefined) return;
  // The cloud link, from the newest answer the popup has (a Connect or a
  // sign-out in Settings answers with it, before the next bridge-state).
  const c = cloudState;
  const cloudUp = !!(c?.paired && c.enabled && c.connected);
  // Whose Cloud Bridge account, where a person looks first (a code can be
  // approved under another account than they meant). Empty with a hub that sends no name.
  const cloudAs = cloudUp && c.login ? ' as @' + c.login : '';
  $('cloud-wait').hidden = !c?.pairing;
  // The rating ask waits until it has worked: this profile's own local link, or the cloud link.
  $('rate').hidden = !(bridgeState?.connected === true || cloudUp);
  // Local AI agents switched off (Settings): this profile is unreachable for
  // agents on this computer whatever the helper is doing — no setup push, no
  // "reconnecting". Cloud AI apps still work on their own.
  const localOn = lastKnownState?.local !== false;
  $('local-enabled').checked = localOn;
  $('local-setup').hidden = !localOn;
  if (!localOn) $('local-status').textContent = "Off: agents on this computer can't see or use this profile";
  else if (bridgeDown) $('local-status').textContent = 'Not connected: the helper on this computer isn\'t running';
  if (!localOn || bridgeDown) {
    $('setup-card').hidden = true;
    // Cloud-only is a complete setup: cloud AI apps reach this browser without
    // the local helper, so don't call it "not connected" or push the local setup.
    if (cloudUp) {
      showIdle();
      if (busy) setStatus(`AI is working in ${n} tab${n > 1 ? 's' : ''}`, 'busy');
      else setStatus('Ready for cloud AI apps' + cloudAs, 'ok');
      return;
    }
    // Nor while a code waits: someone who came for Claude.ai clicked Connect,
    // and reads "Not connected" plus a setup prompt as "it failed".
    if (c?.pairing) return setStatus('Waiting for you to confirm on Cloud Bridge…', '');
    // The local side's card stays from here on: a paired link that can't
    // connect may stay so (a hub that is gone), and the card is the way out.
    if (localOn) $('setup-card').hidden = false;
    else $('off-card').hidden = false;
    $('cloud-door').hidden = !!c?.paired; // already through that door: Settings has its state
    if (c?.paired && c.enabled) return setStatus('Connecting to Cloud Bridge…', '');
    return setStatus(localOn ? 'Not connected to an AI agent' : 'AI agents are off for this profile', 'down');
  }
  if (!bridgeHealth) return; // health hasn't answered yet: "Checking…" stays
  $('setup-card').hidden = true;
  // This profile's own link was refused or the program on the port couldn't
  // prove it's this computer's bridge (local authentication): health answering
  // says nothing about that. One plain sentence and one fix.
  const auth = bridgeState?.connected === false ? bridgeState.localAuth : null;
  const problem = auth && (AUTH_PROBLEMS[auth.state === 'no-key' ? auth.why : auth.state] || (auth.state === 'no-key' && AUTH_PROBLEMS.other));
  if (problem) return renderBanner(problem, 'warn');
  // Until this profile's own socket is up, local agents can't use it yet.
  $('local-status').textContent = 'Connecting to the helper on this computer…';
  if (!(bridgeHealth.ok && bridgeHealth.extension)) return setStatus('Connecting to your AI agent…', '');
  // Per-profile truth: /health's `extension` is ANY seat — with several
  // profiles connected, this profile's own worker can be down (or mid-reload)
  // while another profile is fine. bridgeState.connected is this profile's
  // own socket.
  if (bridgeState === null) return setStatus('Reloading — reopen this in a moment', '');
  if (bridgeState && bridgeState.connected === false) {
    showIdle(); // a blip: the tab ID stays valid
    return setStatus('Reconnecting to your AI agent…', '');
  }
  // Connected is not "may work" while Ask me first holds them back.
  $('local-status').textContent = askState === 'unread' ? 'Connected: agents on this computer are refused until you set the switch below' : askState ? 'Connected: agents on this computer need your Allow first' : 'Connected: agents on this computer can use this browser';
  // The update prompt: only for a server this profile verified (connected),
  // never while the worker hasn't answered.
  const update = bridgeState?.connected === true ? updateInfo() : null;
  if (update) {
    renderBanner(update);
    setStatus('Update needed', 'warn');
  } else if (askState === 'waiting') setStatus('An agent is waiting for your Allow', 'warn');
  else if (askState === 'unread') setStatus('Agents are refused: check ⚙ Settings', 'warn');
  else if (askState) setStatus('Ready: agents need your Allow first', 'ok');
  else if (busy) setStatus(`AI is working in ${n} tab${n > 1 ? 's' : ''}`, 'busy');
  else setStatus('Ready for your AI agent' + (cloudAs && ' · cloud AI apps' + cloudAs), 'ok');
  if (bridgeState) showIdle(); // the tab ID stays copyable while the agent works
}

// ⏏ Release this tab — the pill's own control, for the tab the popup was
// opened on (also the way back for pages that can't show the pill: chrome://,
// PDF, the Web Store).
function renderRelease(n) {
  $('release-tab').hidden = !(n > 0 && lastKnownState?.active);
}

// Ask me first (Settings, under Local AI agents). An agent's command that was
// refused left a question: it waits on the first screen with the time it came.
// A yes shows until Chrome restarts (or the extension updates), with the way
// to take it back.
const ASK_LINE = 'Agents on this computer are refused until you press Allow here. A yes lasts until Chrome restarts or the extension updates.';
function renderAsk() {
  const raw = lastKnownState?.local !== false ? lastKnownState?.ask : null;
  const a = raw?.on || raw?.unread ? raw : null;
  askState = !a || a.allowed ? null : a.unread ? 'unread' : a.waiting > 0 ? 'waiting' : 'closed';
  $('ask-first').checked = !!a?.on;
  $('ask-status').textContent = a?.unread ? "Couldn't read this setting, so agents on this computer are refused: switch it to set it again." : a?.allowed ? 'On: allowed until Chrome restarts or the extension updates' : ASK_LINE;
  $('ask-card').hidden = askState !== 'waiting';
  if (askState === 'waiting') $('ask-text').textContent = `An agent on this computer asked to work in this profile (at ${new Date(a.waiting).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}). A yes lasts until Chrome restarts or the extension updates.`;
  $('ask-allowed').hidden = !a?.allowed;
}
async function askRequest(action) {
  const ids = ['ask-first', 'ask-allow', 'ask-later', 'ask-stop'];
  for (const id of ids) $(id).disabled = true;
  let error = null;
  try {
    const response = await chrome.runtime.sendMessage({ type: 'local-ask', action });
    if (!response?.ok) throw new Error(response?.error || 'no acknowledgement from the extension');
  } catch (e) {
    error = String(e?.message || e);
  }
  try {
    await refreshBridge?.(); // the switch and the card show the worker's truth, a failed save included
  } catch {}
  for (const id of ids) $(id).disabled = false;
  if (error) $(action === 'on' || action === 'off' ? 'ask-status' : 'status').textContent = "Couldn't save: " + error;
}
$('ask-first').addEventListener('change', () => askRequest($('ask-first').checked ? 'on' : 'off'));
$('ask-allow').addEventListener('click', () => askRequest('allow'));
$('ask-later').addEventListener('click', () => askRequest('not-now'));
$('ask-stop').addEventListener('click', () => askRequest('stop'));

// Why this profile's local link isn't up although the helper answers, keyed
// by the worker's localAuth state (or, for no-key, Chrome's reason):
// [what the person reads, what the agent is told]. The agent's prompt never
// quotes /health here: the program on the port is exactly what's in doubt.
// unverified has two more: a bridge from before 1.34 can't prove itself, and
// Chrome updating the extension is what leaves one behind — the person reads
// that it may be that, and the agent gets the way out (the old bridge's own
// update can't reach this extension, and the new stop refuses the old server).
// What shows who holds the port, for this computer: Windows has no lsof (P46).
// And what an empty list means, as the CLI's sentence says (P86, here P88):
// without sudo lsof lists this account's programs only, and a program that
// has just quit is not listed either. netstat -ano lists every account's.
const ON_WINDOWS = /^Win/.test(globalThis.navigator?.platform || '');
// The listener only (P93): plain lsof -i also lists every program connected to the port, Chrome among them.
const WHO_HOLDS = ON_WINDOWS ? 'netstat -ano | findstr :9333' : 'lsof -nP -iTCP:9333 -sTCP:LISTEN';
const NONE_LISTED = ON_WINDOWS ? '' : "nothing listed: it has just quit, or another account's program holds it, and that account or an admin has to quit it";
const AUTH_PROBLEMS = {
  'not-found': ["This browser can't reach Chrome Bridge on your computer yet.", "Chrome couldn't find the bridge's native messaging helper (the bridge registers it when it starts)"],
  forbidden: ['This copy of the extension isn\'t the one Chrome Bridge on your computer set up.', 'Chrome refused this extension the bridge\'s helper: it was loaded from a folder no bridge on this computer started from — start the bridge from the checkout whose extension/ folder Chrome loaded'],
  failed: ["This browser can't reach Chrome Bridge on your computer yet.", "Chrome couldn't start the bridge's native messaging helper"],
  missing: ["This browser can't reach Chrome Bridge on your computer yet.", "the bridge's local key was missing; the bridge recreates it when it runs"],
  other: ["This browser can't reach Chrome Bridge on your computer yet.", "the extension couldn't read the bridge's local key"],
  unverified: ["Something else is answering for Chrome Bridge on your computer, so this browser isn't using it.", `the program on 127.0.0.1:9333 couldn't prove it is this OS user's chrome-bridge server, so the extension refused it (see who holds the port: ${WHO_HOLDS}${NONE_LISTED && ' — ' + NONE_LISTED})`, ' It may be an older Chrome Bridge, from before this extension was updated.', (v) => `First compare the chrome-bridge folder's version (package.json) with this extension's (${v}). If the folder is older, the bridge that is running can't prove itself to this extension, and its own update command can't reach it: move the folder to v${v} yourself (git fetch --tags origin, then git checkout v${v}; with no .git folder, download that release over it), quit the old server (${WHO_HOLDS} shows what holds the port; the new stop refuses a server it can't verify), then run node cli.mjs start and tell me whether the extension connected. Otherwise, in`],
};
for (const k of Object.keys(AUTH_PROBLEMS)) {
  const [plain, detail, more = '', older] = AUTH_PROBLEMS[k];
  // The step health names for that state: stop is refused for a program that couldn't prove itself.
  const usually = k === 'unverified' ? `here: see who holds the port with ${WHO_HOLDS}${NONE_LISTED && ` (for a line that says only node, ps -p <PID> -o command= shows what it runs; ${NONE_LISTED})`}, quit it, then node cli.mjs start; stop is refused for a program that couldn't prove itself` : 'usually: node cli.mjs stop && node cli.mjs start';
  AUTH_PROBLEMS[k] = {
    plain: plain + more,
    status: plain,
    text: detail,
    button: 'Copy fix prompt',
    prompt: () =>
      `My chrome-bridge extension (Chrome profile ${$('profile-name').textContent || 'this one'}) isn't connecting to the bridge on this computer: ${detail}. ${older && ownVersion ? older(ownVersion) : 'In'} the chrome-bridge folder, run node cli.mjs health and fix what its warnings say (${usually}), then tell me whether the extension connected.`,
  };
}

// The amber banner: one sentence for the person, the exact cause on hover,
// one prompt to hand to the agent. The local-auth problem outranks an update.
function renderBanner(b, kind) {
  updatePrompt = b.prompt();
  $('update-text').textContent = b.plain + (b.button === 'Copy fix prompt' ? ' Copy this prompt to your AI agent and it will fix it.' : ' Copy this prompt to your AI agent and it will update it.');
  $('update-text').title = b.text;
  $('copy-update').textContent = b.button;
  $('update').hidden = false;
  if (kind) {
    $('local-status').textContent = b.status;
    setStatus(b.status, kind);
  }
}

// Version drift: Chrome auto-updates a store extension, but the bridge on disk
// (server, CLI, the agent's skill) only moves when someone runs `cli.mjs
// update` — the human sees it here and hands the fix to their agent. No
// word from the server over its proven link: nothing to compare, no banner.
let updatePrompt = '';
// A folder goes into a copied command only as plain text between double
// quotes: a full path of letters, digits, spaces and a few marks. One that
// holds a quote, $, a backtick, % or anything else a shell reads there is not
// used at all: the words for "wherever it is" stand in.
const ANY_CLI = 'node ~/chrome-bridge/cli.mjs (or ~/.chrome-bridge/cli.mjs if it was installed with npm)';
const cliOf = (repo) => (typeof repo === 'string' && repo.length <= 260 && /^(\/|[A-Za-z]:[\\/])[\p{L}\p{M}\p{N} ._\-/\\:()@+,=~]*$/u.test(repo) ? `node "${repo.replace(/[\\/]$/, '')}/cli.mjs"` : null);
const isVersion = (v) => typeof v === 'string' && /^\d{1,5}(\.\d{1,5}){1,3}$/.test(v);
// A server from before 1.36.48 does not know the question: that alone says it
// is older than this extension, so the prompt needs no version from /health
// and names no folder.
function updateInfo() {
  const h = about;
  if (!ownVersion || !(h?.old === true || isVersion(h?.v))) return null;
  // Precise versions go to the agent (the prompt) and the tooltip; the person
  // reads what it means and what to do.
  let text = null;
  let plain = null;
  if (h.old === true || h.v !== ownVersion) {
    text = `This extension is ${ownVersion}; the bridge on your computer is ${h.old === true ? 'older (from before 1.36.48)' : h.v}.`;
    plain = 'Chrome Bridge on your computer and this extension are different versions.';
  } else if (isVersion(h.disk) && h.disk !== h.v) {
    text = `The bridge on your computer was updated to ${h.disk} but still runs ${h.v}.`;
    plain = 'Chrome Bridge on your computer was updated but still runs the old version.';
  }
  if (!text) return null;
  const cli = cliOf(h.repo);
  return {
    plain,
    text,
    button: 'Copy update prompt',
    prompt: () => `My chrome-bridge is out of step: ${text} Run ${cli || ANY_CLI} update, then ${cli || 'the same with'} health, and tell me what changed and whether anything still needs me (for example, reloading the extension at chrome://extensions).`,
  };
}
const copyTo = (text, out, done) =>
  navigator.clipboard.writeText(text).then(
    () => {
      $(out).textContent = done;
    },
    (e) => {
      $(out).textContent = 'Copy failed: ' + e;
    }
  );
$('copy-update').addEventListener('click', () => copyTo(updatePrompt, 'update-status', 'Copied ✓ — paste it to your agent'));

// no-store, no redirect: Chrome must ask the port, not hand back an answer
// another program left in its cache or sent it elsewhere for.
fetch('http://127.0.0.1:9333/health', { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(4000) }) // 2s was tight enough to false-negative on a busy server mid-screenshot
  .then((r) => r.json())
  .then((h) => {
    bridgeHealth = h;
    render();
  })
  .catch(() => {
    bridgeDown = true;
    render();
  });
// The server's own word on its folder and versions, over the worker's proven
// link (the worker refuses while that link is down).
async function askAbout() {
  let r = null;
  try {
    r = await chrome.runtime.sendMessage({ type: 'diagnostics', action: 'about' });
  } catch {}
  // An older server's refusal comes over the same proven link.
  about = r?.ok === true && r.result && typeof r.result === 'object' ? r.result : r?.ok === false && /Unknown popup diagnostics action/.test(r.error) ? { old: true } : null;
  render();
}

// The setup prompt: the main card while the bridge isn't running, and a
// Settings row for connecting one more agent once it is.
const copySetup = (out) =>
  fetch(chrome.runtime.getURL('setup-prompt.txt'))
    .then((r) => r.text())
    .then((text) => navigator.clipboard.writeText(text))
    .then(
      () => {
        $(out).textContent = 'Copied ✓ — paste it to your agent';
      },
      (e) => {
        $(out).textContent = 'Copy failed: ' + e;
      }
    );
$('setup').addEventListener('click', () => copySetup('setup-status'));
$('setup-again').addEventListener('click', () => copySetup('setup-again-status'));

chrome.tabs.query({ active: true, currentWindow: true }).then(async ([tab]) => {
  // No tab to point at: nothing to copy or release, but the state still comes
  // from the worker (the status must not be read from /health alone).
  if (!tab) hasTab = false;
  // The reference names the profile once the worker says which it is: with
  // several profiles connected an agent otherwise has to ask, and the human
  // only knows their profiles by Chrome's names, never the bridge's.
  let ref = tab ? 'id:' + tab.id : '';
  $('copy').title = ref;
  $('copy').addEventListener('click', () => copyTo(ref, 'status', `Copied ${ref} ✓ — paste it to your agent`));
  // Point at an element (P116): pick mode starts in this tab, and the popup
  // closes so the person can click in the page. A page Chrome keeps extensions
  // out of (its own pages, the Web Store, a PDF) gets the worker's sentence here.
  $('pick').addEventListener('click', async () => {
    $('pick').disabled = true;
    const r = await chrome.runtime.sendMessage({ type: 'pick-start', tabId: tab?.id }).catch((e) => ({ ok: false, error: String(e?.message || e) }));
    if (r?.ok) return window.close();
    $('pick').disabled = false;
    $('status').textContent = "Can't point here: " + (r?.error || 'no answer from the extension');
  });
  const refreshState = async () => {
    // The worker answers once its stored state is read. A read that wedges
    // would leave "Checking…" for good, so its answer has a time limit; past
    // it the popup shows what it does for a worker that didn't answer.
    const state = await Promise.race([
      chrome.runtime.sendMessage({ type: 'bridge-state', tabId: tab?.id }),
      new Promise((_, reject) => AbortSignal.timeout(8000).addEventListener('abort', () => reject(new Error('no answer from the extension')))),
    ]);
    if (state?.error || !Number.isInteger(state?.count) || state.count < 0 || typeof state.active !== 'boolean') throw new Error(state?.error || 'Tab state unavailable');
    bridgeState = state;
    if (state.connected !== true) about = null;
    renderCloud(state.cloud);
    if (typeof state.profile === 'string' && /^[a-z]+$/.test(state.profile)) {
      if (tab) ref = `id:${tab.id} --profile ${state.profile}`;
      $('copy').title = ref;
      $('profile-name').textContent = state.profile;
      $('profile').hidden = false;
    }
    render(); // the status first
    // Then the server's word on its folder and versions (the update prompt). Awaited, so that
    // what a caller writes after this ("Released ✓", "Couldn't switch") is not drawn over.
    if (state.connected === true) await askAbout();
  };
  refreshBridge = refreshState;
  $('release-tab').addEventListener('click', async () => {
    $('release-tab').disabled = true;
    let failure;
    try {
      const response = await chrome.runtime.sendMessage({ type: 'release-active', tabId: tab?.id });
      if (response?.error || !Number.isInteger(response?.count) || response.count < 0) throw new Error(response?.error || 'no acknowledgement from the extension');
    } catch (error) {
      failure = error;
    }
    try {
      await refreshState();
    } catch (error) {
      failure ||= error;
      bridgeState = null;
      render();
    }
    $('status').textContent = failure ? 'Release failed: ' + failure : 'Released ✓ — this tab is yours again';
    $('release-tab').disabled = false;
  });
  await refreshState().catch(() => {
    bridgeState = null;
    render();
  });
}).catch(() => {
  // chrome.tabs.query itself failed: still no "Checking…" for good.
  bridgeState = null;
  render();
});

// Local AI agents switch (Settings, plus the main card's "Turn on" while it's
// off). Off releases the tabs local agents drive and hangs up the local link.
let refreshBridge = null; // set once the current tab is known
async function localToggle(enabled) {
  $('local-enabled').disabled = $('local-on').disabled = true;
  let response;
  try {
    response = await chrome.runtime.sendMessage({ type: 'local-toggle', enabled });
    if (!response?.ok) throw new Error(response?.error || 'no acknowledgement from the extension');
  } catch (error) {
    response = { ok: false, error: String(error?.message || error) };
  }
  try {
    await refreshBridge?.();
  } catch {}
  $('local-enabled').disabled = $('local-on').disabled = false;
  if (!response.ok) {
    $('local-enabled').checked = !enabled;
    $('local-status').textContent = "Couldn't switch: " + response.error;
  }
}
$('local-enabled').addEventListener('change', () => localToggle($('local-enabled').checked));
$('local-on').addEventListener('click', () => localToggle(true));

// --- Settings view ------------------------------------------------------------
function openSettings() {
  $('main').hidden = true;
  $('settings-view').hidden = false;
  loggingRequest('status');
}
$('open-settings').addEventListener('click', openSettings);
// The door under the setup prompt: Settings, with Cloud AI apps switched on so
// Connect is the next click (a profile that is already paired just sees its state).
$('cloud-door').addEventListener('click', () => {
  openSettings();
  if (cloudState && !cloudState.paired && !cloudState.pairing) {
    cloudFormOpen = true;
    renderCloud();
  }
});
$('close-settings').addEventListener('click', () => {
  $('settings-view').hidden = true;
  $('main').hidden = false;
});

// Cloud AI apps (Cloud Bridge). The switch means "connected or not": on starts
// the connection (the address form → a code the user confirms in a tab), off
// signs this browser out (the worker forgets the token). The worker owns the
// link and the pairing poll; its state rides on bridge-state, which every
// popup open asks for. Opening the confirmation tab closes the popup —
// reopening it shows the result, so no timers and no refresh here.
// The public hub, prefilled so connecting is one click (Ivan, 2026-11-09);
// someone who runs their own hub types its address after "Use another".
const DEFAULT_HUB = 'https://cloud-bridge.ivan-seredkin.workers.dev';
let cloudState = null;
let cloudFormOpen = false; // the switch went on while unpaired: keep the form, even through a failed Connect
// The address: hidden with the public hub in it, or shown for a hub of your
// own. null until decided — the first state follows the hub this profile last
// paired with; after that the link switches between the two.
let cloudCustom = null;
function setHubMode(custom, value) {
  cloudCustom = custom;
  $('cloud-hub').value = value;
  $('cloud-hub').hidden = !custom;
  $('cloud-other').textContent = custom ? 'Use the public Cloud Bridge' : 'Use another Cloud Bridge address';
}
// In place before any state arrives: Connect must never send an empty address
// (found by review: switching on before bridge-state answered sent hub '').
setHubMode(false, DEFAULT_HUB);
cloudCustom = null;
function renderCloud(state, error) {
  if (state && typeof state.paired === 'boolean') cloudState = state;
  const s = cloudState;
  if (!s) {
    $('cloud-status').textContent = error || 'Unavailable — reopen the popup';
    return;
  }
  let host = '';
  try {
    host = s.hub ? new URL(s.hub).host : '';
  } catch {}
  // Last paired with another hub (self-hosted, dev): show that address, with
  // a way back to the public one.
  if (cloudCustom === null && s.hub && s.hub !== DEFAULT_HUB) setHubMode(true, s.hub);
  // Unpaired, the switch is the way in: turning it on shows the address form.
  if (s.paired) cloudFormOpen = false;
  // Waiting for the code: the switch is on, the address form gives way to the code.
  const formOpen = !s.paired && !s.pairing && cloudFormOpen;
  const connected = s.paired && s.enabled;
  $('cloud-enabled').checked = connected || formOpen || !!s.pairing;
  $('cloud-pair-row').hidden = !formOpen;
  $('cloud-paired').hidden = !connected;
  $('cloud-off-hint').hidden = !connected;
  for (const app of ['claude', 'chatgpt']) $('cloud-add-' + app).href = cloudAddUrl(s.hub, app);
  $('cloud-code').hidden = !s.pairing;
  // The code shows here and on the first screen (render() shows that card).
  if (s.pairing) for (const [text, link] of [['cloud-code-text', 'cloud-open-page'], ['cloud-wait-text', 'cloud-wait-open']]) {
    // textContent + a <b> built by hand: the code comes from the hub (no innerHTML).
    const code = document.createElement?.('b');
    if (code) {
      code.textContent = s.pairing.code;
      $(text).replaceChildren('Your code: ', code, '. Check it matches, then click Connect on that page.');
    } else $(text).textContent = `Your code: ${s.pairing.code}. Check it matches, then click Connect on that page.`;
    // From the hub, via the worker: a web page or nothing.
    $(link).href = /^https?:\/\//i.test(String(s.pairing.verificationUri)) ? s.pairing.verificationUri : '#';
  }
  // The switch already says on/off: the line says what that means right now.
  let line;
  if (s.pairing) line = 'Waiting for you to confirm on Cloud Bridge…';
  else if (!connected) line = 'Let Claude.ai or ChatGPT use this browser';
  // Whose account, when Cloud Bridge said (a code can be approved under another account than you meant).
  else if (s.connected) line = `Connected${s.login ? ' as @' + s.login : ''}: Claude.ai and ChatGPT apps you add can use this browser`;
  // The worker won't dial without this profile's stored id: your rules are kept under it.
  else if (s.noId) line = "Not connected: Chrome hasn't loaded this profile's saved settings, and without them your rules for AI apps wouldn't apply. If this doesn't clear in a minute, restart Chrome";
  else line = "Can't reach Cloud Bridge right now — retrying";
  $('cloud-status').title = host ? 'Cloud Bridge: ' + host : '';
  $('cloud-status').textContent = [error, s.notice, line].filter(Boolean).join(' · ');
}
async function cloudRequest(msg) {
  for (const id of ['cloud-pair', 'cloud-enabled']) $(id).disabled = true;
  let response;
  try {
    response = await chrome.runtime.sendMessage(msg);
  } catch (error) {
    response = { ok: false, error: String(error) };
  }
  $('cloud-pair').disabled = $('cloud-enabled').disabled = false;
  renderCloud(response, response?.ok === false ? response.error || 'Request failed' : '');
  render(); // the first screen follows: signed out in Settings must not stay "Ready for cloud AI apps"
}
$('cloud-pair').addEventListener('click', () => {
  const hub = $('cloud-hub').value.trim();
  if (!hub) {
    $('cloud-status').textContent = 'Enter your Cloud Bridge address, or use the public one';
    return;
  }
  return cloudRequest({ type: 'cloud-pair', hub });
});
$('cloud-other').addEventListener('click', () => {
  // Another address starts EMPTY: a paste after the public URL would make
  // "…workers.devhttps://…", a valid URL to a host that doesn't exist (review).
  if (cloudCustom) setHubMode(false, DEFAULT_HUB);
  else {
    setHubMode(true, '');
    $('cloud-hub').focus?.();
  }
});
$('cloud-enabled').addEventListener('change', () => {
  const on = $('cloud-enabled').checked;
  cloudFormOpen = false;
  // Off = sign out: forget the token (and any pending code), drop the link.
  if (!on) {
    $('cloud-pair-row').hidden = true;
    if (cloudState?.paired || cloudState?.pairing) return cloudRequest({ type: 'cloud-unpair' });
    return;
  }
  // On: the form opens — Connect, to the public hub or the last address.
  cloudFormOpen = true;
  $('cloud-pair-row').hidden = false;
});
// Add to Claude / Add to ChatGPT: the link opens Cloud Bridge's steps for that
// app (a tab, so the steps outlive this popup); the click also copies the
// connector link the steps ask to paste.
function cloudAddUrl(hub, app) {
  try {
    const u = new URL('/add', hub);
    u.searchParams.set('app', app);
    return u.href;
  } catch {
    return '#';
  }
}
for (const app of ['claude', 'chatgpt']) {
  $('cloud-add-' + app).addEventListener('click', () => {
    if (!cloudState?.hub) return;
    return Promise.resolve(navigator.clipboard?.writeText(new URL('/mcp', cloudState.hub).href)).catch(() => {});
  });
}

// Remove Chrome Bridge: the agent removes the local side (cli.mjs uninstall —
// it lists first and never deletes someone's work), then the extension removes
// itself (uninstallSelf needs no permission; Chrome shows its own confirm).
$('copy-uninstall').addEventListener('click', async () => {
  // The folder only from the server's answer over the proven link, asked now (P84).
  await askAbout();
  const cli = cliOf(about?.repo) || ANY_CLI;
  const prompt = `Uninstall chrome-bridge from this computer. Run ${cli} uninstall and show me what it lists. Once I agree, run it again with --yes, do the steps it prints for you (such as removing a line about chrome-bridge you added to your instructions file), and tell me what is left. I'll remove the Chrome extension myself.`;
  copyTo(prompt, 'remove-status', 'Copied ✓ — paste it into your AI agent');
});
$('remove-extension').addEventListener('click', () => {
  const m = chrome.management;
  if (!m?.uninstallSelf) {
    $('remove-status').textContent = 'Open chrome://extensions and click Remove on Chrome Bridge.';
    return;
  }
  // Sign out of Cloud Bridge too: once removed, nothing is left to tell it, and
  // AI apps would keep listing this profile. Not awaited: the confirm dialog
  // needs this click's user activation (~5s), and the worker signs out while
  // it shows. Cancel in Chrome's dialog leaves Cloud AI apps off (the switch shows it).
  if (cloudState?.paired || cloudState?.pairing) cloudRequest({ type: 'cloud-unpair' });
  // Rejects when the person clicks Cancel in Chrome's dialog: nothing to say.
  Promise.resolve(m.uninstallSelf({ showConfirmDialog: true })).catch(() => {});
});

// Diagnostic logs: the switch saves at once; while logging is on, the size
// limit (saves on change) and the folder show under it. Delete shows whenever
// records exist — also after logging was turned off.
let loggingState = null;
let loggingBusy = false;
function renderLogging() {
  $('logging-enabled').indeterminate = !loggingState;
  $('logging-details').hidden = !loggingState?.enabled;
  $('logging-delete').hidden = !(loggingState?.bytes > 0);
  if (!loggingState) {
    $('logging-enabled').checked = false;
    $('log-limit').value = '';
    $('log-folder').value = '';
    $('logging-status').textContent = "Couldn't read this setting: logs live in the helper on this computer (see Local AI agents).";
    return;
  }
  $('logging-enabled').checked = loggingState.enabled;
  $('log-limit').value = String(loggingState.limitMiB);
  $('log-folder').value = loggingState.directory;
  // The switch says on/off; the line says what that means: how much is used.
  const mb = (b) => (b / 1024 / 1024).toFixed(1).replace(/\.0$/, '');
  let line;
  if (!loggingState.enabled) line = loggingState.bytes ? `${mb(loggingState.bytes)} MB of older logs kept` : 'Local files that help debug problems';
  else line = loggingState.bytes == null ? `Up to ${loggingState.limitMiB} MB` : `Using ${mb(loggingState.bytes)} of ${loggingState.limitMiB} MB`;
  $('logging-status').textContent = line + (loggingState.error ? ' · storage error' : '');
}

async function loggingRequest(action, extra = {}) {
  if (loggingBusy || (action !== 'status' && !loggingState)) return;
  loggingBusy = true;
  for (const id of ['logging-enabled', 'log-limit', 'logging-delete', 'logging-confirm']) $(id).disabled = true;
  $('logging-retry').disabled = true;
  const request = async (requestedAction, values = {}) => {
    const response = await chrome.runtime.sendMessage({ type: 'diagnostics', action: requestedAction, ...values });
    const result = response?.result;
    if (!response?.ok || typeof result?.enabled !== 'boolean' || !Number.isInteger(result.limitMiB) || result.limitMiB < 1 || result.limitMiB > 100) throw new Error('Settings unavailable');
    return result;
  };
  try {
    loggingState = await request(action, extra);
    renderLogging();
  } catch {
    loggingState = null;
    if (action !== 'status') {
      try {
        loggingState = await request('status');
      } catch {}
    }
    renderLogging();
    if (loggingState) $('logging-status').textContent = 'Change acknowledgement unavailable; current status refreshed. ' + $('logging-status').textContent;
  } finally {
    loggingBusy = false;
    for (const id of ['logging-enabled', 'log-limit']) $(id).disabled = !loggingState;
    $('logging-delete').disabled = !loggingState || loggingState.bytes === 0;
    $('logging-confirm').disabled = !loggingState;
    $('logging-retry').hidden = !!loggingState;
    $('logging-retry').disabled = false;
  }
}

async function saveLimit() {
  const limitMiB = Number($('log-limit').value);
  if (!Number.isInteger(limitMiB) || limitMiB < 1 || limitMiB > 100) {
    $('logging-status').textContent = 'Enter a whole number of MB from 1 to 100.';
    return;
  }
  await loggingRequest('configure', { enabled: $('logging-enabled').checked, limitMiB });
}
// The limit saves itself on change (Enter submits the form — same save).
$('logging-details').addEventListener('submit', async (event) => {
  event.preventDefault();
  await saveLimit();
});
$('log-limit').addEventListener('change', saveLimit);
// The switch saves only on/off, with the SAVED limit: an unsaved (or invalid)
// value in Details must neither block the switch nor ride along with it.
$('logging-enabled').addEventListener('change', async () => {
  if (!loggingState) return renderLogging();
  await loggingRequest('configure', { enabled: $('logging-enabled').checked, limitMiB: loggingState.limitMiB });
});
$('logging-retry').addEventListener('click', () => loggingRequest('status'));
// Delete asks first: Cancel and Delete side by side, the link waits meanwhile.
$('logging-delete').addEventListener('click', () => {
  $('logging-confirmation').hidden = false;
  $('logging-delete').hidden = true;
});
$('logging-cancel').addEventListener('click', () => {
  $('logging-confirmation').hidden = true;
  $('logging-delete').hidden = !(loggingState?.bytes > 0);
});
$('logging-confirm').addEventListener('click', async () => {
  await loggingRequest('clear');
  $('logging-confirmation').hidden = true;
});
