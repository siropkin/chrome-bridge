// P53: the stand-in for the extension around the REAL popup. server.mjs serves
// extension/popup.html at /fixtures/realpopup/popup.html with this file put in
// front of extension/popup.js, so the popup's own code draws the page. The
// state comes from ?pp=<name>: what the worker answers (bridge-state, about,
// the log settings) and what /health answers. Nothing here reaches the live
// bridge: /health on 9333 is answered here too.
// window.popupView() is what the suite reads: the status line and its dot, the
// parts on screen, and the texts a person reads.
(() => {
  const VERSION = '9.9.9'; // the manifest's, as getManifest() hands it to the popup
  const HUB = 'https://cloud-bridge.ivan-seredkin.workers.dev';
  const unpaired = { paired: false, enabled: false, hub: HUB };
  const cloudUp = (login) => ({ paired: true, enabled: true, connected: true, hub: HUB, ...(login ? { login } : {}) });
  const local = { count: 0, active: false, connected: true, profile: 'poplar', local: true };
  const down = { count: 0, active: false, connected: false, profile: 'poplar', local: true };
  const inStep = { v: VERSION, disk: VERSION, repo: '/Users/someone/chrome-bridge' };
  const STATES = {
    // the worker has not answered yet, /health has: only the popup's wait for
    // its own worker keeps "Checking…" (another profile's seat is no answer)
    checking: { state: 'never' },
    // this profile's link is up, the bridge runs this extension's version
    ready: { state: { ...local, cloud: unpaired }, about: inStep },
    // no helper on this computer, no cloud link: the setup card and the door
    door: { state: { ...down, cloud: unpaired }, health: 'down' },
    // a Cloud Bridge code waits for the person's confirm
    pairing: { state: { ...down, cloud: { paired: false, enabled: false, hub: HUB, pairing: { code: 'WDJB-MJHT', verificationUri: HUB + '/pair?code=WDJB-MJHT' } } }, health: 'down' },
    // cloud only, with and without the account's name (a hub that sends none)
    cloudnamed: { state: { ...down, cloud: cloudUp('octocat') }, health: 'down' },
    cloudanon: { state: { ...down, cloud: cloudUp() }, health: 'down' },
    // local and cloud, with the name (P113)
    both: { state: { ...local, cloud: cloudUp('octocat') }, about: inStep },
    // the bridge on disk is another version than this extension
    update: { state: { ...local, cloud: unpaired }, about: { ...inStep, v: '9.9.8', disk: '9.9.8' } },
  };
  const s = STATES[new URLSearchParams(location.search).get('pp')] || STATES.checking;
  const never = () => new Promise(() => {});
  window.popupSent = []; // every message the popup sent the worker, by type
  window.chrome = window.chrome || {};
  chrome.runtime = {
    getManifest: () => ({ version: VERSION }),
    getURL: (p) => new URL(p, location.href).href, // setup-prompt.txt, served next to the popup
    sendMessage: async (m) => {
      popupSent.push(m.type + (m.action ? ':' + m.action : ''));
      if (m.type === 'bridge-state') return s.state === 'never' ? never() : structuredClone(s.state);
      if (m.type === 'diagnostics' && m.action === 'about') return s.about ? { ok: true, result: s.about } : { ok: false, error: 'the local link is down' };
      if (m.type === 'diagnostics') return { ok: true, result: { enabled: false, limitMiB: 10, bytes: 0, directory: '/Users/someone/.chrome-bridge/logs' } };
      return { ok: false, error: 'not in the stub: ' + m.type };
    },
  };
  chrome.tabs = { query: async () => [{ id: 4242, url: location.href }] };
  const realFetch = window.fetch.bind(window);
  window.fetch = (url, init) => {
    if (!String(url).startsWith('http://127.0.0.1:9333/')) return realFetch(url, init);
    if (s.health === 'down') return Promise.reject(new TypeError('Failed to fetch'));
    return Promise.resolve(new Response(JSON.stringify({ ok: true, extension: true }), { headers: { 'Content-Type': 'application/json' } }));
  };
  const PARTS = ['main', 'settings-view', 'profile', 'update', 'setup-card', 'cloud-door', 'cloud-wait', 'off-card', 'ask-card', 'idle', 'release-tab', 'cloud-pair-row', 'cloud-code', 'cloud-paired', 'rate'];
  const text = (id) => document.getElementById(id).textContent.replace(/\s+/g, ' ').trim();
  window.popupView = () =>
    [
      'status=' + text('status-text'),
      'dot=' + document.getElementById('status-dot').className,
      'shown=' + PARTS.filter((id) => document.getElementById(id).checkVisibility()).join(','),
      'profile=' + text('profile-name'),
      'wait=' + text('cloud-wait-text'),
      'update=' + text('update-text'),
      'cloud=' + text('cloud-status') + (document.getElementById('cloud-enabled').checked ? ' [on]' : ' [off]'),
      'local=' + text('local-status'),
      'logs=' + text('logging-status'),
      'sent=' + popupSent.join(','),
    ].join(' | ');
})();
