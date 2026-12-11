// Local authentication — zero dependencies, Node >= 18.
//
// The bridge listens on 127.0.0.1, which every OS user on this computer can
// reach. This module keeps a per-user install key and proves both ends of a
// local request know it, so another OS user can neither drive this user's
// Chrome through the server nor pose as the server to the CLI.
//
// Key: 32 random bytes (base64url) in a private per-user folder, outside every
// checkout — stateDir() below. The server creates it (and repairs one other
// users could read, by replacing it); clients only read it. Never print it.
//
// Request (what bridgeFetch does; a raw HTTP client must do the same):
//   1. GET /auth?c=<client nonce>  →  {"s": <server nonce>, "p": H("server", c, s)}
//      c = <24 random base64url characters>-port-<the port the client dials>.
//      A server proves itself for a nonce that names a port only when that is
//      the port it listens on, so a proof can't be fetched from this user's
//      server on one port and shown on another (see portNonce below).
//      Dial 127.0.0.1, never localhost: the port in the nonce does not tell
//      127.0.0.1 from ::1, where another program may listen on the same
//      number. bridgeFetch refuses every other host (P104).
//   2. Check p BEFORE sending anything else: a program that can't produce it
//      isn't this user's server, and the command must not reach it.
//   3. Send the request with  x-bridge-auth: <s>.<H("cli", s, "<METHOD> <path>", sha256(body))>
//      s is single-use and expires after 30 s.
//   H(...parts) = base64url(HMAC-SHA256(key, ["chrome-bridge/1", ...parts].join("\n")))
//   sha256(body) = base64url of the SHA-256 of the raw body bytes ("" for none).
//
// Extension (/ws?…&c=<client nonce>): the server's first frame is
//   {"type":"auth","s":<server nonce>,"p":H("server", c, s)}
// and the extension checks p, then answers {"type":"auth","m":H("extension", s, c)};
// only then does it get a seat. Its nonce names the port too. It reads the key through Chrome native
// messaging (nativehost.mjs). Without a key it dials once with &nokey=<why>
// (the server re-registers its helper) and is refused.
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const KEY_RE = /^[A-Za-z0-9_-]{43}$/;
const NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;
const CHALLENGE_TTL_MS = 30_000;
const MAX_CHALLENGES = 1024;
const posix = process.platform !== 'win32';

// Per-user and outside every checkout (an npm install lives in ~/.chrome-bridge,
// a key there would dirty the clone and survive its removal). Windows: the
// LOCALAPPDATA folder is already readable by this user (and admins) only.
export function stateDir(env = process.env, platform = process.platform, home = homedir()) {
  if (env.BRIDGE_STATE_DIR) return env.BRIDGE_STATE_DIR;
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'chrome-bridge');
  if (platform === 'win32') return join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'chrome-bridge');
  return join(env.XDG_CONFIG_HOME || join(home, '.config'), 'chrome-bridge');
}

// The CLI's own path, for every "run this next" line: `node cli.mjs start`
// works only from the checkout, and an agent's shell is rarely there. Quoted
// when it holds a space: the line is pasted into a shell.
// ponytail: double quotes for anything a shell could read as more than a name
// (a space, a bracket, a quote, ; or &). A $ or a backtick in a folder's name
// stays live inside them: single quotes would fix sh and break cmd.exe.
export const shellPath = (p) => (/[^\w./\\:@%+=,-]/.test(p) ? JSON.stringify(p) : p);
// Run through the skill's launcher (`node <skill>/cli.mjs`), the lines name the launcher: an agent under a
// command allowlist may run only that path. In-process only, so a server `start` spawns never inherits it.
export const CLI = shellPath(typeof globalThis.chromeBridgeLauncher === 'string' ? globalThis.chromeBridgeLauncher : fileURLToPath(new URL('./cli.mjs', import.meta.url)));

// The command that shows who holds a port, for this computer: Windows has no lsof.
// The listener only (P93, measured on macOS): `lsof -i :9333` also lists every
// program connected to the port (Chrome, a CLI in flight), all without a
// command line, so the step pointed at the wrong program. -nP: numbers as
// they are, no lookups.
export const WHO_HOLDS = (port) => (process.platform === 'win32' ? `netstat -ano | findstr :${port}` : `lsof -nP -iTCP:${port} -sTCP:LISTEN`);

// The step's first half, whole. Without sudo, lsof lists this account's programs
// only: for another account's program it prints nothing, and the step could not
// be followed (P86). It prints nothing too when the program has quit since, so
// the clause names both and the step goes on to `start`. netstat -ano lists
// every account's. lsof names a program by its first word: every Node program
// is "node" there, and ps tells this bridge's server from another.
export const SEE_HOLDER = (port) =>
  `see who holds the port (${WHO_HOLDS(port)}${process.platform === 'win32' ? '' : "; for a line that says only node, ps -p <PID> -o command= shows what it runs — nothing listed: it has just quit, or another account's program holds it, and that account or an admin has to quit it"})`;

export class LocalAuthError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code; // 'unverified' | 'silent' (no answer in time, or no answer a bridge gives: it hung up, it speaks no HTTP) | 'unsafe' | 'unreadable' | 'blocked' (this program could not make the connection: nothing is known about the port) | 'badport' | 'proxy' (this Node would send it through a proxy: nothing was sent) | 'badhost' (bridgeFetch was given a base that is not http://127.0.0.1:<port>, or a path with no "/" in front: nothing was dialed)
  }
}

// How long the program on the port gets to answer /auth. This user's server
// answers in milliseconds. One that takes the connection and never answers
// held every command for the 300 s Node waits by itself, and `start` then read
// that as "nothing there" (P86).
const AUTH_TIMEOUT_MS = 5000;

const b64u = (buf) => Buffer.from(buf).toString('base64url');
export const nonce = () => b64u(crypto.randomBytes(18));
export const bodyHash = (body) => crypto.createHash('sha256').update(body ?? '').digest('base64url');
export const mac = (key, ...parts) => crypto.createHmac('sha256', Buffer.from(key, 'base64url')).update(['chrome-bridge/1', ...parts].join('\n')).digest('base64url');
// Bytes, not characters: a header is decoded as latin1, so 43 characters can
// be more than 43 bytes — and timingSafeEqual throws on a length mismatch,
// which took the whole server down. Anything not base64url is simply wrong.
const MAC_RE = /^[A-Za-z0-9_-]{43}$/;
export const same = (a, b) => typeof a === 'string' && typeof b === 'string' && MAC_RE.test(a) && MAC_RE.test(b) && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
export const isNonce = (c) => typeof c === 'string' && NONCE_RE.test(c);
// The proof names the port it was asked on (P95). A program on one port could
// pass /auth on to this user's server on another, show the answer as its own
// and then say anything: the proof covered the nonce only. The port is part of
// the client's nonce, not of the MAC, because of the peers from before: a
// server from before reads the nonce as it read every nonce and proves itself,
// and a client from before sends 24 characters, which never read as a port
// here (the pattern needs 30), and is answered as before. A second MAC with
// the port in it could not do both: a client that still took the old one from
// an old server would take it from a program that asks a new server for it.
// What stays open, and can't be closed from the client: a client from before,
// and a new one while this user's server on the other port is from before.
// Whatever follows the last -port- is the port's name, and it must be this
// server's number: with digits only there, a port spelled 019521 (which dials
// 19521) read as a nonce from before, and was proven on every port (review).
const PORT_NONCE_RE = /^[A-Za-z0-9_-]{24,}-port-(.*)$/;
export const portNonce = (port) => `${nonce()}-port-${port}`;
export const otherPort = (c, port) => {
  const m = typeof c === 'string' && PORT_NONCE_RE.exec(c);
  return !!m && Number(m[1]) !== Number(port);
};

// Owner and mode of one path: null when missing; throws when another OS user
// owns it (nothing here can repair that).
function inspect(p) {
  let st;
  try {
    st = fs.statSync(p);
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  if (posix && st.uid !== process.getuid())
    throw new LocalAuthError('unsafe', `${p} belongs to another OS user, so it can't hold this user's chrome-bridge key — remove it (or ask its owner to), then: node ${CLI} start`);
  return { open: posix && (st.mode & 0o077) !== 0 };
}

// Server side: the key, created on first use. A folder or file other OS users
// could read gets locked down and a NEW key — the old one may have leaked.
export function ensureKey(dir = stateDir()) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, 'key');
  const d = inspect(dir);
  const f = inspect(file);
  if (d.open) fs.chmodSync(dir, 0o700);
  if (f && (f.open || d.open || !KEY_RE.test(fs.readFileSync(file, 'utf8')))) fs.rmSync(file);
  try {
    fs.writeFileSync(file, b64u(crypto.randomBytes(32)), { flag: 'wx', mode: 0o600 });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e; // EEXIST: a concurrent start created it first — use theirs
  }
  return fs.readFileSync(file, 'utf8');
}

// Client side: read only. A key other users could read can't vouch for anything.
// This user's server replaces such a key at every request, before the client
// reads it: one that is still open means another program answered, so the step
// is the one for an unproven program, never `stop` (the same check refuses it).
export function readKey(dir = stateDir(), port = 9333) {
  const file = join(dir, 'key');
  const d = inspect(dir);
  const f = d && inspect(file);
  if (!f) return null;
  if (d.open || f.open) throw new LocalAuthError('unsafe', `${file} is readable by other OS users, and the program on the port did not replace it as this user's chrome-bridge server does — a server started now does. Next: ${SEE_HOLDER(port)}, quit it, then run node ${CLI} start`);
  const key = fs.readFileSync(file, 'utf8');
  return KEY_RE.test(key) ? key : null;
}

// Server side: issue single-use challenges and check signed requests.
// port: the one this server listens on. Without it no nonce that names a port is answered.
export function createGuard(dir = stateDir(), port) {
  const pending = new Map(); // server nonce → { key, exp }
  return {
    // null for a malformed client nonce, and for one that was asked on another port (→ 400)
    challenge(cn) {
      if (typeof cn !== 'string' || !NONCE_RE.test(cn) || otherPort(cn, port)) return null;
      // Re-read every time: a key deleted under a running server comes back,
      // and a rotated one is used from the next request on.
      const key = ensureKey(dir);
      const s = nonce();
      pending.set(s, { key, exp: Date.now() + CHALLENGE_TTL_MS });
      if (pending.size > MAX_CHALLENGES) pending.delete(pending.keys().next().value);
      return { s, p: mac(key, 'server', cn, s) };
    },
    verify(header, method, url, rawBody) {
      const [s, m] = String(header || '').split('.');
      const entry = s && pending.get(s);
      if (!entry) return false;
      pending.delete(s);
      return entry.exp > Date.now() && same(m, mac(entry.key, 'cli', s, `${method} ${url}`, bodyHash(rawBody)));
    },
  };
}

export const UNAUTHENTICATED =
  `not authenticated — local requests must be signed with this OS user's chrome-bridge key. Use node ${CLI} <command> (it signs automatically); a raw HTTP client can import bridgeFetch from localauth.mjs`;

// Node 24 throws out of fetch's own write when the other side reset the
// connection as it was made (nodejs/undici#6075): no promise carries that
// error, so a program that did so, or this user's own server as it exits,
// ended the CLI with a stack from node:net. Every read of the port goes
// through here: while one is in flight that error is caught and handed to it
// as a plain failed request. One listener for all of them (a caller may run
// many at once). Any other uncaught error ends the process as it would have,
// unless the program that imported this file has a handler of its own: then
// that one decides (and it is called for this error too, as every listener is).
const readsInFlight = new Set();
const onUncaught = (e) => {
  if (e?.syscall === 'setTypeOfService') for (const reject of readsInFlight) reject(e);
  else if (process.listenerCount('uncaughtException') === 1) {
    console.error(e);
    process.exit(1);
  }
};
export async function portFetch(url, init) {
  const proxied = viaProxy(Number(/^http:\/\/127\.0\.0\.1:(\d+)/.exec(url)?.[1]));
  if (proxied) throw proxied;
  let reject;
  const reset = new Promise((_, r) => (reject = r));
  if (!readsInFlight.size) process.on('uncaughtException', onUncaught);
  readsInFlight.add(reject);
  try {
    return await Promise.race([fetch(url, init), reset]);
  } finally {
    readsInFlight.delete(reject);
    if (!readsInFlight.size) process.off('uncaughtException', onUncaught);
  }
}

// NODE_USE_ENV_PROXY=1 or --use-env-proxy (Node 22.21 and 24) makes fetch send
// every request to the proxy in HTTP_PROXY, one for 127.0.0.1 too unless
// NO_PROXY names it (measured): every command then said "holds the port and
// does not answer … quit it" of a healthy server, and the server's read of
// its own port went there as it started (P110). Refused before anything is
// sent, so every read of the port takes it. Whether the switch is on is
// Node's call (its fetch then goes through an EnvHttpProxyAgent; 18 and 20
// have none). NO_PROXY counts only in the spellings Node 22 and 24 both take
// (measured: they read `a,*` and `1` differently): `*`, 127.0.0.1, or a
// `.` or `*.` ending of it, each with no port or this one. Any other is
// refused, and the step works on both.
export function viaProxy(port, env = process.env) {
  const proxy = env.http_proxy !== undefined ? 'http_proxy' : 'HTTP_PROXY';
  const skip = env.no_proxy !== undefined ? 'no_proxy' : 'NO_PROXY';
  const list = env[skip] ?? '';
  if (globalThis[Symbol.for('undici.globalDispatcher.1')]?.constructor?.name !== 'EnvHttpProxyAgent' || !env[proxy] || list === '*') return null;
  const named = list.split(/[,\s]/).some((entry) => {
    const [, host, at] = /^(.+?)(?::(\d+))?$/.exec(entry.toLowerCase()) ?? [];
    return !!host && (!at || Number(at) === port) && (host === '127.0.0.1' || (/^\*?\../.test(host) && '127.0.0.1'.endsWith(host.replace(/^\*/, ''))));
  });
  return named ? null : new LocalAuthError('proxy', `this Node sends its requests through the proxy in ${proxy} (NODE_USE_ENV_PROXY=1 or --use-env-proxy), and ${skip} does not name 127.0.0.1, so nothing was sent to 127.0.0.1:${port}. Next: add 127.0.0.1 to ${skip} (${skip}=127.0.0.1, or ,127.0.0.1 at the end of its list), then run the command again`);
}

// Client side: fetch(base + path, init), signed — and only after the server
// proved it holds this user's key. Of the read that asks for the proof, a
// failure passes unchanged when the connection was refused: nothing listens
// on the port, and every caller reads that as "not running". A connection
// this program could not make for another reason says nothing about the port:
// a sandbox with no local network fails `connect` with EPERM against a healthy
// server, and "bridge server not running — start it" sent an agent to start a
// second one, while `stop` said "stopped (nothing was running)" (P96). That
// one, and a port that is no port number, are a LocalAuthError with their own
// words. Every other failure is a program on
// the port, and a LocalAuthError with the step (P91): one that took the
// connection and hung up, or is not a web server, read as "nothing there", so
// `health` said "not running", `stop` said "stopped (nothing was running)" and
// `start` started a server onto the taken port. A failure of the signed
// request after the proof passes unchanged too: that server proved itself.
// (A reset can carry the name of the connect call, on Node 24 after the error
// above: that one is the program's doing.)
// (A host with two addresses, such as localhost, fails with one error for all
// tries: the name of the call is on each of them, not on the whole. bridgeFetch
// dials no such host since P104; the read stays for a system that tries twice.)
const neverConnected = (e) =>
  e?.cause?.code === 'ECONNREFUSED' || e?.cause?.code === 'ERR_INVALID_URL' || ((e?.cause?.syscall === 'connect' || (e?.cause?.errors?.length > 0 && e.cause.errors.every((x) => x?.syscall === 'connect'))) && e.cause.code !== 'ECONNRESET');
// Of those, the one that says "nothing listens there". (An address that is no
// URL read so too, while bridgeFetch still took a base of any shape.)
const refused = (e) => e?.cause?.code === 'ECONNREFUSED' || e?.cause?.code === 'ERR_INVALID_URL';
// This user's own server drops a connection too, for a moment while it exits
// (`stop`, then `start` right behind it: the connection lands on a process
// that is going away). So the read asks again, twice: the port of a server
// that left refuses by then, and a program that holds it hangs up every time.
const HANGUP_RETRIES = 2;
const HANGUP_PAUSE_MS = 150;
// On Node 18 and 20 that dropped connection never settles the request, so it
// ends at the limit. One short read more before the sentence, for the same
// reason: a server that left refuses it, a program that never answers does not.
const RECHECK_MS = 1000;
// The port a text names, as the URL reads it (it drops a tab or a line end,
// and 019521 dials 19521); a LocalAuthError for one that is none. The CLI's
// reads and the server's own listen both take BRIDGE_PORT through here: the
// server read it with Number(), so "9333 ", +9333, 9333.0 and 0x2475 listened
// on 9333 while every command in the same shell said "is no port number", and
// 65536 or abc ended it with a RangeError's stack in server.log (P102).
// Spaces around the value are dropped, and nothing else is: cmd.exe's
// `set BRIDGE_PORT=9333 && node …` keeps the space before &&, and that line
// is how a Windows user sets a variable (P103).
export function portOf(text) {
  const said = String(text).replace(/[\t\r\n]/g, '').replace(/^ +| +$/g, '');
  const port = /^\d+$/.test(said) ? Number(said) : NaN;
  if (!(port >= 1 && port <= 65535))
    throw new LocalAuthError('badport', `${JSON.stringify(said)} is no port number (a port is 1 to 65535), so no bridge server was asked. Next: set BRIDGE_PORT to the bridge server's port, or unset it for 9333, then run the command again`);
  return port;
}

// Node 18.0's fetch says nothing about why a connection failed: the cause has
// no code and no name of the call (its message is "[object Object]"; 18.1 is
// the first that names them, measured). A free port then read as a program
// that hangs up, so every command said "holds the port … quit it" and `start`
// could not start (P101). When the cause names no code, one plain connection
// to the port says what fetch did not: its error becomes the cause (a refusal
// is "nothing listens", one the system did not allow has its sentence), and a
// connection that is made, or no word in 5 s, leaves the failure as it was: a
// program is there. (The limit is the read's own, not a second: a system that
// takes a second or two to say "refused" on its own address, as Windows is
// said to, would never get to say it; a port that listens answers at once.)
// Other failures name no code either, on every Node: an answer that is no
// HTTP on Node 24, a redirect that leads nowhere. The look connects there and
// changes nothing. (A port fetch will not dial is read before the look: badPort.)
const connectError = (host, port) =>
  new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (e) => (socket.destroy(), resolve(e));
    socket.once('connect', () => done(null)).once('error', done).setTimeout(AUTH_TIMEOUT_MS, () => done(null));
  });
// A port Node's fetch will not dial: the ports browsers block (6000, 10080,
// 5060, 2049, 6665 to 6669 and many below 1024, port 1 among them). fetch
// fails there with "bad port" and no code before anything is sent (Node 18.0
// to 24, measured), while `listen` takes the port. The plain connection above
// then found this user's own server, so every command said "the program on
// 127.0.0.1:6000 holds the port … quit it", `start` left the server it had
// started running and `stop` refused: only `kill` ended it (P107). Read
// before that look, with words of its own, so `start` refuses before it starts
// anything; the server makes the same read of its own port as it starts.
// The step is to unset the variable first (the extension connects to 9333
// only); the port it offers is one fetch does dial (the selftest asks it), and
// it names no range: "a port from 1024 to 65535" named 6000 and 10080 as good
// ones. held: a program listens on the port, which may be the server an older
// `start` left there. No command can stop that one, so the step starts with
// who holds the port (review: `stop` there led to "set BRIDGE_PORT to another
// port", and then to "stopped (nothing was running)" while it ran on).
export const OTHER_PORT = 'unset BRIDGE_PORT (the extension connects to 9333 only), or set it to another port (for example 19333)';
export const badPort = (e, port, held = false) =>
  e?.cause?.message === 'bad port'
    ? new LocalAuthError(
        'badport',
        `port ${port} is one Node refuses to connect to, as browsers do (a port kept for another service), so no bridge server was asked, and one there could not be reached. ${held ? `A program listens there now, and if it is a bridge server that an older version started, no command can stop it. Next: ${SEE_HOLDER(port)}, quit it if it is a bridge server, then ${OTHER_PORT}, and run the command again` : `Next: ${OTHER_PORT}, then run the command again`}`
      )
    : null;
export async function bridgeFetch(base, path, init = {}, dir = stateDir()) {
  // The port: all that follows the host. "9333:8" is no port either: the URL
  // did not parse, and that read as "not running" (review).
  const scheme = /^https?:\/\//.exec(base)?.[0] ?? '';
  const named = base.slice(scheme.length);
  const at = named.indexOf(':');
  // http://127.0.0.1:<port> only, spelled so (P104). The bridge server listens
  // nowhere else and speaks plain HTTP, and the proof names a port, not an
  // address: under any other name (localhost too, which is two addresses) the
  // program that answers may be another one. Refused before anything is
  // dialed, and what is dialed below is built from the parts checked here,
  // never from the text as given.
  if (scheme !== 'http://' || (at < 0 ? named : named.slice(0, at)) !== '127.0.0.1')
    throw new LocalAuthError('badhost', `bridgeFetch dials http://127.0.0.1:<port> only (plain HTTP, on the one address a bridge server listens on), and ${JSON.stringify(base)} is not that, so no bridge server was asked. Next: dial 127.0.0.1 — bridgeFetch('http://127.0.0.1:9333', '/cmd', …)`);
  // The base ends at the port: one with a "/" behind it, or with no port,
  // was sent to BRIDGE_PORT, which bridgeFetch never reads (P110).
  let port;
  try {
    port = portOf(at < 0 ? '' : named.slice(at + 1));
  } catch {
    throw new LocalAuthError('badhost', `bridgeFetch takes the base as http://127.0.0.1:<port>, the port number and nothing after it, and ${JSON.stringify(base)} is not that, so no bridge server was asked. Next: bridgeFetch('http://127.0.0.1:9333', '/cmd', …), with the port your bridge server listens on (9333 unless it was started with BRIDGE_PORT)`);
  }
  const where = `127.0.0.1:${port}`;
  // A path starts with "/", or it would be read as part of the address.
  if (!String(path).startsWith('/'))
    throw new LocalAuthError('badhost', `bridgeFetch takes a path that starts with "/", and ${JSON.stringify(path)} does not, so no bridge server was asked. Next: bridgeFetch('http://${where}', ${JSON.stringify('/' + path)}, …)`);
  base = `http://${where}`;
  // The nonce names the number, as the server reads its own, not the spelling of BRIDGE_PORT.
  const cn = portNonce(port);
  const next = `so nothing was sent to it. Next: ${SEE_HOLDER(port)}, quit it, then run node ${CLI} start`;
  let a;
  for (let hangups = 0, ms = AUTH_TIMEOUT_MS; ; ) {
    // A caller's own limit stands (the one there is, is shorter). A timer of
    // our own, not AbortSignal.timeout: that one does not keep the process alive,
    // and on Node 18 a connection the program closed at once left nothing that
    // did, so the CLI ended with no word at all (exit 13).
    const limit = init.signal ? null : new AbortController();
    const timer = limit && setTimeout(() => limit.abort(), ms);
    try {
      // No redirect is followed: a web server on the port that sent this read
      // to an address where nothing listens read as a free port (the refusal
      // was the second address's), so `start` started a server onto it (review).
      const r = await portFetch(`${base}/auth?c=${cn}`, { signal: init.signal ?? limit.signal, redirect: 'manual' });
      a = await r.json().catch((e) => {
        if (limit?.signal.aborted) throw e;
        return null;
      });
      break;
    } catch (e) {
      if (e instanceof LocalAuthError) throw e; // viaProxy: nothing was sent
      clearTimeout(timer); // the look below has its own limit
      if (badPort(e, port)) throw badPort(e, port, !(await connectError('127.0.0.1', port))); // fetch dialed nothing: the look only says whether a program listens there
      if (!limit?.signal.aborted && !init.signal?.aborted && e?.cause && !e.cause.code) e.cause = (await connectError('127.0.0.1', port)) ?? e.cause;
      if (limit?.signal.aborted) {
        if (ms === RECHECK_MS) throw new LocalAuthError('silent', `the program on ${where} holds the port and does not answer (no reply in ${AUTH_TIMEOUT_MS / 1000} s), ${next}`);
        ms = RECHECK_MS;
      } else if (init.signal?.aborted || refused(e)) throw e;
      else if (neverConnected(e)) {
        const code = e.cause.code;
        // EPERM, EACCES: the system said no (macOS's sandbox, measured on Node 18 to 24).
        // Any other: no way to the address from here, and why is a guess (a
        // sandbox whose loopback is down; not measured). A sandbox with a
        // loopback of its own that is up refuses like a free port: that one
        // can't be told apart here, and still reads "not running".
        const denied = code === 'EPERM' || code === 'EACCES';
        throw new LocalAuthError(
          'blocked',
          `this program ${denied ? 'is not allowed to' : 'could not'} connect to ${where} (${code}), so the bridge server was not asked — it may be running. Next: run the command where local connections ${denied ? 'are allowed (outside the sandbox' : 'work (if this is a sandbox: outside it'}, or with ${where} allowed in it)`
        );
      }
      else if (hangups++ < HANGUP_RETRIES) await new Promise((r) => setTimeout(r, HANGUP_PAUSE_MS));
      else throw new LocalAuthError('silent', `the program on ${where} holds the port and does not answer like a chrome-bridge server (it closed the connection, or it is not a web server), ${next}`);
    } finally {
      clearTimeout(timer);
    }
  }
  let key;
  try {
    key = readKey(dir, port);
  } catch (e) {
    if (e instanceof LocalAuthError) throw e;
    // The key folder could not be read (a sandbox that hides it, a wrong
    // owner). Something answered on the port, so no caller may take this for
    // "not running" (stop said "nothing was running", exit 0).
    throw new LocalAuthError('unreadable', `can't read this OS user's chrome-bridge key (${e.message}), so the bridge on port ${port} was not checked — it may be running. Give this user access to that folder, then run node ${CLI} health again`);
  }
  if (!key || typeof a?.s !== 'string' || !same(a.p, mac(key, 'server', cn, a.s))) {
    // The step below works, so it must not be taken for the one cause where
    // the server is this user's own and healthy: a CLI that reads another key folder.
    const otherFolder = process.env.BRIDGE_STATE_DIR ? " BRIDGE_STATE_DIR is set here, so this CLI reads its key from another folder than a server started without it: if the server is yours, run the CLI with the server's value instead of quitting it." : '';
    throw new LocalAuthError(
      'unverified',
      // No `stop && start` here: stop is refused by the same check, so the start after && never ran (P80).
      `the program on ${where} couldn't prove it is this OS user's chrome-bridge server, so nothing was sent to it.${otherFolder} Next: ${SEE_HOLDER(port)}, quit it, then run node ${CLI} start`
    );
  }
  const method = (init.method || 'GET').toUpperCase();
  const header = `${a.s}.${mac(key, 'cli', a.s, `${method} ${path}`, bodyHash(init.body))}`;
  // No redirect is followed here either: this user's server sends none, and
  // one would take the signed request to an address nobody checked.
  return portFetch(base + path, { ...init, redirect: 'manual', headers: { ...init.headers, 'x-bridge-auth': header } });
}

// Checkouts that started a server with this key folder — uninstall removes the
// folder only once no other checkout still uses it.
export function registerCheckout(repo, dir = stateDir()) {
  const file = join(dir, 'checkouts.json');
  const list = new Set(listCheckouts(dir));
  if (list.has(repo)) return;
  list.add(repo);
  fs.writeFileSync(file, JSON.stringify([...list], null, 1) + '\n', { mode: 0o600 });
}
export function listCheckouts(dir = stateDir()) {
  try {
    const list = JSON.parse(fs.readFileSync(join(dir, 'checkouts.json'), 'utf8'));
    return Array.isArray(list) ? list.filter((p) => typeof p === 'string') : [];
  } catch {
    return [];
  }
}
