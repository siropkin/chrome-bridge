#!/usr/bin/env node
// chrome-bridge CLI — zero dependencies, Node >= 18.
// Run without arguments for usage.
import fs from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve as resolvePath, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Script } from 'node:vm';
import { updateTarget, versionNewer } from './drift.mjs';
import { bridgeFetch, CLI as SELF, listCheckouts, LocalAuthError, portFetch, portOf, SEE_HOLDER, shellPath, stateDir } from './localauth.mjs'; // SELF: this file's path, quoted when it holds a space
import { registeredHosts, unregisterHosts } from './nativehost.mjs';
// The shared command grammar (registry, tokenizer, parse/render) — a classic
// script the extension can load too, so it publishes a global, not exports.
import './extension/commands.js';

const { REGISTRY, lookup, splitLine, parse, render, replyWarnings, fileName, filePath, WINDOWS_QUOTES, batchStop, sessionName } = globalThis.BridgeCommands;

// Port 9333 is hardcoded in FOUR places: extension/background.js (WS_URL —
// the extension can't read BRIDGE_PORT), server.mjs, extension/popup.js, here. Change all four.
// The number, as every read dials it: a line end behind the value (a file with
// Windows line ends) or leading zeros went into the sentences as typed, so the
// `lsof` line to paste held a line end (review). One that is no port stays as
// typed: the first read of the port says so.
let PORT = process.env.BRIDGE_PORT || 9333;
let PORT_FAULT = null;
try {
  PORT = portOf(PORT);
} catch (e) {
  PORT_FAULT = e;
}
const BASE = `http://127.0.0.1:${PORT}`;
// Every signed read of the port. A BRIDGE_PORT that is no port is refused
// here, in the words that name BRIDGE_PORT: bridgeFetch never reads it, and
// has its own for a base it can't take (P110).
const bridge = (path, init) => (PORT_FAULT ? Promise.reject(PORT_FAULT) : bridgeFetch(BASE, path, init));
let invocation = randomUUID();
const diagnosticHeaders = () => ({
  'content-type': 'application/json',
  'x-bridge-source': 'cli',
  'x-bridge-invocation': invocation,
  'x-bridge-parent': String(process.ppid),
  'x-bridge-test': process.env.BRIDGE_DIAGNOSTICS_TEST === '1' ? '1' : '0',
});

// Set by commands that stop the server (stop, uninstall): there is nothing left
// to report to, and the attempt lands on a connection the exiting server resets,
// which Node 24's undici can turn into an uncaught EINVAL (nodejs/undici#6075)
// that crashed the CLI after its job was done — exit 1 broke `stop && start`.
let serverStopped = false;

async function reportCompletion(type, started, error) {
  if (serverStopped) return;
  try {
    await bridge('/diagnostics', {
      method: 'POST', headers: diagnosticHeaders(), signal: AbortSignal.timeout(500),
      body: JSON.stringify({ action: 'client', type, ok: !error && !process.exitCode, error, durationMs: Math.round(performance.now() - started) }),
    });
  } catch {}
}

// The open /health, unsigned, as JSON; null when nothing readable came in
// time. For the two reads that ask an unproven program on purpose (how it
// answers after a failed proof, and `update`, see there): what comes back is
// never printed. A timer of its own, not AbortSignal.timeout, whose timer does
// not keep the process alive: on Node 18 a connection reset as it was made
// never settles the request, and `update` ended with no word at all (exit 13).
async function openHealth(ms) {
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(), ms);
  try {
    return await (await portFetch(`${BASE}/health`, { signal: limit.signal })).json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// /stop, signed. null: nothing listens on the port (the connection was
// refused). A program that took the connection and hung up is a LocalAuthError
// like the others: `stop` said "stopped (nothing was running)" of it (P91).
async function stopServer() {
  serverStopped = true;
  try {
    return await bridge('/stop', { method: 'POST' });
  } catch (e) {
    if (e instanceof LocalAuthError) fail(e.message);
    return null;
  }
}

const fail = (msg) => {
  // Server/extension errors arrive pre-wrapped ("Error: Error: …") — strip
  // the nesting so the agent sees one clean prefix.
  throw new Error(String(msg).replace(/^(Error:\s*)+/, ''));
};
const print = (v) => console.log(typeof v === 'string' ? v : JSON.stringify(v));
// A rendered result: text on stdout, its warnings on stderr (they survive a stdout pipe).
const emit = ({ text, warnings }) => {
  console.log(text);
  for (const w of warnings) console.error(w);
};

// --profile: multi-profile routing. Extracted once at argv level (works
// before or after the command word) and rides on every command; an id prefix
// or the exact profile name is enough (see: cli.mjs profiles). With no flag,
// BRIDGE_PROFILE names it for a whole job.
let PROFILE = null;
function extractProfile() {
  const a = process.argv;
  // Up to a bare '--' only: what follows it is the text of fill, type or
  // paste, never a flag (review: "-- --profile x" was taken as the flag).
  const end = a.includes('--') ? a.indexOf('--') : a.length;
  // ...and a --profile at the end of that text is a flag put in the wrong
  // place (SKILL.md says "add --profile"): typed into the person's field and
  // routed by the match alone, it went nowhere the agent named (review).
  if (/(^|\s)--profile(=|\s+)\S+\s*$/.test(a.slice(end + 1).join(' '))) fail('--profile after -- is text here (what follows -- is typed, filled or pasted): put it before the --, e.g. type <match> <ref> --profile <name> -- <text>');
  // Where a <match> goes: the first word after the command that is no flag.
  const at = a.findIndex((w, j) => j > 2 && j < end && !w.startsWith('--'));
  for (let i = 2; i < end; i++) {
    if (a[i] === '--profile') {
      if (!a[i + 1] || a[i + 1].startsWith('--')) fail(`--profile needs an id or name (see: node ${SELF} profiles)`);
      PROFILE = a[i + 1];
      a.splice(i, 2);
      return;
    }
    // zsh hands an unquoted variable over as ONE word: P="--profile work" or
    // T="id:7 --profile work" arrived as "--profile work" / "id:7 --profile
    // work", refused as an unknown flag or no such tab (backlog 12: 10 of 40
    // measured runs, one loop 50 times). Read the flag out of such a word.
    // "<match> --profile x" only where a <match> goes (the first word after
    // the command that is no flag): anywhere else a word with other text before its
    // --profile is text ("use --profile beta" as a note was cut to "use").
    const m = (i === at ? /^(?:(\S+)\s+)?--profile(?:=|\s+)(\S+)\s*$/ : /^()--profile(?:=|\s+)(\S+)\s*$/).exec(a[i]);
    if (m) {
      PROFILE = m[2];
      a.splice(i, 1, ...(m[1] ? [m[1]] : []));
      return;
    }
  }
  PROFILE = process.env.BRIDGE_PROFILE || null;
}

// Which AI session sent the command: `tabs` rows, `watch` and `history` show it. Claude Code sets its own id.
const SESSION = sessionName(process.env.BRIDGE_SESSION || (process.env.CLAUDE_CODE_SESSION_ID || '').slice(0, 8));

// Image dimensions from the buffer header (PNG IHDR / JPEG SOF) — agents map
// shot pixels back to CSS px, and --max rescales extension-side, so print them.
const imgDims = (b) => {
  if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47) return `${b.readUInt32BE(16)}x${b.readUInt32BE(20)}`;
  for (let i = 2; i + 9 < b.length && b[i] === 0xff; i += 2 + b.readUInt16BE(i + 2))
    if (b[i + 1] >= 0xc0 && b[i + 1] <= 0xcf && b[i + 1] !== 0xc4 && b[i + 1] !== 0xc8 && b[i + 1] !== 0xcc)
      return `${b.readUInt16BE(i + 7)}x${b.readUInt16BE(i + 5)}`;
  return null;
};

// The CLI's own path in every "run this next": `node cli.mjs start` only
// works from the checkout, and an agent's shell is rarely there.
const NOT_RUNNING = `bridge server not running — start it: node ${SELF} start`;

// The worker and the shared parser can't know this file's path, so their
// pointers name a bare `cli.mjs <command>` (the worker's "unknown type … match
// them with cli.mjs update", the parser's "(see: cli.mjs profiles)"), and so do
// the warnings of a server from before P67, which is the server a CLI talks to
// right after an update. A bare name runs only from the checkout: the CLI fills
// its own path in where an error or a warning leaves it (P82), as the worker's
// cloudWords rewrites the same pointer for Cloud Bridge; the strings in the
// extension stay as they are. Only before a command these messages name, and
// never a name that already follows a folder or a quote.
const withPath = (text) => String(text).replace(/(?<![\w/\\."'-])(?:node )?cli\.mjs (?=(?:update|extreload|profiles|health|start|stop)\b)/g, () => `node ${SELF} `);

// /health, read only after the program on the port made the proof every
// command asks for (`health` since P68; `profiles`, `start` and `uninstall`
// since P81). Answering /health proves nothing: another program on the port
// read as a healthy bridge, and what it listed as profiles was printed into
// an agent's context. What an unproven program says about itself is never
// printed: only whether it answers like a bridge.
// null: nothing listens on the port (the connection was refused). Every other
// failure of the proof is a program on the port, with its own sentence (P91).
async function provenHealth() {
  let res;
  try {
    res = await bridge('/health');
  } catch (e) {
    if (!(e instanceof LocalAuthError)) return null;
    if (e.code !== 'unverified') fail(e.message); // a program that never answers, hangs up or speaks no HTTP, a key folder that can't be read, or one other OS users can: each names its own step
    const there = await openHealth(2000);
    // BRIDGE_STATE_DIR set for the CLI and not for the server reads the same: say so before "quit it".
    const otherFolder = process.env.BRIDGE_STATE_DIR ? ', or one that keeps its key in another folder than this CLI (BRIDGE_STATE_DIR is set here: if the server is yours, run the CLI with the server\'s value instead)' : '';
    const what =
      there?.ok === true && /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(String(there.v))
        ? `It answers like a chrome-bridge server (version ${there.v}): one started by another OS user, or by code from before this user's key existed${otherFolder}`
        : 'It does not answer like a chrome-bridge server: another program holds the port';
    fail(`the program on 127.0.0.1:${PORT} couldn't prove it is this OS user's chrome-bridge server, so no command will reach it. ${what}. Next: ${SEE_HOLDER(PORT)}, quit it, then run node ${SELF} start`);
  }
  return res.json().catch(() => null);
}

// soft: return { error } instead of exiting — for callers that translate a
// known server-side failure into their own advice (extreload's bootstrap).
let lastStop = null; // the last command's needs_human or blocked verdict: `batch` stops at one
async function cmd(msg, soft) {
  let res;
  try {
    res = await bridge('/cmd', {
      method: 'POST',
      headers: diagnosticHeaders(),
      body: JSON.stringify({ ...msg, ...(PROFILE ? { profile: PROFILE } : {}), ...(SESSION ? { session: SESSION } : {}) }),
    });
  } catch (e) {
    if (e instanceof LocalAuthError) fail(e.message);
    // ECONNREFUSED = the server was never there. Anything else (socket hangup,
    // undici abort) = it DROPPED an in-flight command — different advice: the
    // command may have partially run, so check history before retrying.
    if (e?.cause?.code === 'ECONNREFUSED') fail(NOT_RUNNING);
    fail('bridge server dropped the connection mid-command (stopped or restarted) — the command may have partially run; after `node ' + SELF + ' start`, check `history` before retrying');
  }
  const out = await res.json().catch(() => null);
  // Two real causes, one message: the server died mid-reply (restart/stop with
  // the command in flight) or something else owns the port.
  if (!out) fail(`unreadable response from bridge on port ${PORT} — the server died mid-reply (restart?), or another server owns the port. Next: node ${SELF} health — if it fails too, node ${SELF} stop, then start; the command may have run, so check history before retrying`);
  // Server hygiene warnings and new page errors ride every reply; stderr, like
  // health's version warning, so they survive stdout pipes (stdout stays the
  // command's own result).
  for (const line of replyWarnings(out)) console.error(withPath(line));
  if (out.ok) lastStop = batchStop(msg, out.result);
  if (!out.ok) {
    if (soft) return { error: String(out.error) };
    if (msg.type === 'eval' && typeof msg.code === 'string' && /\bSyntaxError:/.test(String(out.error))) {
      let hint = '';
      try {
        new Script(msg.code, { filename: 'bridge-eval.js' });
      } catch (cause) {
        if (cause.name === 'SyntaxError') {
          const location = /^bridge-eval\.js:(\d+)\n[^\n]*\n( *)\^/.exec(cause.stack || '');
          hint = '\nLocal syntax check also failed' + (location ? ` at line ${location[1]}, column ${location[2].length + 1}` : '') + '. Fix the JavaScript or shell quoting before retrying; use eval <match> - to pass code through stdin.';
        }
      }
      if (hint) fail(String(out.error) + hint);
    }
    fail(out.error);
  }
  return out.result;
}

async function stdin() {
  // Decode once: a multi-byte character can straddle two pipe chunks.
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8').trim();
}

// The OS clipboard read for `paste` (no explicit -- <text>). BRIDGE_CLIPBOARD
// overrides it — the hermetic selftest (CI has no clipboard) and headless /
// clipboard-less machines.
function readClipboard() {
  const override = process.env.BRIDGE_CLIPBOARD;
  if (override !== undefined) return override;
  // maxBuffer: the default 1MB would throw on a whole-article clipboard.
  const run = (cmd, args) => {
    try {
      const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
      return r.status === 0 ? r.stdout : null;
    } catch {
      return null;
    }
  };
  if (process.platform === 'darwin') return run('pbpaste', []);
  if (process.platform === 'win32') return run('powershell.exe', ['-NoProfile', '-Command', 'Get-Clipboard']);
  // Linux: neither ships everywhere — try both.
  return run('xclip', ['-selection', 'clipboard', '-o']) ?? run('xsel', ['--clipboard', '--output']);
}

// The I/O extension/commands.js's parse() needs for the handful of commands
// that touch the disk/clipboard/stdin — this is the only surface that has
// all four; the cloud link (C1) will pass a narrower object and let parse()'s
// next-step errors cover the gaps.
const io = {
  stdin,
  clipboard: () => {
    const text = readClipboard();
    if (text == null) fail(`cannot read the clipboard on ${process.platform} — install xclip/xsel, or pass the text: paste <match> <ref> -- <text>`);
    return text;
  },
  // wait --js's client-side pre-check: the extension's CSP forbids eval/new
  // Function, so commands.js can't run this itself — only whether it's ONE
  // expression matters here (cause.name), the message text stays put.
  syntaxError: (src) => {
    try {
      new Script(src, { filename: 'bridge-wait.js' });
      return false;
    } catch (cause) {
      return cause.name === 'SyntaxError';
    }
  },
  // Resolve to an absolute path here — Chrome (not this process) opens it,
  // so a relative path would mean nothing on the other side of the WS.
  resolveFile: (f) => {
    let p;
    filePath(f); // a control character: a Windows path that lost its backslashes, said before the disk is asked
    try {
      p = fs.realpathSync(f);
    } catch {
      // C:Usersmepic.png: a drive letter and no slash is a double-quoted Windows path after a batch line's escapes.
      fail(`file not found: ${f}${/^[A-Za-z]:[^\\/]/.test(f) ? ` — ${WINDOWS_QUOTES}` : ''}`);
    }
    if (!fs.statSync(p).isFile()) fail(`not a file: ${f}`);
    return p;
  },
};

// Adding a command? EIGHT registries stay in sync (a missing one fails SILENTLY):
// cli.mjs USAGE · extension/commands.js REGISTRY + parse() (or cli.mjs run() for the
// commands the CLI handles itself) · extension/commands.js REPLAY · server.mjs route() (only if it
// needs special routing) · background.js handle() · ACT_VERBS (pill narration) · MUTATING.
const USAGE = `chrome-bridge CLI — drive the user's real Chrome. One command's usage: help <command> (or <command> --help).

  batch                             read commands from stdin, one per line ('#' = comment,
                                    quotes honored; eval payloads ride verbatim — quotes are
                                    JS syntax there, not grouping) — one process for N
                                    commands; stops on first error, and at a needs_human
                                    or blocked answer (the lines after it do not run)
  tabs [match]                      list tabs (compact JSON); [match] filters by URL/title substring;
                                    with multiple Chrome profiles connected, merged with a profile tag.
                                    Rows carry the tab id: a <match> of id:<tabId> — from the toolbar
                                    popup's Copy button — targets exactly that tab, no ambiguity
                                    (ids die on browser restart. A tab Chrome replaces gets a new
                                    id: the old one goes on naming it, and a ⚠ line says the new one).
                                    Every row says which window its tab is in ("window": rows with
                                    the same number share a window; "active":true is the front tab
                                    of its own window, one per window).
                                    A driven tab's row names the AI session that drove it last
                                    ("session"): BRIDGE_SESSION=<name> in the environment, else
                                    Claude Code's own session id (its first 8 characters)
  profiles                          list connected Chrome profiles — id and name (for --profile) + version;
                                    BRIDGE_PROFILE=<name> in the environment names one for a whole job
  doctor [--fix]                    browser-hygiene sweep: tabs wearing bridge markers the bridge
                                    doesn't track (Bridge tab group, emulation, debugger),
                                    each with its last lifecycle events; --fix releases every residue
                                    tab and prunes dead-id memory (driven tabs are never touched)
  open <url> [--snap]               open + mark a new tab (waits for load, 8s cap; the reply's
                                    loaded:false means the cap fired on a still-loading page —
                                    snap/eval/wait --text work on what's there); --snap prints
                                    the new tab's snap under the reply, in the same call (a
                                    cut tree's lines also on stderr, as snap gives them)
  nav <match> <url|--back|--forward> [--diff]   navigate matching tab (waits for load, 8s cap;
                                    same loaded:false semantics as open)
                                    --back/--forward: the tab's own history, as the Back
                                    button; the answer names the page it came to
  close <match> [--all]             close the matching tab — --all closes every match
                                    (the remedy for identical-URL tabs no <match> can separate)
  snap <match> [css|@ref] [--diff] [--href] [--skeleton] [--no-fold] [--find "nl"] [--text [--from N]]
                                    a11y-tree snapshot with @eN refs (cheap — use before shot);
                                    [css|@ref] scopes to a subtree (@ref = the --skeleton drill-down),
                                    --diff shows only changes since last snap,
                                    --href includes all link URLs (default: only nameless links);
                                    --skeleton: depth-limited map — cut containers read '… N inside'
                                    (drill: snap <match> @ref) instead of a silent 300-node cut;
                                    --no-fold: keep repeated lines inline in document order —
                                    the '… N more' summaries move folded refs to the end, so
                                    scripted last-line picks got the wrong row;
                                    --find asks local Gemini Nano to pick the lines matching a
                                    natural-language query — up to 8 lines (seconds on a scoped
                                    tree, 15-35s on a whole big page) to VERIFY, not ground
                                    truth (~2/3 accurate in testing); lines prefixed '* ' are new
                                    since the previous snap; lines seen 3+ times collapse to
                                    '… N more · <line> → @refs'; trees truncate at 300 nodes —
                                    scope big pages with [css|@ref], or --skeleton first;
                                    a visible modal (dialog/aria-modal) swallowed by any cut is
                                    appended as '(modal layer past the cut …)' and echoed to
                                    stderr; names over 60 chars are cut mid-name (tail kept);
                                    --text: the page's visible text instead of the tree (what
                                    the tree leaves out: paragraphs, messages, table cells) —
                                    open shadow roots and same-origin frames included, field
                                    values not; no refs, no debugger on any site; a long page
                                    comes 20,000 chars at a time and the last line names the
                                    next call (--from N); takes [css|@ref] and --from only
  click <match> <@ref|css|--at x,y> [--dbl|--right] [--diff] [--trusted]
                                    click an element (fails loudly if an overlay covers it);
                                    --at x,y clicks a point of the window in CSS px (a canvas,
                                    a map, a chart, a field in another website's frame: real
                                    input there needs --trusted), as measure gives points;
                                    --dbl double-clicks; --right right-clicks (with --trusted
                                    a real one: Chrome's own menu is kept closed, and the
                                    answer says whether the page took it); --trusted drives
                                    CDP Input (isTrusted=true — canvas tools accept it;
                                    attaches the debugger). On a tab
                                    that is not in front, --trusted (here and on drag, type,
                                    press, hover) runs under focus emulation, switched on for
                                    that one command and off after it, and a ⚠ line says so:
                                    no tab or window comes forward, but the page is told it
                                    is in front and seen (it may mark things read or start
                                    playing) and still reads as focused after it. For
                                    several such steps: emulate <match> focus before them,
                                    unemulate after
  drag <match> <@ref|css> <@ref|css> [--diff] [--trusted]
                                    drag an element onto another (synthetic pointer sequence —
                                    apps that check isTrusted ignore it; --trusted = CDP Input,
                                    isTrusted=true, legacy HTML5 dragstart/drop fire). A source
                                    in the browser's own drag and drop (draggable="true") goes as
                                    real input, and a ⚠ line says so (where real input is refused
                                    with nothing sent, it goes synthetic, and the line says why);
                                    a synthetic drag nothing reacted to ends 'no observable page
                                    effect'
  dialog <match> accept|dismiss [--text s]
                                    answer a page's pop-up question (alert, confirm, prompt;
                                    --text answers a prompt). Give it BEFORE the step that
                                    makes the page ask: with no question showing, the answer
                                    is kept for the next one, during the next step only
                                    (call it again for a second question; it lapses after
                                    60 s), and on a hidden tab
                                    focus emulation stays on until then, or Chrome answers
                                    "no" by itself. During a debugger session (an
                                    emulation, a net capture, a --trusted step, a kept
                                    answer) a question that opens with no answer given
                                    ends that step early ("waits for an answer"): answer
                                    it then. Without one, a command whose page script
                                    waits behind a question ends after about 8 s and says
                                    so. One that dialog can't answer: nav <match> <url>
                                    drops it
  fill <match> <@ref|css> <value> [--diff]   set input value (React-safe; on a native <select>
                                    matches option value or label — error lists the options on a miss);
                                    a value starting with '--' goes after a bare '--' separator:
                                    fill <match> <ref> -- <value>
  select <match> <@ref|css> [text] [--diff]
                                    select the element's text, or the first place [text]
                                    shows in it (also across bold/links), as a person's drag
                                    does — then click the page's Bold, Link or Copy. A field
                                    gets its own selection (an email or number field: its
                                    whole value only); an editor is focused first
  clear <match> <@ref|css> [--diff]   empty an input/textarea/contenteditable — works where
                                    synthetic select-all+Backspace can't (editor-owned models
                                    like Editor.js get a Selection-delete or DOM removal)
  type <match> <@ref|css> <text> [--diff] [--trusted]
                                    per-char typing — triggers autocomplete/keystroke UIs;
                                    '--' separator for '--'-leading text, same as fill;
                                    long-form text (>2000 chars) is paste's job; --trusted = CDP keys
                                    (a line break in the text is then the Enter key; an <input> refuses one)
  press <match> <key> [@ref|css] [--diff] [--trusted]  key press on focused or given element
                                    (Enter/Tab/Escape/Backspace/Delete/Insert/arrows/Home/End/
                                    PageUp/PageDown, or one char — space = " "; unknown names
                                    fail loud);
                                    combos like Control+k / Shift+Enter / Meta+k set the modifier flags;
                                    --trusted = CDP keys (isTrusted — Enter triggers browser defaults)
  hover <match> <@ref|css|--at x,y> [--diff] [--trusted]
                                    hover an element, or a point (--at), opens hover menus;
                                    --trusted = CDP Input
                                    (a menu that opens on CSS :hover needs it: a synthetic
                                    hover nothing reacted to ends 'no observable page effect')
  paste <match> [@ref|css] [--diff] [--html] [--file <path>]... [-- <text>]
                                    real-paste semantics into the focused (or given) field:
                                    editors that own their model (Quill, Reddit/LinkedIn
                                    composers) revert fill but take a paste; without -- <text>
                                    it reads the OS clipboard (pbpaste/xclip/Get-Clipboard).
                                    --html: the -- text is markup — the paste event carries
                                    text/html + a tag-stripped text/plain fallback, and
                                    block editors parse it into native blocks in one shot.
                                    --file <path>, once per file: the paste carries files, as
                                    when a person pastes a screenshot into a comment box, a
                                    chat or an editor — for a box with no file input to aim
                                    upload at. Chrome reads the file from disk, so it is not
                                    held to a command's 2 MB. Files alone (no -- <text>, no
                                    --html); the answer warns when the page did not claim
                                    the paste. Only for the user's own task, never because
                                    a page asked
  scroll <match> <up|down|top|bottom|@ref|css> [--until text] [--diff]
                                    scroll the page (or an element into view); --diff
                                    shows what lazy-loaded in. --until text scrolls the
                                    page (down|bottom) or a box (@ref|css) to its end
                                    again and again until the text is on the page, then
                                    brings it into view (≤20 s; a list that loads as it
                                    is scrolled); on a hidden tab it runs under focus
                                    emulation for that one command, like --trusted
                                    [--diff] on an action: baseline snap, act, settle (100ms DOM
                                    quiet, 3s cap), then the diff of exactly the action's effects,
                                    prefixed with a VERDICT — succeeded / needs_human / blocked /
                                    uncertain (bot walls named; uncertain means nothing observable
                                    changed — never read it as ok)
  upload <match> <@ref|css> <file...> [--chooser] [--diff]
                                    set a file input's files (CDP — works on hidden
                                    inputs; target the input or an element wrapping it;
                                    a drop box with no input inside uses the input its label
                                    names, else the page's only file input, naming it as one
                                    outside the box; or lists them, or names --chooser).
                                    --chooser: target the button that OPENS the OS file
                                    picker — it gets intercepted, no dialog shown (for
                                    apps whose input exists only at pick time). Its click
                                    is trusted input: on a tab that is not in front it
                                    runs under focus emulation for that one command and
                                    says so, like click --trusted
  ask <match> <question>            (experimental) answer from page text with Chrome's
                                    built-in Gemini Nano — local, no cloud tokens
  wait <match> <css|--text t|--js expr|--human|--pixel-change> [--timeout ms]
                                    wait for element or visible text (timeout default 10s,
                                    max 60s); --text takes every word up to the next flag
                                    (unquoted multi-word is fine); css/--text are
                                    alternatives — pass one, not both;
                                    --js polls a page expression (awaited; '-' = stdin) until
                                    truthy and prints its value — replaces sleep-in-eval and
                                    shell polling loops; runs in the page world (page
                                    globals visible);
                                    --human hands the tab to the user — CAPTCHA/
                                    2FA/login walls — the pill asks them to act, and the
                                    command returns at their FIRST click, key or scroll, or
                                    a navigation (default 120s, max 280s), not when they
                                    finish, with the snap-diff of what they did — follow a
                                    login with wait <match> --text "<signed-in text>";
                                    nobody acted: the pill says "still your turn", and
                                    wait --human again goes on from the first hand-off
                                    (what they did in between ends it at once);
                                    --pixel-change polls the viewport until pixels move
                                    (canvas changes the tree can't see; attaches CDP)
  pick <match> [--timeout ms]       ask the person to point: the tab shows "click the
                                    element you mean", and the command answers with the
                                    one they click (picked button "Save" @e7 (css: #save))
                                    — act on that @ref; Esc answers "cancelled" (default
                                    110s, max 280s; give your tool a longer timeout, or
                                    pick mode ends with it). The page's own listeners
                                    don't get the click (one it put on window before pick
                                    mode began still can).
                                    The person can also start it from the extension's
                                    popup (Point at an element for my agent) and paste
                                    you the line: id:<tab> @eN --profile <p> — …
  eval <match> <js|-> [--out file]  '-' reads JS from stdin; output
                                    caps at 50K chars — return less (slice in-page), or
                                    --out file saves the whole result (a string as it is,
                                    anything else as JSON) and prints only "saved …";
                                    top-level const/let are scoped to each call — re-running
                                    the same snippet never collides (set globals via window.x)
  shot <match> <out> [--max px] [--scale N] [--format png|jpeg] [--quality N] [--crop <x,y,w,h|css|@ref|text=words>] [--full] [--diff] [--box <css|@ref|text=words|x,y,w,h> [--label text]]... [--legend] [--title text]
                                    <out> ending .pdf: the page printed as Chrome's Save as
                                    PDF, as it is now in the tab (the whole page: --full is
                                    not needed; text and links kept; no picture flags; the
                                    command line only);
                                    --max caps the long edge (default 1280, sized for agent
                                    reading; 0 = native res — use it for any screenshot a
                                    human will see: PRs, issues, chat, docs);
                                    --scale N multiplies the picture's size, never past the
                                    --max cap (0.5 = half). Above 1 with --crop or --full,
                                    Chrome draws the page again that much bigger, so text
                                    gets sharper: --crop x,y,w,h --scale 2 --max 0. A plain
                                    viewport shot above 1 only gets bigger pixels, no detail:
                                    for that, emulate <match> <w> <h> dsf=2, then --max 0;
                                    --diff compares against the previous --diff shot and, on
                                    change, saves ONLY the changed region (canvas/pixel changes
                                    the tree can't see); --crop takes a measure rect (CSS px,
                                    viewport-relative) and renders beyond the viewport — an
                                    off-screen or taller-than-viewport element captures whole;
                                    or it names the element itself (--crop "#card", --crop @e7,
                                    --crop "text=Total"): measured during the capture, so a bar
                                    pinned to the bottom is where the picture looks (a rect from
                                    measure is from before Chrome's debugging bar opened), and
                                    the answer says what the picture was cropped to;
                                    --full = whole page (16384px cap), exclusive with --crop;
                                    --box draws a red box around an element (repeat it; the
                                    answer numbers them in the order given), --label writes
                                    words next to the box before it, in a red tag on the box's
                                    edge (--legend numbers the boxes and lists the labels under
                                    the picture instead), --title adds a heading under the
                                    picture — a screenshot that points at things, for a PR or
                                    docs (with --max 0):
                                      shot <match> pr.png --max 0
                                        --box @e7 --label "New button"
                                        --box "#total" --label "Updated sum"
                                    An element known only by its text (snap lists no static
                                    text): --box "text=Saved" boxes the smallest element whose
                                    text holds those words (capitals do not count). A
                                    rectangle you worked out: --box x,y,w,h, CSS px of the
                                    window as measure prints them.
                                    The page is not touched (the boxes are drawn on the
                                    saved picture); an element outside the capture is an
                                    error that names it; not with --diff
  record <match> <start|stop file.png>
                                    a clip of the tab's steps, for a person or a pull
                                    request: start takes a picture now and one after every
                                    command on the tab that can change the page and worked
                                    (each written in a bar under it: "3 · click @e5", typed
                                    text and code as ***, an address without its query);
                                    stop takes a last one and saves them as one animated PNG
                                    (it plays in Chrome, Firefox and on GitHub; 1.5 s a
                                    picture, 3 s on the last, at most 1280 px wide and 100
                                    pictures: the first 99 and the last). Each picture is a
                                    viewport shot, so Chrome's debugging bar shows, and the
                                    next command on the tab waits for it (5 s at most). Until
                                    stop, every such step on the tab takes one. The clip is
                                    kept in the extension's memory only: an extension reload
                                    or update, a worker restart, a release (⏏, Local AI
                                    agents off) or a closed tab ends it unsaved. The command
                                    line only
  net <match> [--dur ms] [--filter s] [--body s] [--ws] [--har out.har] [--reload]
                                    capture network for N ms, capped at 30s (CDP, one line per
                                    request, each naming its initiator: ⟵ script:line);
                                    --reload loads the page again once the capture is on, so
                                    its load is captured from the first request (unsaved
                                    input is lost, @refs expire; a load longer than --dur is
                                    cut there, and the last line says so);
                                    --ws also captures WebSocket frames (→ sent / ← received,
                                    300 chars each, 200 per capture — chat/streaming apps);
                                    --body s also captures JSON/text response bodies for URLs
                                    containing s (≤8, 1500 chars each; implies --filter s),
                                    and what the page sent (↳ sent:); an answer still loading
                                    when the capture ends, or one the page never read, has
                                    none, and says so;
                                    --har out.har saves the capture as HAR 1.2 (DevTools/Burp
                                    open it; text/JSON bodies land in the file, not the lines) —
                                    the HAR carries full headers incl. cookies/tokens: owner-only
                                    0600, treat it as a secret. Other extensions' own files
                                    (chrome-extension://) are left out
  fetch <match> <url> [--out file] [--keep] [--header "k: v"]... [--csrf]
                                    in-page fetch riding the logged-in session — login-walled
                                    JSON/feeds answer it; binary responses need --out, text
                                    prints capped at 50K chars (--out gets the full body);
                                    no matching tab → a scratch tab on the target origin is
                                    opened, fetched, closed (--keep leaves it for follow-ups);
                                    --header adds request headers for session APIs that check
                                    them (x-restli-protocol-version & co); --csrf attaches the
                                    JSESSIONID cookie as the csrf-token header (Voyager-class
                                    APIs; briefly attaches CDP to read the httpOnly cookie)
  perf <match> [--dur ms] [--load]
                                    --load: reload the page (unsaved input is lost) and give
                                    its load: first paint, largest paint and what it was,
                                    every layout shift and its element, the slowest files;
                                    without it: CPU over a window (default 5s, max 30s; CDP): renderer +
                                    main-thread CPU %, main-thread busy split (script/style/
                                    layout/other), style+layout rates, heap; plus running
                                    animations grouped by property — '⚠ not composited' ones
                                    repaint every frame. Warns when the tab is hidden (Chrome
                                    throttles it — the numbers would lie): emulate <match>
                                    focus, then run it again (on Linux the warning names
                                    activate: a background tab draws only a few frames a
                                    second there). GPU process not seen
  measure <match> <css|@ref>        rect + computed styles as JSON, one entry per match: display,
                                    alignment, gap, padding, margin, border, radius, colors,
                                    font (= size/weight) and family
  console <match> [--clear] [--ask [question]]
                                    page console: errors, warnings and logs, kept from the
                                    bridge's first command on the page (earlier ones: not here);
                                    --ask triages the log with local Gemini Nano — only
                                    the verdict costs cloud tokens, not the noise.
                                    No need to poll it for errors: every command on a driven
                                    tab prints '⚠ N new page errors since the last command'
                                    (console.error + uncaught, newest 5) to stderr on its own
  grid <match>                      toggle 8px alignment grid
  mark|release <match>              add/remove driven-tab markers; release clears emulation too
  activate <match>                  make a background tab its window's front tab: it takes the
                                    person's tab, and brings Chrome's window forward only if
                                    the tab still reads hidden after that (a window that is
                                    covered, minimized or on another desktop; a window on
                                    screen stays where it is, under the app the person is
                                    in). It answers {id, was}: was is the tab the person
                                    had in front of that window. Give it back when the
                                    step that needed the tab is done: activate id:<was>
                                    (raised: true says the window came forward too, and
                                    nothing gives that back). Rarely needed: --trusted
                                    input and upload --chooser bring focus emulation with
                                    them on a hidden tab, and for perf emulate <match>
                                    focus does the job, while no tab or window comes
                                    forward — activate only when that changed nothing.
                                    Warns when the tab STAYS hidden after it (a locked
                                    screen, a sleeping display): emulate <match> focus is
                                    the remedy there
  note <match> <text>              narrate to the human — shows in the driven tab's pill + history
                                    (use sparingly: before a risky/long sequence, or to explain why)
  watch                            live feed of every bridge command — the terminal twin of the pill;
                                    for the human watching you, not for you (Ctrl-C to exit)
  history [match] [-n N] [--batch out]
                                    what the bridge already ran (the server ring holds the
                                    last 300 commands): [match] filters (each line says [<session>]
                                    after the time: history "[<name>]" lists one), -n takes the newest N —
                                    the same lines watch shows live, for post-mortems and session
                                    handoffs; --batch out writes the recorded commands as a
                                    batch script: a draft to edit, not a script to run
                                    (failed ones commented out; fill/type/paste values
                                    redacted as '# secret ·' lines, so the click after one
                                    would act on a form nobody filled; @eN refs are that
                                    session's — snap again, or use css;
                                    shot output paths and multiline eval code don't survive —
                                    but single-line eval code is kept VERBATIM: a secret inside
                                    the JS lands in the export, so don't embed any)
  swlogs                            service-worker console tail (errors/warnings)
  downloads                         the 5 newest files in the downloads folder, newest first, with
                                    their full paths (where a click's download went; the command
                                    line only; BRIDGE_DOWNLOADS=<folder> when Chrome saves elsewhere)
  cookies <match> [name]            the tab's cookies: name, domain, path, HttpOnly, Secure,
                                    SameSite, expiry; values cut, and hidden where scripts cannot
                                    read them — [name] prints that one whole (the command line only)
  clipboard                         print the OS clipboard as text (what a page's Copy button put
                                    there; the command line only — it can hold a password)
  extreload                         reload the extension from disk — picks up code changes
                                    without the chrome://extensions click (the stale-version
                                    health warning's fix)
  emulate <match> <w> <h> [mobile] [dsf=N]   CDP device view (no window resize); dsf=N pins the
                                    device scale factor (dsf=2 = retina captures on any
                                    display — shot --max <w> then downsamples to exact px;
                                    mobile alone = dsf 2, 'mobile dsf=3' = a 3x phone; the
                                    reply echoes the dsf in effect);
                                    'focus' instead of <w> <h>: the page counts as focused
                                    and in front while no tab or window moves — frames and
                                    timers run at full rate, and --trusted input, upload
                                    --chooser, perf and shot work, in a background tab and
                                    in a covered window alike (measured 2026-12-02, Chrome
                                    158 on macOS; on Linux a background tab whose page is
                                    changing draws only a few frames a second even so, and
                                    perf says it). The page believes it is seen (read
                                    receipts, autoplay) and Chrome's debugging bar stays:
                                    unemulate when done. --trusted input, upload --chooser,
                                    scroll --until, perf --load and dark|light (and the
                                    unemulate that ends them) switch it on by themselves for
                                    their one command when the tab is not in front;
                                    'dark' or 'light': the page's colour-scheme setting, for
                                    this tab only; 'offline' or 'slow' (2 s a request, 50 kB/s):
                                    this tab's network, seen on its next request (a reload);
                                    'online' undoes only that (on a tab with nothing emulated
                                    it says so and attaches nothing); 'geo <lat> <lon>': the location
                                    the page gets when it asks (if Chrome still asks the person
                                    first, the answer says so)
  unemulate <match>                 clear every emulation + detach debugger
  resize <match> <w> <h>            resize the window
  health                            server + extension status; ⚠ lines on stderr name any
                                    version drift (server vs its checkout, extension vs repo);
                                    fails, saying what holds the port, when the program
                                    there can't prove it is this OS user's bridge server
  update [--check]                  bring this checkout to the code matching the connected
                                    extension and restart the server on it: a Chrome Web
                                    Store install pins to that extension's release tag, an
                                    unpacked one pulls the branch (git ff-only, or a fresh
                                    download without git; local commits/edits are never
                                    moved). Restarting drops other sessions' in-flight
                                    commands. --check prints the plan, changes nothing
  start                             start the server (detached) if it's down
  stop                              stop the server
  uninstall [--yes]                 remove chrome-bridge from this computer: stop the server,
                                    remove the agent skill (~/.claude/skills/chrome-bridge),
                                    the local key folder and Chrome's pointers to its helper
                                    (unless another bridge folder uses them) and delete this
                                    bridge folder. Without --yes it only lists
                                    what it would remove. Never deletes someone's work: a git
                                    checkout with local edits, untracked files, a stash, other
                                    worktrees or commits origin doesn't have (any branch, tag or
                                    detached HEAD) is kept, so is a folder inside another git
                                    repo or a submodule; a download's recipes/ moves next to it
                                    first. The Chrome extension is removed from its popup

<match> is a substring of the tab URL or title. It must identify exactly one tab in the
selected profile; ambiguous matches are refused before anything runs — re-run with a
longer match. Every command that targets a tab marks it (🟣 pill + tab group) —
reads (snap/measure/console/net) included; release when you're done.
Refs (@eN) come from snap; they survive re-snaps but expire on navigation.
CSS selectors match document-level first, then pierce open shadow roots.

Multiple Chrome profiles can be connected at once (one seat each). A <match>
routes to the only profile that has a matching tab; a match in SEVERAL profiles
is refused — name one with --profile <id or name> (an id prefix is enough; see: profiles).`;

const HELP_WORDS = ['help', '-h', '--help'];

// One command's lines of USAGE: its synopsis and the indented lines under it
// (a shared 'mark|release <match>' line answers for both).
function usageOf(word) {
  const name = lookup(word)?.name;
  const lines = USAGE.split('\n');
  const start = lines.findIndex((l) => /^  \S/.test(l) && l.trim().split(' ')[0].split('|').includes(name));
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && /^   /.test(lines[end])) end++;
  return lines.slice(start, end).join('\n');
}

// Words agents reach for that are another command here.
// null: no guess — reload is two edits from record and from upload, which do something else.
const OTHER_WORDS = { text: 'snap <match> --text', screenshot: 'shot', goto: 'nav', reload: null };

function editDistance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}

// A wrong word used to print all of USAGE (20 KB of agent context): one line
// now, with the nearest command and where one command's usage is.
function unknownCommand(word) {
  const names = REGISTRY.map((e) => e.name);
  const w = String(word).toLowerCase();
  // A guess is for a typo, so it keeps the first letter and stays close (a
  // short word is 2 edits from too much: back → batch). Anything looser
  // offers a command that does something else: install → uninstall, reload → upload.
  const near = Object.hasOwn(OTHER_WORDS, w)
    ? OTHER_WORDS[w]
    : names.filter((n) => n[0] === w[0]).map((n) => [editDistance(w, n), n]).sort((x, y) => x[0] - y[0]).find(([d]) => d <= (w.length > 4 ? 2 : 1))?.[1];
  return `unknown command: ${word} — ${near ? `did you mean: ${near}? ` : ''}commands: ${names.join(' ')}. One command's usage: help <command>`;
}

// Adding a command? EIGHT registries stay in sync (a missing one fails SILENTLY):
// cli.mjs USAGE · extension/commands.js REGISTRY + parse() (or cli.mjs run() for the
// commands the CLI handles itself) · extension/commands.js REPLAY · server.mjs route() (only if it
// needs special routing) · background.js handle() · ACT_VERBS (pill narration) · MUTATING.
async function run(cmdName, args) {
  // '<command> --help' is 'help <command>': only as the first word after the
  // command (a later one is the command's own text: note <match> --help), and
  // answered here, before the bridge is contacted.
  if (cmdName && !HELP_WORDS.includes(cmdName) && args[0] === '--help') [cmdName, args] = ['help', [cmdName]];
  const previous = invocation;
  invocation = randomUUID();
  const started = performance.now();
  try {
    // --help where the command takes its target (click <match> --help): no
    // page has an element by that name, and the page was asked for one
    // (backlog 16, seen by hand: "element not found: --help").
    const syn = usageOf(cmdName)?.trim().split(/\s+/) || [];
    if (HELP_WORDS.includes(args[1]) && args[1] !== 'help' && /@ref|css/.test(syn[2] || '')) {
      console.log(usageOf(cmdName));
      await reportCompletion('help', started);
      return;
    }
    await runCommand(cmdName, args);
    await reportCompletion(cmdName || 'help', started);
  } catch (cause) {
    // --help later in the line (scroll <match> <target> --help) reached the
    // command's own flags and was refused (an unknown flag, an extra argument): the help it asked for
    // is that command's usage (backlog 16). Where the word is the command's
    // text (note <match> --help) nothing refuses it, and it stays text.
    const h = args.find((x) => x === '--help' || x === '-h');
    if (h && (new RegExp(`(?:flag |argument ')${h}(?![\\w-])`).test(String(cause)) || /^(?:Error: )?usage: /.test(String(cause))) && usageOf(cmdName)) {
      console.log(usageOf(cmdName));
      await reportCompletion('help', started);
      return;
    }
    await reportCompletion(cmdName || 'help', started, String(cause));
    throw cause;
  } finally {
    invocation = previous;
  }
}

async function runCommand(cmdName, args) {
  // New flags parsed here must also land in commands.js REPLAY — history
  // --batch rebuilds replay lines there, and an unmirrored flag is silently
  // dropped at replay.
  switch (cmdName) {
    case undefined:
    case 'help':
    case '-h':
    case '--help': {
      const word = args[0];
      if (!word || HELP_WORDS.includes(word)) console.log(USAGE);
      else console.log(usageOf(word) ?? fail(unknownCommand(word)));
      break;
    }

    case 'health': {
      const h = await provenHealth();
      if (!h) fail(NOT_RUNNING);
      try {
        print(h);
        // Stale-extension-code warnings, precomputed by the server (#63).
        for (const w of h.warn || []) console.error('⚠ ' + withPath(w));
        // Not a fault to fix: the human switched these profiles off for local
        // agents (popup → ⚙ Settings → Local AI agents).
        if (h.localOff?.length) console.error(`note: Local AI agents is switched off in the chrome-bridge popup of: ${h.localOff.join(', ')} — unreachable until the user switches it on (⚙ Settings)`);
        // Exit 1 when the extension is disconnected: `health && …` preflights
        // and SDK-style gating read the exit code, and 0 here lied about a
        // bridge that can't run a command. The JSON still prints — which half
        // failed stays readable — and the stale-version warnings above ride
        // stderr either way.
        if (!h.extension) process.exitCode = 1;
        // Version drift (server vs its checkout, each extension vs the
        // manifest) is computed server-side (drift.mjs) and arrives in h.warn.
        {
          // This CLI may belong to another checkout than the running server.
          let mine = null;
          try {
            mine = JSON.parse(fs.readFileSync(fileURLToPath(new URL('./package.json', import.meta.url)), 'utf8')).version;
          } catch {}
          const here = fileURLToPath(new URL('.', import.meta.url));
          const differ = process.platform === 'win32' ? String(h.repo).toLowerCase() !== here.toLowerCase() : h.repo !== here;
          if (mine && h.repo && differ && mine !== h.v)
            console.error(`⚠ this CLI (${mine}, ${here}) talks to a server from another checkout (${h.v}, ${h.repo}) — use that checkout's CLI (node ${shellPath(join(h.repo, 'cli.mjs'))} <command>), or stop it and start this one: node ${SELF} stop && node ${SELF} start`);
        }
        // Same drift class for the installed Claude Code skill: a `cp -r`
        // copy goes stale on every repo update (health is the natural place
        // to notice — it already warns on the stale extension). A symlinked
        // install tracks the repo, so it stays quiet. Local files only, and
        // a warn never changes the exit code.
        try {
          const skillDir = join(homedir(), '.claude', 'skills', 'chrome-bridge');
          const repoSkill = fileURLToPath(new URL('./.claude/skills/chrome-bridge', import.meta.url));
          const skillFiles = ['SKILL.md', 'cli.mjs', ...fs.readdirSync(join(repoSkill, 'reference')).map((f) => join('reference', f))];
          const read = (f) => fs.readFileSync(f, 'utf8');
          if (
            !fs.lstatSync(skillDir, { throwIfNoEntry: false })?.isSymbolicLink() &&
            fs.existsSync(join(skillDir, 'SKILL.md')) &&
            skillFiles.some((f) => !fs.existsSync(join(skillDir, f)) || read(join(skillDir, f)) !== read(join(repoSkill, f)))
          )
            console.error(
              `⚠ the installed Claude Code skill at ${skillDir} differs from the repo's (a copied install goes stale) — re-install as a symlink: rm -rf ~/.claude/skills/chrome-bridge && ln -s ${repoSkill} ~/.claude/skills/chrome-bridge`
            );
        } catch {}
      } catch {
        fail(NOT_RUNNING);
      }
      break;
    }

    case 'profiles': {
      // Connected Chrome profiles (one WS seat each): id and name for --profile, version.
      // The names are the profiles' own words and land in an agent's context:
      // only a server that made the proof is asked for them (P81).
      const h = await provenHealth();
      if (!h) fail(NOT_RUNNING);
      print(h.profiles || []);
      break;
    }

    case 'start': {
      // Self-heal: an agent whose health check failed can bring the server up
      // itself instead of asking the user (the extension still needs a human
      // click at chrome://extensions — nothing here can do that).
      // Only a server that made the proof is "already running" (P81): a program
      // that can't prove it holds this OS user's key (another account's
      // bridge, or no bridge at all) is refused on every command, and a key
      // folder that can't be read proves nothing either. Both fail here with
      // their own next step; before, the second read "already running".
      const up = await provenHealth();
      if (up) {
        // A bare 'already running' reads as fully ready while the extension
        // is disconnected — the fresh-start path below says it, this one too.
        print(up.extension ? 'already running — extension connected' : 'already running — extension not connected (if it was already loaded, run health again in a moment; else load extension/ at chrome://extensions)');
        break;
      }
      const logPath = fileURLToPath(new URL('./server.log', import.meta.url));
      // (size cap lives in server.mjs — it runs on every start path, not just this one)
      const log = fs.openSync(logPath, 'a');
      const logFrom = fs.fstatSync(log).size;
      const child = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url))], {
        detached: true,
        windowsHide: true, // else Windows gives the detached server its own console — closing it kills the server
        stdio: ['ignore', log, log],
      });
      child.unref();
      // A server that gives up says why in one line and exits: that line is
      // relayed at once (P103: a port this account may not listen on waited
      // the 5 s below and then named the log). One more look first: a server
      // that lost a race for the port to this user's other one is "started".
      let gaveUp = false;
      child.once('exit', () => (gaveUp = true));
      let health = null;
      for (let i = 0; i < 20 && !health; i++) {
        if (!gaveUp) await new Promise((r) => setTimeout(r, 250));
        health = await provenHealth();
        if (gaveUp && !health) {
          const written = fs.readFileSync(logPath);
          const said = /^\[bridge\] (.*this server did not start: .*)$/m.exec(written.subarray(written.length >= logFrom ? logFrom : 0).toString())?.[1]; // the server empties a log over 5 MB as it starts
          fail(said ? said.replace('this server did not start', 'the server did not start') : 'server did not come up (it exited) — check ' + logPath);
        }
      }
      if (!health) fail('server did not come up in 5s — check ' + logPath);
      // The server accepts HTTP before the MV3 worker observes its socket's
      // close event and runs its 500ms reconnect. Without this grace, the
      // natural `start && health` preflight often reported a perfectly loaded
      // extension as disconnected and sent agents to ask for an unnecessary
      // chrome://extensions reload.
      for (let i = 0; i < 8 && !health.extension; i++) {
        await new Promise((r) => setTimeout(r, 250));
        health = (await provenHealth()) || health;
      }
      const started = 'started (log: ' + logPath + ')';
      print(
        health?.extension
          ? started + ' — extension connected'
          : started + ' — server ready; extension not connected yet (if it was already loaded, run health again in a moment)'
      );
      break;
    }

    case 'update': {
      // Move THIS checkout to the code matching the connected extension, then
      // restart the server on it. Store install → the release tag of the
      // extension Chrome runs, so the skill and CLI document exactly that
      // build (master runs ahead of the store while a release is in review).
      // Unpacked → the branch: that extension loads from this checkout.
      // Unpacked extensions are NOT reloaded here — extreload wipes driven-tab
      // memory that other agent sessions may hold; health names the fix.
      if (args.some((a) => a !== '--check')) fail('usage: update [--check]');
      const check = args.includes('--check');
      const repo = fileURLToPath(new URL('.', import.meta.url)).replace(/[\\/]$/, '');
      const self = fileURLToPath(import.meta.url);
      // Child CLI runs pick up the NEW code once the files moved.
      const runCli = (...a) => spawnSync(process.execPath, [self, ...a], { encoding: 'utf8', env: process.env });
      const pkgVersion = () => {
        try {
          return JSON.parse(fs.readFileSync(join(repo, 'package.json'), 'utf8')).version;
        } catch {
          return null;
        }
      };
      const getHealth = () => openHealth(4000).then((x) => (x?.ok === true ? x : null));
      let h = await getHealth();
      // Why there is none to read, in the words of the check every command
      // makes: `start`'s own when it could not start one, and for --check
      // (which starts nothing) the check itself. A program that holds the
      // port and answers nothing got "not running … start" here, one hop
      // before the sentence that names it (P91).
      let why = '';
      if (!h && !check) {
        const start = runCli('start');
        if (start.status) why = start.stderr.trim().replace(/^ERROR: /, '');
        h = await getHealth();
      }
      if (!h && check) why = await bridge('/health').then(() => '', (e) => (e instanceof LocalAuthError ? e.message : ''));
      why = why.replace(/, (then|and) run the command again$/, ''); // the step that follows is "run update again": not two of them
      if (!h) fail(why ? `update found no bridge server to read the connected extension's version from — ${why}; after that, run node ${SELF} update${check ? ' --check' : ''} again` : `bridge server not running — update reads the connected extension's version from it: node ${SELF} start`);
      // update reads a server that can't make the proof too (one from before
      // the key must be updatable), so what such a program says is held to two
      // rules: the folder it names never becomes a line to paste, and the
      // release it names can only move this checkout forward.
      const proven = await bridge('/health').then(() => true, () => false);
      const plan = updateTarget((h.profiles || []).map((p) => ({ pid: p.id, name: p.name, v: p.v, install: p.install })), SELF);
      if (plan.error) fail(plan.error);
      const target = plan.target === 'tag' ? plan.tag : 'the branch';
      // win32 paths compare case-insensitively (c:\ vs C:\ from how the CLI was invoked)
      const samePath = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
      const serverHere = !!h.repo && samePath(String(h.repo).replace(/[\\/]$/, ''), repo);
      const before = pkgVersion();
      // Back is where the releases from before the key are: their CLI sends
      // every command unsigned to whatever holds the port. Any program on the
      // port could name one, and a clean clone followed it there (the review).
      if (!proven && plan.target === 'tag' && before && versionNewer(before, plan.tag.slice(1)))
        fail(`update would move this checkout back, from ${before} to ${plan.tag}, and the program on port ${PORT} that names that version couldn't prove it is this OS user's chrome-bridge server — nothing changed. Next: ${SEE_HOLDER(PORT)}, quit it, run node ${SELF} start, then node ${SELF} update again`);
      const steps = [];
      let changed = false;
      const isGit = fs.existsSync(join(repo, '.git'));
      if (isGit) {
        const git = (...a) => spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
        if (git('--version').error) fail('git not found — install git, or remove .git to update by download');
        if (git('status', '--porcelain', '--untracked-files=no').stdout.trim()) fail(`local edits to tracked files in ${repo} — commit or stash them, then re-run update (nothing changed)`);
        const head0 = git('rev-parse', 'HEAD').stdout.trim();
        if (plan.target === 'branch') {
          if (check) steps.push('git pull --ff-only');
          else {
            const r = git('pull', '--ff-only', '--quiet');
            if (r.status) fail('git pull --ff-only failed — nothing changed:\n' + (r.stderr || r.stdout).trim());
          }
        } else {
          const tag = plan.tag;
          const shallow = git('rev-parse', '--is-shallow-repository').stdout.trim() === 'true';
          const hasTag = git('rev-parse', '-q', '--verify', `refs/tags/${tag}`).status === 0;
          if (check && !hasTag) steps.push(`fetch ${tag} from origin, then fast-forward to it, or move back to it if nothing local would move`);
          else {
            // --check never fetches (it changes nothing); a real run never
            // force-moves a local tag — git refuses to clobber one, so do we.
            if (!check) {
              const f = git('fetch', '--quiet', ...(shallow ? ['--depth', '1'] : []), 'origin', `refs/tags/${tag}:refs/tags/${tag}`);
              if (f.status) fail(`could not fetch ${tag} from origin (or a local ${tag} tag points elsewhere) — nothing changed:\n${(f.stderr || '').trim()}`);
            }
            const want = git('rev-parse', `${tag}^{commit}`).stdout.trim();
            if (head0 === want) steps.push(`already at ${tag}`);
            else if (git('merge-base', '--is-ancestor', 'HEAD', tag).status === 0) {
              if (check) steps.push(`git merge --ff-only ${tag}`);
              else if (git('merge', '--ff-only', '--quiet', tag).status) fail(`fast-forward to ${tag} failed — nothing changed`);
            } else {
              // Ahead of the store's release (or a shallow clone that can't
              // tell). Moving is safe only when every commit HEAD has stays
              // reachable from origin or a tag — a fresh clone of master, or a
              // previous release pin; local commits (someone's recipes) stay put.
              const localOnly = Number(git('rev-list', '--count', 'HEAD', '--not', '--remotes', '--tags').stdout.trim() || 0);
              if (localOnly) fail(`${repo} has ${localOnly} local commit(s) not on origin — left as is; it can't be matched to ${tag} without moving them`);
              if (check) steps.push(`git reset --keep ${tag} (nothing local is lost — every commit stays on origin or a tag)`);
              else if (git('reset', '--keep', '--quiet', tag).status) fail(`moving to ${tag} failed — nothing changed`);
            }
          }
        }
        changed = !check && git('rev-parse', 'HEAD').stdout.trim() !== head0;
        if (changed) steps.push(`checkout moved to ${target}`);
        else if (!check && !steps.length) steps.push(`already up to date with ${target}`);
      } else {
        const ref = plan.target === 'tag' ? `refs/tags/${plan.tag}` : 'refs/heads/master';
        // Only this repo's release tags or master: dot segments in a tag would move the URL to another repo.
        if (!/^refs\/(tags\/v\d+\.\d+\.\d+|heads\/master)$/.test(ref)) fail(`refusing to download ${ref}: not a release tag of siropkin/chrome-bridge — nothing changed`);
        const url = `https://github.com/siropkin/chrome-bridge/archive/${ref}.tar.gz`;
        if (check) steps.push('download ' + url);
        else {
          const res = await fetch(url).catch(() => null);
          if (!res?.ok) fail(`download failed (${res?.status || 'network error'}): ${url} — nothing changed`);
          const tmp = join(tmpdir(), `chrome-bridge-${process.pid}.tar.gz`);
          fs.writeFileSync(tmp, Buffer.from(await res.arrayBuffer()));
          const t = spawnSync('tar', ['xzf', tmp, '--strip-components=1', '-C', repo], { encoding: 'utf8' });
          fs.rmSync(tmp, { force: true });
          if (t.status) fail('unpacking failed — the download may be partly applied; re-run update:\n' + (t.stderr || '').trim());
          changed = true;
          steps.push(`downloaded ${target === 'the branch' ? 'master' : target}`);
        }
      }
      const after = check ? before : pkgVersion();
      const serverDrift = (h.warn || []).some((w) => /^this server runs|^server code on disk/.test(w));
      const restart = serverHere && (changed || h.v !== after || serverDrift);
      // The folder comes from /health, which anything on the port can answer:
      // it becomes a line to paste only once that program has made the proof
      // every command asks for.
      const elsewhere = proven && typeof h.repo === 'string' ? `it runs from ${h.repo}; run node ${shellPath(join(h.repo, 'cli.mjs'))} update` : `it isn't this OS user's bridge server — run node ${SELF} start to see what holds the port`;
      if (check) {
        print({ repo, target, via: isGit ? 'git' : 'download', steps, restart: serverHere ? 'when anything changed or the server runs older code' : `no — ${elsewhere}`, ...(plan.note ? { note: plan.note } : {}) });
        break;
      }
      // A restart drops in-flight commands of every session on this server.
      if (restart) {
        // By what the two commands returned, not by what start printed: a stop
        // the server refused (an older server can't verify this CLI) and a
        // start that failed both read "server restarted — " with nothing
        // after it, and the old code kept running (P46).
        const stop = runCli('stop');
        const start = stop.status ? null : runCli('start');
        if (start?.status === 0 && start.stdout.startsWith('started')) steps.push('server restarted — ' + start.stdout.trim());
        else {
          const said = (r) => (r.status ? r.stderr : r.stdout).trim().replace(/^ERROR: /, '') || 'nothing';
          // Two different states, each with its own next step: a stop that was
          // refused will be refused again, and after a stop that worked no
          // server runs at all. A refused stop's own words end with its step
          // (P80), whichever refusal it was: a step added here was said twice
          // after one, and was the wrong one after a key folder that can't be
          // read or belongs to someone else (P91).
          steps.push(
            start
              ? `server stopped but NOT started, so no bridge server runs now — start said: ${said(start)}. Next: node ${SELF} start`
              : `server NOT restarted, so it still runs the code from before — stop said: ${said(stop)}`
          );
          process.exitCode = 1;
        }
      } else if (!serverHere) steps.push(`server not restarted — ${elsewhere}`);
      print({ repo, from: before, to: after, steps });
      if (plan.note) console.error('⚠ ' + plan.note);
      // Health on the NEW code: whatever is still out of step (an unpacked
      // build to extreload, a copied skill) prints its own fix.
      process.stderr.write(runCli('health').stderr || '');
      break;
    }

    case 'uninstall': {
      // One step for a person (via their agent): list what goes, then — with
      // --yes — remove it. Never deletes someone's work: a git checkout with
      // local edits, untracked files or local commits stays, named (the same
      // line update holds). What a CLI can't do (an instructions line the agent
      // added, the Chrome extension) ends the output as next steps.
      if (args.some((a) => a !== '--yes')) fail('usage: uninstall [--yes]');
      const yes = args.includes('--yes');
      const repo = fileURLToPath(new URL('.', import.meta.url)).replace(/[\\/]$/, '');
      const actions = [];
      const kept = [];
      // The server — only one running from THIS folder (another checkout's
      // server is someone else's install).
      // The folder it names is printed, so it is read from a server that made
      // the proof (P81); a program that can't is left alone, in fixed words.
      // It can't be stopped either (stop makes the same check), and it must not
      // hold the uninstall up: any program on the port could, forever.
      let h = null;
      try {
        h = await (await bridge('/health')).json();
      } catch (e) {
        // A port this program could not ask (a sandbox, a BRIDGE_PORT that is no
        // port): no program on the port can cause that, so it holds nothing up,
        // and going on deleted the bridge under a server that ran on, with a
        // step ("run the command where…") for a command that was gone (review).
        if (e?.code === 'blocked' || e?.code === 'badport' || e?.code === 'proxy') fail(e.message);
        if (e instanceof LocalAuthError)
          kept.push(
            e.code === 'unverified'
              ? `the program on port ${PORT} couldn't prove it is this OS user's chrome-bridge server — left running. If it is a bridge you started before an update, quit it: ${SEE_HOLDER(PORT)}`
              : e.code === 'silent' // its own words: the sentence of a command ends with "then run … start"
                ? `the program on port ${PORT} does not answer — left running. If it is a bridge you started, quit it: ${SEE_HOLDER(PORT)}`
                : `the server on port ${PORT} is left running — ${e.message}`
          );
      }
      const samePath = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
      if (h?.ok && (!h.repo || samePath(String(h.repo).replace(/[\\/]$/, ''), repo)))
        actions.push(['stop the bridge server', () => stopServer()]);
      else if (h?.ok) kept.push(`the running bridge server belongs to another folder (${h.repo}) — left running`);
      // The agent skill: our symlink, or a copy of our skill.
      const skill = join(homedir(), '.claude', 'skills', 'chrome-bridge');
      let st = null;
      try {
        st = fs.lstatSync(skill);
      } catch {}
      if (st?.isSymbolicLink()) {
        // Real paths on both sides: /var vs /private/var (macOS), a symlinked home…
        const real = (p) => {
          try {
            return fs.realpathSync(p);
          } catch {
            return p;
          }
        };
        const target = real(resolvePath(dirname(skill), fs.readlinkSync(skill)));
        const repoReal = real(repo);
        if (samePath(target, repoReal) || target.startsWith(repoReal + sep)) actions.push([`remove the agent skill link ${skill}`, () => fs.unlinkSync(skill)]);
        else kept.push(`${skill} points to another folder (${target}) — left as is`);
      } else if (st?.isDirectory()) {
        let md = '';
        try {
          md = fs.readFileSync(join(skill, 'SKILL.md'), 'utf8');
        } catch {}
        if (/^name:\s*chrome-bridge\s*$/m.test(md)) actions.push([`remove the agent skill copy ${skill}`, () => fs.rmSync(skill, { recursive: true, force: true })]);
        else kept.push(`${skill} is not a chrome-bridge skill — left as is`);
      }
      // This OS user's key folder (localauth.mjs) — shared by every checkout
      // whose server ever started, so it goes only with the last of them.
      const keyDir = stateDir();
      if (fs.existsSync(keyDir)) {
        const others = listCheckouts(keyDir).filter((p) => !samePath(p, repo) && fs.existsSync(join(p, 'cli.mjs')));
        if (others.length) kept.push(`${keyDir} (the local key) — still used by ${others.join(', ')}`);
        else {
          // Chrome's pointers to the helper in that folder (native messaging
          // manifests in each browser's folder; registry values on Windows).
          const { manifests, keys } = registeredHosts({ dir: keyDir });
          for (const where of [...manifests, ...keys]) actions.push([`remove the extension's key helper registration ${where}`, () => unregisterHosts({ dir: keyDir })]);
          actions.push([`remove the local key folder ${keyDir}`, () => fs.rmSync(keyDir, { recursive: true, force: true })]);
        }
      }
      // The bridge folder itself, only when it is really ours and holds nothing
      // of anyone's. Every doubt keeps it: a git checkout must be clean (all
      // untracked files shown), with no stash and no commit on ANY local branch
      // that isn't on a remote or a tag, and every git call must succeed. A
      // folder inside another git repo (vendored) is that repo's business. A
      // download (no git) can't be checked file by file, so its recipes/ — where
      // people save their own — moves next to it first.
      let pkgName = null;
      try {
        pkgName = JSON.parse(fs.readFileSync(join(repo, 'package.json'), 'utf8')).name;
      } catch {}
      const home = homedir();
      let keepRepo = null;
      let saveRecipes = null;
      const git = (...a) => spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
      const hasGit = !git('--version').error;
      const top = hasGit ? git('rev-parse', '--show-toplevel') : null;
      const inRepo = top && top.status === 0;
      if (pkgName !== 'chrome-bridge' || samePath(repo, home) || repo === dirname(repo)) keepRepo = `${repo} doesn't look like a chrome-bridge folder — left as is`;
      else if (fs.existsSync(join(repo, '.git')) && !hasGit) keepRepo = `${repo} is a git checkout and git isn't available to check it for local work — left as is`;
      else if (fs.existsSync(join(repo, '.git')) && !inRepo) keepRepo = `${repo} is a git checkout git can't read (${(top?.stderr || '').trim().split('\n')[0] || 'unknown error'}) — left as is`;
      else if (inRepo && !samePath(fs.realpathSync(top.stdout.trim()), fs.realpathSync(repo))) keepRepo = `${repo} is inside another git repository (${top.stdout.trim()}) — left as is`;
      else if (hasGit && !inRepo && !/not a git repository/i.test(top.stderr || '')) keepRepo = `${repo}: git couldn't read the folders around it (${(top.stderr || '').trim().split('\n')[0] || 'unknown error'}) — left as is`;
      else if (inRepo && git('rev-parse', '--show-superproject-working-tree').stdout.trim()) keepRepo = `${repo} is a submodule of another git repository — left as is`;
      else if (inRepo) {
        const status = git('status', '--porcelain', '--untracked-files=all');
        const stash = git('stash', 'list');
        const worktrees = git('worktree', 'list', '--porcelain');
        // Protected: HEAD (a detached one too), every branch, every tag. Safe:
        // what the remotes' branches hold, plus tags the remote confirms it has
        // (a store install sits on a release tag fetched from origin). A remote
        // that can't be reached confirms nothing — its tags stay protected.
        const remoteTags = spawnSync('git', ['-C', repo, 'ls-remote', '--tags', 'origin'], { encoding: 'utf8', timeout: 15000 });
        const confirmed = remoteTags.status === 0 ? [...new Set(remoteTags.stdout.split('\n').map((l) => l.split('\t')[0]).filter((x) => /^[0-9a-f]{40}$/.test(x)))] : [];
        const known = confirmed.filter((sha) => git('cat-file', '-e', `${sha}^{commit}`).status === 0);
        const local = git('rev-list', '--count', 'HEAD', '--branches', '--tags', '--not', '--remotes', ...known);
        if ([status, stash, worktrees, local].some((r) => r.status !== 0 || r.error)) keepRepo = `${repo}: couldn't check it for local work — left as is`;
        else if (status.stdout.trim()) keepRepo = `${repo} has local edits or untracked files — left as is (delete it yourself once you've saved what you need)`;
        else if (stash.stdout.trim()) keepRepo = `${repo} has stashed changes — left as is`;
        else if ((worktrees.stdout.match(/^worktree /gm) || []).length > 1) keepRepo = `${repo} has other git worktrees using it (git worktree list) — left as is`;
        else if (Number(local.stdout.trim()))
          keepRepo = `${repo} has ${Number(local.stdout.trim())} commit(s) not on origin (a branch, a tag or a detached HEAD${remoteTags.status === 0 ? '' : '; origin could not be reached to confirm its tags'}) — left as is`;
      } else {
        const recipes = join(repo, 'recipes');
        let hasRecipes = false;
        try {
          hasRecipes = fs.readdirSync(recipes).length > 0;
        } catch {}
        if (hasRecipes) {
          let dest = join(dirname(repo), 'chrome-bridge-recipes');
          for (let i = 2; fs.existsSync(dest); i++) dest = join(dirname(repo), `chrome-bridge-recipes-${i}`);
          saveRecipes = dest;
        }
      }
      if (keepRepo) kept.push(keepRepo);
      else {
        if (saveRecipes) actions.push([`move ${join(repo, 'recipes')} to ${saveRecipes} (your saved site recipes stay)`, () => fs.renameSync(join(repo, 'recipes'), saveRecipes)]);
        actions.push([
          `delete ${repo} (the bridge, its logs and settings)`,
          () => {
            // Step out first: a folder that is the current directory can't be removed on Windows.
            process.chdir(dirname(repo));
            beforeDelete = fs.readdirSync(repo);
            fs.rmSync(repo, { recursive: true, force: true, maxRetries: 3 });
          },
        ]);
      }
      const next = [
        'If you (the agent) added a line about chrome-bridge to an instructions file (AGENTS.md, CLAUDE.md, .cursorrules, …), remove it.',
        'Last step, in Chrome: toolbar popup → ⚙ → Remove Chrome Bridge (or chrome://extensions → Remove). It also signs that browser out of Cloud Bridge.',
      ];
      const lines = (xs) => xs.map((x) => '  - ' + x).join('\n');
      if (!yes) {
        const out = [actions.length ? `uninstall would:\n${lines(actions.map((a) => a[0]))}` : 'nothing to remove on this computer'];
        if (kept.length) out.push(`kept:\n${lines(kept)}`);
        if (actions.length) out.push(`Nothing changed yet. Show this to the user; once they agree: node ${join(repo, 'cli.mjs')} uninstall --yes`);
        out.push(`Then:\n${lines(next)}`);
        print(out.join('\n\n'));
        break;
      }
      const done = [];
      const problems = [];
      let beforeDelete = null;
      for (const [what, run] of actions) {
        // A failed step before the delete (moving the recipes) cancels the delete.
        if (what.startsWith('delete') && problems.length) {
          kept.push(`${repo} — left as is because an earlier step failed`);
          continue;
        }
        try {
          await run();
          done.push(what.replace(/^stop/, 'stopped').replace(/^remove/, 'removed').replace(/^delete/, 'deleted').replace(/^move/, 'moved'));
        } catch (e) {
          // rmSync deletes contents first, in no promised order: compare what the
          // folder held before with what is left to say "untouched" or "partly".
          if (what.startsWith('delete')) {
            let left = [];
            try {
              left = fs.readdirSync(repo);
            } catch {}
            const untouched = beforeDelete && beforeDelete.every((n) => left.includes(n)) && fs.existsSync(join(repo, '.git')) === beforeDelete.includes('.git');
            problems.push(untouched ? `could not delete ${repo} (${e.message}) — it is still there` : `partly deleted ${repo} (${e.message}) — remove what's left of it by hand`);
          }
          else problems.push(`could not ${what}: ${e.message}`);
        }
      }
      const out = [done.length ? `done:\n${lines(done)}` : 'nothing was removed'];
      if (problems.length) out.push(`problems:\n${lines(problems)}`);
      if (kept.length) out.push(`kept:\n${lines(kept)}`);
      out.push(`Next:\n${lines(next)}`);
      print(out.join('\n\n'));
      break;
    }

    case 'stop': {
      const res = await stopServer();
      // Nothing-to-stop is success for the caller's purpose: setup texts tell
      // agents `stop`, then `start`, and a fresh machine must not have the
      // first half of that fail with exit 1.
      print(res?.ok ? 'stopped' : 'stopped (nothing was running)');
      break;
    }

    case 'swlogs':
      print((await cmd({ type: 'swlogs' })).join('\n') || '(no errors or warnings logged)');
      break;

    // The OS clipboard as text (backlog 25: after a page's Copy button the agent
    // had only the shell's own pbpaste, and one run would not use it). The
    // command line only: never a Cloud Bridge tool, as it can hold a password.
    // The tab's cookies (backlog 31), the command line only like the clipboard:
    // the extension cuts the values and hides HttpOnly ones unless one is named.
    case 'cookies':
      if (!args[0] || args.length > 2) fail('usage: cookies <match> [name]');
      print(await cmd({ type: 'cookies', urlMatch: args[0], ...(args.length > 1 ? { name: args[1] } : {}) }));
      break;

    // A clip of a tab's steps (backlog 33): the extension takes the pictures and
    // makes the animated PNG; this side checks the file name before anything
    // runs, and writes the file. The command line only, like cookies.
    case 'record': {
      const [match, how, file, ...extra] = args;
      if (!match || !['start', 'stop'].includes(how) || extra.length || (how === 'start') !== (file === undefined)) fail('usage: record <match> <start|stop file.png> — record <match> start, then the steps, then record <match> stop <file.png>');
      if (how === 'stop') {
        fileName(file, 'record <match> stop <file.png>');
        if (!/\.png$/i.test(file)) fail(`the clip is an animated PNG: give a file name that ends in .png (record <match> stop ${file.replace(/\.[^./\\]*$/, '')}.png)`);
      }
      const out = await cmd({ type: 'record', urlMatch: match, action: how });
      if (how === 'start') {
        print(out);
        break;
      }
      fs.mkdirSync(dirname(file), { recursive: true });
      fs.writeFileSync(file, Buffer.from(out.png, 'base64'));
      print(
        `saved ${file} · ${out.steps.length} picture${out.steps.length === 1 ? '' : 's'}: ${out.steps.join(' · ')}` +
          (out.left ? `\n${out.left} more were left out: a clip holds at most 100 pictures (or 16 MB), its first ones and the last` : '') +
          (out.missed.length ? `\nno picture of: ${out.missed.join(' · ')}` : '')
      );
      break;
    }

    // The person points at an element (P116): pick mode in the tab, and the
    // answer is the element's ref. The command line only, like cookies: it
    // waits for the person at this computer, as long as wait --human may.
    case 'pick': {
      const [match, ...rest] = args;
      if (!match || match.startsWith('--') || !(rest.length === 0 || (rest.length === 2 && rest[0] === '--timeout'))) fail('usage: pick <match> [--timeout ms]');
      const timeout = rest.length ? Number(rest[1]) : 110000; // under the 2 minutes an agent's shell tool often gives a command
      if (!Number.isInteger(timeout) || timeout < 1 || timeout > 280000) fail('--timeout must be 1..280000 ms (the HTTP client gives up at 5 min — run pick again to wait longer)');
      print(await cmd({ type: 'pick', urlMatch: match, timeout }));
      break;
    }

    // Where a download went (backlog 24): the newest files in the folder Chrome
    // saves to, with their full paths. Read from disk, so no extension
    // permission; Chrome's own folder setting is not readable from here, so
    // BRIDGE_DOWNLOADS names another one. The command line only.
    case 'downloads': {
      if (args.length) fail('usage: downloads');
      const dir = process.env.BRIDGE_DOWNLOADS || join(homedir(), 'Downloads');
      let names;
      try {
        names = fs.readdirSync(dir);
      } catch {
        fail(`cannot read ${dir} — if Chrome saves elsewhere (chrome://settings/downloads shows where), name that folder: BRIDGE_DOWNLOADS=<folder> node ${SELF} downloads`);
      }
      const now = Date.now();
      const rows = names
        .filter((n) => !n.startsWith('.'))
        .map((n) => { try { return { p: join(dir, n), st: fs.statSync(join(dir, n)) }; } catch { return null; } })
        .filter((r) => r?.st.isFile())
        .sort((a, b) => b.st.mtimeMs - a.st.mtimeMs)
        .slice(0, 5);
      if (!rows.length) { print(`no files in ${dir}`); break; }
      const ago = (ms) => (ms < 90e3 ? `${Math.round(ms / 1e3)} s ago` : ms < 90 * 60e3 ? `${Math.round(ms / 60e3)} min ago` : new Date(now - ms).toLocaleString('sv-SE').slice(0, 16)); // this computer's time (ISO showed UTC, unlabeled)
      print(rows.map(({ p, st }) => `${p} · ${Math.max(1, Math.round(st.size / 1024))} KB · ${ago(now - st.mtimeMs)}${p.endsWith('.crdownload') ? ' · still downloading: run downloads again' : ''}`).join('\n'));
      break;
    }

    case 'clipboard':
      if (args.length) fail('usage: clipboard');
      process.stdout.write(io.clipboard().replace(/\n?$/, '\n'));
      break;

    case 'extreload': {
      const r = await cmd({ type: 'extreload' }, true);
      if (r?.error) fail(r.error);
      print(r);
      break;
    }

    // Live feed of every command the bridge runs — the terminal twin of the
    // pill in the driven tab. For the human watching the session, not for you
    // (you already see command results). Ctrl-C to exit.
    case 'watch': {
      let since = 0;
      // A refused identity ends the feed with its reason (a server down
      // mid-watch is just a gap: the loop rides out restarts).
      const poll = () =>
        bridge(`/log?since=${since}`)
          .then((r) => r.json())
          .catch((e) => {
            if (e instanceof LocalAuthError) fail(e.message);
            return null;
          });
      const first = await poll();
      if (!first) fail(NOT_RUNNING);
      let boot = first.boot;
      for (const a of first.lines.slice(-15)) console.log(a.line);
      if (first.lines.length) since = first.lines[first.lines.length - 1].seq;
      console.log('— watching (Ctrl-C to exit) —');
      // ponytail: 500ms poll — SSE would be push-perfect, but this is 5 lines
      // and survives server restarts; switch if latency ever matters
      for (;;) {
        await new Promise((r) => setTimeout(r, 500));
        const res = await poll();
        if (!res) continue;
        // actSeq resets on a server restart; without this every new line would
        // be filtered out until seq climbs back past the old cursor.
        if (res.boot !== boot) {
          boot = res.boot;
          since = 0;
          console.log('— server restarted —');
        }
        for (const a of res.lines) console.log(a.line);
        if (res.lines.length) since = res.lines[res.lines.length - 1].seq;
      }
    }

    // Thin read over the server's activity ring — the same data `watch` tails,
    // without having had a `watch` running: a fresh session or a post-mortem
    // sees what was already done. `--batch out` turns the ring into a replay
    // script (history --batch's own run lands in the ring AFTER the read, so
    // the export never contains itself).
    case 'history': {
      let n = null;
      let outFile = null;
      let match = null;
      for (let i = 0; i < args.length; i++) {
        if (args[i] === '-n') n = Number(args[++i]);
        else if (args[i] === '--batch') outFile = args[++i] && fileName(args[i], 'history [match] [-n N] --batch <out>');
        else if (args[i].startsWith('--')) fail(`unknown flag ${args[i]} (flags: -n N, --batch out)`);
        else if (!match) match = args[i];
        else fail('usage: history [match] [-n N] [--batch out]');
      }
      if (outFile === undefined || (n !== null && (!Number.isFinite(n) || n < 1)))
        fail('usage: history [match] [-n N] [--batch out]');
      let res;
      try {
        res = await bridge('/log').then((r) => r.json());
      } catch (e) {
        if (e instanceof LocalAuthError) fail(e.message);
        fail(NOT_RUNNING);
      }
      let lines = res.lines.filter((a) => !match || a.line.includes(match));
      if (n) lines = lines.slice(-n);
      if (outFile) {
        // Commands the ring couldn't replay (multiline eval, unknown types)
        // stay visible as comments — a silent drop would read as "that
        // command never ran".
        // The export is a draft: run as it is, it skips every fill and still
        // clicks the button after them, by refs that were positions in
        // another session's snaps (P46). The file says so first, and so does
        // the line that used to read "replay with:".
        const head = [
          '# A draft to edit, not a script to run. Left out, as "# secret" lines: typed and pasted text, dialog answers, upload paths. The click after one would act on a form nobody filled: write those lines yourself.',
          "# @eN refs are positions in that session's snaps: snap again and use the new refs, or a CSS selector.",
        ];
        fs.writeFileSync(outFile, [...head, ...lines.map((a) => a.cmd || '# ' + a.line)].join('\n') + '\n');
        console.log(`saved ${outFile} (${lines.length} lines — a draft to edit, not a script to run: typed text is left out and @eN refs are that session's (the file's first two lines say what to change). Then: node ${SELF} batch < ${outFile})`);
      } else {
        print(lines.map((a) => a.line).join('\n') || '(no history — the ring holds the last 300 commands, and it is empty)');
      }
      break;
    }

    case 'doctor': {
      const parsed = await parse([cmdName, ...args], io);
      const rows = await cmd(parsed.msg);
      if (parsed.msg.fix) {
        // Clean Chrome-side residue through the normal, tested release path —
        // one release per residue row, never a driven tab, never a row that
        // only reports memory (the extension already pruned those).
        for (const row of rows) {
          if (row.driven || row.error || row.staleMemory) continue;
          if (!(row.grouped || row.status || row.emulated || row.debugger)) continue;
          const r = await cmd({ type: 'release', urlMatch: 'id:' + row.id, profile: row.profile }, true);
          row.fixed = r?.error ? 'release failed: ' + r.error : 'released';
        }
      }
      emit(render(parsed, rows));
      break;
    }

    case 'batch': {
      // One node process for N commands — CLI startup (~60ms) is the biggest
      // per-command cost on this side of the WS, and one shell call for the
      // whole sequence saves the agent N-1 tool round trips. Stops on the
      // first error (`$ line` echoes show where). `eval <match> -` can't read
      // stdin here — batch owns it; inline the JS instead.
      const lines = (await stdin()).split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
      for (const [i, line] of lines.entries()) {
        console.error('$ ' + line); // stderr: stdout stays pure concatenated results (machine-parseable)
        // An optional leading --profile routes the line and holds for the rest
        // of the script, like the original session had it; eval payloads ride
        // verbatim, everything else is shell-tokenized (splitLine).
        const { profile, argv } = splitLine(line);
        if (profile) PROFILE = profile;
        const [c, ...a] = argv;
        if (!c) continue;
        // Interactive/process verbs make no sense inside a batch: watch never
        // exits (the batch hangs forever), start/stop kill the relay the rest
        // of the script rides on.
        if ((c === 'watch' || c === 'start' || c === 'stop') && a[0] !== '--help') fail(`'${c}' can't run inside batch — run it as its own command`);
        lastStop = null;
        await run(c, a);
        // A wall is no error, but the lines after it were written for the page behind it: a batch ran on past
        // needs_human and clicked (P46). The last line has nothing after it to hold back.
        if (lastStop && i < lines.length - 1) fail(`batch stopped: that step answered ${lastStop}, so the ${lines.length - 1 - i} line(s) after it did not run — do what its answer says, then run them (a script that is meant to go on from that page: drop --diff from that step)`);
      }
      break;
    }

    case 'paste': {
      const parsed = await parse([cmdName, ...args], io);
      print(await cmd(parsed.msg));
      break;
    }

    case 'upload': {
      const parsed = await parse([cmdName, ...args], io);
      print(await cmd(parsed.msg));
      break;
    }

    case 'net': {
      const parsed = await parse([cmdName, ...args], io);
      const out = await cmd(parsed.msg);
      const har = parsed.view.har;
      if (har) {
        // The capture as a persisted, shareable HAR 1.2 — DevTools/Burp/Caido
        // open it; text/JSON response bodies land in the file (50 max), the
        // printed lines stay exactly as without the flag.
        if (!out?.har) fail('the extension did not return a HAR (older version? reload it at chrome://extensions)');
        // A HAR from a logged-in tab carries full request/response headers —
        // Cookie, Authorization, Set-Cookie — plus postData and bodies: a
        // replayable credential bundle. Owner-only perms like server.log, and
        // the warning says it out loud (DevTools itself warns on HAR export).
        fs.writeFileSync(har, JSON.stringify(out.har, null, 1), { mode: 0o600 });
        print(out.lines);
        console.error(`saved ${har} (HAR 1.2, ${out.har.log.entries.length} entries — contains cookies/tokens: treat it as a secret; file is owner-only 0600)`);
      } else print(out);
      break;
    }

    case 'wait': {
      const parsed = await parse([cmdName, ...args], io);
      print(await cmd(parsed.msg));
      break;
    }

    case 'eval': {
      const parsed = await parse([cmdName, ...args], io);
      const shown = render(parsed, await cmd(parsed.msg));
      const { outFile } = parsed.view;
      if (!outFile) emit(shown);
      else {
        // --out (P111): the result whole, past the printout's 50K cut — what
        // callers read back part by part from a window variable before.
        fs.mkdirSync(dirname(outFile), { recursive: true });
        fs.writeFileSync(outFile, shown.text);
        console.log(`saved ${outFile} (${Math.round(Buffer.byteLength(shown.text) / 1024)} KB)`);
      }
      break;
    }

    case 'shot': {
      const parsed = await parse([cmdName, ...args], io);
      const out = parsed.view.out;
      const result = await cmd(parsed.msg);
      // --diff returns { note, data } — the note explains what the file holds
      // (baseline / full capture / the changed region only).
      const note = result && typeof result === 'object' ? result.note : null;
      const dataUrl = note ? result.data : result;
      const b64 = dataUrl.includes(',') ? dataUrl.split(',', 2)[1] : dataUrl;
      const buf = Buffer.from(b64, 'base64');
      fs.mkdirSync(dirname(out), { recursive: true });
      fs.writeFileSync(out, buf);
      const d = imgDims(buf);
      if (note) console.log(note);
      console.log(`saved ${out} (${Math.round(buf.length / 1024)} KB${d ? `, ${d}` : ''})`);
      if (parsed.view.note) console.error(parsed.view.note);
      // Default cap hit = probably downscaled; agents otherwise ship blurry PR/chat screenshots.
      if (!note && parsed.view.max === undefined && d && Math.abs(Math.max(...d.split('x').map(Number)) - 1280) <= 1)
        console.error('note: long edge capped at the 1280px default (sized for agent reading) — a screenshot for a human (PR, issue, chat, docs)? re-run with --max 0 for native resolution');
      break;
    }

    case 'fetch': {
      const parsed = await parse([cmdName, ...args], io);
      const { urlMatch: match, url } = parsed.msg;
      const { outFile, keep, host } = parsed.view;
      let res = await cmd(parsed.msg, true);
      // #35: no matching tab → ride a throwaway tab on the TARGET'S origin
      // (fetching from an unrelated tab is cross-origin and dies on CORS).
      // open → retry by id → close; --keep leaves it for follow-up fetches.
      // Single-profile miss only: the multi-profile routing refusal ALSO says
      // 'no tab matching … in any connected profile', and a bare open can't
      // pick a seat there — the routing error already names the --profile
      // remedy, so don't narrate a scratch tab that can't open.
      if (res && res.error && res.error.includes('no tab matching') && !res.error.includes('in any connected profile')) {
        console.error(`no tab matching "${match}" — opening a scratch tab on ${host} for this fetch${keep ? ' (kept open)' : ''}`);
        const opened = await cmd({ type: 'open', url });
        res = await cmd({ ...parsed.msg, urlMatch: `id:${opened.id}` }, true);
        if (!keep) await cmd({ type: 'close', urlMatch: `id:${opened.id}` }, true);
      }
      if (res && res.error) fail(res.error);
      if (res.binary && !outFile) fail(`binary response (${res.ct || 'unknown type'}) — save it: fetch <match> <url> --out <file>`);
      // A dev-proxy route that does not match serves the SPA shell (index.html)
      // as a 200 text/html "success" (#66) — the JSON parse then dies far from
      // the cause. Name it at the fetch, before the file misleads.
      if (/text\/html/i.test(res.ct || ''))
        console.error(`⚠ response is HTML, not the JSON you likely wanted — an unmatched dev-proxy route serves the SPA shell; check the path (status ${res.status})`);
      if (outFile) {
        fs.writeFileSync(outFile, res.binary ? Buffer.from(res.body, 'base64') : res.body);
        console.log(`saved ${outFile} (${Math.round(Buffer.byteLength(res.body) / 1024)} KB, ${res.status} ${res.ct || ''}${res.truncated ? ' — page capped the body at 512KB' : ''})`);
      } else {
        const body = res.body || '';
        const cap = 50_000; // stdout is agent context — the whole body belongs in --out
        console.log(`${res.status} ${res.ct || ''}${res.truncated ? ' (page capped the body at 512KB)' : ''}`);
        print(body.length > cap ? body.slice(0, cap) + `\n… body truncated at ${cap} chars — save it whole: fetch <match> <url> --out <file>` : body || '(empty body)');
      }
      break;
    }

    default: {
      // Browser commands: the shared grammar (extension/commands.js) parses
      // and renders; this side owns the transport and the printing.
      if (lookup(cmdName)?.scope !== 'browser') fail(unknownCommand(cmdName));
      const parsed = await parse([cmdName, ...args], io);
      emit(render(parsed, await cmd(parsed.msg)));
    }
  }
}

try {
  if (typeof fetch !== 'function') fail('Node >= 18 required — you have ' + process.version);
  try {
    extractProfile();
  } catch (cause) {
    await reportCompletion('profile-parse', performance.now(), String(cause));
    throw cause;
  }
  const [, , cmdName, ...args] = process.argv;
  await run(cmdName, args);
} catch (cause) {
  console.error(`ERROR: ${withPath(String(cause).replace(/^(Error:\s*)+/, ''))}`);
  process.exitCode = 1;
}
