// Reach what the bridge refuses on purpose, through Chrome's debugging port
// (CI and test/stress/linux/run.sh start Chrome with --remote-debugging-port):
// the extension's own service worker and its own windows (P53b's fake-hub
// checks: the real question window, the real pairing).
// Usage (CDP_PORT, default 9222):
//   node test/stress/cdp.mjs sw '<expression>'             evaluate in the worker, print the value as JSON
//   node test/stress/cdp.mjs page <url part> '<expression>' the same in a page whose address holds <url part> (waits up to 10 s for it)
//   node test/stress/cdp.mjs click <url part> <selector>    a trusted click (Input.dispatchMouseEvent) on the element's center
//   node test/stress/cdp.mjs gone <url part>                wait up to 10 s until no page's address holds <url part>
// The worker is this checkout's extension (its unpacked id), never another
// extension's or another checkout's that happens to be loaded.
// Exit 1 with the reason on stderr when there is no such target or the expression threw.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { unpackedId } from '../../nativehost.mjs';

const port = process.env.CDP_PORT || 9222;
const WORKER = `chrome-extension://${unpackedId(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'extension'))}/background.js`;
const [mode, a, b] = process.argv.slice(2);
const die = (why) => {
  console.error(why);
  process.exit(1);
};
const list = () => fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());
let target;
for (let i = 0; i < 40 && !target; i++) {
  if (i) await new Promise((r) => setTimeout(r, 250));
  const all = await list().catch(() => die(`no Chrome debugging port on 127.0.0.1:${port}`));
  const page = all.find((t) => t.type === 'page' && t.url.includes(a));
  if (mode === 'gone') {
    if (!page) process.exit(0);
    continue;
  }
  target = mode === 'sw' ? all.find((t) => t.type === 'service_worker' && t.url === WORKER) : page;
  if (mode === 'sw') break;
}
if (mode === 'gone') die(`a page whose address holds ${a} is still open after 10 s`);
if (!target) die(mode === 'sw' ? `no service worker of this checkout's extension (${WORKER}) on Chrome's debugging port` : `no page whose address holds ${a}`);
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = () => j(die('could not attach to ' + target.url)))));
ws.onclose = () => die(target.url + ' closed before it answered');
let n = 0;
const call = (method, params = {}) =>
  new Promise((resolve) => {
    const id = ++n;
    ws.addEventListener('message', function h(e) {
      const m = JSON.parse(e.data);
      if (m.id !== id) return;
      ws.removeEventListener('message', h);
      resolve(m);
    });
    ws.send(JSON.stringify({ id, method, params }));
  });
const evaluate = async (expression) => {
  const m = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (m.error || m.result?.exceptionDetails) die('threw: ' + JSON.stringify(m.error || m.result.exceptionDetails.exception?.description || m.result.exceptionDetails.text));
  return m.result.result.value;
};
if (mode === 'click') {
  const at = await evaluate(`(() => { const r = document.querySelector(${JSON.stringify(b)})?.getBoundingClientRect(); return r && { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  if (!at) die(`no ${b} in ${target.url}`);
  for (const type of ['mousePressed', 'mouseReleased']) await call('Input.dispatchMouseEvent', { type, x: at.x, y: at.y, button: 'left', clickCount: 1 });
  console.log('clicked ' + b);
} else console.log(JSON.stringify(await evaluate(mode === 'sw' ? a : b)) ?? 'undefined');
process.exit(0);
