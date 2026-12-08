// Fixture server for the stress suite: static files + CORS JSON endpoints + a
// hand-rolled WebSocket echo (the repo has no deps, so no `ws` package).
// Usage: node server.mjs   (port 9334; BRIDGE_PORT-style env not supported —
// net.html hardcodes 9334 like the bridge hardcodes 9333.)
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = 9334;
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const EXTENSION = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'extension');
const MIME ={ '.html': 'text/html', '.js': 'text/javascript', '.png': 'image/png' };
// run.sh reuses a server already on :9334 — one started before an edit here
// serves stale routes and new checks fail as 404s that read like a product
// regression. It compares this hash with the file on disk and restarts. The
// fixtures folder rides along: one started from a worktree that was removed
// since serves 404 for every page, with the same code.
const VERSION = crypto.createHash('sha256').update(fs.readFileSync(fileURLToPath(import.meta.url))).digest('hex') + ' ' + FIXTURES;

const server = http.createServer((req, res) => {
  const cors = { 'Access-Control-Allow-Origin': '*' };
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
  if (req.url === '/api/version') {
    res.writeHead(200, { 'Content-Type': 'text/plain', ...cors });
    return res.end(VERSION);
  }
  if (req.url === '/api/data') {
    res.writeHead(200, { 'Content-Type': 'application/json', ...cors });
    return res.end(JSON.stringify({ ok: true, items: [1, 2, 3] }));
  }
  // #64/#65: a path long enough to outrun net's old flat 100-char URL cut
  // (the id sat past it) and a body big enough to hit the 1500-char --body
  // cap (the marker must name the tail it dropped).
  if (req.url.startsWith('/api/items/')) {
    res.writeHead(200, { 'Content-Type': 'application/json', ...cors });
    return res.end(JSON.stringify({ ok: true, id: req.url.split('/').pop(), blob: 'b'.repeat(2200) }));
  }
  if (req.url.startsWith('/api/slowcommit')) {
    // Fixed (?ms=, default 1500, cap 6000), unlike /api/slow's SLOW_MS: the
    // point is a commit that lands AFTER the click observer (350ms) and the
    // --diff settle — the bridge waits up to 8s for it, so CI slowness can't
    // break it.
    const q = new URL(req.url, 'http://x').searchParams;
    // ?slowload: commits at once, load event 9s later (past the 8s waits).
    if (q.has('slowload')) {
      res.writeHead(200, { 'Content-Type': 'text/html', ...cors });
      res.write('<!doctype html><title>slowcommit landed</title><h1>landed</h1>' + (q.has('same') ? '<form method="post"><button id="again">again</button></form>' : ''));
      setTimeout(() => res.end(), 9000);
      return;
    }
    setTimeout(() => {
      // ?nocontent: Chrome drops the pending navigation without committing.
      if (q.has('nocontent')) { res.writeHead(204, cors); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'text/html', ...cors });
      // ?same: a page whose form POSTs back to its own URL (same-URL commit).
      res.end('<!doctype html><title>slowcommit landed</title><h1>landed</h1>' + (q.has('same') ? '<form method="post"><button id="again">again</button></form>' : ''));
    }, Math.min(Number(q.get('ms')) || 1500, 6000));
    return;
  }
  if (req.url === '/api/slow') {
    // SLOW_MS: CI sets 100 — the 800ms default + CI slowness outruns the 3s
    // --diff settle window, and issue55's nav verdict can't land in time.
    setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'application/json', ...cors });
      res.end(JSON.stringify({ ok: 'slow' }));
    }, Number(process.env.SLOW_MS) || 800);
    return;
  }
  // Strip the query — the suite's ?x=… tab disambiguators are URL decoration,
  // not path (file:// ignores them; without this every ?x= URL 404'd in CI).
  const rel = (req.url.split('?')[0].replace(/^\/+/, '') || 'static.html').replace(/^fixtures\//, '');
  // P53: the real toolbar popup (extension/popup.html and popup.js, read on
  // each request) with fixtures/popupstub.js in front of popup.js as its
  // `chrome`. Under /fixtures/ so the suite's sweep and cleanup see its tabs.
  if (rel.startsWith('realpopup/')) {
    const name = rel.slice('realpopup/'.length);
    if (name === 'popup.html') {
      const html = fs.readFileSync(path.join(EXTENSION, 'popup.html'), 'utf8');
      const tag = '<script src="popup.js"></script>';
      // A popup.html that loads its script another way must fail the section by name, not draw an empty page.
      if (!html.includes(tag)) { res.writeHead(500, { 'Content-Type': 'text/plain' }); return res.end('extension/popup.html no longer has ' + tag + ': update test/stress/server.mjs'); }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end(html.replace(tag, '<script src="stub.js"></script>\n' + tag));
    }
    const from = name === 'stub.js' ? path.join(FIXTURES, 'popupstub.js') : ['popup.js', 'setup-prompt.txt'].includes(name) ? path.join(EXTENSION, name) : null;
    if (!from) { res.writeHead(404); return res.end('nope'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(from)] || 'text/plain' });
    return fs.createReadStream(from).pipe(res);
  }
  const file = path.join(FIXTURES, rel);
  if (!file.startsWith(FIXTURES) || !fs.existsSync(file)) { res.writeHead(404, cors); return res.end('nope'); }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'text/plain' });
  fs.createReadStream(file).pipe(res);
});

// --- minimal WebSocket echo (text frames only, client-masked, as browsers send)
server.on('upgrade', (req, socket) => {
  if (req.url !== '/echo') return socket.destroy();
  const key = req.headers['sec-websocket-key'];
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  let buf = Buffer.alloc(0);
  socket.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]);
    while (true) {
      if (buf.length < 2) return;
      const opcode = buf[0] & 0x0f;
      let len = buf[1] & 0x7f, off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      if (buf.length < off + 4 + len) return;
      const mask = buf.subarray(off, off + 4);
      const payload = Buffer.alloc(len);
      for (let i = 0; i < len; i++) payload[i] = buf[off + 4 + i] ^ mask[i % 4];
      buf = buf.subarray(off + 4 + len);
      if (opcode === 8) return socket.end(); // close
      if (opcode === 9) { socket.write(Buffer.from([0x8a, payload.length])); socket.write(payload); continue; } // ping → pong
      // ponytail: text frames only — binary/fragmented frames never come from these fixtures
      const text = 'echo:' + payload.toString('utf8');
      const head = text.length < 126
        ? Buffer.from([0x81, text.length])
        : Buffer.from([0x81, 126, (text.length >> 8) & 0xff, text.length & 0xff]);
      socket.write(Buffer.concat([head, Buffer.from(text)]));
    }
  });
});

server.listen(PORT, () => console.log('stress fixtures on http://localhost:' + PORT));
