import { test } from 'node:test';
import assert from 'node:assert/strict';
import { driftWarnings, updateTarget, versionNewer } from '../drift.mjs';
import { CLI, shellPath } from '../localauth.mjs';

// The CLI's path as the server hands it over (localauth.mjs CLI): every fix
// in a warning is a command that runs from any folder (P67).
const base = { bootVersion: '1.30.6', diskVersion: '1.30.6', serverStale: false, manifestVersion: '1.30.6', extMtime: 0, seats: [], cli: '/opt/cb/cli.mjs' };

test('a pulled-but-not-restarted server warns, globally', () => {
  const w = driftWarnings({ ...base, diskVersion: '1.30.7' });
  assert.equal(w.length, 1);
  assert.equal(w[0].pid, null);
  assert.match(w[0].text, /runs 1\.30\.6 code but its checkout now has 1\.30\.7 — restart it: `node \/opt\/cb\/cli\.mjs update` \(or `node \/opt\/cb\/cli\.mjs stop && node \/opt\/cb\/cli\.mjs start`\)$/);
  const same = driftWarnings({ ...base, serverStale: true });
  assert.match(same[0].text, /server code on disk changed after this server started — restart it: `node \/opt\/cb\/cli\.mjs stop && node \/opt\/cb\/cli\.mjs start`$/);
});

test('store seats: newer and older than the checkout both point at update', () => {
  const seats = [
    { pid: 'a', name: 'oak', v: '1.30.7', install: 'store' },
    { pid: 'b', name: 'elm', v: '1.30.5', install: 'store' },
    { pid: 'c', name: 'ash', v: '1.30.6', install: 'store' },
  ];
  const w = driftWarnings({ ...base, seats });
  assert.equal(w.length, 2);
  assert.deepEqual(w.map((x) => x.pid), ['a', 'b']);
  assert.match(w[0].text, /extension 1\.30\.7 \(Chrome Web Store, profile oak\) is newer than this bridge download \(1\.30\.6\) — run `node \/opt\/cb\/cli\.mjs update`$/);
  assert.match(w[1].text, /this bridge download \(1\.30\.6\) is ahead of the Chrome Web Store extension 1\.30\.5 \(profile elm\).*: run `node \/opt\/cb\/cli\.mjs update` to match it$/);
  assert.ok(w.every((x) => !x.text.includes('extreload')));
});

test('dev seats: version mismatch beats mtime; --profile only when several are connected', () => {
  const one = driftWarnings({ ...base, seats: [{ pid: 'a', name: 'oak', v: '1.30.5', install: 'dev', boot: 1 }] });
  assert.match(one[0].text, /extension 1\.30\.5 is loaded \(profile oak\), the repo has 1\.30\.6 — run `node \/opt\/cb\/cli\.mjs extreload` \(or reload at chrome:\/\/extensions\)$/);
  const two = driftWarnings({
    ...base,
    extMtime: 10_000,
    seats: [
      { pid: 'a', name: 'oak', v: '1.30.6', install: 'dev', boot: 1 },
      { pid: 'b', name: 'elm', v: '1.30.6', install: 'dev', boot: 20_000 },
    ],
  });
  assert.equal(two.length, 1);
  assert.match(two[0].text, /code on disk changed .* `node \/opt\/cb\/cli\.mjs extreload --profile "oak"`/);
});

test('update targets: store pins to its tag, unpacked or mixed follows the branch, none refuses', () => {
  assert.deepEqual(updateTarget([{ v: '1.30.4', install: 'store' }, { v: '1.30.5', install: 'store' }]), { target: 'tag', tag: 'v1.30.5' });
  assert.deepEqual(updateTarget([{ v: '1.30.6', install: 'dev' }]), { target: 'branch' });
  const mixed = updateTarget([{ v: '1.30.6', install: 'dev' }, { v: '1.30.4', install: 'store' }]);
  assert.equal(mixed.target, 'branch');
  assert.match(mixed.note, /unpacked build loads from this checkout/);
  assert.match(updateTarget([], '/opt/cb/cli.mjs').error, /no extension connected — .* connect it first \(node \/opt\/cb\/cli\.mjs health\)$/);
});

test('update never targets a store version that is not a release number (S1: dot segments moved the download to another repo)', () => {
  const evil = updateTarget([{ v: '99./../../../../../../attacker/evil/archive/main', install: 'store' }]);
  assert.equal(evil.target, undefined);
  assert.match(evil.error, /is not a release number — nothing changed/);
  assert.ok(!evil.error.includes('attacker'), 'the version is not quoted: update may have read it from a program that proved nothing');
  assert.match(updateTarget([{ v: '1.33.1', install: 'store' }, { v: '2.0.0-x', install: 'store' }]).error, /not a release number/);
});

test('no warning names the CLI without its path, and a path with a space arrives quoted (P67)', () => {
  // An agent outside the checkout that followed "run `cli.mjs update`" got "Cannot find module".
  const cli = shellPath('/Users/a b/chrome-bridge/cli.mjs');
  assert.equal(cli, '"/Users/a b/chrome-bridge/cli.mjs"');
  assert.equal(shellPath('/opt/cb/cli.mjs'), '/opt/cb/cli.mjs');
  assert.equal(shellPath('C:\\Users\\me\\chrome-bridge\\cli.mjs'), 'C:\\Users\\me\\chrome-bridge\\cli.mjs');
  // a bracket, a quote or a ; would end the name in a shell
  for (const p of ['/Users/me/proj(old)/cli.mjs', "/Users/o'brien/cb/cli.mjs", '/tmp/x;id;/cli.mjs']) assert.equal(shellPath(p), JSON.stringify(p));
  assert.ok(CLI.replace(/^"|"$/g, '').endsWith('cli.mjs') && !/^cli\.mjs$/.test(CLI), CLI);
  const seats = [
    { pid: 'a', name: 'oak', v: '1.30.7', install: 'store' },
    { pid: 'b', name: 'elm', v: '1.30.5', install: 'store' },
    { pid: 'c', name: 'ash', v: '1.30.5', install: 'dev', boot: 1 },
    { pid: 'd', name: 'fir', v: '1.30.6', install: 'dev', boot: 1 },
  ];
  const all = [
    ...driftWarnings({ ...base, cli, diskVersion: '1.30.7', extMtime: 10_000, seats }),
    ...driftWarnings({ ...base, cli, serverStale: true }),
    { text: updateTarget([], cli).error },
  ].map((w) => w.text);
  assert.equal(all.length, 7);
  for (const text of all) {
    assert.ok(text.includes(`node ${cli} `), text);
    assert.equal(text.replaceAll(`node ${cli} `, '').includes('cli.mjs'), false, text);
  }
});

test('versionNewer compares numerically', () => {
  assert.equal(versionNewer('1.30.10', '1.30.9'), true);
  assert.equal(versionNewer('1.30.5', '1.30.5'), false);
  assert.equal(versionNewer('1.29.9', '1.30.0'), false);
});
