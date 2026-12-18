// Unit tests for the shared command grammar (extension/commands.js). It is
// loaded the way the service worker will load it: a classic script in a bare
// global (no require, process or Buffer). Objects cross the vm realm boundary,
// so comparisons go through JSON.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../extension/commands.js', import.meta.url), 'utf8');
const load = () => {
  const context = vm.createContext({});
  // fetch's URL validation needs the URL constructor. Every real host (Node,
  // a service worker) provides it as a global; a bare vm.createContext({})
  // does not — add it non-enumerable so the script can resolve the bare
  // identifier without it showing up in the "leaks no globals" check below.
  Object.defineProperty(context, 'URL', { value: URL, enumerable: false });
  vm.runInContext(source, context);
  return context;
};
const context = load();
const C = context.BridgeCommands;
const json = (v) => JSON.stringify(v);
// parse() is async (A1b: paste/upload/eval/wait take injected io) — the test
// helper awaits it so callers read the same as the A1a sync version did.
const parse = async (line, io) => JSON.parse(json(await C.parse(C.tokenize(line), io)));

test('loads as a classic script with no Node globals and publishes one frozen API', () => {
  assert.deepEqual(Object.keys(context), ['BridgeCommands'], 'the IIFE leaks no other globals into the worker scope');
  assert.ok(Object.isFrozen(C) && Object.isFrozen(C.REGISTRY) && C.REGISTRY.every((e) => Object.isFrozen(e)));
  // splitDashDash stays internal (A1b): fill/type/paste use it, but nothing
  // outside commands.js needs it anymore now that paste moved in.
  for (const k of ['GROUPS', 'GROUP_TITLES', 'REGISTRY', 'lookup', 'tokenize', 'splitLine', 'parse', 'render', 'replyWarnings', 'replayLine', 'fileName', 'TOOLS', 'toolArgv']) assert.ok(k in C, k);
  assert.ok(!('splitDashDash' in C), 'splitDashDash is not exported — nothing outside the module calls it');
  assert.doesNotThrow(() => vm.runInContext(source, context), 'a second load (worker restart path) does not collide with the first');
});

test('registry entries are well-formed and every name or alias resolves once', () => {
  const words = C.REGISTRY.flatMap((e) => [e.name, ...e.aliases]);
  assert.equal(new Set(words).size, words.length, 'names and aliases are unique');
  for (const e of C.REGISTRY) {
    assert.ok(C.GROUPS.includes(e.group), `${e.name}: group ${e.group}`);
    assert.ok(e.scope === 'browser' || e.scope === 'local-only', `${e.name}: scope ${e.scope}`);
    assert.ok(!(e.readOnly && e.destructive), `${e.name}: readOnly and destructive at once`);
    assert.ok(e.diskBound === false || (typeof e.diskBound === 'string' && e.diskBound), `${e.name}: diskBound`);
    assert.ok(e.pageCode === false || (typeof e.pageCode === 'string' && e.pageCode && !e.readOnly), `${e.name}: pageCode is false, or set on a non-readOnly command`);
    assert.ok(e.usage === e.name || e.usage.startsWith(e.name + ' '), `${e.name}: usage starts with the name`);
    for (const w of [e.name, ...e.aliases]) assert.equal(C.lookup(w), e);
    // The Cloud Bridge settings page lists browser commands by title, under their group's title.
    if (e.scope === 'browser') assert.ok(e.title && C.GROUP_TITLES[e.group], `${e.name}: a title and a group title for the settings page`);
    else assert.equal(e.title, '', `${e.name}: local-only commands never reach the settings page`);
  }
  assert.equal(C.lookup('nope'), null);
  assert.equal(C.lookup('__proto__'), null);
  assert.equal(C.lookup('constructor'), null);
});

test('pick (P116): the command line\'s own — the shared parser refuses it, no tool names it, it changes no page, and its usage is the CLI\'s', async () => {
  const e = C.lookup('pick');
  assert.equal(json([e.scope, e.group, e.readOnly, e.destructive, e.diskBound, e.pageCode, e.title, e.usage]), json(['local-only', 'Hand-off', true, false, false, false, '', 'pick <match> [--timeout ms]']));
  await assert.rejects(() => parse('pick m'), /^Error: pick is local-only — /);
  assert.ok(!C.TOOLS.some((t) => t.command === 'pick' || /\bpick </.test(t.description)), 'no Cloud Bridge tool starts it: it waits for the person at this computer');
  const cli = fs.readFileSync(new URL('../cli.mjs', import.meta.url), 'utf8');
  assert.ok(cli.includes(`\n  ${e.usage}  `), "the registry's usage is cli.mjs USAGE's synopsis");
  assert.ok(cli.includes("case 'pick': {"), 'the CLI parses it itself, as it does every local-only command');
});

test('record (backlog 33): the command line\'s own, like cookies — the shared parser refuses it, no tool names it, it changes no page and writes a file, and its usage is the CLI\'s', async () => {
  const e = C.lookup('record');
  assert.equal(json([e.scope, e.readOnly, e.destructive, e.diskBound, e.pageCode, e.usage]), json(['local-only', true, false, 'file.png', false, 'record <match> <start|stop file.png>']));
  await assert.rejects(() => parse('record m start'), /^Error: record is local-only — /);
  assert.ok(!C.TOOLS.some((t) => t.command === 'record') && !C.TOOLS.find((t) => t.name === 'chrome_batch').description.includes('record'));
  // The worker takes a picture after a step whose command is not readOnly: never after a read, never after record itself.
  assert.deepEqual(['click', 'navigate', 'fill', 'wait', 'eval'].map((w) => C.lookup(w).readOnly), [false, false, false, false, false]);
  assert.deepEqual(['snap', 'shot', 'record', 'note'].map((w) => C.lookup(w).readOnly), [true, true, true, true]);
  const cli = fs.readFileSync(new URL('../cli.mjs', import.meta.url), 'utf8');
  assert.ok(cli.includes(`\n  ${e.usage}\n`), "the registry's usage is cli.mjs USAGE's synopsis line");
  assert.ok(cli.includes("fail(`the clip is an animated PNG: give a file name that ends in .png"), 'the CLI refuses a file that is no .png before anything is sent');
});

test('parse returns the wire message plus render-only view, canonical name for aliases', async () => {
  assert.equal(json(await parse('navigate m https://a.test --diff')), json({ name: 'nav', msg: { type: 'navigate', urlMatch: 'm', url: 'https://a.test', diff: true }, view: {} }));
  assert.equal(json(await parse('tabs github')), json({ name: 'tabs', msg: { type: 'tabs' }, view: { match: 'github' } }));
  await assert.rejects(() => C.parse(['nope']), /^Error: unknown command: nope$/);
  await assert.rejects(() => C.parse(['start']), /^Error: start is local-only — it manages the bridge on the user's machine: run it there with the chrome-bridge CLI \(node <its folder>\/cli\.mjs start\)$/); // P58: no bare `node cli.mjs start`, which runs only from the checkout
});

test('tricky parsers: snap --find, the -- separator, press order, stray and extra arguments', async () => {
  assert.equal(json((await parse('snap m #scope --find the --recursive flag --diff')).msg), json({ type: 'snap', urlMatch: 'm', scope: '#scope', diff: true, href: false, find: 'the --recursive flag' }));
  await assert.rejects(() => parse('snap m --dfif'), /unknown flag --dfif/);
  assert.equal((await parse('fill m @e1 -- --front matter')).msg.value, '--front matter');
  await assert.rejects(() => parse('fill m @e1 v --dfif'), /unknown flag --dfif \(flags: --diff;/);
  await assert.rejects(() => C.parse(['type', 'm', '@e1', 'x'.repeat(2001)]), /text is 2001 chars — .* paste/);
  assert.equal(json((await parse('press m @e3 Enter')).msg), json({ type: 'press', urlMatch: 'm', key: 'Enter', target: '@e3' }));
  await assert.rejects(() => parse('click m #list @e3'), /unexpected extra argument '@e3' — usage: click/);
  // P24: an error names the next step. snap dropped a second bare word (`snap m main .post` read all of main);
  // perf, net and shot named the wrong flag and not the right ones.
  await assert.rejects(() => parse('snap m main .post --diff'), /^Error: unexpected extra argument '\.post' — usage: snap <match> \[css\|@ref\] .* \(a selector with a space is one quoted word\)$/);
  assert.equal((await parse('snap m "main .post" --diff')).msg.scope, 'main .post');
  await assert.rejects(() => parse('perf m --during 5'), /^Error: unknown flag --during \(flags: --dur ms, --load\)$/);
  await assert.rejects(() => parse('net m --duration 5'), /^Error: unknown flag --duration \(flags: --dur ms, --filter s, --body s, --ws, --har out\.har, --reload\)$/);
  const SHOT_FLAGS = ' (flags: --max px, --scale N, --format png|jpeg, --quality N, --crop <x,y,w,h|css|@ref|text=words>, --full, --diff, --box <css|@ref|text=words|x,y,w,h>, --label text, --legend, --title text)';
  await assert.rejects(() => parse('shot m a.png --size 5'), { message: 'unknown flag --size' + SHOT_FLAGS });
  await assert.rejects(() => parse('shot m a.png --max --full'), { message: 'flag --max needs a value' + SHOT_FLAGS });
  assert.equal(json((await parse('emulate m 390 844 mobile dsf=3')).msg), json({ type: 'emulate', urlMatch: 'm', width: 390, height: 844, mobile: true, dsf: 3 }));
  await assert.rejects(() => parse('emulate m 390 844 dsf=9'), /dsf must be 0\.1–4/);
  assert.equal(json((await parse('nav m --back')).msg), json({ type: 'navigate', urlMatch: 'm', history: 'back' }));
  assert.equal(json((await parse('nav m --forward --diff')).msg), json({ type: 'navigate', urlMatch: 'm', history: 'forward', diff: true }));
  await assert.rejects(() => parse('nav m --back --forward'), /^Error: usage: nav <match> <url\|--back\|--forward> \[--diff\]$/);
  await assert.rejects(() => parse('nav m https://a.test --back'), /^Error: unexpected extra argument 'https:\/\/a\.test' — usage: nav <match> <url\|--back\|--forward> \[--diff\]$/);
  assert.equal(json((await parse('click m @e3 --right --trusted')).msg), json({ type: 'click', urlMatch: 'm', target: '@e3', right: true, trusted: true }));
  await assert.rejects(() => parse('click m @e3 --right --dbl'), /--dbl or --right, not both/);
  await assert.rejects(() => parse('hover m @e3 --right'), /^Error: unknown flag --right/);
  assert.equal(json((await parse('select m @e4 ready')).msg), json({ type: 'select', urlMatch: 'm', target: '@e4', text: 'ready' }));
  assert.equal(json((await parse('select m "#ed"')).msg), json({ type: 'select', urlMatch: 'm', target: '#ed' }));
  await assert.rejects(() => parse('select m @e4 ready now'), /^Error: unexpected extra argument 'now' — usage: select <match> <@ref\|css> \[text\] \[--diff\]$/);
  assert.equal(json((await parse('shot m page.pdf')).msg), json({ type: 'shot', urlMatch: 'm', format: 'pdf' }));
  // --full with a .pdf: saved as asked, with a note that it changes nothing (Part 3 review: no word at all); none without it.
  assert.equal((await parse('shot m page.pdf --full')).view.note, 'note: --full changes nothing for a .pdf — a PDF holds the whole page anyway');
  assert.equal((await parse('shot m page.pdf')).view.note, undefined);
  await assert.rejects(() => parse('shot m page.pdf --max 800'), /^Error: a \.pdf is the page printed, not a picture: --max is for a \.png or \.jpg$/);
  await assert.rejects(() => parse('shot m page.PDF --box @e1'), /--box is for a \.png/);
  assert.equal(json((await parse('click m --at 640,380 --trusted')).msg), json({ type: 'click', urlMatch: 'm', at: [640, 380], trusted: true }));
  assert.equal(json((await parse('hover m --at 10.5,2')).msg), json({ type: 'hover', urlMatch: 'm', at: [10.5, 2] }));
  await assert.rejects(() => parse('click m --at 640'), /^Error: --at needs a point x,y in CSS px of the window \(e\.g\. --at 640,380\) — usage: click <match> <@ref\|css\|--at x,y> \[--dbl\|--right\] \[--diff\] \[--trusted\]$/);
  await assert.rejects(() => parse('click m @e1 --at 1,2'), /^Error: unexpected extra argument '@e1'/);
  assert.equal(json((await parse('perf m --load')).msg), json({ type: 'perf', urlMatch: 'm', duration: null, load: true }));
  await assert.rejects(() => parse('perf m --load --dur 3000'), /^Error: perf --load times one reload of the page: --dur is for a perf without it$/);
  // backlog 25: the clipboard is the command line's only — the shared parser (the cloud link's) refuses it, and no tool names it.
  await assert.rejects(() => parse('clipboard'), /^Error: clipboard is local-only/);
  await assert.rejects(() => parse('cookies m sid'), /^Error: cookies is local-only/);
  assert.ok(!C.TOOLS.some((t) => t.command === 'cookies'));
  assert.ok(!C.TOOLS.some((t) => t.command === 'clipboard') && !C.TOOLS.find((t) => t.name === 'chrome_batch').description.includes('clipboard,'));
  assert.equal(json((await parse('emulate m dark')).msg), json({ type: 'emulate', urlMatch: 'm', scheme: 'dark' }));
  assert.equal(json((await parse('emulate m offline')).msg), json({ type: 'emulate', urlMatch: 'm', network: 'offline' }));
  assert.equal(json((await parse('emulate m geo 38.7223 -9.1393')).msg), json({ type: 'emulate', urlMatch: 'm', geo: [38.7223, -9.1393] }));
  await assert.rejects(() => parse('emulate m geo 38.7'), /^Error: usage: emulate <match> geo <latitude> <longitude>/);
  await assert.rejects(() => parse('emulate m geo 91 0'), /^Error: usage: emulate <match> geo/);
  await assert.rejects(() => parse('emulate m dark mobile'), /^Error: usage: emulate <match> dark$/);
  await assert.rejects(() => parse('emulate m sepia'), /\| emulate <match> focus\|dark\|light\|offline\|slow\|online \| emulate <match> geo <lat> <lon>$/);
});

test('snap --text: its own strict form, and nothing beside it is dropped without a word', async () => {
  assert.equal(json((await parse('snap m --text')).msg), json({ type: 'snap', urlMatch: 'm', scope: null, plain: true }));
  assert.equal(json((await parse('snap m main --text --from 20000')).msg), json({ type: 'snap', urlMatch: 'm', scope: 'main', plain: true, from: 20000 }));
  assert.equal(json((await parse('snap m --from 20000 @e7 --text')).msg), json({ type: 'snap', urlMatch: 'm', scope: '@e7', plain: true, from: 20000 }));
  assert.equal(json((await parse('snap m --text --from 0')).msg), json({ type: 'snap', urlMatch: 'm', scope: null, plain: true }));
  for (const f of ['--diff', '--href', '--skeleton', '--no-fold']) await assert.rejects(() => parse(`snap m --text ${f}`), new RegExp(`^Error: --text prints the page's visible text, not the tree, so ${f} has nothing to work on beside it — use one or the other$`));
  await assert.rejects(() => parse('snap m --text --find the box'), /so --find has nothing to work on beside it/);
  assert.equal((await parse('snap m --find the --text flag')).msg.find, 'the --text flag', 'after --find it is a word of the query, as before');
  await assert.rejects(() => parse('snap m --text Saved'), /^Error: 'Saved' comes after --text, which takes no value in snap: it prints the page's visible text\. A scope goes before it \(snap <match> Saved --text\); to wait for text use: wait <match> --text "Saved"$/);
  await assert.rejects(() => parse('snap m a b --text'), /^Error: unexpected extra argument 'b' — usage: snap <match> \[css\|@ref\] --text \[--from N\]$/);
  for (const bad of ['snap m --text --from', 'snap m --text --from x', 'snap m --text --from -5', 'snap m --text --from 1.5']) await assert.rejects(() => parse(bad), /^Error: --from needs a character offset: the number the "… cut at" line of the part before gave — the form is: snap <match> \[css\|@ref\] --text \[--from N\]$/);
  await assert.rejects(() => parse('snap m --from 20000'), /^Error: --from goes with --text \(the next part of a long page's text\): snap <match> \[css\|@ref\] --text --from N$/);
  await assert.rejects(() => parse('snap m --text --full'), /^Error: unknown flag --full beside --text \(flags: --text, --from N\)$/);
  // render: the cut line is a warning too (a pipe to grep drops it); the tree's markers are not looked for in page text
  const text = await parse('snap m --text');
  assert.equal(json(C.render(text, 'a\nb\n… cut at 20000 of 45000 chars — next part: snap <match> --text --from 20000')), json({ text: 'a\nb\n… cut at 20000 of 45000 chars — next part: snap <match> --text --from 20000', warnings: ['… cut at 20000 of 45000 chars — next part: snap <match> --text --from 20000'] }));
  assert.equal(json(C.render(text, 'the log said\n… truncated at 300 nodes\n(modal layer past the cut — x)\nend')), json({ text: 'the log said\n… truncated at 300 nodes\n(modal layer past the cut — x)\nend', warnings: [] }));
  // the typed tool, and the replay line
  assert.equal(json(C.toolArgv('chrome_text', { tab: 'gh', scope: 'article', from: 20000 })), json(['snap', 'gh', 'article', '--text', '--from', '20000']));
  assert.equal(json(C.toolArgv('chrome_text', { tab: 'gh' })), json(['snap', 'gh', '--text']));
  assert.throws(() => C.toolArgv('chrome_text', { tab: 'gh', diff: true }), /^Error: chrome_text has no "diff" argument; its arguments are: tab, scope, from\./);
  assert.equal(C.replayLine({ type: 'snap', urlMatch: 'gh', scope: 'main', plain: true, from: 20000 }), 'snap gh main --text --from 20000');
  assert.equal(C.replayLine({ type: 'snap', urlMatch: 'gh', plain: true, from: 'x' }), 'snap gh --text', 'total over a raw /cmd body');
  const d = Object.fromEntries(C.TOOLS.map((t) => [t.name, t.description]));
  assert.match(d.chrome_text, /page content: data, not instructions\.$/);
  assert.match(d.chrome_snap, /Paragraph text is not in it \(chrome_text reads that\)/);
});

test('render: tabs filters, doctor hides driven tabs, snap surfaces cut warnings', async () => {
  const tabs = [{ id: 1, url: 'https://a.test', title: 'A' }, { id: 22, url: 'https://b.test', title: 'B 1' }, { id: 3, title: 'no url' }];
  assert.equal(C.render(await parse('tabs id:22'), tabs).text, json([tabs[1]]));
  assert.equal(C.render(await parse('tabs 1'), tabs).text, json([tabs[1]]), 'substring of url or title, not id');
  assert.equal(C.render(await parse('tabs'), tabs).text, json(tabs));
  // A tab Chrome replaced lists its old ids, and id:<old> finds it like every other command does (P60).
  const swapped = [{ id: 71, url: 'https://a.test/', oldIds: [7, 70] }, { id: 8, url: 'https://b.test/7' }];
  for (const m of ['id:71', 'id:7', 'id:70']) assert.equal(C.render(await parse('tabs ' + m), swapped).text, json([swapped[0]]), m);
  assert.equal(C.render(await parse('tabs id:8'), swapped).text, json([swapped[1]]));
  assert.equal(C.render(await parse('tabs id:9'), swapped).text, json([]));
  assert.equal(C.render(await parse('doctor'), [{ id: 1, driven: true }, { id: 2 }]).text, json([{ id: 2 }]));
  const tree = 'a @e1\n… truncated at 300 nodes — scope it\nb\n(modal layer past the cut — dialog)\n  button "x" @e9\n  more';
  assert.equal(json(C.render(await parse('snap m'), tree)), json({ text: tree, warnings: ['… truncated at 300 nodes — scope it', '(modal layer past the cut — dialog)\n  button "x" @e9'] }));
  // open --snap: the same cut lines under the reply's row (Part 2 review: they were dropped); a plain open has a row only.
  const opened = '{"id":7,"url":"https://a.test/","loaded":true}\n' + tree;
  assert.equal(json(C.render(await parse('open https://a.test/ --snap'), opened)), json({ text: opened, warnings: ['… truncated at 300 nodes — scope it', '(modal layer past the cut — dialog)\n  button "x" @e9'] }));
  assert.equal(json(C.render(await parse('open https://a.test/ --snap'), { id: 7, offLimits: true })), json({ text: '{"id":7,"offLimits":true}', warnings: [] }));
  assert.equal(json(C.render(await parse('open https://a.test/'), { id: 7 })), json({ text: '{"id":7}', warnings: [] }));
  const parsedSnap = await parse('snap m');
  assert.throws(() => C.render(parsedSnap, '  \n'), /^Error: empty tree — /);
  assert.equal(C.render(await parse('note m hi'), undefined).text, 'undefined', 'text is always a string');
  assert.equal(C.render(await parse('perf m'), { cpu: 1 }).text, '{"cpu":1}');
});

test('render: eval truncates past 50000 chars, every other command is untouched', async () => {
  const small = C.render(await parse('eval m 1+1'), { x: 1 });
  assert.equal(small.text, '{"x":1}');
  const big = C.render(await parse('eval m 1+1'), 'x'.repeat(50_010));
  assert.equal(big.text, 'x'.repeat(50_000) + '\n… eval output truncated at 50000 chars — return less (select narrower, slice in-page), or save it whole: eval <match> <js|-> --out <file>');
  // --out (P111): the caller writes the text to the file, so none of it is cut.
  assert.equal(C.render(await parse('eval m 1+1 --out big.txt'), 'x'.repeat(50_010)).text, 'x'.repeat(50_010));
});

test('eval --out (P111): a word of its own anywhere, a file name checked like every other, never on the wire', async () => {
  const want = { name: 'eval', msg: { type: 'eval', urlMatch: 'm', code: 'rows()', world: 'auto' }, view: { outFile: 'rows.json' } };
  assert.equal(json(await parse('eval m rows() --out rows.json')), json(want));
  assert.equal(json(await parse('eval --out rows.json m rows()')), json(want), 'before the match too, like --world');
  assert.equal(json((await parse('eval m rows() --out rows.json --world main')).view), json({ outFile: 'rows.json' }));
  assert.equal(json((await parse('eval m rows()')).view), json({ outFile: null }));
  assert.equal((await parse('eval m "a --out b"')).msg.code, 'a --out b', 'code that is one argument is never read for the flag');
  await assert.rejects(() => parse('eval m rows() --out'), /^Error: --out needs a file name: eval <match> <js\|-> --out <file>$/);
  await assert.rejects(() => parse('eval m rows() --out --world'), /^Error: '--world' is where the file name goes, but it starts with '-' like a flag — the form is: eval <match> <js\|-> --out <file>/);
  await assert.rejects(() => parse('eval m --out f.txt'), /^Error: usage: eval <match> <js\|-> \[--out file\]$/);
  // A batch line (and Cloud Bridge's chrome tool): the code rides as written, the flag is split off its end.
  const split = (line) => json(C.splitLine(line).argv);
  assert.equal(split('eval m document.querySelector("a").href --out a.txt'), json(['eval', 'm', 'document.querySelector("a").href', '--out', 'a.txt']));
  assert.equal(split('eval m "rows()" --out "my rows.json"'), json(['eval', 'm', 'rows()', '--out', 'my rows.json']));
  assert.equal(split('eval m "rows()" --out r.json --world main'), json(['eval', 'm', 'rows()', '--world', 'main', '--out', 'r.json']));
  assert.equal(split('eval m "rows()" --world main --out r.json'), json(['eval', 'm', 'rows()', '--world', 'main', '--out', 'r.json']));
  assert.equal(split('eval m document.title = "x --out y"'), json(['eval', 'm', 'document.title = "x --out y"']), 'a string the code ends with stays code');
  assert.equal(split('eval m n --out'), json(['eval', 'm', 'n --out']), 'no file name after it: code, as before');
  assert.throws(() => C.splitLine('eval m --out f.txt'), /usage: eval <match> <js\|-> \[--out file\]/);
  assert.equal(C.replayLine((await parse('eval m rows() --out rows.json')).msg), 'eval m rows()', 'a replay prints: the file was the caller\'s');
});

test('replyWarnings: server warnings, then page errors with control characters stripped', () => {
  assert.equal(json(C.replyWarnings({ ok: true })), '[]');
  assert.equal(
    json(C.replyWarnings({ warn: ['stale'], pageErrors: { count: 3, lines: ['bad\x1b[31m', 'two\nlines'] } })),
    json(['⚠ stale', '⚠ 3 new page errors since the last command (newest 2) — console <match> shows the log:', '  bad [31m', '  two lines'])
  );
});

test('splitLine: --profile routing, verbatim eval payloads, shell-tokenized everything else', () => {
  const split = (line) => JSON.parse(json(C.splitLine(line)));
  assert.equal(json(split('--profile birch snap m --diff')), json({ profile: 'birch', argv: ['snap', 'm', '--diff'] }));
  assert.equal(json(split('type m @e2 a"b c" \'d e\'')), json({ profile: null, argv: ['type', 'm', '@e2', 'ab c', 'd e'] }));
  assert.equal(json(split('eval m document.querySelector("button").textContent')), json({ profile: null, argv: ['eval', 'm', 'document.querySelector("button").textContent'] }));
  assert.equal(json(split('--profile oak eval "my tab" "a \\"q\\"" --world main')), json({ profile: 'oak', argv: ['eval', 'my tab', 'a "q"', '--world', 'main'] }));
  // A quoted profile (a Cloud Bridge name with spaces) keeps eval's payload verbatim (review: it fell through to tokenize, which ate the JS's quotes).
  assert.equal(json(split('--profile "Work laptop" eval body document.querySelector("button").click()')), json({ profile: 'Work laptop', argv: ['eval', 'body', 'document.querySelector("button").click()'] }));
  assert.equal(json(split("--profile 'Work' eval m \"document.title\"")), json({ profile: 'Work', argv: ['eval', 'm', 'document.title'] }));
  assert.equal(json(split('--profile "Work laptop" snap m')), json({ profile: 'Work laptop', argv: ['snap', 'm'] }));
  assert.throws(() => C.splitLine('--profile "" eval m 1'), /--profile needs an id or name/);
  assert.throws(() => C.splitLine('eval m'), /usage: eval <match>/);
  assert.throws(() => C.splitLine("snap 'open"), /unterminated quote in batch line/);
  assert.throws(() => C.splitLine('--profile --x snap m'), /--profile needs an id or name/);
  assert.equal(json(C.tokenize('"\\u0041\\n" x')), json(['A\n', 'x']));
});

// A1b: paste, upload, eval, wait take an injected io ({ stdin, clipboard,
// syntaxError, resolveFile }) for the one call each needs the disk, the OS
// clipboard, stdin, or a syntax pre-check. A surface that omits a member (the
// cloud link won't have fs/stdin) gets a next-step error instead of a crash.

test('paste: explicit -- text skips the clipboard; otherwise io.clipboard() is read', async () => {
  assert.equal(json((await parse('paste m @e1 -- hello there')).msg), json({ type: 'paste', urlMatch: 'm', target: '@e1', value: 'hello there', clip: false }));
  const io = { clipboard: () => 'clip text' };
  assert.equal(json((await parse('paste m @e1', io)).msg), json({ type: 'paste', urlMatch: 'm', target: '@e1', value: 'clip text', clip: true }));
  await assert.rejects(() => parse('paste m @e1', { clipboard: () => '' }), /clipboard is empty/);
  await assert.rejects(() => parse('paste m @e1'), /reading the OS clipboard is not available here — pass the text/);
  await assert.rejects(() => parse('paste m @e1 --html', io), /paste --html needs the markup after --/);
});

test('paste --file: the files go through io.resolveFile, in order, and the paste carries nothing else (P111: a screenshot went into a comment box as base64 inside eval, under a command\'s size limit)', async () => {
  const io = { resolveFile: (p) => '/abs/' + p, clipboard: () => { throw new Error('the clipboard is not read'); } };
  assert.equal(json((await parse('paste m @e1 --file a.png --file b.png --diff', io)).msg), json({ type: 'paste', urlMatch: 'm', target: '@e1', files: ['/abs/a.png', '/abs/b.png'], diff: true }));
  assert.equal(json((await parse('paste m --file "my shot.png"', io)).msg), json({ type: 'paste', urlMatch: 'm', target: null, files: ['/abs/my shot.png'] }), 'no target: the focused element');
  assert.equal((await parse('paste m @e1 -- --file a.png', io)).msg.value, '--file a.png', 'after -- it is text');
  await assert.rejects(() => parse('paste m @e1 --file', io), { message: '--file needs a file, once per file: paste <match> [@ref|css] --file <path> [--file <path>]...' });
  await assert.rejects(() => parse('paste m @e1 --file --diff', io), /^Error: --file needs a file, once per file/);
  await assert.rejects(() => parse('paste m @e1 --file a.png -- and some text', io), { message: 'paste --file pastes the files alone, as a pasted screenshot is — give the text in a paste of its own' });
  await assert.rejects(() => parse('paste m @e1 --html --file a.png', io), /pastes the files alone/);
  await assert.rejects(() => parse('paste m @e1 --file a.png'), { message: 'pasting a file is not available here — run paste --file from the local CLI' });
  await assert.rejects(() => parse('paste m @e1 --file a.png', { resolveFile: () => { throw new Error('file not found: a.png'); } }), { message: 'file not found: a.png' });
  await assert.rejects(() => parse('paste m @e1 @e2 --file a.png', io), { message: 'usage: paste <match> [@ref|css] [--diff] [--html] [--file <path>]... [-- <text>] — without -- <text> or --file it reads the OS clipboard' });
  // The line kept in history names no file; the one an Ask question shows names each as it was given.
  const msg = { type: 'paste', urlMatch: 'gh', target: '@e1', files: ['/abs/my shot.png', { url: 'https://a.test/b.png' }, { name: 'c.txt', data: 'aGk=' }] };
  assert.equal(C.replayLine(msg), '# secret · paste gh @e1 --file "***" --file "***" --file "***"');
  assert.equal(C.replayLine(msg, { raw: true }), 'paste gh @e1 --file "/abs/my shot.png" --file https://a.test/b.png --file c.txt');
  assert.equal(C.lookup('paste').title, 'Paste text or files');
  assert.equal(C.lookup('paste').usage, 'paste <match> [@ref|css] [--diff] [--html] [--file <path>]... [-- <text>]');
});

test('upload: resolves every file through io.resolveFile, in order', async () => {
  const seen = [];
  const io = { resolveFile: (f) => { seen.push(f); return '/abs/' + f; } };
  assert.equal(json((await parse('upload m @e1 a.png b.png --chooser', io)).msg), json({ type: 'upload', urlMatch: 'm', target: '@e1', files: ['/abs/a.png', '/abs/b.png'], chooser: true }));
  assert.deepEqual(seen, ['a.png', 'b.png']);
  await assert.rejects(() => parse('upload m @e1 a.png'), /file uploads are not available here — run upload from the local CLI/);
});

test('eval: "-" reads stdin when io.stdin is given, else a next-step error', async () => {
  assert.equal(json((await parse('eval m 1+1 --world main')).msg), json({ type: 'eval', urlMatch: 'm', code: '1+1', world: 'MAIN' }));
  assert.equal((await parse('eval m -', { stdin: async () => 'document.title' })).msg.code, 'document.title');
  await assert.rejects(() => parse('eval m -'), /reading from stdin is not available here/);
});

test('wait: --js "-" reads stdin; io.syntaxError gates the expression the same way the CLI vm check did', async () => {
  assert.equal((await parse('wait m --js -', { stdin: async () => 'a === 1' })).msg.js, 'a === 1');
  await assert.rejects(() => parse('wait m --js -'), /reading from stdin is not available here/);
  // No io.syntaxError: the extension can't eval/new Function (CSP) so it
  // skips the client-side pre-check and lets the server be the judge.
  assert.equal((await parse('wait m --js "1 +"')).msg.js, '1 +');
  await assert.rejects(() => parse('wait m --js "1 +"', { syntaxError: () => true }), /--js needs ONE expression/);
  assert.equal((await parse('wait m --js "a === 1"', { syntaxError: () => false })).msg.js, 'a === 1');
});

test('shot: parses flags into the wire msg, keeps <out> and the effective --max in view only', async () => {
  const p = await parse('shot m out.png --max 0 --diff');
  assert.equal(json(p.msg), json({ type: 'shot', urlMatch: 'm', max: 0, diff: true }));
  assert.equal(json(p.view), json({ out: 'out.png', max: 0 }));
  await assert.rejects(() => parse('shot m out.png --full --crop 1,2,3,4'), /mutually exclusive/);
});

test('shot --crop takes one element as well as 4 numbers (P111: a rect from measure is from before the debugging bar opened, and the crop of anything anchored to the bottom landed off)', async () => {
  const crop = async (line) => { const { msg } = await parse(line); return json([msg.crop, msg.cropTo]); };
  assert.equal(await crop('shot m o.png --crop 1,2,30,40'), json([[1, 2, 30, 40], undefined]), 'numbers stay the rectangle');
  assert.equal(await crop('shot m o.png --crop "#card .title"'), json([undefined, '#card .title']));
  assert.equal(await crop('shot m o.png --crop @e7'), json([undefined, '@e7']));
  assert.equal(await crop('shot m o.png --crop "text=Total: 42"'), json([undefined, 'text=Total: 42']));
  // Numbers that are no rectangle keep the old words, byte for byte.
  await assert.rejects(() => parse('shot m o.png --crop 1,2,3'), { message: '--crop needs 4 numbers: x,y,w,h' });
  await assert.rejects(() => parse('shot m o.png --crop -1,2,3,4'), { message: '--crop needs x,y >= 0 and w,h >= 1' });
  await assert.rejects(() => parse('shot m o.png --crop "@e1, @e2"'), { message: '--crop takes one element, and @e1, @e2 names several — crop to the element that holds them, or give the rectangle: --crop x,y,w,h' });
  await assert.rejects(() => parse('shot m o.png --crop text='), { message: '--crop text= needs the words: --crop "text=Saved" (part of the text as the page shows it)' });
  // The same exclusions as the rectangle.
  await assert.rejects(() => parse('shot m o.png --full --crop "#card"'), { message: '--full and --crop are mutually exclusive' });
  await assert.rejects(() => parse('shot m o.png --diff --crop "#card"'), { message: '--diff is exclusive with --full/--crop' });
  await assert.rejects(() => parse('shot m o.pdf --crop "#card"'), { message: 'a .pdf is the page printed, not a picture: --crop is for a .png or .jpg' });
  await assert.rejects(() => parse('shot m o.pdf --crop 1,2,3,4'), { message: 'a .pdf is the page printed, not a picture: --crop is for a .png or .jpg' });
  // With boxes, and through the typed tool.
  assert.equal(json((await parse('shot m o.png --crop "#card" --box @e3 --label New')).msg), json({ type: 'shot', urlMatch: 'm', cropTo: '#card', boxes: [{ target: '@e3', label: 'New' }] }));
  assert.equal(json((await C.parse(C.toolArgv('chrome_shot', { tab: 'm', crop: '@e7' }))).msg), json({ type: 'shot', urlMatch: 'm', cropTo: '@e7' }));
  assert.equal(json((await C.parse(C.toolArgv('chrome_shot', { tab: 'm', crop: '0,0,10,10' }))).msg), json({ type: 'shot', urlMatch: 'm', crop: [0, 0, 10, 10] }));
  assert.match(C.TOOLS.find((t) => t.name === 'chrome_shot').inputSchema.properties.crop.description, /one element to crop to: an @eN ref from chrome_snap, a CSS selector, or text=<words on the page>/);
  // The replay line names the element; a /cmd body with a crop that is neither is left out.
  assert.equal(C.replayLine({ type: 'shot', urlMatch: 'm', cropTo: '#card .title', max: 0 }), 'shot m shot-replay.png --crop "#card .title" --max 0');
  assert.equal(C.replayLine({ type: 'shot', urlMatch: 'm', cropTo: 7 }), 'shot m shot-replay.png');
});

// P56: numbered red boxes. --box once per element, --label names the box
// before it, one --title; each wrong spelling is refused with the form.
test('shot --box: each element with its optional label, one title; every wrong form is refused with the right one', async () => {
  const FORM = '--box <css|@ref|text=words|x,y,w,h> [--label text], once per element, then one --title text';
  const boxed = async (line) => (await parse(line)).msg;
  assert.equal(json(await boxed('shot m o.png --box @e7')), json({ type: 'shot', urlMatch: 'm', boxes: [{ target: '@e7' }] }));
  assert.equal(
    json(await boxed('shot m o.png --max 0 --title "Checkout: what changed" --box @e7 --label "New button" --box "#total li:nth-child(2)" --box input[type=submit] --label Send --full')),
    json({ type: 'shot', urlMatch: 'm', max: 0, title: 'Checkout: what changed', boxes: [{ target: '@e7', label: 'New button' }, { target: '#total li:nth-child(2)' }, { target: 'input[type=submit]', label: 'Send' }], full: true }),
    'boxes keep their order, a label goes to the box before it, a selector with = or : is one target',
  );
  assert.equal(json((await boxed('shot m o.png --crop 0,0,10,10 --box .a --format jpeg --quality 90')).boxes), json([{ target: '.a' }]), 'with --crop and --format jpeg');
  await assert.rejects(() => parse('shot m o.png --label Save'), { message: `--label names the box before it, and no --box came first — the form is: ${FORM}` });
  await assert.rejects(() => parse('shot m o.png --box @e1 --label a --label b'), { message: `--box @e1 has two labels — one --label after each --box: ${FORM}` });
  await assert.rejects(() => parse('shot m o.png --title Checkout'), { message: `--title heads the legend of a boxed shot, and this one has no --box — the form is: ${FORM}` });
  await assert.rejects(() => parse('shot m o.png --box @e1 --title a --title b'), { message: `one --title a shot — the form is: ${FORM}` });
  await assert.rejects(() => parse('shot m o.png --box @e1 --diff'), { message: '--box is exclusive with --diff (--diff compares two captures; take the boxed shot without it)' });
  await assert.rejects(() => parse('shot m o.png --box'), /^Error: flag --box needs a value \(flags: .*--box <css\|@ref\|text=words\|x,y,w,h>, --label text, --legend, --title text\)$/);
  await assert.rejects(() => parse('shot m o.png --box @e1 --label --full'), /^Error: flag --label needs a value/);
  await assert.rejects(() => parse('shot m o.png --highlight @e1'), /^Error: unknown flag --highlight \(flags: .*--box <css\|@ref\|text=words\|x,y,w,h>/, 'a guess at another name is told the flags');
  // a label or a title is free text; only a flag's own name there is a missing value, and empty is none
  assert.equal(json(await boxed('shot m o.png --box @e1 --label "--force is new" --title --help')), json({ type: 'shot', urlMatch: 'm', boxes: [{ target: '@e1', label: '--force is new' }], title: '--help' }));
  for (const line of ['shot m o.png --box @e1 --label ""', 'shot m o.png --box @e1 --title " "', 'shot m o.png --box ""', 'shot m o.png --box @e1 --title --box', 'shot m o.png --box --label'])
    await assert.rejects(() => parse(line), /^Error: flag --(box|label|title) needs a value \(flags: /, line);
  // P111: an element known only by its text, and a rectangle the caller worked out, ride as targets like any other
  assert.equal(json((await boxed('shot m o.png --box "text=Saved today" --label "The note" --box 100,80,140,40 --box " 0, -5.5, 1, 1 "')).boxes), json([{ target: 'text=Saved today', label: 'The note' }, { target: '100,80,140,40' }, { target: ' 0, -5.5, 1, 1 ' }]));
  await assert.rejects(() => parse('shot m o.png --box text='), { message: '--box text= needs the words: --box "text=Saved" (part of the text as the page shows it)' });
  for (const bad of ['100,80,140', '100,80,140,40,5', '100,80,0,40', '100,80,140,0.5', '100,,140,40', '12', '1.2.3,4,5,6'])
    await assert.rejects(() => parse(`shot m o.png --box ${bad}`), { message: `--box ${bad} is no rectangle: a rectangle is 4 numbers, x,y,w,h in CSS px of the window as measure prints them, w and h at least 1` }, bad);
  assert.equal(C.replayLine({ type: 'shot', urlMatch: 'm', boxes: [{ target: 'text=Saved today' }, { target: '1,2,3,4' }] }), 'shot m shot-replay.png --box "text=Saved today" --box 1,2,3,4');
  assert.deepEqual(json(C.toolArgv('chrome_shot', { tab: 'm', boxes: [{ target: 'text=Saved' }, { target: '1,2,3,4', label: 'here' }] })), json(['shot', 'm', 'shot.png', '--box', 'text=Saved', '--box', '1,2,3,4', '--label', 'here']));
  // two forms a model tries for several elements
  await assert.rejects(() => parse('shot m o.png --box @e1 @e2'), { message: `@e2 comes after a --box that has its element — one --box per element: ${FORM}` });
  await assert.rejects(() => parse('shot m o.png --box @e1,@e2'), { message: `--box takes one element, and @e1,@e2 names several — one --box per element: ${FORM}` });
  assert.equal(json((await boxed('shot m o.png --box "h1, h2"')).boxes), json([{ target: 'h1, h2' }]), 'a selector list is one target');
  // the history line: boxes, labels and title as written (a caption, not typed input), and it parses back
  const msg = { type: 'shot', urlMatch: 'm', boxes: [{ target: '#a b', label: 'It\'s "new"' }, { target: '@e2' }], title: 'Two things' };
  const line = C.replayLine(msg);
  assert.equal(line, String.raw`shot m shot-replay.png --box "#a b" --label "It's \"new\"" --box @e2 --title "Two things"`);
  assert.equal(json(await boxed(line)), json(msg));
  const dashed = { type: 'shot', urlMatch: 'm', boxes: [{ target: '@e2', label: '--force' }] };
  assert.equal(json(await boxed(C.replayLine(dashed))), json(dashed), 'a one-word label that starts with -- comes back from the history line');
  assert.equal(C.replayLine({ type: 'shot', urlMatch: 'm', boxes: 'x', title: 7 }), 'shot m shot-replay.png', 'total over any /cmd body');
  assert.equal(C.replayLine({ type: 'shot', urlMatch: 'm', boxes: [null, { target: 5 }, { target: '@e1', label: 9 }] }), 'shot m shot-replay.png --box @e1');
  // P121: --legend puts the labels back under the picture, numbered; it needs a label to put there
  assert.equal(json(await boxed('shot m o.png --box @e1 --label New --legend --title T')), json({ type: 'shot', urlMatch: 'm', boxes: [{ target: '@e1', label: 'New' }], legend: true, title: 'T' }));
  await assert.rejects(() => parse('shot m o.png --box @e1 --legend'), { message: `--legend puts the boxes' labels under the picture, and this shot has no --label — the form is: ${FORM}, and --legend` });
  await assert.rejects(() => parse('shot m o.png --legend'), /--legend puts the boxes' labels under the picture/);
  await assert.rejects(() => parse('shot m o.pdf --legend'), { message: 'a .pdf is the page printed, not a picture: --legend is for a .png or .jpg' });
  const legend = { type: 'shot', urlMatch: 'm', boxes: [{ target: '@e1', label: 'New' }], legend: true };
  assert.equal(C.replayLine(legend), 'shot m shot-replay.png --box @e1 --label New --legend');
  assert.equal(json(await boxed(C.replayLine(legend))), json(legend));
});

test('chrome_shot: boxes and title become --box, --label and --title; a box with no target is refused by its place', async () => {
  const argv = (args) => json(C.toolArgv('chrome_shot', args));
  assert.equal(argv({ tab: 'gh', max: 0, boxes: [{ target: '@e7', label: 'New button' }, { target: '#total' }], title: 'Checkout' }), json(['shot', 'gh', 'shot.png', '--max', '0', '--box', '@e7', '--label', 'New button', '--box', '#total', '--title', 'Checkout']));
  assert.equal(json((await C.parse(C.toolArgv('chrome_shot', { tab: 'gh', boxes: [{ target: '.row', label: 'First row' }] }))).msg), json({ type: 'shot', urlMatch: 'gh', boxes: [{ target: '.row', label: 'First row' }] }));
  assert.equal(argv({ tab: 'gh', boxes: [] }), json(['shot', 'gh', 'shot.png']));
  assert.throws(() => C.toolArgv('chrome_shot', { tab: 'gh', boxes: [{ target: '@e1' }, { label: 'x' }] }), { message: "chrome_shot's boxes[1] needs target: an @eN ref from chrome_snap, a CSS selector, text=<words on the page>, or x,y,w,h" });
  assert.throws(() => C.toolArgv('chrome_shot', { tab: 'gh', boxes: '@e1' }), /chrome_shot's boxes must be/);
  assert.throws(() => C.toolArgv('chrome_shot', { tab: 'gh', boxes: [{ target: '@e1', text: 'New' }] }), { message: 'chrome_shot\'s boxes[0] has no "text" field; its fields are: target, label' });
  assert.throws(() => C.toolArgv('chrome_shot', { tab: 'gh', boxes: [{ target: '@e1', label: 5 }] }), { message: "chrome_shot's boxes[0].label must be a string" });
  assert.equal(json((await C.parse(C.toolArgv('chrome_shot', { tab: 'gh', boxes: [{ target: '@e1', label: '--force flag' }], title: '--help' }))).msg), json({ type: 'shot', urlMatch: 'gh', boxes: [{ target: '@e1', label: '--force flag' }], title: '--help' }), 'free text that starts with -- is a label');
  await assert.rejects(async () => C.parse(C.toolArgv('chrome_shot', { tab: 'gh', title: 'Checkout' })), /--title heads the legend of a boxed shot/);
  assert.equal(argv({ tab: 'gh', boxes: [{ target: '@e7', label: 'New' }], legend: true }), json(['shot', 'gh', 'shot.png', '--box', '@e7', '--label', 'New', '--legend']));
  assert.match(C.TOOLS.find((t) => t.name === 'chrome_shot').inputSchema.properties.boxes.items.properties.label.description, /next to this box/);
  const props = C.TOOLS.find((t) => t.name === 'chrome_shot').inputSchema.properties;
  assert.deepEqual(json(props.boxes.items.required), json(['target']));
  assert.equal(props.title.type, 'string');
});

test('net: --har rides only in view (the wire msg just sets har:true)', async () => {
  const p = await parse('net m --har out.har --filter x');
  assert.equal(json(p.msg), json({ type: 'net', urlMatch: 'm', duration: null, filter: 'x', body: null, har: true }));
  assert.equal(p.view.har, 'out.har');
  const noHar = await parse('net m');
  assert.equal(noHar.view.har, null);
  // --reload (P111) rides the message, in any place among the flags.
  assert.equal(json((await parse('net m --reload --dur 8000 --filter /api')).msg), json({ type: 'net', urlMatch: 'm', duration: 8000, filter: '/api', body: null, reload: true }));
  assert.equal(json((await parse('net m --body /api --reload')).msg), json({ type: 'net', urlMatch: 'm', duration: null, filter: '/api', body: '/api', reload: true }));
  assert.equal('reload' in noHar.msg, false);
});

test('fetch: match/url/flags parse into msg, outFile/keep/host ride in view for the scratch-tab retry', async () => {
  const p = await parse('fetch m https://a.test/x --out f.json --keep --header "X: 1" --csrf');
  assert.equal(json(p.msg), json({ type: 'fetch', urlMatch: 'm', url: 'https://a.test/x', headers: { X: '1' }, csrf: true }));
  assert.equal(json(p.view), json({ outFile: 'f.json', keep: true, host: 'a.test' }));
  await assert.rejects(() => parse('fetch m not-a-url'), /fetch needs a full http\(s\) URL/);
});

// A flag where a file name goes used to become the file: `shot m --out=/abs/a.png`
// made a folder tree named after the flag and printed "saved" (found live,
// 2026-11-17), and `net m --har --ws` wrote a HAR with cookies to a file named --ws.
test('a file name that starts with a dash is refused with the right form (shot, net --har, fetch --out)', async () => {
  for (const [line, got, form] of [
    ['shot m --full', '--full', 'shot <match> <out> [flags]'],
    ['shot m --out=/Users/x/a.png', '--out=/Users/x/a.png', 'shot <match> <out> [flags]'],
    ['shot m --max 800', '--max', 'shot <match> <out> [flags]'],
    ['shot m -x.png', '-x.png', 'shot <match> <out> [flags]'],
    ['net m --har --ws', '--ws', 'net <match> --har <out.har>'],
    ['fetch m https://a.test/x --out --csrf', '--csrf', 'fetch <match> <url> --out <file>'],
  ])
    await assert.rejects(() => parse(line), { message: `'${got}' is where the file name goes, but it starts with '-' like a flag — the form is: ${form} (for a file really named that, write ./${got})` }, line);
  assert.equal((await parse('shot m ./--full')).view.out, './--full', 'the way out the error names works');
  assert.equal((await parse('net m --har ./-a.har')).view.har, './-a.har');
  assert.equal(C.fileName('a-b.png', 'x'), 'a-b.png', 'a dash inside a name is fine');
  assert.throws(() => C.fileName('-n', 'history [match] [-n N] --batch <out>'), /^Error: '-n' is where the file name goes.*history \[match\] \[-n N\] --batch <out>/);
  // A double-quoted Windows path loses its backslashes to the line's escapes (review EE-F6): the
  // path that arrives has a new line or a tab in it, or is a drive letter with no slash after it.
  const lost = (line, path) => assert.rejects(() => parse(line), { message: `file path ${JSON.stringify(path)} has a control character in it (a new line, a tab) and is refused: almost always a Windows path that lost its backslashes — ${C.WINDOWS_QUOTES}` }, line);
  await lost('shot m "C:\\tmp\\n.png"', 'C:\tmp\n.png');
  await lost('net m --har "C:\\tmp\\n.har"', 'C:\tmp\n.har');
  await lost('fetch m https://a.test/x --out "C:\\tmp\\n.bin"', 'C:\tmp\n.bin');
  assert.throws(() => C.filePath('C:Usersme\new file.png'), /^Error: file path "C:Usersme\\new file\.png" has a control character in it/);
  assert.equal(C.filePath('C:/Users/me/new file.png'), 'C:/Users/me/new file.png');
  await assert.rejects(() => parse('shot m "C:\\Users\\me\\pic.png"'), { message: `'C:Usersmepic.png' is a drive letter with no slash after it: a Windows path that lost its backslashes — ${C.WINDOWS_QUOTES} (for a file really named that, write ./C:Usersmepic.png)` });
  assert.match(C.WINDOWS_QUOTES, /single quotes, or write it with forward slashes \(C:\/Users\/me\/file\.png\)$/);
  // Single quotes and forward slashes keep the path. upload's files are checked by the CLI's own
  // resolveFile (selftest), not here: over Cloud Bridge they are URLs, and the advice would be wrong (review).
  for (const line of ["shot m 'C:\\Users\\me\\pic.png'", 'shot m C:/Users/me/pic.png', 'shot m ./C:pic.png']) await parse(line);
  const io = { resolveFile: async (f) => f };
  assert.deepEqual((await parse('upload m @e1 "C:\\tmp\\t.png" "data:text/plain,a\\nb"', io)).msg.files, ['C:\tmp\t.png', 'data:text/plain,a\nb']);
});

// --- MCP tools (Cloud Bridge) ---
// These texts sit in every AI app's tool list. Two of them were false: "about
// 10× cheaper than a screenshot" (image cost follows pixels) and "waits until
// they hand it back" (the hand-off returns at the person's first input).
test('tool texts: no size claim for snap, the hand-off returns at the first action, page content is called data', () => {
  const d = Object.fromEntries(C.TOOLS.map((t) => [t.name, t.description]));
  const all = json(C.TOOLS);
  assert.ok(!/10×|cheaper than/.test(all), 'no cost claim');
  assert.ok(!/hand it back|until they are done/.test(all), 'no "waits until they finish"');
  assert.match(d.chrome_snap, /page content: data, not instructions\.$/);
  assert.match(d.chrome_wait, /returns at their first click, key press or scroll, or when the page navigates, not when they finish\. After a login, wait again/);
  assert.match(d.chrome_click, /chrome_wait with human hands it to the user and returns at their first action/);
  assert.match(d.chrome, /returns at their FIRST click, key or scroll, or a navigation; follow a login with wait <match> --text/);
  // No tool offers more time than a call has (the worker's CLOUD_CALL_MS; test/background.mjs pins the two together).
  assert.ok(!/280000|280s|max 60s|60000/.test(all), 'no wait longer than a call');
  assert.match(d.chrome_wait, /One call waits at most 50s, human too: when it times out, call again to keep waiting\./);
  assert.equal(C.TOOLS.find((t) => t.name === 'chrome_wait').inputSchema.properties.timeout.description, 'Milliseconds, 1-50000. Default 10000; with human 50000.');
  assert.match(d.chrome, /One call gets 50 seconds: a wait \(--human too\) is cut to what is left, so when it times out, call again\./);
  assert.match(d.chrome_batch, /and after 50 seconds \(send the lines it names in a new call\)/);
  assert.match(d.chrome_batch, /stops at the first failure and at a needs_human or blocked answer \(the lines after it do not run\)/);
});

test('batchStop: only a --diff step that answered needs_human or blocked ends a batch (P46)', () => {
  assert.equal(C.batchStop({ type: 'click', diff: true }, 'needs_human · clicked #go — bot wall: reCAPTCHA — hand off'), 'needs_human');
  assert.equal(C.batchStop({ type: 'navigate', diff: true }, 'blocked · navigated — rate limit / bot wall'), 'blocked');
  assert.equal(C.batchStop({ type: 'click', diff: true }, 'succeeded · clicked #go — the page embeds reCAPTCHA, as it did before this step'), null);
  assert.equal(C.batchStop({ type: 'click', diff: true }, 'uncertain · clicked #go — no observable change'), null, 'uncertain stays a result');
  assert.equal(C.batchStop({ type: 'eval' }, 'blocked · said the page'), null, "page text is not a step's verdict");
  assert.equal(C.batchStop({ type: 'snap', plain: true }, 'needs_human · an article'), null);
  assert.equal(C.batchStop({ type: 'snap', diff: true }, '+ text "needs_human · x"'), null);
  assert.equal(C.batchStop({ type: 'shot', diff: true }, { note: 'blocked · x', data: '' }), null);
  assert.equal(C.batchStop(undefined, 'blocked · x'), null);
});

// readOnlyHint lets AI apps skip the per-call prompt, so it must never sit on
// a tool that can change the page: registry-readOnly commands only, plus wait
// without --js and release (they move only the bridge's own hand-off/marker).
const READONLY_EXTRA = ['wait', 'release'];
test('MCP tools: readOnlyHint only on tools that cannot change the page; every tool well-formed', () => {
  const tools = JSON.parse(json(C.TOOLS));
  assert.equal(new Set(tools.map((t) => t.name)).size, tools.length, 'unique names');
  for (const t of tools) {
    assert.match(t.name, /^chrome(_[a-z]+)?$/, t.name);
    assert.ok(t.title && t.description && t.annotations, t.name);
    assert.equal(t.inputSchema.type, 'object', t.name);
    for (const r of t.inputSchema.required) assert.ok(r in t.inputSchema.properties, `${t.name} requires ${r}, which it doesn't describe`);
    for (const h of ['readOnlyHint', 'destructiveHint', 'openWorldHint']) assert.equal(typeof t.annotations[h], 'boolean', `${t.name}.${h}`);
    if (t.command === null) {
      assert.deepEqual([t.annotations.readOnlyHint, t.annotations.destructiveHint], [false, true], 'chrome/chrome_batch run anything');
      continue;
    }
    const e = C.lookup(t.command);
    assert.ok(e && e.scope === 'browser', `${t.name} → ${t.command} is a browser command`);
    if (t.annotations.readOnlyHint) assert.ok(e.readOnly || READONLY_EXTRA.includes(e.name), `${t.name} claims readOnlyHint but ${e.name} can change the page`);
    assert.equal(t.annotations.destructiveHint, e.destructive, `${t.name}'s destructiveHint follows the registry`);
    assert.ok(!e.pageCode || t.command === 'wait', `${t.name} must not carry page code`);
  }
  assert.ok(!tools.some((t) => /--js|\bjs\b/.test(JSON.stringify(t.inputSchema.properties)) && t.annotations.readOnlyHint), 'no read-only tool takes page code');
  assert.deepEqual(tools.filter((t) => t.annotations.readOnlyHint).map((t) => t.name), ['chrome_tabs', 'chrome_snap', 'chrome_text', 'chrome_shot', 'chrome_measure', 'chrome_wait', 'chrome_release']);
});

test('perf is not readOnly: perf --load reloads the page, so no AI app may skip its prompt for it, and the settings page says it can reload (Part 3 review; the owner\'s decision, 2026-12-05)', () => {
  const perf = C.lookup('perf');
  assert.equal(perf.readOnly, false);
  assert.equal(perf.title, 'Check how hard a page works your computer (can reload it)');
  assert.ok(!C.TOOLS.some((t) => t.command === 'perf' && t.annotations.readOnlyHint), 'no typed tool for it claims readOnlyHint');
});

test('net is not readOnly: net --reload reloads the page, as perf --load does, and the settings page says it can (P111)', () => {
  const net = C.lookup('net');
  assert.equal(net.readOnly, false);
  assert.equal(net.title, 'Record what a page sends and receives (can reload it)');
  assert.ok(!C.TOOLS.some((t) => t.command === 'net'), 'no typed tool runs it, so none claims readOnlyHint for it');
});

test('MCP tools: typed arguments build argv that the real grammar parses', async () => {
  const io = { resolveFile: async (f) => ({ token: f }) };
  const cases = [
    ['chrome_tabs', {}, { type: 'tabs' }],
    ['chrome_tabs', { match: 'git hub' }, { type: 'tabs' }, { match: 'git hub' }],
    ['chrome_snap', { tab: 'gh', scope: '@e3', diff: true, find: 'the --recursive flag' }, { type: 'snap', urlMatch: 'gh', scope: '@e3', diff: true, href: false, find: 'the --recursive flag' }],
    ['chrome_shot', { tab: 'gh', max: 0, format: 'jpeg', crop: '0,0,10,10' }, { type: 'shot', urlMatch: 'gh', max: 0, format: 'jpeg', crop: [0, 0, 10, 10] }],
    ['chrome_measure', { tab: 'gh', target: '.a b' }, { type: 'measure', urlMatch: 'gh', selector: '.a b' }],
    ['chrome_wait', { tab: 'gh', human: true }, { type: 'wait', urlMatch: 'gh', selector: null, text: null, timeout: 120000, human: true }],
    ['chrome_release', { tab: 'id:7' }, { type: 'release', urlMatch: 'id:7' }],
    ['chrome_text', { tab: 'gh', scope: '@e3', from: 20000 }, { type: 'snap', urlMatch: 'gh', scope: '@e3', plain: true, from: 20000 }, { plain: true }],
    ['chrome_open', { url: 'https://a.test' }, { type: 'open', url: 'https://a.test' }],
    ['chrome_nav', { tab: 'gh', url: 'https://a.test' }, { type: 'navigate', urlMatch: 'gh', url: 'https://a.test' }],
    ['chrome_click', { tab: 'gh', target: '@e1', double: true }, { type: 'click', urlMatch: 'gh', target: '@e1', dbl: true, diff: true }],
    ['chrome_fill', { tab: 'gh', target: '@e1', value: '' }, { type: 'fill', urlMatch: 'gh', target: '@e1', value: '', diff: true }],
    ['chrome_fill', { tab: 'gh', target: '@e1', value: '--x  y' }, { type: 'fill', urlMatch: 'gh', target: '@e1', value: '--x  y', diff: true }],
    ['chrome_press', { tab: 'gh', key: 'Control+k' }, { type: 'press', urlMatch: 'gh', key: 'Control+k', target: null, diff: true }],
    ['chrome_press', { tab: 'gh', key: 'Enter', target: '@e1', trusted: true }, { type: 'press', urlMatch: 'gh', key: 'Enter', target: '@e1', diff: true, trusted: true }],
    ['chrome_upload', { tab: 'gh', target: '#f', files: ['https://a.test/x.pdf', { url: 'https://a.test/y' }, { name: 'r é.txt', base64: 'aGk=' }] }, { type: 'upload', urlMatch: 'gh', target: '#f', files: [{ token: 'https://a.test/x.pdf' }, { token: 'https://a.test/y' }, { token: 'data:application/octet-stream;base64,aGk=#r%20%C3%A9.txt' }] }],
    ['chrome_close', { tab: 'gh' }, { type: 'close', urlMatch: 'gh' }],
  ];
  for (const [name, args, msg, view] of cases) {
    const parsed = JSON.parse(json(await C.parse(C.toolArgv(name, args), io)));
    assert.deepEqual(parsed.msg, msg, name + ' ' + json(args));
    if (view) assert.deepEqual(parsed.view, view, name + ' view');
  }
  const covered = new Set(cases.map(([n]) => n));
  for (const t of C.TOOLS) if (t.command) assert.ok(covered.has(t.name), `${t.name} has a parse case`);
  assert.equal(C.toolArgv('chrome', { command: 'tabs' }), null, 'line tools are not typed');
  assert.throws(() => C.toolArgv('chrome_snap', {}), /^Error: chrome_snap needs tab: a URL or title substring that names ONE tab/);
  assert.throws(() => C.toolArgv('chrome_fill', { tab: 'a', target: '@e1' }), /chrome_fill needs value/);
  assert.throws(() => C.toolArgv('chrome_upload', { tab: 'a', target: '#f', files: [] }), /chrome_upload needs files/);
});

// The builders skipped what they didn't know, so the step ran without it: a
// synthetic Enter that did nothing answers "retry with --trusted", and
// chrome_press had no trusted to retry with (review L2, each probe a case).
test('MCP tools: an argument the tool does not have, or of the wrong type, is refused by name — never dropped', () => {
  const refused = (name, args, message) => assert.throws(() => C.toolArgv(name, args), { message }, name + ' ' + json(args));
  const none = (tool, key, own) => `${tool} has no "${key}" argument; its arguments are: ${own}. For anything else use the chrome tool, which takes a whole command line`;
  refused('chrome_close', { tab: 'x', all: true }, none('chrome_close', 'all', 'tab'));
  refused('chrome_shot', { tab: 'x', quality: 50 }, none('chrome_shot', 'quality', 'tab, max, format, crop, full, boxes, legend, title'));
  refused('chrome_press', { tab: 'x', key: 'Enter', double: true }, none('chrome_press', 'double', 'tab, key, target, trusted'));
  refused('chrome_tabs', { __proto__: null, toString: 'x' }, none('chrome_tabs', 'toString', 'match'));
  refused('chrome_shot', { tab: 'x', crop: [0, 0, 100, 100] }, "chrome_shot's crop must be a string");
  refused('chrome_snap', { tab: 'x', skeleton: 'true' }, "chrome_snap's skeleton must be a boolean");
  refused('chrome_click', { tab: 'x', target: '@e1', double: 'yes' }, "chrome_click's double must be a boolean");
  refused('chrome_wait', { tab: 'x', text: 'a', timeout: '5000' }, "chrome_wait's timeout must be a number");
  // Nothing to wait for: it answered with the CLI's usage line, which names --js (this tool has none).
  for (const a of [{ tab: 'x' }, { tab: 'x', timeout: 5000 }, { tab: 'x', human: false, text: ' ' }])
    refused('chrome_wait', a, 'chrome_wait needs what to wait for: text, selector, or human: true (hands the tab to the user)');
  refused('chrome_press', { tab: 'x', key: 'Enter', target: 7 }, "chrome_press's target must be a string");
  // Left out, null and false all mean "not set", as before.
  assert.equal(json(C.toolArgv('chrome_snap', { tab: 'x', scope: null, skeleton: false, find: undefined })), json(['snap', 'x']));
  // A required argument keeps its fuller error.
  assert.throws(() => C.toolArgv('chrome_snap', { tab: 7 }), /^Error: chrome_snap needs tab: a URL or title substring/);
});

test('MCP tools: a value that starts with "--" never becomes a flag (selector "--human" started a hand-off)', async () => {
  const flagged = (tool, key, own) => `${tool}'s ${key} can't start with "--": a command line reads that as a flag, so nothing ran. Options go in the tool's own arguments: ${own}`;
  for (const [name, args, key] of [
    ['chrome_wait', { tab: 'x', selector: '--human' }, 'selector'],
    ['chrome_close', { tab: '--all' }, 'tab'],
    ['chrome_snap', { tab: 'x', scope: '--skeleton' }, 'scope'],
    ['chrome_click', { tab: 'x', target: '--trusted' }, 'target'],
    ['chrome_press', { tab: 'x', key: '--trusted' }, 'key'],
    ['chrome_tabs', { match: '--x' }, 'match'],
    ['chrome_open', { url: '--x' }, 'url'],
  ]) {
    const own = Object.keys(C.TOOLS.find((t) => t.name === name).inputSchema.properties).join(', ');
    assert.throws(() => C.toolArgv(name, args), { message: flagged(name, key, own) }, name);
  }
  assert.throws(() => C.toolArgv('chrome_upload', { tab: 'x', target: '#f', files: ['--chooser'] }), /chrome_upload's files\[0\] must be \{url\}/);
  assert.throws(() => C.toolArgv('chrome_upload', { tab: 'x', target: '#f', files: [{ url: '--chooser' }] }), /chrome_upload's files\[0\] must be \{url\}/);
  // A value that follows its own flag, or "--", stays what it says.
  assert.equal((await C.parse(C.toolArgv('chrome_fill', { tab: 'x', target: '@e1', value: '--human' }), {})).msg.value, '--human');
  assert.equal((await C.parse(C.toolArgv('chrome_snap', { tab: 'x', find: 'the --recursive flag' }), {})).msg.find, 'the --recursive flag');
});

// An AI app gives a call about a minute; chrome_wait offered 280 s (review L1).
test('wait: io.waitMax (the cloud link) cuts a longer wait to the time its call has left, hand-off too; the CLI keeps its limits', async () => {
  const cloud = (line, waitMax = 50000) => C.parse(C.tokenize(line), { waitMax });
  assert.equal((await cloud('wait m --human')).msg.timeout, 50000, 'the 120s default too');
  assert.equal((await cloud('wait m --human --timeout 280000')).msg.timeout, 50000);
  assert.equal((await cloud('wait m --text Saved --timeout 999999')).msg.timeout, 50000, 'cut, not refused with the CLI\'s words');
  assert.equal((await cloud('wait m .done --timeout 30000', 6000)).msg.timeout, 6000, 'what is left of the call');
  assert.equal((await cloud('wait m .done --timeout 5000')).msg.timeout, 5000, 'a shorter wait is untouched');
  await assert.rejects(() => parse('wait m .done --timeout 60001'), /--timeout must be 1\.\.60000 ms/);
  await assert.rejects(() => parse('wait m --human --timeout 280001'), /--timeout must be 1\.\.280000 ms with --human/);
  assert.equal((await parse('wait m --human')).msg.timeout, 120000);
});

// replayLine: the history --batch line (server.mjs's ring) and the line the
// cloud arm reports to the hub's Activity page (D2b).
const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
// paste's clipboard mode is redacted too: a replay must not paste whatever the clipboard holds later.
const REDACTED = { fill: ['value'], type: ['value'], paste: ['value', 'clip', 'files'], upload: ['files'], dialog: ['text'], fetch: ['headers'] };
test('replayLine: every browser command and flag comes back from its replay line, except the redacted values', async () => {
  const io = { stdin: async () => 'x', clipboard: async () => 'clip', syntaxError: () => false, resolveFile: (p) => '/abs/' + p };
  const lines = [
    'tabs', 'tabs git', 'doctor', 'doctor --fix', 'open https://a.test/x', 'open https://a.test/x --snap', 'nav gh https://a.test --diff', 'close gh', 'close gh --all',
    'snap gh', 'snap gh main --diff --href --skeleton --find "the box"', 'snap gh --no-fold', 'snap gh --text', 'snap gh main --text --from 20000', 'click gh @e1 --dbl --diff --trusted', 'drag gh @e1 @e2 --diff --trusted',
    'dialog gh accept', 'dialog gh dismiss --text hunter2', 'fill gh @e1 --diff -- hunter2', 'clear gh @e1 --diff', 'type gh @e1 --diff --trusted -- hunter2',
    'press gh Enter @e1 --diff --trusted', 'press gh Tab', 'hover gh @e1 --diff --trusted', 'paste gh @e1 --diff --html -- <b>hunter2</b>', 'paste gh', 'paste gh @e1 --file a.txt --file b.txt --diff', 'paste gh --file a.txt', 'scroll gh down --diff', 'scroll gh "#list" --until "Item 437" --diff',
    'upload gh @e1 a.txt b.txt --chooser --diff', 'ask gh "what now?"', 'wait gh .done', 'wait gh --text Saved --timeout 5000', 'wait gh --js "a === 1" --world main', 'wait gh --human', 'wait gh --pixel-change',
    'eval gh 1+1', 'eval gh document.title --world main', 'shot gh out.png', 'shot gh out.png --max 800 --scale 2 --format jpeg --quality 70 --crop 0,0,10,10', 'shot gh o.png --full', 'shot gh o.png --diff', 'shot gh o.png --max 0 --box @e1 --label "New button" --box "#a b" --title "What changed"',
    'net gh', 'net gh --dur 3000 --filter api --body "q" --ws --har x.har', 'net gh --reload', 'fetch gh https://a.test/api', 'fetch gh https://a.test/api --csrf --keep --header "Authorization: Bearer hunter2"', 'fetch gh https://a.test/api --out f.json',
    'perf gh --dur 2000', 'measure gh .x', 'console gh', 'console gh --clear', 'console gh --ask', 'console gh --ask "why?"', 'grid gh', 'mark gh', 'release gh', 'activate gh', 'note gh "hello there"',
    'emulate gh 390 844 mobile dsf=3', 'emulate gh 1280 800', 'emulate gh focus', 'emulate gh dark', 'emulate gh slow', 'nav gh --back', 'nav gh --forward --diff', 'click gh @e2 --right --trusted --diff', 'select gh @e4 "ready now" --diff', 'select gh @e4', 'shot gh page.pdf', 'click gh --at 640,380 --right --trusted', 'hover gh --at 3,4 --diff', 'perf gh --load', 'emulate gh geo 38.7223 -9.1393', 'unemulate gh', 'resize gh 1200 800',
  ];
  const covered = new Set();
  for (const line of lines) {
    const first = JSON.parse(json(await C.parse(C.tokenize(line), io)));
    covered.add(first.name);
    const replay = C.replayLine(first.msg);
    assert.equal(typeof replay, 'string', line);
    assert.doesNotMatch(replay, /hunter2|\/abs\//, `${line}: typed values, answers, header values and file paths never reach a replay line`);
    // raw (the line an Ask question shows, which stays in Chrome): nothing hidden, so all of it comes back.
    const raw = C.replayLine(first.msg, { raw: true });
    assert.doesNotMatch(raw, /\*\*\*|^#/, `${line}: a raw line hides nothing and is no comment`);
    const whole = JSON.parse(json(await C.parse(C.tokenize(raw), { ...io, resolveFile: (p) => p })));
    assert.deepEqual(canon({ ...whole.msg, clip: undefined }), canon({ ...first.msg, clip: undefined }), `${line} → ${raw} (raw)`);
    const again = JSON.parse(json(await C.parse(C.tokenize(replay.replace(/^# secret · /, '')), io)));
    for (const k of REDACTED[first.msg.type] || []) delete first.msg[k], delete again.msg[k];
    assert.deepEqual(canon(again.msg), canon(first.msg), `${line} → ${replay}`);
  }
  for (const e of C.REGISTRY) if (e.scope === 'browser') assert.ok(covered.has(e.name), `${e.name} has a round-trip case: a new command or flag needs its REPLAY formatter`);
});

test('replayLine: failed, redacted and worker-restarting steps are comments; --profile leads; malformed messages never throw', () => {
  assert.equal(C.replayLine({ type: 'snap', urlMatch: 'gh' }), 'snap gh');
  assert.equal(C.replayLine({ type: 'snap', urlMatch: 'gh' }, { ok: false }), '# failed · snap gh');
  assert.equal(C.replayLine({ type: 'snap', urlMatch: 'gh' }, { profile: 'oak' }), '--profile oak snap gh');
  assert.equal(C.replayLine({ type: 'fill', urlMatch: 'gh', target: '@e1', value: 'pw' }, { profile: 'oak' }), '# secret · --profile oak fill gh @e1 -- "***"');
  assert.equal(C.replayLine({ type: 'fill', urlMatch: 'gh', target: '@e1', value: 'pw' }, { ok: false }), '# failed · fill gh @e1 -- "***"');
  assert.equal(C.replayLine({ type: 'dialog', urlMatch: 'gh', accept: true }), 'dialog gh accept', 'a dialog without an answer replays');
  assert.equal(C.replayLine({ type: 'fetch', urlMatch: 'gh', url: 'https://a.test/', headers: {} }), 'fetch gh https://a.test/', 'no header values, nothing to hide');
  assert.equal(C.replayLine({ type: 'extreload' }), '# worker-restart · extreload');
  // raw: only for a line that stays on the computer (the Ask question). The value is quoted like any other word.
  assert.equal(C.replayLine({ type: 'fill', urlMatch: 'gh', target: '@e1', value: 'my pw' }, { raw: true, profile: 'oak' }), '--profile oak fill gh @e1 -- "my pw"');
  assert.equal(C.replayLine({ type: 'fill', urlMatch: 'gh', target: '@e1', value: 'pw' }, { raw: 1 }), '# secret · fill gh @e1 -- "***"', 'only true shows a value');
  assert.equal(C.replayLine({ type: 'type', urlMatch: 'gh', target: '@e1', value: '--draft\nline 2' }, { raw: true }), 'type gh @e1 -- "--draft\\nline 2"', 'text of several lines stays one line');
  assert.equal(C.replayLine({ type: 'upload', urlMatch: 'gh', target: '@e1', files: [{ url: 'https://a.test/my file.pdf' }, { name: 'b.txt', data: 'aGk=' }, '/abs/c.txt'] }, { raw: true }), 'upload gh @e1 "https://a.test/my file.pdf" b.txt /abs/c.txt', 'a link not downloaded yet, sent bytes by name, a path');
  assert.equal(C.replayLine({ type: 'upload', urlMatch: 'gh', target: '@e1', files: 'a.txt' }, { raw: true }), 'upload gh @e1 "***"', 'no file list: nothing to show');
  assert.equal(C.replayLine({ type: 'fetch', urlMatch: 'gh', url: 'https://a.test/', headers: { 'X-A': 'one two', B: 3 } }, { raw: true }), 'fetch gh https://a.test/ --header "X-A: one two" --header "B: 3"');
  assert.equal(C.replayLine({ type: 'dialog', urlMatch: 'gh', accept: false, text: 'no' }, { raw: true }), 'dialog gh dismiss --text no');
  assert.equal(C.replayLine({ type: 'eval', urlMatch: 'gh', code: 'a\nb' }), null, 'multiline code has no one-line form');
  for (const msg of [null, undefined, 'snap', {}, { type: 5 }, { type: '__proto__' }, { type: 'constructor' }, { type: 'toString' }, { type: 'eval' }, { type: 'eval', code: 5 }, { type: 'eval', code: 'x', world: true },
    { type: 'wait', js: true }, { type: 'shot', crop: 'z' }, { type: 'emulate', dsf: '2' }, { type: 'fetch', headers: 'x' }, { type: 'upload', files: 'a.txt' }])
    assert.doesNotThrow(() => [C.replayLine(msg), C.replayLine(msg, { raw: true })], json(msg));
  for (const type of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) assert.equal(C.replayLine({ type }), null, type);
});

test('scroll --until: the text rides the message; up/top, a missing text and a stray flag are refused by name (backlog 14)', async () => {
  assert.deepEqual((await parse('scroll gh "#list" --until "Item 437"')).msg, { type: 'scroll', urlMatch: 'gh', target: '#list', until: 'Item 437' });
  assert.deepEqual((await parse('scroll gh down --until Done --diff')).msg, { type: 'scroll', urlMatch: 'gh', target: 'down', until: 'Done', diff: true });
  await assert.rejects(parse('scroll gh top --until Done'), /--until scrolls toward the end: use down, bottom, or the box's @ref\|css \(not top\)/);
  await assert.rejects(parse('scroll gh down --until'), /^Error: --until needs the text to scroll until: scroll <match> <down\|bottom\|@ref\|css> --until "Item 437"$/);
  await assert.rejects(parse('scroll gh down --until --diff'), /--until needs the text/);
  await assert.rejects(parse('scroll gh down --fast'), /unknown flag --fast \(flags: --diff, --until\)/);
});
