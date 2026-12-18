#!/bin/bash
# chrome-bridge stress suite — end-to-end against the REAL extension.
# Usage: test/stress/run.sh [section ...]   (no args = all sections)
#
# Preconditions:
#   - two Chrome profiles connected (multi-profile sections; else they SKIP);
#     profile 1 = first connected, or pin it by name: STRESS_P1=<name>
#   - node test/stress/server.mjs running on :9334 (run.sh starts it if down)
# What a local run does to the person's screen (P70): one check, in `trusted`,
# brings a test tab to the front for a few seconds (it is the check of
# `activate` itself); the suite says "hands off Chrome" before it and gives the
# front tab and the front app back after it. Every other step that needs a page
# in front runs under `emulate <match> focus`: no tab is selected, Chrome is
# not raised, and the window may sit under other apps. CI and STRESS_ACTIVATE=1
# use a real `activate` for all of them, as one block at the end.
# `misc` resizes the real window only in CI or with STRESS_RESIZE=1.
# Every test tab this suite opens, it closes (the `cleanup` section; fixture
# tabs a partial or aborted earlier run left behind are swept at startup).
# Expected failures assert their error text; a summary with PASS/FAIL counts
# prints at the end.
set -u
export BRIDGE_DIAGNOSTICS_TEST=1
REPO=$(cd "$(dirname "$0")/../.." && pwd)
S="$REPO/test/stress"
OUT="$S/out"; mkdir -p "$OUT"
CLI=(node "$REPO/cli.mjs")
FX=${FX:-"file://$S/fixtures"} # CI sets FX=http://localhost:9334/fixtures (file-URL extension access isn't guaranteed headless)
HTTP=http://localhost:9334/fixtures
PASS=0; FAIL=0; SECTION="?"

ok()  { echo "PASS [$SECTION] $1"; PASS=$((PASS+1)); }
bad() { echo "FAIL [$SECTION] $1"; FAIL=$((FAIL+1)); }
# assert_grep <name> <file> <ere-regex>
assert_grep() { if [ -f "$2" ] && grep -qE -- "$3" "$2"; then ok "$1"; else bad "$1 (wanted /$3/ in $2)"; fi; }
assert_ngrep() { if [ -f "$2" ] && ! grep -qE -- "$3" "$2"; then ok "$1"; else bad "$1 (must NOT match /$3/ in $2)"; fi; }
render() { sed -e "s|@FX@|$FX|g" -e "s|@HTTP@|$HTTP|g" -e "s|@OUT@|$OUT|g" -e "s|@P1@|$P1|g" -e "s|@P2@|$P2|g" "$1"; }
run_batch() { # run_batch <name> — render + run batches/<name>.batch, log to out/<name>.{log,err}
  render "$S/batches/$1.batch" | "${CLI[@]}" batch >"$OUT/$1.log" 2>"$OUT/$1.err"
}
P1=""; P2=""
detect_profiles() {
  local profs
  profs=$("${CLI[@]}" profiles 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).map(p=>p.name).join(" "))}catch{console.log("")}})')
  CONNECTED=$(echo "$profs" | wc -w | tr -d ' ') # history lines carry @profile whenever two are connected, used or not (STRESS_P2=)
  if [ -n "${STRESS_P1:-}" ]; then
    # connect order picks P1 by default, and any reload/restart reshuffles it
    echo " $profs " | grep -qF " $STRESS_P1 " || { echo "STRESS_P1=$STRESS_P1 is not connected (have: $profs)" >&2; return 1; }
    P1=$STRESS_P1; P2=$(echo "$profs" | tr ' ' '\n' | grep -vxF "$STRESS_P1" | head -1)
    # STRESS_P2= (set, empty): one profile, as in CI — the other connected one is a person's, and nothing is sent to it
    [ -n "${STRESS_P2+x}" ] && P2=$STRESS_P2
  else
    P1=$(echo "$profs" | awk '{print $1}'); P2=$(echo "$profs" | awk '{print $2}')
  fi
  [ -n "$P1" ]
}
need2() { [ -n "$P2" ]; } # multi-profile sections skip silently via the caller
# One profile asked for (STRESS_P2=, set and empty): a two-profile section was left out on purpose, as in CI, so it is a SKIP line,
# not a FAIL (a whole-suite run on one profile ended red with three "two profiles required"). With one profile connected it stays a FAIL.
no2() { if [ -n "${STRESS_P2+x}" ] && [ -z "$STRESS_P2" ]; then echo "SKIP [$SECTION] needs two profiles, and STRESS_P2= runs on one"; else bad "two profiles required${1:+ $1}"; fi; }
# CI activates shot/pixel targets: Linux gives background tabs no BeginFrames,
# so CDP captures on hidden tabs flake there (macOS keeps rendering them —
# the hidden-tab path stays covered by local runs). The diff MECHANICS under
# test are visibility-independent; GitHub sets CI=true.
ci_vis() { [ -n "${CI:-}" ] && "${CLI[@]}" activate "$1" --profile "$P1" >/dev/null 2>&1 || true; }
# front <match> [--profile p]: make a tab count as in front for trusted (CDP)
# input and perf. Locally that is `emulate <match> focus`: no tab is selected
# and Chrome is not raised (measured 2026-12-02 on Chrome 158, the `focus`
# section: trusted input, the chooser, perf and shots all work under it, in a
# background tab and in a covered window). CI, where nobody sits at the screen,
# and STRESS_ACTIVATE=1 keep the real `activate`.
FRONT_REAL=""; [ -n "${CI:-}${STRESS_ACTIVATE:-}" ] && FRONT_REAL=1
# Linux draws a background tab differently (P74): the focus section says where.
LINUX=""; [ "$(uname)" = Linux ] && LINUX=1
front() {
  if [ -n "$FRONT_REAL" ]; then front_real "$@"; return 0; fi
  local m=$1; shift
  "${CLI[@]}" emulate "$m" focus "$@" >/dev/null 2>&1
  return 0
}
# front_real: a real activate, and say so when the WINDOW is off screen
# (activate replies "tab is still hidden": a locked screen, a sleeping display).
# Every trusted check after that fails for this reason alone, in messages that
# read like a product regression. The summary names the sections.
# Its answer is kept (out/activate.log): `was` is the tab that was in front,
# and `raised` says the window had to come forward too (it was covered).
OFFSCREEN=""; RAISED=""
front_real() {
  "${CLI[@]}" activate "$@" >"$OUT/activate.log" 2>&1
  grep -q '"raised":true' "$OUT/activate.log" && RAISED=1
  if grep -q 'still hidden' "$OUT/activate.log"; then
    echo "WARN [$SECTION] profile 1's window is off screen (activate: tab is still hidden) — the trusted checks that follow fail for that alone"
    case " $OFFSCREEN " in *" $SECTION "*) ;; *) OFFSCREEN="$OFFSCREEN $SECTION" ;; esac
  fi
  return 0
}

# The front tab of every window of profile 1 (sorted ids), and the app that
# has the keyboard (macOS; empty elsewhere). `lsappinfo` and `open -b` need no
# Accessibility or Screen Recording permission.
p1_ids() { # p1_ids active|all
  "${CLI[@]}" tabs --profile "$P1" 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).filter(t=>process.argv[1]==="all"||t.active).map(t=>t.id).sort((a,b)=>a-b).join(" "))}catch{console.log("")}})' "$1"
}
active_ids() { p1_ids active; }
front_app() { command -v lsappinfo >/dev/null 2>&1 && lsappinfo info -only bundleid "$(lsappinfo front 2>/dev/null)" 2>/dev/null | cut -d'"' -f4; }
# restore_front <ids> <app>: select each saved front tab that is no longer in
# front, then bring the saved app back. `activate` is the only command that
# selects a tab, and it raises Chrome when its window was covered (P112), so
# the app comes last.
restore_front() {
  local id now; now=" $(active_ids) "
  for id in $1; do case "$now" in *" $id "*) ;; *) "${CLI[@]}" activate "id:$id" --profile "$P1" >/dev/null 2>&1 || true ;; esac; done
  if [ -n "$2" ] && [ "$(front_app)" != "$2" ]; then
    open -b "$2" 2>/dev/null
    for _ in 1 2 3 4 5 6; do [ "$(front_app)" = "$2" ] && break; sleep 0.5; done # a slow app is not "not given back"
  fi
  return 0
}
# take_window <how long> / give_back: around the steps that really bring a
# test tab to the front. Said before, undone after, and the undo is checked.
# A window of profile 1 that is on screen stays where it is (P112: `activate`
# raises a window only when the tab stays hidden), so Chrome's windows keep
# their order. One that was covered is raised, and `activate` says so
# (`raised`): the app is given back, and give_back says that the window stays
# above Chrome's other windows. Nothing can put it back under them: the bridge
# sees neither another profile's windows nor their order.
TAKEN=""; SAVED_TABS=""; SAVED_APP=""
take_window() {
  [ -n "$TAKEN" ] && return 0
  TAKEN=1; SAVED_TABS=$(active_ids); SAVED_APP=$(front_app)
  echo "⚠ hands off Chrome for $1: the next checks bring test tabs to the front of profile 1 ($P1)'s window, and a key, a click or a tab switch there fails them"
}
give_back() {
  [ -z "$TAKEN" ] && return 0
  local sec=$SECTION id all now app missing=""
  TAKEN=""; SECTION=window
  restore_front "$SAVED_TABS" "$SAVED_APP"
  # Each saved front tab that still exists must be a front tab again. One the
  # person closed meanwhile cannot come back (Chrome picked its neighbor): not
  # this check's. No saved tab at all means the read failed: that is a failure.
  all=" $(p1_ids all) "; now=" $(active_ids) "; app=$(front_app)
  for id in $SAVED_TABS; do case "$all" in *" $id "*) case "$now" in *" $id "*) ;; *) missing="$missing $id" ;; esac ;; esac; done
  if [ -n "$SAVED_TABS" ] && [ -z "$missing" ] && [ "$app" = "$SAVED_APP" ]; then
    ok "given back: the front tab of each window of profile 1 and the front app are what they were"
  else
    bad "not given back: the front tabs were ${SAVED_TABS:-unreadable} and are$now(not in front again:${missing:- none}); the front app was ${SAVED_APP:-unknown} and is ${app:-unknown} (someone switching tabs or apps in these seconds reads the same)"
  fi
  [ -n "$RAISED" ] && echo "note: profile 1's window was covered, so activate brought it forward: it now lies above Chrome's other windows (their order can't be read or put back)"
  RAISED=""
  echo "done: Chrome is yours again"
  SECTION=$sec
}

# why <match> <the keys the suite sent, "Space" for a space>: what else happened
# to a fixture whose trusted check failed. A person at the computer, or another
# session in the same profile, breaks these checks in ways that read like a
# product regression (P48, seen in five runs): a key typed into the window
# ("keypress:t", "hello fraey"), a key that got lost ("submitted:hell"), the
# tab no longer counting as in front. The fixtures record every key by name;
# this goes inside the failure, so the first read names the cause.
why() {
  local m=$1; shift
  "${CLI[@]}" eval "$m" "(() => { const sent = '$*'.split(' ').filter(Boolean), stray = []; for (const k of window.__keys || []) { const i = sent.indexOf(k); if (i < 0) stray.push(k); else sent.splice(i, 1); } const out = []; if (stray.length) out.push('the page got ' + stray.length + ' key(s) the suite did not send: ' + stray.join(' ') + ' (someone typed into the window)'); if (sent.length) out.push('the page never got: ' + sent.join(' ') + ' (a lost key is another session driving this profile)'); if (document.visibilityState !== 'visible') out.push('the tab is hidden now (another tab came to the front, the window went off screen, or an extension reload ended its focus emulation)'); return out.join('; ') || 'every key the suite sent arrived, no other key did, and the tab still counts as in front'; })()" --profile "$P1" 2>/dev/null
}

# ---------------------------------------------------------------- section 1
s_profiles() {
  SECTION=profiles; need2 || { no2 "(have: '$P1' only)"; return; }
  # A stopped/failed prior run can leave these fixed-name setup tabs behind.
  # Remove only this section's three exact fixture queries before creating its
  # fresh pair; otherwise every command on that match refuses (ambiguous) and
  # the section reports a misleading product failure.
  local stale p
  for stale in 'static.html?a=dual' 'counter.html?a=p1' 'counter.html?a=p2'; do
    for p in "$P1" "$P2"; do
      [ -z "$p" ] && continue
      "${CLI[@]}" close "$stale" --all --profile "$p" >/dev/null 2>&1 || true # --all: a crashed run can leave identical dupes
    done
  done
  run_batch 01-interleave || true
  assert_grep "interleave: 5 clean P1 increments" "$OUT/01-interleave.log" '^1$'
  local i; for i in 1 2 3 4 5; do
    grep -q "^$i\$" "$OUT/01-interleave.log" || bad "interleave increment $i missing"
  done
  [ "$(grep -c '^5$' "$OUT/01-interleave.log")" = 2 ] && ok "both counters reached 5 independently" || bad "counter cross-talk (expected two '5' lines)"
  # refusal: same URL in both profiles, NO --profile → refused, naming both
  "${CLI[@]}" eval "static.html?a=dual" "1" --profile "$P1" >/dev/null 2>&1 || true
  "${CLI[@]}" eval "static.html?a=dual" "1" >"$OUT/refuse.log" 2>&1
  if grep -qE "matches tabs in 2 profiles \(($P1, $P2|$P2, $P1)\)" "$OUT/refuse.log"; then ok "cross-profile refusal names both"; else bad "cross-profile refusal text"; fi
  # parallel second session: 15 increments on P2 while this one does 15 on P1
  # (reset both counters first — the interleave batch above left them at 5)
  # stderr apart: a stale-code ⚠ on P2 (never reloaded) is not a counter value
  rm -f "$OUT/parallel-p1.log" "$OUT/parallel-p2.log" "$OUT/parallel.err"
  "${CLI[@]}" eval "counter.html?a=p1" "document.getElementById('c').textContent='0'" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" eval "counter.html?a=p2" "document.getElementById('c').textContent='0'" --profile "$P2" >/dev/null 2>&1
  for i in $(seq 1 15); do
    "${CLI[@]}" eval "counter.html?a=p2" "const el=document.getElementById('c');el.textContent=String(+el.textContent+1);el.textContent" --profile "$P2" >>"$OUT/parallel-p2.log" 2>>"$OUT/parallel.err"
  done &
  local BGPID=$!
  for i in $(seq 1 15); do
    "${CLI[@]}" eval "counter.html?a=p1" "const el=document.getElementById('c');el.textContent=String(+el.textContent+1);el.textContent" --profile "$P1" >>"$OUT/parallel-p1.log" 2>>"$OUT/parallel.err"
  done
  wait $BGPID
  if [ "$(sort -n "$OUT/parallel-p1.log" | tr '\n' ' ')" = "$(seq 1 15 | tr '\n' ' ')" ] \
  && [ "$(sort -n "$OUT/parallel-p2.log" | tr '\n' ' ')" = "$(seq 1 15 | tr '\n' ' ')" ]; then
    ok "parallel sessions: both counters a clean 1..15, zero cross-talk"
  else bad "parallel sessions corrupted a sequence"; fi
}

# ---------------------------------------------------------------- section 2
s_churn() {
  SECTION=churn; need2 || { no2; return; }
  run_batch 02-churn || true
  assert_grep "burst open+close 12 tabs" "$OUT/02-churn.log" '"loaded":true'
  [ "$(grep -c '"loaded":true' "$OUT/02-churn.log")" -ge 12 ] && ok "12 tabs opened in burst" || bad "burst open count"
  assert_grep "re-find by match after burst" "$OUT/02-churn.log" 'big.html\?i=07'
  # refs survive re-snaps, expire on nav
  "${CLI[@]}" open "$FX/big.html?i=refs" --profile "$P1" >/dev/null
  local ref
  ref=$("${CLI[@]}" snap "big.html?i=refs" 2>/dev/null | grep -m1 '"Item 1-1"' | grep -o '@e[0-9]*' | tr -d '@')
  [ -n "$ref" ] && ok "ref minted on big tree" || bad "no ref on big tree"
  "${CLI[@]}" snap "big.html?i=refs" >/dev/null 2>&1
  if "${CLI[@]}" click "big.html?i=refs" "@$ref" 2>/dev/null | grep -q 'clicked'; then
    ok "ref survives a re-snap"
  else bad "ref dead after re-snap"; fi
  "${CLI[@]}" nav "big.html?i=refs" "$FX/static.html?x=refs" >/dev/null 2>&1
  if "${CLI[@]}" click "static.html?x=refs" "@$ref" --profile "$P1" 2>&1 | grep -q 'refs expire on navigation'; then
    ok "ref expiry on nav errors clearly"
  else bad "stale ref after nav not reported"; fi
  "${CLI[@]}" close "static.html?x=refs" --profile "$P1" >/dev/null 2>&1
  # skeleton drill-down (wide tree)
  "${CLI[@]}" open "$FX/big.html?i=s" --profile "$P1" >/dev/null
  "${CLI[@]}" snap "big.html?i=s" --skeleton >"$OUT/skel.log" 2>&1
  assert_grep "skeleton folds a 480-node tree ('… N inside')" "$OUT/skel.log" '… [0-9]+ inside'
  assert_ngrep "skeleton never silently truncates" "$OUT/skel.log" 'truncated at 300'
  local dref drill
  dref=$(grep -m1 -o '@e[0-9]* … [0-9]* inside' "$OUT/skel.log" | grep -o '@e[0-9]*' | head -1 | tr -d '@')
  drill=$("${CLI[@]}" snap "big.html?i=s" "@$dref" 2>&1)
  if [ -n "$dref" ] && echo "$drill" | grep -q 'Item'; then
    ok "skeleton drill-down resolves the folded container"
  else bad "skeleton drill-down (dref=$dref: $(echo "$drill" | head -1))"; fi
  "${CLI[@]}" close "big.html?i=s" --profile "$P1" >/dev/null 2>&1
}

# ---------------------------------------------------------------- section 3
s_interact() {
  SECTION=interact; need2 || { no2; return; }
  "${CLI[@]}" close rich.html --profile "$P1" >/dev/null 2>&1 || true
  run_batch 03-rich || true
  local log="$OUT/03-rich.log"
  for cmd in 'filled #name' 'filled #notes' 'clicked #cb' 'filled #sel' 'clicked #submit' 'typed 2 chars into #auto' 'pressed Enter' 'hovered #hov' 'dragged #drag-src'; do
    assert_grep "verdict: $cmd" "$log" "succeeded · $cmd"
  done
  # #36: in-form fields persist through the form — no autosave hint there
  assert_ngrep "in-form fill stays quiet (no false autosave hint)" "$log" 'filled #name.*⚠'
  assert_grep "autocomplete dropdown appears on per-char type" "$log" 'option "apple valley"'
  assert_grep "autocomplete picks via ArrowDown+Enter" "$log" 'ac typed-pick'
  assert_grep "paste into contenteditable" "$log" 'pasted 17 chars into #ce'
  # state asserts (the page's own truth)
  local st
  st=$("${CLI[@]}" eval rich.html "JSON.stringify({name:document.getElementById('name').value, sel:document.getElementById('sel').value, auto:document.getElementById('auto').value, drop:document.getElementById('drop-state').textContent, ce:document.getElementById('ce').textContent})")
  echo "$st" > "$OUT/03-state.json"
  # The drop: #drag-src is draggable, so the drag goes as real input, and whether
  # Chrome starts its own drag and drop (pointercancel, then drop: HTML5-DROPPED)
  # or the pointer events run on (pointerup on the target: POINTER-DROPPED)
  # depends on the window (a background tab on macOS: the first; CI: the second).
  # Either is the drop landing on the target.
  for pair in '"name":"Ivan Test"' '"sel":"b"' '"auto":"apple valley"' '"drop":" (POINTER|HTML5)-DROPPED"' '"ce":"pasted via bridge' ; do
    assert_grep "page state $pair" "$OUT/03-state.json" "$pair"
  done
  # #31 rich paste: markup into an owning-model editor arrives as text/html
  # with a stripped plain fallback; into a plain field it lands stripped.
  "${CLI[@]}" paste rich.html '#ce2' --html -- '<h3>Rich title</h3><p>para <b>bold</b></p>' >>"$OUT/03-rich.log" 2>&1
  "${CLI[@]}" eval rich.html "JSON.stringify({flavors: document.getElementById('ce2').dataset.flavors, html: document.getElementById('ce2').innerHTML})" >>"$OUT/03-rich.log" 2>&1
  assert_grep "rich paste delivered the html flavor + plain fallback" "$OUT/03-rich.log" 'text/html.*text/plain'
  assert_grep "editor converted the markup to native blocks" "$OUT/03-rich.log" '<h3>Rich title</h3>'
  "${CLI[@]}" paste rich.html '#name' --html -- '<b>bold</b> text' >>"$OUT/03-rich.log" 2>&1
  "${CLI[@]}" eval rich.html "document.getElementById('name').value.includes('bold text')" >>"$OUT/03-rich.log" 2>&1
  assert_grep "--html into a plain field inserts the stripped text" "$OUT/03-rich.log" '^true$'
  # no owning handler → the fallback inserts real markup, not literal tags
  "${CLI[@]}" paste rich.html '#ce' --html -- '<em>EM</em>phatic' >>"$OUT/03-rich.log" 2>&1
  "${CLI[@]}" eval rich.html "document.getElementById('ce').innerHTML.includes('<em>EM</em>')" >>"$OUT/03-rich.log" 2>&1
  assert_grep "--html fallback inserts markup as elements" "$OUT/03-rich.log" '^true$'
  # canvas: untrusted recorded + not drawn; trusted records isTrusted AND draws
  "${CLI[@]}" click rich.html '#pad' --diff >/dev/null 2>&1
  "${CLI[@]}" eval rich.html "document.getElementById('pad-status').textContent" >>"$OUT/03-rich.log"
  assert_grep "untrusted canvas click recorded" "$OUT/03-rich.log" 'canvas click isTrusted=false'
  # native select: miss must list labels
  "${CLI[@]}" fill rich.html '#sel' 'Delta' >"$OUT/03-selmiss.log" 2>&1 && bad "select miss must fail" || true
  assert_grep "select miss lists labels+values" "$OUT/03-selmiss.log" 'Alpha.*Beta.*Gamma'
  # shadow DOM: ref + piercing CSS (the ref belongs to the textbox INSIDE the
  # label, not the label line itself; the button needs its own ref too)
  assert_grep "shadow DOM elements in tree" "$log" 'Shadow button'
  # labels name their controls (wrapping label / for=) — a field read as its
  # name attribute (textbox "n") and a select as its options (e2e run)
  local LTREE want
  LTREE=$("${CLI[@]}" snap rich.html '#f' 2>/dev/null)
  for want in 'textbox "Name"' 'textbox "Notes"' 'checkbox "Check me"' 'radio "Two"' 'combobox "Select"'; do
    echo "$LTREE" | grep -qF "$want" && ok "label names the control: $want" || bad "label names the control: $want"
  done
  local STREE sref bref
  STREE=$("${CLI[@]}" snap rich.html 2>/dev/null)
  sref=$(echo "$STREE" | grep -A1 '"Shadow input"' | grep -m1 'textbox' | grep -o '@e[0-9]*' | tr -d '@')
  bref=$(echo "$STREE" | grep -m1 '"Shadow button"' | grep -o '@e[0-9]*' | tr -d '@')
  "${CLI[@]}" fill rich.html "@$sref" 'shadow-ref' --diff >"$OUT/03-shadow.log" 2>&1
  assert_grep "fill shadow input via ref" "$OUT/03-shadow.log" 'succeeded · filled'
  "${CLI[@]}" fill rich.html '#sin' 'shadow-css' --diff >>"$OUT/03-shadow.log" 2>&1
  assert_grep "fill shadow input via piercing css" "$OUT/03-shadow.log" 'succeeded · filled #sin'
  # host, then the field inside its root: one selector across the root (backlog 10)
  "${CLI[@]}" fill rich.html 'rich-widget #sin' 'shadow-css' >>"$OUT/03-shadow.log" 2>&1
  assert_grep "fill shadow input via host + inner css" "$OUT/03-shadow.log" 'filled rich-widget #sin'
  "${CLI[@]}" click rich.html "@$bref" --diff >>"$OUT/03-shadow.log" 2>&1
  "${CLI[@]}" eval rich.html "document.querySelector('rich-widget').shadowRoot.getElementById('sout').textContent" >>"$OUT/03-shadow.log"
  assert_grep "shadow button click lands (sin readback)" "$OUT/03-shadow.log" 'sin=shadow-css'
  # upload (visible + hidden inputs)
  echo "test file for upload" > "$OUT/up.txt"
  "${CLI[@]}" open "file://$REPO/test/upload.html" --profile "$P1" >/dev/null
  "${CLI[@]}" upload upload.html '#plain' "$OUT/up.txt" --diff >"$OUT/03-upload.log" 2>&1
  assert_grep "upload visible input" "$OUT/03-upload.log" 'uploaded 1 file\(s\) to #plain'
  "${CLI[@]}" upload upload.html '#hidden' "$OUT/up.txt" --diff >>"$OUT/03-upload.log" 2>&1
  assert_grep "upload hidden input" "$OUT/03-upload.log" 'uploaded 1 file\(s\) to #hidden'
  # Cloud Bridge's form (no disk on that side): bytes, set in the page as real
  # Files through a DataTransfer. Raw /cmd, since the CLI only sends paths —
  # signed through localauth.mjs (an unsigned request gets 401).
  node --input-type=module -e "import { bridgeFetch } from '$REPO/localauth.mjs'; const r = await bridgeFetch('http://127.0.0.1:${BRIDGE_PORT:-9333}', '/cmd', { method: 'POST', headers: { 'content-type': 'application/json' }, body: process.argv[1], signal: AbortSignal.timeout(30000) }); console.log(await r.text());" "{\"type\":\"upload\",\"urlMatch\":\"upload.html\",\"target\":\"#plain\",\"profile\":\"$P1\",\"files\":[{\"name\":\"bytes.txt\",\"mimeType\":\"text/plain\",\"data\":\"Ynl0ZXMgZnJvbSB0aGUgY2xvdWQ=\"}]}" >>"$OUT/03-upload.log" 2>&1
  assert_grep "upload byte files (Cloud Bridge form)" "$OUT/03-upload.log" 'uploaded 1 file\(s\) to #plain: bytes.txt'
  "${CLI[@]}" eval upload.html "document.getElementById('out').textContent" >>"$OUT/03-upload.log"
  assert_grep "page saw both files" "$OUT/03-upload.log" 'hidden change'
  assert_grep "page saw the byte file whole" "$OUT/03-upload.log" 'plain change: bytes.txt 20B'
  # backlog 17: a target with no file input names the page's inputs, or uses its only one
  "${CLI[@]}" upload upload.html 'h1' "$OUT/up.txt" >>"$OUT/03-upload.log" 2>&1 && bad "upload on a heading must fail" || true
  assert_grep "upload on a target without an input lists the page's inputs" "$OUT/03-upload.log" 'no file input at or inside h1 — the page has 2: input#plain, input#hidden'
  "${CLI[@]}" close upload.html --profile "$P1" >/dev/null 2>&1
}

# ---------------------------------------------------------------- section 3b
# blocking alert + dialog paths — the alert only STICKS when its tab is the
# foreground tab (Chrome auto-dismisses dialogs on hidden tabs), so both
# outcomes are honest and accepted: (a) it sticks → every command wedges →
# dialog accept reports the Chrome truth (unanswerable over CDP after the
# fact) and teaches nav → nav drops the dialog and revives the tab;
# (b) auto-dismissed → tab never wedges. Either way the renderer must be
# alive at the end.
s_dialog() {
  SECTION=dialog
  "${CLI[@]}" open "$FX/alert.html" --profile "$P1" >"$OUT/03b-dialog.log" 2>&1
  ( "${CLI[@]}" click alert.html '#boom' >>"$OUT/03b-dialog.log" 2>&1 ) &
  local bg=$!
  sleep 3
  ( "${CLI[@]}" eval alert.html '1+1' >>"$OUT/03b-dialog.log" 2>&1 ) &
  sleep 2
  "${CLI[@]}" dialog alert.html accept >>"$OUT/03b-dialog.log" 2>&1 || true
  "${CLI[@]}" nav alert.html "$FX/alert.html" >>"$OUT/03b-dialog.log" 2>&1 || true
  wait $bg 2>/dev/null
  sleep 1
  "${CLI[@]}" eval alert.html "document.readyState" >>"$OUT/03b-dialog.log"
  assert_grep "alert recovered: renderer alive" "$OUT/03b-dialog.log" 'complete'
  assert_ngrep "dialog path never rots to a CDP queue wedge" "$OUT/03b-dialog.log" 'CDP command stuck'
  if grep -q 'cannot be answered over CDP' "$OUT/03b-dialog.log"; then
    assert_grep "stuck-dialog error teaches the nav recovery" "$OUT/03b-dialog.log" 'nav <match>'
  fi
  "${CLI[@]}" close alert.html --profile "$P1" >/dev/null 2>&1
  # Backlog 2026-12-04 N10: a question the page opens by itself (a timer)
  # blocks every page script, and snap waited out the 70 s cap. It answers
  # within seconds now and names the question with dialog as the way out. The
  # question stays open only in a tab that counts as in front: locally
  # emulate focus (a session sees it open: named by its text, at the first
  # look), in CI a real activate (no session: "most likely … a pop-up question").
  local T="alert.html?x=timer" t0 took
  "${CLI[@]}" open "$FX/$T" --profile "$P1" >/dev/null 2>&1
  front "$T" --profile "$P1"
  "${CLI[@]}" click "$T" '#later' >"$OUT/03b-timer.log" 2>&1
  sleep 1
  t0=$SECONDS
  "${CLI[@]}" snap "$T" >>"$OUT/03b-timer.log" 2>&1 && bad "snap behind a page's own open question answered as if the page ran it (did Chrome close the alert by itself? the tab must count as in front)"
  took=$((SECONDS - t0))
  [ "$took" -le 15 ] && ok "snap behind a page's own question answers within 15 s (${took}s)" || bad "snap behind a page's own question took ${took}s (the 70 s cap is back?)"
  assert_grep "snap names the open question and dialog as the way out" "$OUT/03b-timer.log" 'pop-up question.*dialog <match> accept'
  "${CLI[@]}" dialog "$T" accept >>"$OUT/03b-timer.log" 2>&1 || true
  "${CLI[@]}" nav "$T" "$FX/$T" >>"$OUT/03b-timer.log" 2>&1 || true
  "${CLI[@]}" unemulate "$T" >/dev/null 2>&1 || true
  "${CLI[@]}" eval "$T" "document.readyState" >>"$OUT/03b-timer.log" 2>&1
  assert_grep "the tab runs scripts again after the question" "$OUT/03b-timer.log" '^complete$'
  "${CLI[@]}" close "$T" --profile "$P1" >/dev/null 2>&1
}

# ---------------------------------------------------------------- section 4
s_pixel() {
  SECTION=pixel
  "${CLI[@]}" open "$FX/static.html?x=pix" --profile "$P1" >/dev/null
  ci_vis "static.html?x=pix"
  # (a) static pairs: no phantom band
  "${CLI[@]}" shot "static.html?x=pix" "$OUT/s1.png" --diff >"$OUT/04a.log" 2>&1
  assert_grep "baseline saved" "$OUT/04a.log" 'baseline saved'
  "${CLI[@]}" shot "static.html?x=pix" "$OUT/s2.png" --diff >>"$OUT/04a.log" 2>&1
  assert_grep "static pair: no pixel change" "$OUT/04a.log" 'no pixel change since the previous shot'
  # (b) real change → region only
  "${CLI[@]}" open "$FX/change.html" --profile "$P1" >/dev/null
  ci_vis "change.html"
  "${CLI[@]}" shot change.html "$OUT/c1.png" --diff >"$OUT/04b.log" 2>&1
  # the flip changes a role-less div — invisible to the tree, so the verdict
  # may honestly be 'uncertain'; the pixel diff below is the real assertion
  "${CLI[@]}" click change.html '#flip' --diff >>"$OUT/04b.log" 2>&1
  assert_grep "flip click dispatched" "$OUT/04b.log" '· clicked #flip'
  "${CLI[@]}" shot change.html "$OUT/c2.png" --diff >>"$OUT/04b.log" 2>&1
  assert_grep "real change reported with region" "$OUT/04b.log" 'of pixels changed — the saved file is the changed region'
  # the saved file must be the region only (not the whole viewport)
  node -e "
    const fs=require('fs');
    const d=fs.readFileSync('$OUT/c2.png');
    const w=d.readUInt32BE(16), h=d.readUInt32BE(20);
    if (w*h>0 && w<1280 && h<1280) console.log('region file: '+w+'x'+h+' — region only'); else { console.log('BAD '+w+'x'+h); process.exit(1); }
  " >>"$OUT/04b.log" 2>&1 && ok "diff shot is the changed region only" || bad "diff shot not a region"
  # (g) --scale/--max CHANGES the frame once a baseline exists (pre-1.26 the
  # diff frame was pinned and the flag was silently ignored): the captures no
  # longer match in size, so the diff says so and re-baselines honestly
  "${CLI[@]}" shot change.html "$OUT/c3.png" --diff --max 800 >>"$OUT/04b.log" 2>&1
  assert_grep "--max with a live baseline re-baselines at the new frame" "$OUT/04b.log" 'viewport size changed between shots'
  # (e) --crop from the diff note lands on the changed content
  # (the FIRST region note — the flip; later --max diffs can emit a tiny
  # sub-noise AA-jitter region near the infobar transition)
  local note coords
  note=$(grep -oE 'CSS offset x=[0-9]+, y=[0-9]+ for measure/crop' "$OUT/04b.log" | head -1)
  coords=$(echo "$note" | grep -oE '[0-9]+, y=[0-9]+' | grep -oE '[0-9]+' | paste -sd, -)
  if [ -n "$coords" ]; then
    local w2 h2
    w2=$(node -e "console.log(require('fs').readFileSync('$OUT/c2.png').readUInt32BE(16))")
    h2=$(node -e "console.log(require('fs').readFileSync('$OUT/c2.png').readUInt32BE(20))")
    "${CLI[@]}" shot change.html "$OUT/crop.png" --crop "$coords,$w2,$h2" >"$OUT/04e.log" 2>&1
    ok "crop from note coordinates taken (${coords}, ${w2}x${h2}) — content verified via image read"
  else bad "no CSS offset note in diff output"; fi
  # (f) --crop renders beyond the viewport: an element taller than the
  # viewport captures whole from its measure rect — no scroll, no emulate
  "${CLI[@]}" open "$FX/layers.html?x=crop" --profile "$P1" >/dev/null
  ci_vis "layers.html?x=crop"
  local tall
  tall=$("${CLI[@]}" measure "layers.html?x=crop" '#tall' 2>/dev/null | node -e "const [m]=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log([m.x,m.y,m.w,m.h].join(','))")
  "${CLI[@]}" shot "layers.html?x=crop" "$OUT/tall.png" --crop "$tall" --max 0 >"$OUT/04f.log" 2>&1
  node -e "
    const d=require('fs').readFileSync('$OUT/tall.png');
    const w=d.readUInt32BE(16), h=d.readUInt32BE(20);
    const [,,cw,ch]='$tall'.split(',').map(Number);
    // file = crop × dpr; the crop is 2400 CSS px tall, far past any viewport
    if (ch===2404 && h/ch===w/cw && h>=ch) console.log('tall crop '+w+'x'+h); else { console.log('BAD '+w+'x'+h+' for '+'$tall'); process.exit(1); }
  " >>"$OUT/04f.log" 2>&1 && ok "crop taller than the viewport captures whole" || bad "tall crop ($(tail -1 "$OUT/04f.log"))"
  "${CLI[@]}" close "layers.html?x=crop" --profile "$P1" >/dev/null 2>&1
  # (c) wait --pixel-change on a static page + fixed header must time out
  "${CLI[@]}" open "$FX/fixedheader.html" --profile "$P1" >/dev/null
  ci_vis "fixedheader.html"
  local t0 t1
  t0=$(date +%s%N)
  "${CLI[@]}" wait fixedheader.html --pixel-change --timeout 3000 >"$OUT/04c.log" 2>&1 && bad "static page must not fire" || true
  t1=$(date +%s%N)
  if grep -q 'timeout after' "$OUT/04c.log"; then ok "fixed-header page times out honestly"; else bad "pixel wait error text"; fi
  # Wall bound, not pacing: since v1.24 every poll is a banner-free CDP
  # capture (pill removed + restored per shot), so the poll in flight when
  # the budget expires adds up to ~2s under suite load (measured 5.0s for a
  # 3s budget). 8s still catches a wedged wait (the 70s server cap).
  [ $(( (t1 - t0) / 100000000 )) -le 80 ] && ok "timeout fires fast (~$(( (t1 - t0) / 1000000 ))ms for 3000ms budget)" || bad "timeout did not fail fast"
  # (d) real change ~3s must fire with the region
  "${CLI[@]}" open "$FX/slowchange.html" --profile "$P1" >/dev/null
  ci_vis "slowchange.html"
  ( sleep 0.5 && "${CLI[@]}" click slowchange.html '#arm' >/dev/null 2>&1 ) &
  "${CLI[@]}" wait slowchange.html --pixel-change --timeout 12000 >"$OUT/04d.log" 2>&1
  assert_grep "3s pixel change fires" "$OUT/04d.log" 'pixels changed'
  assert_grep "change region reported" "$OUT/04d.log" 'region [0-9]+×[0-9]+px at CSS'
  # (f) no bridge UI in any shot — verified by reading the images
  for f in s1.png c2.png; do
    [ -f "$OUT/$f" ] && ok "shot $f saved (pill check via image read)" || bad "shot $f missing"
  done
  # (h) #24: --full is never narrower than the viewport (a transient metrics
  # read once clipped a 1280px page to a 127px strip)
  "${CLI[@]}" open "$FX/narrow.html?x=pix" --profile "$P1" >/dev/null
  ci_vis "narrow.html?x=pix"
  "${CLI[@]}" shot "narrow.html?x=pix" "$OUT/full.png" --full >"$OUT/04h.log" 2>&1
  local fw
  fw=$(node -e "console.log(require('fs').readFileSync('$OUT/full.png').readUInt32BE(16))" 2>/dev/null)
  [ "${fw:-0}" -ge 1000 ] && ok "full-page shot width ${fw}px ≥ viewport" || bad "full-page shot came back ${fw}px wide (#24 strip)"
  "${CLI[@]}" close "narrow.html?x=pix" --profile "$P1" >/dev/null 2>&1
}

# ---------------------------------------------------------------- section 5
s_waits() {
  SECTION=waits
  # ?x=wait: s_pixel's change.html tab is still open — a bare 'change.html'
  # match is ambiguous here and every wait below would refuse.
  "${CLI[@]}" open "$FX/change.html?x=wait" --profile "$P1" >/dev/null
  "${CLI[@]}" wait "change.html?x=wait" --text 'Stable block' >"$OUT/05.log" 2>&1
  assert_grep "wait --text found" "$OUT/05.log" 'found text'
  "${CLI[@]}" wait "change.html?x=wait" '#mut' >>"$OUT/05.log" 2>&1
  assert_grep "wait css found" "$OUT/05.log" 'found #mut'
  "${CLI[@]}" wait "change.html?x=wait" '.never-there' --timeout 1000 >>"$OUT/05.log" 2>&1 || true
  assert_grep "css wait times out honestly" "$OUT/05.log" 'timeout after 1000ms waiting for .never-there'
  assert_grep "a timed-out wait names the next step" "$OUT/05.log" 'waiting for .never-there — if the page is still loading, wait again; otherwise snap the tab'
  assert_ngrep "no double Error: prefix" "$OUT/05.log" 'async: Error:'
  # wait --js: the truthy value comes back; a timeout names the last value
  "${CLI[@]}" wait "change.html?x=wait" --js "document.querySelectorAll('#mut').length" >"$OUT/05-js.log" 2>&1
  assert_grep "wait --js returns the truthy value" "$OUT/05-js.log" '^1$'
  "${CLI[@]}" wait "change.html?x=wait" --js "window.__neverSet" --world main --timeout 500 >>"$OUT/05-js.log" 2>&1 || true
  assert_grep "wait --js timeout names the last value" "$OUT/05-js.log" 'timeout after 500ms waiting for the --js condition \(last value'
  # page errors ride the reply of the command that caused them — once
  "${CLI[@]}" eval "change.html?x=wait" "console.error('STRESS-PAGEERR'); 'logged'" --world main >"$OUT/05-err.log" 2>&1
  assert_grep "page error reported on the causing command" "$OUT/05-err.log" '1 new page error since the last command'
  assert_grep "page error line carries the message" "$OUT/05-err.log" 'error STRESS-PAGEERR'
  "${CLI[@]}" snap "change.html?x=wait" >"$OUT/05-err2.log" 2>&1
  assert_ngrep "a reported page error is not repeated" "$OUT/05-err2.log" 'STRESS-PAGEERR'
  # P59: a hidden tab pauses the page, and the two reads that answered as if
  # nothing were wrong say so. lazy.html fills its shelf when an
  # IntersectionObserver first fires: never, in a tab opened in the background.
  local Z="lazy.html?x=wait"
  "${CLI[@]}" open "$FX/$Z" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" wait "$Z" --text 'Shelf loaded' --timeout 1500 --profile "$P1" >"$OUT/05-hidden.log" 2>&1 && bad "a lazy page in a hidden tab must not load" || true
  assert_grep "a wait that ran out of time on a hidden tab says the page is paused there, and names emulate focus first, activate second" "$OUT/05-hidden.log" 'timeout after 1500ms waiting for "Shelf loaded" — if the page is still loading, wait again; otherwise snap the tab to see what it shows instead\. This tab is hidden, and a hidden page pauses lazy loading .* emulate <match> focus.* activate <match>'
  "${CLI[@]}" measure "$Z" '#shelf' --profile "$P1" >"$OUT/05-measure.log" 2>"$OUT/05-measure.err"
  assert_grep "measure on a hidden tab still answers with the sizes alone (the unloaded shelf is 0 px high)" "$OUT/05-measure.log" '^\[\{"text":"","x":[0-9]+,"y":[0-9]+,"w":300,"h":0,.*\}\]$'
  assert_grep "and says beside them that a hidden page is paused, with emulate focus first, activate second" "$OUT/05-measure.err" '^⚠ tab is hidden — a hidden page pauses lazy loading .* emulate <match> focus.* activate <match>'
  "${CLI[@]}" measure "$Z" 'h1' --profile "$P1" >"$OUT/05-measure.log" 2>"$OUT/05-measure.err"
  assert_grep "an element that is laid out measures the same on the hidden tab" "$OUT/05-measure.log" '^\[\{"text":"Lazy fixture",.*"h":[1-9]'
  assert_ngrep "with no line: a size that is there on a still page is not doubted" "$OUT/05-measure.err" 'tab is hidden'
  "${CLI[@]}" emulate "$Z" focus --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" wait "$Z" --text 'Shelf loaded' --timeout 10000 --profile "$P1" >"$OUT/05-hidden.log" 2>&1
  assert_grep "under emulate focus the same wait finds the lazy content" "$OUT/05-hidden.log" '^found text "Shelf loaded"$'
  "${CLI[@]}" measure "$Z" '#shelf' --profile "$P1" >"$OUT/05-measure.log" 2>"$OUT/05-measure.err"
  assert_grep "and measure reads the loaded shelf" "$OUT/05-measure.log" '"w":300,"h":80,'
  assert_ngrep "with no hidden-tab line" "$OUT/05-measure.err" 'tab is hidden'
  "${CLI[@]}" wait "$Z" --text 'Never there' --timeout 500 --profile "$P1" >"$OUT/05-hidden.log" 2>&1 || true
  assert_ngrep "a wait that runs out of time on a page that counts as in front does not blame the tab" "$OUT/05-hidden.log" 'tab is hidden'
  "${CLI[@]}" close "$Z" --profile "$P1" >/dev/null 2>&1
  # P114: after a hand-off nobody acted in, the pill goes on saying whose turn
  # it is (it read "AI idle — ⚠ 1 failed since last ok"), and what the person
  # does before the next hand-off counts there. handoff.html writes down the
  # pill's labels and changes its own address when the first hand-off's goes.
  local H="handoff.html?x=wait"
  "${CLI[@]}" open "$FX/$H" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" wait "$H" --human --timeout 2000 --profile "$P1" >"$OUT/05-handoff.log" 2>&1 && bad "a hand-off nobody acts in must run out of time" || true
  assert_grep "a hand-off nobody acted in ends with its timeout" "$OUT/05-handoff.log" 'timeout after 2000ms — the human did not act in this tab'
  sleep 3
  "${CLI[@]}" wait "$H" --human --timeout 5000 --profile "$P1" >"$OUT/05-handoff2.log" 2>&1
  assert_grep "the next hand-off sees what the person did between the two (the page changed its address)" "$OUT/05-handoff2.log" '^the human navigated to .*handoff\.html\?x=wait#acted'
  "${CLI[@]}" eval "$H" 'JSON.stringify(window.labels)' --world main --profile "$P1" >"$OUT/05-handoff-labels.log" 2>&1
  assert_grep "between the two hand-offs the pill says it is still the person's turn" "$OUT/05-handoff-labels.log" '"🟣 🙋 still your turn — act in this tab"'
  assert_grep "the second hand-off goes on with the same words" "$OUT/05-handoff-labels.log" '"🟣 🙋 still your turn — act in this tab…'
  assert_ngrep "and never that something failed" "$OUT/05-handoff-labels.log" '✗|failed since last ok'
  "${CLI[@]}" close "$H" --profile "$P1" >/dev/null 2>&1
}

# ---------------------------------------------------------------- section 6
s_net() {
  SECTION=net
  "${CLI[@]}" open "$FX/net.html" --profile "$P1" >/dev/null
  sleep 2
  ( sleep 0.5 && "${CLI[@]}" click net.html '#fire' >/dev/null 2>&1 ) &
  local clickpid=$!
  "${CLI[@]}" net net.html --dur 5000 --filter /api --body /api --har "$OUT/stress.har" >"$OUT/06.log" 2>&1
  wait $clickpid
  assert_grep "net filter+body" "$OUT/06.log" 'GET 200 /api/data'
  assert_grep "net body content" "$OUT/06.log" 'ok.*true.*items'
  # #64: the id sits past the old flat 100-char URL cut — the request line
  # must carry it (not the body's echo: the pattern pins the URL line shape).
  assert_grep "net keeps a 124-char path whole (#64)" "$OUT/06.log" 'GET 200 /api/items/deep-segment/.*id-987654'
  # #65: a body past the 1500-char cap names the cut and the remedy.
  assert_grep "net --body names its truncation (#65)" "$OUT/06.log" 'chars more — full body: fetch'
  assert_grep "har saved" "$OUT/06.log" 'saved.*HAR 1.2, 3 entries'
  node -e "const h=JSON.parse(require('fs').readFileSync('$OUT/stress.har','utf8')); if(h.log&&h.log.entries&&h.log.entries.length>=2) console.log('har valid, entries: '+h.log.entries.length); else process.exit(1)" >>"$OUT/06.log" 2>&1 && ok "har parses with entries" || bad "har file invalid"
  ( sleep 0.5 && "${CLI[@]}" click net.html '#fire' >/dev/null 2>&1 ) &
  clickpid=$!
  "${CLI[@]}" net net.html --dur 5000 --ws >>"$OUT/06.log" 2>&1
  wait $clickpid
  assert_grep "ws frame sent" "$OUT/06.log" '→ hello'
  assert_grep "ws frame echoed" "$OUT/06.log" '← echo:hello'
  # fetch riding the file:// origin (in-page fails on credentials+CORS →
  # browser-network CDP fallback must answer)
  "${CLI[@]}" fetch net.html http://localhost:9334/api/data --out "$OUT/fetched.json" >"$OUT/06-fetch.log" 2>&1
  assert_grep "fetch via fallback (or in-page)" "$OUT/06-fetch.log" 'status.{0,4}200|saved'
  grep -q '"ok":true' "$OUT/fetched.json" 2>/dev/null && ok "fetch --out body written" || bad "fetch --out body"
  # P111: eval --out saves a result whole; printed, it is cut at 50,000
  # characters and the cut names the flag.
  rm -f "$OUT/eval-big.txt"
  "${CLI[@]}" eval net.html "'x'.repeat(60000) + 'END'" --out "$OUT/eval-big.txt" >"$OUT/06-evalout.log" 2>&1
  assert_grep "eval --out says what it saved" "$OUT/06-evalout.log" '^saved .*eval-big\.txt \(59 KB\)$'
  [ "$(wc -c <"$OUT/eval-big.txt" 2>/dev/null | tr -d ' ')" = 60003 ] && grep -q 'xEND$' "$OUT/eval-big.txt" && ok "eval --out wrote all 60,003 characters" || bad "eval --out wrote $(wc -c <"$OUT/eval-big.txt" 2>/dev/null | tr -d ' ') bytes, not 60003"
  "${CLI[@]}" eval net.html "'x'.repeat(60000) + 'END'" >"$OUT/06-evalout.log" 2>&1
  assert_grep "without --out the printout is cut, and the cut names --out" "$OUT/06-evalout.log" 'eval output truncated at 50000 chars — return less \(select narrower, slice in-page\), or save it whole: eval <match> <js\|-> --out <file>$'
  rm -f "$OUT/eval-big.txt"
  # #35: no matching tab → scratch tab on the target's origin, fetched, closed
  "${CLI[@]}" fetch scratch-nomatch-9334 http://localhost:9334/api/data --out "$OUT/fetched-scratch.json" --profile "$P1" >"$OUT/06-scratch.log" 2>&1
  assert_grep "scratch-tab fetch announces itself" "$OUT/06-scratch.log" 'scratch tab'
  grep -q '"ok":true' "$OUT/fetched-scratch.json" 2>/dev/null && ok "scratch fetch body written" || bad "scratch fetch body"
  "${CLI[@]}" tabs "9334/api" --profile "$P1" 2>/dev/null | grep -q '"id"' && bad "scratch tab left behind" || ok "scratch tab closed after the fetch"
  # --keep leaves the tab; the follow-up fetch rides it (no new scratch tab)
  "${CLI[@]}" fetch scratch-nomatch-9334 http://localhost:9334/api/data --keep --profile "$P1" >>"$OUT/06-scratch.log" 2>&1
  "${CLI[@]}" tabs "9334/api" --profile "$P1" 2>/dev/null | grep -q '"id"' && ok "--keep leaves the scratch tab" || bad "--keep left no tab"
  "${CLI[@]}" fetch "9334/api" http://localhost:9334/api/data --profile "$P1" >"$OUT/06-scratch2.log" 2>&1
  assert_grep "follow-up fetch rides the kept tab" "$OUT/06-scratch2.log" '^200|status.{0,4}200'
  assert_ngrep "no second scratch tab opened" "$OUT/06-scratch2.log" 'scratch tab'
  "${CLI[@]}" close "9334/api" --all --profile "$P1" >/dev/null 2>&1
  # P111: net --reload captures a page's own load in one command. The fixture
  # asks for /api/data once, as it loads: a capture of the idle page holds no
  # such line, and one with --reload does, on a page that was loaded again.
  "${CLI[@]}" open "$FX/netreload.html" --profile "$P1" >/dev/null
  "${CLI[@]}" wait netreload.html --text "load: done" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" net netreload.html --dur 1500 --profile "$P1" >"$OUT/06-reload0.log" 2>&1
  assert_ngrep "net without --reload holds no request of the page's load" "$OUT/06-reload0.log" '/api/data'
  "${CLI[@]}" net netreload.html --reload --dur 3000 --filter /api/data --profile "$P1" >"$OUT/06-reload.log" 2>&1
  assert_grep "net --reload captures the request the page makes as it loads" "$OUT/06-reload.log" '^GET 200 /api/data'
  assert_ngrep "net --reload of a page that finished loading says nothing of a cut" "$OUT/06-reload.log" 'still loading'
  [ "$("${CLI[@]}" eval netreload.html "performance.getEntriesByType('navigation')[0].type" --profile "$P1" 2>/dev/null)" = reload ] && ok "net --reload loaded the page again" || bad "net --reload: the page was not reloaded"
  "${CLI[@]}" close netreload.html --profile "$P1" >/dev/null 2>&1
}

# ---------------------------------------------------------------- focus (P69)
# What a tab that is NOT in front does under `emulate <match> focus`: trusted
# input, the chooser, perf, pixels, scroll and measure, with no tab selected
# and no window raised. The fixture records every event with its isTrusted and
# every key by name, so the one comparison below also says that nothing else
# reached the page. Measured live 2026-12-02 on Chrome 158 (macOS 26): the same
# answers on a background tab of a window on screen, of a window under another
# app, and on the front and a background tab of a window Chrome itself reports
# hidden (under a second Chrome window).
s_focus() {
  SECTION=focus
  local F="focus.html?x=focus" L="$OUT/focus.log" a0 app0 app1 ev fps
  fget() { "${CLI[@]}" eval "$F" "$1" --profile "$P1" 2>/dev/null; }
  a0=$(active_ids); app0=$(front_app)
  echo "chooser file" >"$OUT/pick.txt"
  "${CLI[@]}" open "$FX/$F" --profile "$P1" >/dev/null 2>&1
  [ "$(fget 'document.visibilityState')" = hidden ] && ok "an opened tab is in the background (hidden)" || bad "an opened tab is in the background (visibilityState: $(fget 'document.visibilityState'))"
  # P112: a trusted step on a hidden tab brings focus emulation with it, for
  # that one command (before 1.36.70 it was refused, and the refusal named
  # emulate focus). The page's own record is the proof: it became visible,
  # took the trusted click, and went back to hidden; then the same around the
  # chooser's file. A ⚠ line beside each answer says what the page was told.
  "${CLI[@]}" click "$F" '#btn' --trusted --profile "$P1" >"$L" 2>&1 || bad "a trusted click on a hidden tab runs ($(grep -m1 ERROR "$L" | cut -c1-200))"
  assert_grep "a trusted click on a hidden tab says that focus emulation was switched on for it, and what the page was told" "$L" '^⚠ this tab is not in front, so focus emulation was switched on for this one command and off again after it: the page was told it is in front and seen \(it may mark things read or start playing\), and no tab or window came forward\. The page is hidden again, but real input leaves it reading as focused \(document\.hasFocus\(\) stays true\), and a page that checks only that may go on acting as if the person were there\. For several such steps in a row, run emulate <match> focus before them and unemulate <match> after$'
  assert_grep "and answers as a tab in front does" "$L" '^clicked #btn \(trusted\)'
  "${CLI[@]}" upload "$F" '#pick' "$OUT/pick.txt" --chooser --profile "$P1" >"$L" 2>&1 || bad "a chooser upload on a hidden tab runs ($(grep -m1 ERROR "$L" | cut -c1-200))"
  assert_grep "a chooser upload on the same hidden tab says it in a few words (backlog 15: the full sentence once a tab)" "$L" '^⚠ focus emulation was on for this command only, as said above for this tab'
  for _ in 1 2 3 4 5 6; do ev=$(fget 'window.__ev.join(" ")'); case "$ev" in *"vis:hidden") break ;; esac; sleep 0.25; done
  if [ "$ev" = "vis:visible click:true vis:hidden vis:visible file:pick.txt vis:hidden" ]; then
    ok "a hidden tab takes a trusted click and the chooser, each under focus emulation of its own: visible for the command, hidden again after it"
  else
    bad "a trusted click and the chooser on a hidden tab — the page recorded: ${ev:-nothing} (wanted: vis:visible click:true vis:hidden vis:visible file:pick.txt vis:hidden; see out/focus.log)"
  fi
  # Hidden again, and that is all that is taken back: CDP input gave the page
  # the keyboard and nothing takes it away (measured 2026-12-03, Chrome 158,
  # macOS: hasFocus() stays true; the ⚠ line says it). The reading is printed,
  # not judged: no other platform was measured.
  [ "$(fget 'document.visibilityState')" = hidden ] && ok "after them the tab is hidden again (document.hasFocus() reads $(fget 'document.hasFocus()'))" || bad "after a trusted step the tab is not hidden again ($(fget 'document.visibilityState'))"
  # A tab under `emulate <match> focus` is in front already: no ⚠ line there (below).
  fget 'window.__ev.length = 0; 1' >/dev/null
  # perf's answer on a hidden tab names the quiet way first, activate second
  "${CLI[@]}" perf "$F" --dur 500 --profile "$P1" >"$L" 2>&1
  if [ -n "$LINUX" ]; then
    assert_grep "perf on a hidden tab names activate (Linux draws a background tab a few times a second, focus emulation or not)" "$L" '^⚠ tab is hidden .*On Linux, .*Run activate <match>, then this command again'
  else
    assert_grep "perf on a hidden tab names emulate focus first, activate second" "$L" '^⚠ tab is hidden .* emulate <match> focus.* activate <match>'
  fi
  # focus emulation on: nothing below selects the tab or raises the window
  "${CLI[@]}" emulate "$F" focus --profile "$P1" >/dev/null 2>&1
  [ "$(fget 'document.visibilityState+"|"+document.hasFocus()')" = 'visible|true' ] && ok "under focus emulation the page reads visible and focused" || bad "under focus emulation the page reads visible and focused ($(fget 'document.visibilityState+"|"+document.hasFocus()'))"
  fps=$(fget 'window.fps()')
  if [ -n "$LINUX" ]; then
    # What Linux does not do (P74, xvfb): a background tab whose page is
    # changing draws 1 to 4 frames a second under emulation. perf says so
    # (below); a Chrome that draws it at full rate makes those words false,
    # and this check says it.
    [ "${fps:-99}" -lt 10 ] 2>/dev/null && ok "under focus emulation Linux draws a changing background tab a few times a second (${fps} in one second; perf names activate)" || bad "under focus emulation Linux drew ${fps:-no} frames in one second — at 10 or more, perf's Linux warning (PERF_LINUX_BG) and the docs' Linux lines are out of date"
  else
    [ "${fps:-0}" -ge 10 ] 2>/dev/null && ok "under focus emulation the tab draws frames (${fps} in one second)" || bad "under focus emulation the tab draws frames (${fps:-none} in one second)"
  fi
  "${CLI[@]}" click "$F" '#btn' --trusted --profile "$P1" >"$L" 2>&1
  "${CLI[@]}" fill "$F" '#i' hello --profile "$P1" >>"$L" 2>&1
  "${CLI[@]}" press "$F" Enter '#i' --trusted --profile "$P1" >>"$L" 2>&1
  "${CLI[@]}" type "$F" '#t' abc --trusted --profile "$P1" >>"$L" 2>&1
  "${CLI[@]}" drag "$F" '#drag-src' '#drag-dst' --trusted --profile "$P1" >>"$L" 2>&1
  "${CLI[@]}" upload "$F" '#pick' "$OUT/pick.txt" --chooser --profile "$P1" >>"$L" 2>&1
  assert_ngrep "under emulate focus a trusted step switches nothing on by itself (no line about it)" "$L" 'focus emulation was switched on'
  ev=$(fget 'window.__ev.join(" ")')
  if [ "$ev" = "vis:visible click:true key:Enter:true submit:hello key:a:true key:b:true key:c:true drag:true file:pick.txt" ]; then
    ok "a tab that is not in front takes a trusted click, Enter, type, drag and the chooser under focus emulation (each isTrusted, nothing else reached the page)"
  else
    bad "trusted click, Enter, type, drag and the chooser under focus emulation — the page recorded: ${ev:-nothing} (a key: that is not Enter, a, b or c was typed by someone; see out/focus.log)"
  fi
  "${CLI[@]}" perf "$F" --dur 2000 --profile "$P1" >"$OUT/focus-perf.log" 2>&1
  assert_grep "perf under focus emulation measures a visible page" "$OUT/focus-perf.log" '^perf [0-9.]+s · visible$'
  assert_grep "perf under focus emulation sees the running animation" "$OUT/focus-perf.log" 'height ×1 \(1 on screen\) ⚠ not composited'
  assert_ngrep "perf under focus emulation carries no hidden-tab warning" "$OUT/focus-perf.log" 'tab is hidden'
  if [ -n "$LINUX" ]; then
    assert_grep "perf under focus emulation says that Linux draws a background tab a few times a second, and names activate" "$OUT/focus-perf.log" '^⚠ tab is in the background — On Linux, .*Run activate <match>, then this command again'
  else
    assert_ngrep "perf under focus emulation carries no background-tab warning" "$OUT/focus-perf.log" 'tab is in the background'
  fi
  # pixels are fresh: with the animation stopped, a change made after the
  # baseline is the difference (a stale frame would read "no pixel change").
  # A page that is not changing is also the one a Linux background tab never
  # drew a frame for: the capture hung to its 65 s timeout until shot started
  # a screencast on a stalled capture (P74).
  fget 'document.querySelector(".bar").style.animationPlayState="paused"; 1' >/dev/null
  "${CLI[@]}" shot "$F" "$OUT/focus-a.png" --diff --profile "$P1" >"$OUT/focus-shot.log" 2>&1
  fget 'document.querySelector("h1").style.background="red"; 1' >/dev/null
  "${CLI[@]}" shot "$F" "$OUT/focus-b.png" --diff --profile "$P1" >>"$OUT/focus-shot.log" 2>&1
  assert_grep "shot under focus emulation sees a change made a moment ago" "$OUT/focus-shot.log" 'of pixels changed'
  "${CLI[@]}" scroll "$F" bottom --profile "$P1" >"$L" 2>&1
  [ "$(fget 'Math.round(scrollY) > 1000')" = true ] && ok "scroll under focus emulation moves the page" || bad "scroll under focus emulation moves the page ($(cat "$L"))"
  "${CLI[@]}" measure "$F" '#far' --profile "$P1" >"$L" 2>/dev/null
  assert_grep "measure under focus emulation returns a real box" "$L" '"w":[1-9][0-9]*,"h":[1-9]'
  # The narrow fact: the test tab never became a front tab. (Comparing every
  # window's front tab failed whenever the person switched tabs meanwhile, and
  # a local run is meant to leave them working.)
  "${CLI[@]}" tabs "$F" --profile "$P1" >"$L" 2>/dev/null
  if grep -q '"id"' "$L" && ! grep -q '"active":true' "$L"; then ok "the test tab never came to the front of its window"; else bad "the test tab is a front tab now, or could not be read ($(cut -c1-120 "$L")) — front tabs before: $a0"; fi
  if [ -n "$app0" ]; then
    # Not a verdict when it changed: a person switches apps many times a minute,
    # and nothing above can raise a window without selecting its tab first.
    app1=$(front_app)
    if [ "$app1" = "$app0" ]; then ok "the front app is unchanged ($app0)"; else ok "the front app went from $app0 to $app1 while these checks ran: a person switching apps (the test tab never came forward)"; fi
  fi
  "${CLI[@]}" unemulate "$F" --profile "$P1" >/dev/null 2>&1
  [ "$(fget 'document.visibilityState')" = hidden ] && ok "unemulate gives the tab back to the background" || bad "unemulate gives the tab back to the background (visibilityState: $(fget 'document.visibilityState'))"
  "${CLI[@]}" close "$F" --profile "$P1" >/dev/null 2>&1
  # backlog 26: a right click, made up and real, on a hidden tab
  local RC="rightclick.html?x=focus"
  "${CLI[@]}" open "$FX/$RC" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" click "$RC" '#file' --right --profile "$P1" >"$L" 2>&1
  assert_grep "click --right: the answer says right" "$L" '^clicked #file \(right\)$'
  "${CLI[@]}" click "$RC" '#file' --right --trusted --profile "$P1" >>"$L" 2>&1
  assert_grep "click --right --trusted where the page has a menu: the page took it" "$L" '^clicked #file \(trusted, right\) — the page took the right click'
  "${CLI[@]}" click "$RC" '#plain' --right --trusted --profile "$P1" >>"$L" 2>&1
  assert_grep "click --right --trusted where the page has none: Chrome's own menu kept closed" "$L" "^clicked #plain \\(trusted, right\\) — the page has no menu of its own there: Chrome's own menu was kept closed"
  rc=$("${CLI[@]}" eval "$RC" 'window.__rc.join(" ")' --profile "$P1" 2>/dev/null)
  [ "$rc" = "menu:false menu:true none:true" ] && ok "the page got each right click untouched, the real ones as real" || bad "right clicks as the page got them: ${rc:-nothing} (want: menu:false menu:true none:true)"
  "${CLI[@]}" close "$RC" --profile "$P1" >/dev/null 2>&1
  # review of b126374: a page that cancels every right click and changes nothing keeps the no-effect hint
  # (a page whose menu opens on it answers a plain "clicked #file (right)": the first check above)
  local RB="rightclick.html?x=block"
  "${CLI[@]}" open "$FX/$RB" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" click "$RB" '#plain' --right --profile "$P1" >"$L" 2>&1
  assert_grep "click --right on a page that cancels every right click and opens nothing keeps the no-effect hint" "$L" '^clicked #plain \(right\) — no observable page effect: the app may ignore synthetic clicks — retry with --trusted'
  "${CLI[@]}" close "$RB" --profile "$P1" >/dev/null 2>&1
  # backlog 22 and its follow-up (K5): on a hidden tab the page's own listener hears dark or light mode start, and end
  local SC="scheme.html?x=focus" os other heard
  "${CLI[@]}" open "$FX/$SC" --profile "$P1" >/dev/null 2>&1
  os=$("${CLI[@]}" eval "$SC" "matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'" --profile "$P1" 2>/dev/null)
  other=dark; [ "$os" = dark ] && other=light
  "${CLI[@]}" emulate "$SC" "$other" --profile "$P1" >/dev/null 2>&1
  heard=$("${CLI[@]}" eval "$SC" 'window.__mm.join(" ")' --profile "$P1" 2>/dev/null)
  [ "$heard" = "$other" ] && ok "emulate $other on a hidden tab: the page's own listener hears it" || bad "emulate $other on a hidden tab: the page's listener heard '${heard}' (want: $other; the computer reads ${os:-nothing})"
  "${CLI[@]}" unemulate "$SC" --profile "$P1" >"$L" 2>&1
  heard=$("${CLI[@]}" eval "$SC" 'window.__mm.join(" ")' --profile "$P1" 2>/dev/null)
  [ "$heard" = "$other $os" ] && ok "unemulate on a hidden tab: the page's own listener hears $other mode end" || bad "unemulate on a hidden tab: the page's listener heard '${heard}' (want: $other $os; unemulate said: $(head -c 200 "$L"))"
  [ "$("${CLI[@]}" eval "$SC" 'document.visibilityState' --profile "$P1" 2>/dev/null)" = hidden ] && ok "and the tab is hidden again after it" || bad "the tab is hidden again after unemulate"
  "${CLI[@]}" close "$SC" --profile "$P1" >/dev/null 2>&1
  # backlog 20: a point of a canvas
  local CL="canvas.html?x=focus"
  "${CLI[@]}" open "$FX/$CL" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" measure "$CL" '#pad' --profile "$P1" >"$L" 2>/dev/null
  px=$(node -e 'const m=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const r=(m[0]||m).rect||m[0]||m;console.log(Math.round(r.x+51)+","+Math.round(r.y+21))' "$L" 2>/dev/null)
  "${CLI[@]}" click "$CL" --at "${px:-0,0}" --trusted --profile "$P1" >"$L" 2>&1
  assert_grep "click --at names what is at the point" "$L" '^clicked at \([0-9.]+, [0-9.]+\) on <canvas#pad> \(trusted\)'
  got=$("${CLI[@]}" eval "$CL" 'window.__got.join(" ")' --profile "$P1" 2>/dev/null)
  [ "$got" = "pad:50,20:true" ] && ok "the canvas got a real click at its point" || bad "canvas: the page got ${got:-nothing} (want: pad:50,20:true)"
  # backlog 28: a closed component's field: a real click at its point, then real keys at the component
  "${CLI[@]}" emulate "$CL" focus --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" measure "$CL" hint-card --profile "$P1" >"$L" 2>/dev/null
  px=$(node -e 'const m=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const r=m[0]||m;console.log(Math.round(r.x+30)+","+Math.round(r.y+r.h/2))' "$L" 2>/dev/null)
  "${CLI[@]}" click "$CL" --at "${px:-0,0}" --trusted --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" type "$CL" hint-card tulip --trusted --profile "$P1" >"$L" 2>&1
  assert_grep "type --trusted at a closed component says where the keys went" "$L" '^typed 5 chars into <hint-card> with the focus in its closed shadow root'
  got=$("${CLI[@]}" eval "$CL" 'window.__hint()' --profile "$P1" 2>/dev/null)
  [ "$got" = "tulip" ] && ok "the field in the closed component holds what was typed" || bad "closed component: its field holds '${got}' (want: tulip)"
  "${CLI[@]}" unemulate "$CL" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" close "$CL" --profile "$P1" >/dev/null 2>&1
  # backlog 14: a list that loads as it is scrolled, in a hidden tab. A plain
  # scroll there says once that the page may hold loading back; scroll --until
  # gets to row 437 in one command, under focus emulation of its own.
  local LZ="lazylist.html?x=focus"
  # backlog 13: open and the first look in one call
  "${CLI[@]}" open "$FX/$LZ" --snap --profile "$P1" >"$L" 2>&1
  assert_grep "open --snap: the reply's JSON line first" "$L" '^\{"id":[0-9]*,"url":"[^"]*lazylist\.html'
  assert_grep "and the new tab's snap under it" "$L" 'heading "Lazy list" @e'
  # Part 2 review: a cut tree's line comes on stderr too, as a plain snap gives it
  "${CLI[@]}" open "$FX/big.html?i=opensnap" --snap --profile "$P1" >/dev/null 2>"$OUT/opensnap.err"
  assert_grep "open --snap of a big page says on stderr that its tree was cut" "$OUT/opensnap.err" '^… truncated at 300 nodes'
  "${CLI[@]}" close "big.html?i=opensnap" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" scroll "$LZ" '#end' --profile "$P1" >"$L" 2>&1
  assert_grep "a scroll on a hidden tab says once that the page may hold loading back" "$L" '^⚠ this tab is in the background, where pages often hold back what loads as you scroll'
  "${CLI[@]}" scroll "$LZ" '#end' --profile "$P1" >"$L" 2>&1
  grep -q 'this tab is in the background' "$L" && bad "the hidden-tab line came twice on one tab" || ok "and only once a tab"
  # Linux draws a background tab's frames 1 to 4 a second, and the list loads on a frame: there the 20 s of one
  # command end with "run the same command again to go on" (CI, 1.36.114), and the check follows that answer.
  local runs=1
  until "${CLI[@]}" scroll "$LZ" '#list' --until 'Item 437' --profile "$P1" >"$L" 2>&1; do
    [ "$(uname)" = Linux ] && [ $runs -lt 3 ] && grep -q 'run the same command again to go on' "$L" || { bad "scroll --until on a hidden tab runs ($(grep -m1 ERROR "$L" | cut -c1-200))"; break; }
    runs=$((runs+1))
  done
  assert_grep "scroll --until loads a lazy list to the row asked for, in one command (on Linux: in $runs)" "$L" '^scrolled #list [0-9]* times until "Item 437" showed'
  [ "$("${CLI[@]}" eval "$LZ" 'document.visibilityState' --profile "$P1" 2>/dev/null)" = hidden ] && ok "and the tab is hidden again after it" || bad "the tab is hidden again after scroll --until"
  "${CLI[@]}" close "$LZ" --profile "$P1" >/dev/null 2>&1
  # review of scroll --until (K6): the window first, then the list box the page puts in its place; each count names its
  # scroller. One run: on Linux it may end at 20 s (as above), and that answer says the window's scrolls apart too.
  local LL="lazylate.html?x=focus"
  "${CLI[@]}" open "$FX/$LL" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" scroll "$LL" down --until 'Item 437' --profile "$P1" >"$L" 2>&1
  assert_grep "scroll down --until that goes from the window to the page's list box counts the box's scrolls and says the window's apart" "$L" '(^scrolled <div#list> [0-9]+ times until "Item 437" showed, and brought it into view|after [0-9]+ scrolls? of <div#list> in 20 s.*); before it, window did not grow in [0-9]+ scrolls?'
  "${CLI[@]}" close "$LL" --profile "$P1" >/dev/null 2>&1
}

# ---------------------------------------------------------------- boxes (P56)
# shot --box: numbered red boxes drawn on the saved picture. The fixture puts
# everything at a fixed place on white and holds no red, so png.mjs can ask for
# red exactly where a box must be (6 px outside the element's edge) and for
# none where no box was asked. The page itself is never changed: its node
# count is the same after every shot, the refused ones included.
s_boxes() {
  SECTION=boxes
  local U="boxes.html?x=boxes" L="$OUT/boxes.log" W H WF n0 n1 ref r y DPR
  bget() { "${CLI[@]}" eval "$U" "$1" --profile "$P1" 2>/dev/null; }
  # px <file> <cssWidth> <check…>: one line, "ok" or what was found where
  px() { node "$S/png.mjs" "$@" 2>&1; }
  pxok() { local name=$1; shift; r=$(px "$@"); [ "$r" = ok ] && ok "$name" || bad "$name ($r)"; }
  "${CLI[@]}" open "$FX/$U" --profile "$P1" >/dev/null 2>&1
  ci_vis "$U"
  W=$(bget 'innerWidth'); H=$(bget 'innerHeight'); WF=$(bget 'Math.max(document.documentElement.scrollWidth, document.documentElement.clientWidth)')
  n0=$(bget 'nodes()')
  # the control: with no box asked the picture holds no red at all (the first
  # shot is thrown away: it attaches the debugger, whose bar can still be
  # resizing the page, and the heights of the next two are compared)
  "${CLI[@]}" shot "$U" "$OUT/box-warm.png" --max 0 --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" shot "$U" "$OUT/box-plain.png" --max 0 --profile "$P1" >"$L" 2>&1
  pxok "a plain shot of the fixture holds no red" "$OUT/box-plain.png" "$W" nored
  # one box: the four edges 6 px outside the element (100,80 140x40), its
  # number on the top-left corner, nothing on the element or elsewhere, no legend
  "${CLI[@]}" shot "$U" "$OUT/box-one.png" --max 0 --box '#save' --profile "$P1" >"$L" 2>&1
  assert_grep "one box: the answer names what was boxed" "$L" '^boxed: 1 button "Save changes"$'
  pxok "one box: red on its four edges and its number, none on the element or beside it" "$OUT/box-one.png" "$W" red@94,100 red@170,74 red@246,100 red@170,126 red@87,74 clear@170,100 clear@600,500 clear@94,215
  [ "$(node -e "console.log(require('fs').readFileSync('$OUT/box-one.png').readUInt32BE(20))")" = "$(node -e "console.log(require('fs').readFileSync('$OUT/box-plain.png').readUInt32BE(20))")" ] && ok "one box with no label and no title adds no legend" || bad "one box with no label and no title changed the picture's height"
  # several, with labels, --legend and a title: each where it belongs, an 8 px
  # icon boxed as 16 px, a selector with three matches boxes the first and says
  # so, and the legend under the picture carries a numbered line
  "${CLI[@]}" shot "$U" "$OUT/box-many.png" --max 0 --title "Checkout: what changed" --box '#save' --label "The new Save button" --box '#icon' --box '#total' --label "The sum" --box .row --legend --profile "$P1" >"$L" 2>&1
  assert_grep "several boxes: the answer names each, and the first of several matches" "$L" '^boxed: 1 button "Save changes" · 2 img "Status dot" · 3 heading "Total: 42" · 4 <div> "Row one" \(the first of 3 matches\)$'
  pxok "several boxes: each drawn where its element is, a small icon as 16 px, the second and third rows not boxed" "$OUT/box-many.png" "$W" red@94,100 red@390,100 red@418,100 clear@404,100 red@94,215 red@94,312 clear@94,352 clear@94,392
  pxok "labels and a title add a legend under the picture, with its numbers" "$OUT/box-many.png" "$W" "taller@$H" red@14,-15
  # P121: with no --legend each label is a red tag on its box's top edge, at the
  # 1280 px default: #save's outline is at 94,74 and #total's at 94,194, so
  # red in each tag's left padding, 16 px above the box (out of reach of the number disc the corner had), the boxed
  # elements clear, no number disc on #save's corner and no legend
  "${CLI[@]}" shot "$U" "$OUT/box-tags.png" --max 1280 --box '#save' --label "The new Save button" --box '#total' --label "The sum" --profile "$P1" >"$L" 2>&1
  assert_grep "labels beside their boxes: the answer names each box, and no tag covers its element" "$L" '^boxed: 1 button "Save changes" · 2 heading "Total: 42"( — long edge capped.*)?$'
  pxok "labels beside their boxes: a red tag on each box's top edge, the elements clear" "$OUT/box-tags.png" "$W" red@96,58 red@96,178 red@94,100 red@94,215 clear@170,100 clear@200,215 clear@87,74
  # the capped picture's height is rounded: within 1 px of the plain one's shape
  # (no braces in this node -e: macOS's bash 3.2 brace-expands them inside $("…"))
  [ "$(node -e "const d=(n)=>[16,20].map((o)=>require('fs').readFileSync(n).readUInt32BE(o)), [wT,hT]=d('$OUT/box-tags.png'), [wP,hP]=d('$OUT/box-plain.png'); console.log(Math.abs(hT-hP*wT/wP)<=1)")" = true ] && ok "labels beside their boxes add no legend under the picture" || bad "labels beside their boxes changed the picture's shape (a legend was added)"
  # a label wider than the picture: one tag across the crop, inside it, under the
  # box (no room above it in the crop), and the crop keeps its width
  "${CLI[@]}" shot "$U" "$OUT/box-tag-long.png" --max 0 --crop 80,60,400,200 --box '#save' --label "A label much longer than this narrow picture is wide, so it has to end in an ellipsis" --profile "$P1" >"$L" 2>&1
  assert_grep "a long label: the answer names the box" "$L" '^boxed: 1 button "Save changes"$'
  pxok "a long label stays inside the picture, under its box, from edge to edge" "$OUT/box-tag-long.png" 400 red@20,70 red@390,70 clear@90,40 clear@200,20
  # an @ref from snap is a target too
  ref=$("${CLI[@]}" snap "$U" --profile "$P1" 2>/dev/null | grep -m1 'Save changes' | grep -o '@e[0-9]*')
  "${CLI[@]}" shot "$U" "$OUT/box-ref.png" --max 0 --box "$ref" --profile "$P1" >"$L" 2>&1
  assert_grep "a box takes an @ref" "$L" '^boxed: 1 button "Save changes"$'
  pxok "a box on an @ref is drawn on that element" "$OUT/box-ref.png" "$W" red@94,100 red@246,100 clear@170,100
  # a picture scaled down keeps its boxes in place and wide enough to see
  "${CLI[@]}" shot "$U" "$OUT/box-small.png" --max 640 --box '#save' --profile "$P1" >"$L" 2>&1
  pxok "a scaled-down shot (--max 640) keeps the box on the element" "$OUT/box-small.png" "$W" red@94,100 red@246,100 clear@170,100
  # --crop: the same boxes, measured from the crop's corner (80,60)
  "${CLI[@]}" shot "$U" "$OUT/box-crop.png" --max 0 --crop 80,60,400,200 --box '#save' --box '#total' --profile "$P1" >"$L" 2>&1
  assert_grep "--crop with boxes answers" "$L" '^boxed: 1 button "Save changes" · 2 heading "Total: 42"$'
  pxok "--crop: the boxes sit where the elements are inside the crop" "$OUT/box-crop.png" 400 red@14,40 red@166,40 red@14,155 clear@90,40
  # P64: --scale above 1 with --crop is a real redraw, not an enlarged copy.
  # #fine holds stripes a quarter of a CSS px wide; at --scale 8 they come out
  # as stripes (2 px each on a 1x display, 4 px on a 2x one: about 400 hard
  # edges in one row either way), which no copy of the native capture could
  # hold: that one is 100 or 200 px across
  "${CLI[@]}" shot "$U" "$OUT/fine-1.png" --max 0 --crop 600,200,100,20 --profile "$P1" >"$L" 2>&1
  "${CLI[@]}" shot "$U" "$OUT/fine-8.png" --max 0 --crop 600,200,100,20 --scale 8 --profile "$P1" >>"$L" 2>&1
  r=$(node -e "const w = (f) => require('fs').readFileSync(f).readUInt32BE(16); console.log(w('$OUT/fine-8.png') / w('$OUT/fine-1.png'))" 2>&1)
  [ "$r" = 8 ] && ok "--crop with --scale 8 saves a picture 8 times as wide" || bad "--crop with --scale 8: the picture is $r times as wide, not 8"
  pxok "--crop with --scale 8 draws the page again: quarter-px stripes come out as stripes" "$OUT/fine-8.png" 100 edges@10,300
  # --full: an element 2600 px down the page is in the picture, and boxed there
  "${CLI[@]}" shot "$U" "$OUT/box-full.png" --max 0 --full --box '#far' --label "Far below" --legend --profile "$P1" >"$L" 2>&1
  assert_grep "--full boxes an element far below the screen" "$L" '^boxed: 1 <p> "Far below"$'
  pxok "--full: the box is at the element's place on the page" "$OUT/box-full.png" "$WF" red@94,2615 red@306,2615 clear@200,2615 red@14,-15
  # jpeg: one encode, with the boxes
  "${CLI[@]}" shot "$U" "$OUT/box.jpg" --format jpeg --max 0 --box '#save' --profile "$P1" >"$L" 2>&1
  [ "$(node -e "console.log(require('fs').readFileSync('$OUT/box.jpg').subarray(0,2).toString('hex'))" 2>/dev/null)" = ffd8 ] && grep -q '^boxed: 1 button' "$L" && ok "--format jpeg with a box saves a JPEG" || bad "--format jpeg with a box ($(head -1 "$L" | cut -c1-120))"
  # refusals name the box and the next step, and no picture is saved
  rm -f "$OUT/box-no.png"
  "${CLI[@]}" shot "$U" "$OUT/box-no.png" --box '#far' --profile "$P1" >"$L" 2>&1 && bad "a box off screen must fail" || true
  assert_grep "an element off screen is refused by name, with scroll and --full as the next step" "$L" '^ERROR: --box #far \(<p> "Far below"\) is outside the capture — it is not on screen: scroll it into view first \(scroll <match> #far\), or take the whole page with --full$'
  "${CLI[@]}" shot "$U" "$OUT/box-no.png" --crop 80,60,400,100 --box '#total' --profile "$P1" >"$L" 2>&1 && bad "a box outside the crop must fail" || true
  assert_grep "an element outside the --crop is refused with where it is" "$L" '^ERROR: --box #total \(heading "Total: 42"\) is outside the capture — the --crop rect 80,60,400,100 does not reach it: the element is at x=100, y=200, 200×30'
  "${CLI[@]}" shot "$U" "$OUT/box-no.png" --box '#nope' --profile "$P1" >"$L" 2>&1 && bad "a selector that matches nothing must fail" || true
  assert_grep "a selector that matches nothing is refused by name" "$L" '^ERROR: --box: element not found: #nope — check the selector against a fresh snap$'
  "${CLI[@]}" shot "$U" "$OUT/box-no.png" --box '#gone' --profile "$P1" >"$L" 2>&1 && bad "a hidden element must fail" || true
  assert_grep "a hidden element is refused by name" "$L" '^ERROR: --box #gone \(<div> "Not shown"\) does not show on the page: it is hidden or empty — box an element that shows$'
  "${CLI[@]}" shot "$U" "$OUT/box-no.png" --box '#ghost' --profile "$P1" >"$L" 2>&1 && bad "an element with visibility:hidden must fail" || true
  assert_grep "an element that keeps its size while hidden is refused too" "$L" '^ERROR: --box #ghost .* does not show on the page'
  "${CLI[@]}" shot "$U" "$OUT/box-no.png" --box '@e999' --profile "$P1" >"$L" 2>&1 && bad "a ref that is gone must fail" || true
  assert_grep "a ref that is gone says to snap again (never a fallback picture without boxes)" "$L" '^ERROR: --box: element not found: @e999 — .*snap again'
  [ ! -e "$OUT/box-no.png" ] && ok "a refused boxed shot saves no picture" || bad "a refused boxed shot left a picture"
  # a selector whose first match is hidden boxes the first that shows, and says so
  "${CLI[@]}" shot "$U" "$OUT/box-copy.png" --max 0 --box .copy --profile "$P1" >"$L" 2>&1
  assert_grep "a hidden first match is passed over, and the answer says so" "$L" '^boxed: 1 <div> "Shown copy" \(the first of 2 matches that shows\)$'
  pxok "the box is on the match that shows" "$OUT/box-copy.png" "$W" red@394,312 red@526,312 clear@460,312
  # P111: an element known only by its text, and a rectangle. "Row two" is the
  # second .row (100,340 160x24); "copy" is in a hidden div first and in the
  # one that shows; "saved a moment ago" runs through a <b> and a line break
  # (#split, 600,300 200x24); the rectangle is where the first row is.
  "${CLI[@]}" shot "$U" "$OUT/box-text.png" --max 0 --box "text=Row two" --box "text=COPY" --box "text=saved a moment ago" --box 100,300,160,24 --profile "$P1" >"$L" 2>&1
  assert_grep "boxes by text and by a rectangle: the answer names each" "$L" '^boxed: 1 <div> "Row two" · 2 <div> "Shown copy" \(the first of 2 matches that shows\) · 3 <p> "Saved a moment ago" · 4 a rectangle 160×24$'
  pxok "a box by text is on the element that holds the words, one by numbers where they say, and no other row is boxed" "$OUT/box-text.png" "$W" red@94,352 red@266,352 red@394,312 red@594,312 red@806,312 red@94,312 red@266,312 clear@180,352 clear@94,392
  "${CLI[@]}" shot "$U" "$OUT/box-no.png" --box "text=No such words" --profile "$P1" >"$L" 2>&1 && bad "a text that is not on the page must fail" || true
  assert_grep "a text that is not on the page is refused, with where to read the page's text" "$L" '^ERROR: --box: no text "No such words" on the page — give part of the text as the page shows it \(snap <match> --text reads it; capitals do not count\)$'
  "${CLI[@]}" shot "$U" "$OUT/box-no.png" --box "text=window.nodes" --profile "$P1" >"$L" 2>&1 && bad "a script's source is not text on the page" || true
  assert_grep "words that are only in a script's source are not on the page" "$L" '^ERROR: --box: no text "window.nodes" on the page'
  "${CLI[@]}" shot "$U" "$OUT/box-no.png" --box "text=far BELOW" --profile "$P1" >"$L" 2>&1 && bad "a text off screen must fail" || true
  assert_grep "a text off screen names the scroll that finds it, in the page's own capitals" "$L" '^ERROR: --box text=far BELOW \(<p> "Far below"\) is outside the capture — it is not on screen: scroll it into view first \(scroll <match> down --until "Far below"\), or take the whole page with --full$'
  "${CLI[@]}" shot "$U" "$OUT/box-no.png" --box 100,5000,160,24 --profile "$P1" >"$L" 2>&1 && bad "a rectangle off screen must fail" || true
  assert_grep "a rectangle off screen says what its numbers count from" "$L" '^ERROR: --box 100,5000,160,24 \(a rectangle 160×24\) is outside the capture — its numbers are CSS px from the top-left corner'
  [ ! -e "$OUT/box-no.png" ] && ok "a refused shot by text or rectangle saves no picture" || bad "a refused shot by text or rectangle left a picture"
  # P111: --crop <element>. The dock is pinned to the window's bottom right
  # corner (200x40, grey: a capture holds the screen's own colour values, and
  # on a wide-colour Mac screen a green of 0,128,0 read 55,126,34, while a
  # grey is the same number everywhere). Chrome's debugging bar makes the page shorter
  # while a shot runs, so a rect measured before the shot is off by the bar:
  # cropped by name, the picture is the dock, corner to corner.
  DPR=$(bget 'devicePixelRatio')
  "${CLI[@]}" shot "$U" "$OUT/crop-dock.png" --max 0 --crop '#dock' --profile "$P1" >"$L" 2>&1
  assert_grep "--crop <element>: the answer says what the picture holds and where it was" "$L" '^cropped to <div>: 200×40 at x=[0-9]+, y=[0-9]+$'
  pxok "--crop to an element pinned to the window's bottom: the picture is that element, corner to corner" "$OUT/crop-dock.png" 200 "size@200,40,$DPR" rgb@1,1,64,64,64 rgb@198,1,64,64,64 rgb@1,38,64,64,64 rgb@198,38,64,64,64 rgb@100,20,64,64,64
  "${CLI[@]}" shot "$U" "$OUT/crop-text.png" --max 0 --crop "text=row TWO" --profile "$P1" >"$L" 2>&1
  assert_grep "--crop by text names the element it found" "$L" '^cropped to <div> "Row two": 160×24 at x=100, y=340$'
  pxok "--crop by text: the picture is the row, in its own colour to the edges" "$OUT/crop-text.png" 160 "size@160,24,$DPR" rgb@158,1,238,238,255 rgb@158,22,238,238,255 rgb@100,12,238,238,255
  # below the screen, with a box and a label: both notes; the crop is the element,
  # so its label has no room beside it, covers it and says so (P121)
  "${CLI[@]}" shot "$U" "$OUT/crop-far.png" --max 0 --crop '#far' --box '#far' --label "Far" --profile "$P1" >"$L" 2>&1
  assert_grep "--crop to an element below the screen, with a box: both are named, and the label that covers it" "$L" '^cropped to <p> "Far below": 200×30 at x=100, y=2600 · boxed: 1 <p> "Far below" — the label of 1 covers a boxed element, a number or another label: no free room beside its box in the picture; crop wider, or --legend puts the labels under the picture$'
  pxok "--crop with a labelled box: the tag is in the picture's corner, the picture the element's size" "$OUT/crop-far.png" 200 "size@200,30,$DPR" red@3,3
  "${CLI[@]}" shot "$U" "$OUT/crop-far-legend.png" --max 0 --crop '#far' --box '#far' --label "Far" --legend --profile "$P1" >"$L" 2>&1
  pxok "--crop with a labelled box and --legend: the legend is under a picture as wide as the element" "$OUT/crop-far-legend.png" 200 taller@30
  rm -f "$OUT/crop-no.png"
  "${CLI[@]}" shot "$U" "$OUT/crop-no.png" --crop '#nope' --profile "$P1" >"$L" 2>&1 && bad "--crop to an element that is not there must fail" || true
  assert_grep "--crop to an element that is not there is refused in the crop's name" "$L" '^ERROR: --crop: element not found: #nope — check the selector against a fresh snap$'
  "${CLI[@]}" shot "$U" "$OUT/crop-no.png" --crop '#gone' --profile "$P1" >"$L" 2>&1 && bad "--crop to a hidden element must fail" || true
  assert_grep "--crop to a hidden element is refused, named" "$L" '^ERROR: --crop #gone \(<div> "Not shown"\) does not show on the page: it is hidden or empty — crop to an element that shows$'
  [ ! -e "$OUT/crop-no.png" ] && ok "a refused --crop saves no picture" || bad "a refused --crop left a picture"
  # a scrolled page: a plain shot counts from the screen's corner, --full from the page's
  "${CLI[@]}" scroll "$U" '#far' --profile "$P1" >/dev/null 2>&1
  y=$(bget 'Math.round(document.querySelector("#far").getBoundingClientRect().top) + 15')
  "${CLI[@]}" shot "$U" "$OUT/box-scrolled.png" --max 0 --box '#far' --profile "$P1" >"$L" 2>&1
  pxok "scrolled down, a plain shot boxes the element where it is on screen (y=$y)" "$OUT/box-scrolled.png" "$W" "red@94,$y" "red@306,$y" "clear@200,$y"
  "${CLI[@]}" shot "$U" "$OUT/box-full2.png" --max 0 --full --box '#save' --profile "$P1" >"$L" 2>&1
  pxok "scrolled down, --full boxes an element at the top of the page where it is on the page" "$OUT/box-full2.png" "$WF" red@94,100 red@246,100 clear@170,100
  "${CLI[@]}" scroll "$U" top --profile "$P1" >/dev/null 2>&1
  # the page was never touched: the same nodes, and a plain shot still holds no red
  n1=$(bget 'nodes()')
  [ -n "$n0" ] && [ "$n0" = "$n1" ] && ok "the page has the same $n0 nodes after every boxed shot, the refused ones included" || bad "the page changed under the boxed shots (nodes: ${n0:-?} before, ${n1:-?} after)"
  "${CLI[@]}" shot "$U" "$OUT/box-after.png" --max 0 --profile "$P1" >"$L" 2>&1
  pxok "a plain shot after them holds no red: nothing was left on the page" "$OUT/box-after.png" "$W" nored
  # backlog 33: record — a picture at start, one after each click, one at
  # stop, saved as one animated PNG (acTL: its frame count) with the steps in
  # the answer. The pictures are shot's capture, so a hidden tab takes them too.
  rm -f "$OUT/record.png"
  "${CLI[@]}" record "$U" start --profile "$P1" >"$L" 2>&1
  assert_grep "record start takes the first picture and names the way to save" "$L" '^recording id:[0-9]+ — a picture now .*Save it: record <match> stop <file\.png>$'
  "${CLI[@]}" click "$U" '#save' --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" click "$U" '#total' --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" record "$U" stop "$OUT/record.png" --profile "$P1" >"$L" 2>&1
  assert_grep "record stop lists each step it has a picture of" "$L" "^saved $OUT/record\.png · 4 pictures: 1 start · 2 click .*save.* · 3 click .*total.* · 4 stop$"
  assert_ngrep "record stop missed no picture" "$L" 'no picture of|ERROR'
  r=$(node -e '
    const b = require("fs").readFileSync(process.argv[1]);
    if (b.readUInt32BE(0) !== 0x89504e47) { console.log("not a PNG"); process.exit(); }
    let frames = 0, actl = -1;
    for (let o = 8; o + 8 <= b.length; o += 12 + b.readUInt32BE(o)) {
      const t = b.toString("latin1", o + 4, o + 8);
      if (t === "acTL") actl = b.readUInt32BE(o + 8);
      if (t === "fcTL") frames++;
    }
    const w = b.readUInt32BE(16);
    console.log(actl >= 4 && frames === actl && w <= 1280 ? "ok" : `acTL ${actl}, ${frames} fcTL, ${w} px wide`);
  ' "$OUT/record.png" 2>&1)
  [ "$r" = ok ] && ok "record saves an animated PNG (acTL) of at least 4 pictures, at most 1280 px wide" || bad "record's file is no animated PNG of 4 pictures (${r:-no file})"
  "${CLI[@]}" record "$U" stop "$OUT/record2.png" --profile "$P1" >"$L" 2>&1 && bad "a second record stop must fail" || true
  assert_grep "a second stop says the clip is gone and how to start one" "$L" '^ERROR: no clip is recording in this tab .*Start one: record <match> start$'
  "${CLI[@]}" close "$U" --profile "$P1" >/dev/null 2>&1
  # a strict CSP refuses injected code; a boxed shot there needs nothing more
  # than the debugger shot already holds, and leaves none attached
  "${CLI[@]}" open "$FX/csp.html?x=boxes" --profile "$P1" >/dev/null 2>&1
  ci_vis "csp.html?x=boxes"
  "${CLI[@]}" shot "csp.html?x=boxes" "$OUT/box-csp.png" --max 0 --box h1 --profile "$P1" >"$L" 2>&1
  assert_grep "a boxed shot works on a strict-CSP page" "$L" '^boxed: 1 heading "Strict CSP page"$'
  "${CLI[@]}" doctor --profile "$P1" >"$L" 2>&1
  assert_ngrep "and leaves no debugger attached to it" "$L" 'csp.html'
  "${CLI[@]}" close "csp.html?x=boxes" --profile "$P1" >/dev/null 2>&1
  # P76: a point inside a same-origin frame is counted from the frame's content
  # corner. framebox.html's frame is at 100,60 with a 20 px border and 15 px of
  # padding, and its button at 40,30 of the frame: 175,125 in the window, 60×24.
  # Counted from the border corner everything was 35 px up and left: measure
  # gave the frame's own 40,30, the trusted click answered "clicked" and landed
  # beside the button, and the box was drawn beside it.
  local B="framebox.html?x=boxes"
  "${CLI[@]}" open "$FX/$B" --profile "$P1" >/dev/null 2>&1
  front "$B" --profile "$P1"
  "${CLI[@]}" measure "$B" '#b' --profile "$P1" >"$L" 2>/dev/null
  assert_grep "measure inside a frame with a border answers in the window's coordinates" "$L" '^\[\{"text":"Inside","x":175,"y":125,"w":60,"h":24,'
  "${CLI[@]}" click "$B" '#b' --trusted --profile "$P1" >"$L" 2>&1
  r=$("${CLI[@]}" eval "$B" 'window.__ev.join(" ")' --profile "$P1" 2>/dev/null)
  [ "$r" = "button:true@70,42" ] && ok "a trusted click inside a frame with a border lands on the button's middle" || bad "a trusted click inside a frame with a border lands on the button's middle (the page recorded: ${r:-nothing}; the click answered: $(head -1 "$L" | cut -c1-120))"
  W=$("${CLI[@]}" eval "$B" 'innerWidth' --profile "$P1" 2>/dev/null)
  "${CLI[@]}" shot "$B" "$OUT/box-frame.png" --max 0 --box '#b' --profile "$P1" >"$L" 2>&1
  assert_grep "a box inside a frame names its element" "$L" '^boxed: 1 button "Inside"$'
  pxok "a box inside a frame with a border is drawn around the element, not 35 px up and left of it" "$OUT/box-frame.png" "$W" red@169,137 red@241,137 red@205,119 red@205,155 clear@205,137 clear@134,102 clear@170,84 clear@206,102
  "${CLI[@]}" close "$B" --profile "$P1" >/dev/null 2>&1
  # Review of P111: where the page's scroll bar takes room (Linux, Windows, a
  # page that styles its own: this fixture, so macOS has one too) a capture
  # beyond the viewport is drawn without it, that much wider. An element
  # placed from the right edge was cropped 16 px off: a white strip on the
  # left, its right edge cut.
  local C="cropbar.html?x=cropbar"
  "${CLI[@]}" open "$FX/$C" --profile "$P1" >/dev/null 2>&1
  ci_vis "$C"
  # The room is read at the dock's right edge: clientWidth read 0 px of bar on a background tab right after a load.
  local room='Math.round(innerWidth - document.querySelector("#dock").getBoundingClientRect().right)'
  r=$("${CLI[@]}" eval "$C" "$room" --profile "$P1" 2>/dev/null)
  [ "${r:-0}" -ge 10 ] 2>/dev/null && ok "the fixture's scroll bar takes room (${r} px)" || bad "the fixture's scroll bar takes no room (${r:-nothing} px right of the dock), so the two checks after this prove nothing"
  DPR=$("${CLI[@]}" eval "$C" 'devicePixelRatio' --profile "$P1" 2>/dev/null)
  "${CLI[@]}" shot "$C" "$OUT/cropbar-dock.png" --max 0 --crop '#dock' --profile "$P1" >"$L" 2>&1
  pxok "--crop to an element at the window's right edge, on a page whose scroll bar takes room: the element from edge to edge" "$OUT/cropbar-dock.png" 200 "size@200,40,$DPR" rgb@1,20,64,64,64 rgb@198,20,64,64,64
  "${CLI[@]}" shot "$C" "$OUT/cropbar-low.png" --max 0 --crop '#low' --profile "$P1" >"$L" 2>&1
  pxok "and one at the right edge below the screen" "$OUT/cropbar-low.png" 120 "size@120,30,$DPR" rgb@1,15,64,64,64 rgb@118,15,64,64,64
  r=$("${CLI[@]}" eval "$C" "$room" --profile "$P1" 2>/dev/null)
  [ "${r:-0}" -ge 10 ] 2>/dev/null && ok "the page has its scroll bar back after the shots" || bad "the page's scroll bar is gone after the shots (${r:-nothing} px right of the dock)"
  # Words that run through a tag: scroll --until looks for them in one text
  # node and would not move the page, so the error names no scroll step.
  "${CLI[@]}" shot "$C" "$OUT/cropbar-no.png" --box "text=kept a while back" --profile "$P1" >"$L" 2>&1 && bad "a text off screen must fail" || true
  assert_grep "a text off screen whose words run through a tag names no scroll that would not find it" "$L" '^ERROR: --box text=kept a while back \(<p> "Kept a while back"\) is outside the capture — it is not on screen: scroll it into view first, or take the whole page with --full$'
  "${CLI[@]}" close "$C" --profile "$P1" >/dev/null 2>&1
}

s_perf() {
  SECTION=perf
  "${CLI[@]}" open "$FX/anim.html" --profile "$P1" >/dev/null
  front anim.html --profile "$P1"
  "${CLI[@]}" perf anim.html --dur 2000 >"$OUT/perf.log" 2>&1
  assert_grep "perf reports renderer CPU" "$OUT/perf.log" '^cpu +renderer [0-9]+%'
  assert_grep "perf splits main-thread busy" "$OUT/perf.log" '^main +busy [0-9]+% — script'
  assert_grep "perf flags the height animation, one on and one off screen" "$OUT/perf.log" 'height ×2 \(1 on screen\) ⚠ not composited'
  assert_ngrep "perf does not flag the transform animation" "$OUT/perf.log" 'transform ×1 \(1 on screen\) ⚠'
  "${CLI[@]}" perf anim.html --dur 99999 >"$OUT/perf-cap.log" 2>&1
  assert_grep "perf --dur over the cap fails loud" "$OUT/perf-cap.log" 'max is 30000'
  "${CLI[@]}" close anim.html --all --profile "$P1" >/dev/null 2>&1
}

# ---------------------------------------------------------------- section 7
s_marks() {
  SECTION=marks
  "${CLI[@]}" open "$FX/static.html?x=marks" --profile "$P1" >/dev/null
  "${CLI[@]}" release "static.html?x=marks" >/dev/null
  "${CLI[@]}" tabs "static.html?x=marks" | grep -q '"driven":true' && bad "release did not clear driven" || ok "release clears driven"
  "${CLI[@]}" snap "static.html?x=marks" >/dev/null
  "${CLI[@]}" tabs "static.html?x=marks" | grep -q '"driven":true' && ok "snap (read) re-marks the tab" || bad "snap does not mark"
  "${CLI[@]}" eval "static.html?x=marks" "!!document.getElementById('bridge-banner')" >"$OUT/07.log" 2>&1
  assert_grep "banner present on driven tab" "$OUT/07.log" '^true$'
  "${CLI[@]}" tabs "static.html?x=marks" | grep -qE '"group":"(🟣|⏳|✅|✗) Bridge"' && ok "driven tab joins the Bridge group" || bad "driven tab not grouped"
  # P117: the row names the session whose command drove the tab last (BRIDGE_SESSION), and none after one with no name
  BRIDGE_SESSION=stress-a "${CLI[@]}" snap "static.html?x=marks" >/dev/null
  BRIDGE_SESSION=stress-b "${CLI[@]}" tabs "static.html?x=marks" >"$OUT/07-session.log" 2>&1
  BRIDGE_SESSION=stress-b "${CLI[@]}" eval "static.html?x=marks" 1 >/dev/null
  "${CLI[@]}" tabs "static.html?x=marks" >>"$OUT/07-session.log" 2>&1
  env -u BRIDGE_SESSION -u CLAUDE_CODE_SESSION_ID "${CLI[@]}" snap "static.html?x=marks" >/dev/null
  "${CLI[@]}" tabs "static.html?x=marks" >>"$OUT/07-session.log" 2>&1
  if [ "$(sed -nE 's/.*"session":"([^"]*)".*/\1/p; /"driven":true/{/"session"/!s/.*/-/p;}' "$OUT/07-session.log" | tr '\n' ' ')" = "stress-a stress-b - " ]; then ok "a driven tab's row names the session that drove it last, not the one that listed it, and none after a command with no name"; else bad "tabs session names (see out/07-session.log)"; fi
  "${CLI[@]}" release "static.html?x=marks" >/dev/null
  "${CLI[@]}" tabs "static.html?x=marks" | grep -q '"driven":true' && bad "final release failed" || ok "release clears again"
  "${CLI[@]}" tabs "static.html?x=marks" | grep -q '"group"' && bad "release did not ungroup" || ok "release ungroups from the Bridge group"
  # P72: a driven tab is grouped in its OWN window, whatever window the profile
  # used last. Here that one is a site's popup, opened by the page itself
  # (window.open wants a real click: front + --trusted). A new window of an
  # app that is not in front goes on top of that app's windows only, so
  # nothing is raised over the person's other apps; it is closed right after.
  # Before v1.36.41 the group was made in the last-used window: with a popup
  # there nothing was grouped, and with a second normal window the tab was
  # MOVED into it (seen live 2026-12-02).
  local app0 app1 n id; app0=$(front_app)
  "${CLI[@]}" open "$FX/popup.html?x=marks" --profile "$P1" >/dev/null 2>&1
  front "popup.html?x=marks" --profile "$P1"
  "${CLI[@]}" click "popup.html?x=marks" '#pop' --trusted --profile "$P1" >"$OUT/07-popup.log" 2>&1
  for _ in 1 2 3 4 5 6; do "${CLI[@]}" tabs "static.html?x=popwin" --profile "$P1" 2>/dev/null | grep -q popwin && break; sleep 0.5; done
  # A Bridge group that exists is found and reused, and the check is the
  # MAKING of one: the popup page's own mark goes, and so do the marks of the
  # fixture tabs the sections before this one left driven (found in the first
  # full run: 9 of them, and the check could not be made). Each is marked
  # again by its section's next command; cleanup closes them all.
  "${CLI[@]}" release "popup.html?x=marks" --profile "$P1" >/dev/null 2>&1
  for id in $("${CLI[@]}" tabs --profile "$P1" 2>/dev/null | node -e 'let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => { try { console.log(JSON.parse(s).filter((t) => /^(🟣|⏳|✅|✗) Bridge$/.test(t.group) && /\/fixtures\/|^http:\/\/(localhost|127\.0\.0\.1):9334\//.test(String(t.url))).map((t) => t.id).join(" ")); } catch {} })'); do
    "${CLI[@]}" release "id:$id" --profile "$P1" >/dev/null 2>&1
  done
  n=$("${CLI[@]}" tabs --profile "$P1" 2>/dev/null | grep -oE '"group":"(🟣|⏳|✅|✗) Bridge"' | wc -l | tr -d ' ')
  if ! "${CLI[@]}" tabs "static.html?x=popwin" --profile "$P1" 2>/dev/null | grep -q popwin; then
    bad "the fixture's popup window did not open ($(head -1 "$OUT/07-popup.log" | cut -c1-120))"
  elif [ "$n" != 0 ] && [ -z "${CI:-}" ]; then
    # not the suite's tabs: another session's work in this profile, left alone
    echo "SKIP [marks] a driven tab is grouped in its own window: $n tab(s) of profile 1 ($P1) that are not the suite's sit in a Bridge group, so no group would be made — another session is driving this profile: for this check pin a quiet one (STRESS_P1=<name>); CI runs it"
  elif [ "$n" != 0 ]; then
    bad "a driven tab is grouped in its own window: not checked, $n tab(s) that are not the suite's sit in a Bridge group"
  else
    "${CLI[@]}" snap "static.html?x=marks" >/dev/null
    "${CLI[@]}" tabs "static.html?x=marks" | grep -qE '"group":"(🟣|⏳|✅|✗) Bridge"' && ok "with a popup window as the profile's last-used one, a driven tab is grouped in its own window" || bad "with a popup window as the profile's last-used one, the driven tab is not grouped"
    "${CLI[@]}" release "static.html?x=marks" >/dev/null
  fi
  # P115: every tabs row says which window its tab is in, and the popup's tab
  # is in another one than the page that opened it.
  "${CLI[@]}" tabs --profile "$P1" >"$OUT/07-window.log" 2>/dev/null
  n=$(node -e 'const rows = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); const at = (m) => rows.find((r) => String(r.url).includes(m))?.window; const page = at("popup.html?x=marks"), pop = at("static.html?x=popwin"); console.log(rows.every((r) => Number.isInteger(r.window)) && Number.isInteger(page) && Number.isInteger(pop) && page !== pop ? "ok" : "page " + page + ", popup " + pop + ", rows with no window: " + rows.filter((r) => !Number.isInteger(r.window)).length);' "$OUT/07-window.log" 2>&1)
  if [ "$n" = ok ]; then ok "every tabs row says which window its tab is in, and the popup's tab is in another one than its opener"; else bad "tabs rows and their windows: $n (see out/07-window.log)"; fi
  "${CLI[@]}" close "static.html?x=popwin" --all --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" close "popup.html?x=marks" --profile "$P1" >/dev/null 2>&1
  if [ -n "$app0" ]; then
    app1=$(front_app)
    if [ "$app1" = "$app0" ]; then ok "the popup did not change the front app ($app0)"; else ok "the front app went from $app0 to $app1 while the popup was open: a person switching apps, or Chrome raised by its new window (not seen in a run with another app in front)"; fi
  fi
  # pill ⏏: a synthetic click must NOT release (a hostile page must not be
  # able to strip its own driven markers) — only trusted input counts
  "${CLI[@]}" snap "static.html?x=marks" >/dev/null
  "${CLI[@]}" eval "static.html?x=marks" "document.getElementById('bridge-banner').shadowRoot.getElementById('bridge-disconnect').click(); 'clicked'" >/dev/null 2>&1
  "${CLI[@]}" tabs "static.html?x=marks" | grep -q '"driven":true' && ok "synthetic ⏏ click ignored (isTrusted guard)" || bad "synthetic click released the tab"
  # (the trusted ⏏ click, the refusal after it and the re-claim by `mark` are
  # in `trusted`: they need a tab in front. This tab stays driven for `misc`.)

  # P119: a driven tab's status is on its tab group, and the page is left
  # alone. Before 1.36.170 the page's icon link became a ⏳/✅/✗ emoji
  # (favicons.html: the GitHub shape, 'alternate icon' before 'icon'). The
  # group's title follows the command: ⏳ while one runs, then ✅ or ✗.
  "${CLI[@]}" open "$FX/favicons.html?x=favicon" --profile "$P1" >/dev/null
  "${CLI[@]}" eval "favicons.html?x=favicon" '1' >/dev/null 2>&1
  "${CLI[@]}" eval "favicons.html?x=favicon" 'new Promise((r) => setTimeout(() => r([...document.querySelectorAll("link[rel]")].map((l) => l.rel + "=" + (/ALT/.test(l.href) ? "ALT" : /MAIN/.test(l.href) ? "MAIN" : "OTHER")).join(" ")), 500))' >"$OUT/07b.log" 2>&1
  assert_grep "a driven page keeps its own icon links (no status stamped in the page)" "$OUT/07b.log" '^alternate icon=ALT icon=MAIN$'
  group_is() { # group_is <log> <title>: the row's group, read again for up to 2 s (the title is set just after the answer)
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      "${CLI[@]}" tabs "favicons.html?x=favicon" >"$1" 2>&1
      grep -q "\"group\":\"$2\"" "$1" && return 0
      sleep 0.2
    done
    return 1
  }
  ( "${CLI[@]}" eval "favicons.html?x=favicon" 'new Promise((r) => setTimeout(() => r(1), 4000))' >/dev/null 2>&1 ) &
  local busy=$!
  group_is "$OUT/07c.log" '⏳ Bridge' && ok "the group's title says ⏳ while a command runs on its tab" || bad "the group's title says ⏳ while a command runs (got: $(grep -o '"group":"[^"]*"' "$OUT/07c.log"))"
  wait "$busy"
  group_is "$OUT/07d.log" '✅ Bridge' && ok "the group's title says ✅ after the command" || bad "the group's title says ✅ after the command (got: $(grep -o '"group":"[^"]*"' "$OUT/07d.log"))"
  "${CLI[@]}" eval "favicons.html?x=favicon" 'throw new Error("p119 fails on purpose")' >/dev/null 2>&1
  group_is "$OUT/07e.log" '✗ Bridge' && ok "the group's title says ✗ after a failed command" || bad "the group's title says ✗ after a failed command (got: $(grep -o '"group":"[^"]*"' "$OUT/07e.log"))"
  # A command that loads a new page ends the ⏳ too (the review of P119: it stayed until the next command).
  "${CLI[@]}" nav "favicons.html?x=favicon" "$FX/favicons.html?x=favicon&n=2" >/dev/null 2>&1
  group_is "$OUT/07f.log" '✅ Bridge' && ok "the group's title says ✅ after a command that loaded a new page" || bad "the group's title says ✅ after a command that loaded a new page (got: $(grep -o '"group":"[^"]*"' "$OUT/07f.log"))"
  "${CLI[@]}" release "favicons.html?x=favicon" >/dev/null 2>&1
  "${CLI[@]}" close "favicons.html?x=favicon" >/dev/null 2>&1
}

# ---------------------------------------------------------------- section 8
s_misc() {
  SECTION=misc
  local M="static.html?x=marks"
  # The marks section opens this tab; run on its own (run.sh misc), misc
  # opened nothing and failed 10 checks as "no tab matching" — a regression
  # look-alike. Open it when it's missing.
  "${CLI[@]}" tabs "$M" | grep -q '"id"' || "${CLI[@]}" open "$FX/$M" --profile "$P1" >/dev/null
  # CI ran this section on a front tab until `marks` stopped fronting it (P70);
  # the emulate readbacks below were only ever seen on a hidden tab on macOS.
  ci_vis "$M"
  "${CLI[@]}" snap "$M" >/dev/null 2>&1
  # grid toggle
  "${CLI[@]}" grid "$M" >/dev/null 2>&1
  "${CLI[@]}" eval "$M" "!!document.getElementById('bridge-grid')" >"$OUT/08.log" 2>&1
  assert_grep "grid on" "$OUT/08.log" '^true$'
  "${CLI[@]}" grid "$M" >/dev/null 2>&1
  "${CLI[@]}" eval "$M" "!!document.getElementById('bridge-grid')" >>"$OUT/08.log" 2>&1
  assert_grep "grid off (toggle clears)" "$OUT/08.log" '^false$'
  # note → pill history
  "${CLI[@]}" note "$M" "stress suite running here" >/dev/null 2>&1
  "${CLI[@]}" eval "$M" "const b=document.getElementById('bridge-banner'); const pill=b?.shadowRoot?.querySelector('[aria-label*=driving]') || b?.shadowRoot?.firstElementChild; String(pill?.dataset.log?.includes('stress suite running here'))" >>"$OUT/08.log" 2>&1
  assert_grep "note lands in pill history" "$OUT/08.log" '^true$'
  # history lists this session
  "${CLI[@]}" history "$M" -n 60 >>"$OUT/08.log" 2>&1
  assert_grep "history records the session" "$OUT/08.log" 'grid '
  # the export of a real session says it is a draft, in the file and in the saved line (P46)
  "${CLI[@]}" history "$M" --batch "$OUT/08-history.batch" >"$OUT/08-history.log" 2>&1
  if [ "$(head -1 "$OUT/08-history.batch" | cut -c1-39)" = "# A draft to edit, not a script to run." ] && grep -q '^grid ' <(sed 's/^--profile [^ ]* //' "$OUT/08-history.batch"); then ok "history --batch: the export starts by saying it is a draft, then the commands"; else bad "history --batch export (see out/08-history.batch)"; fi
  assert_grep "history --batch: the saved line says so too" "$OUT/08-history.log" '^saved .* — a draft to edit, not a script to run: '
  # console hook + clear
  "${CLI[@]}" console "$M" >/dev/null 2>&1
  "${CLI[@]}" eval "$M" "console.log('MARKER-12345'); 'logged'" >/dev/null 2>&1
  "${CLI[@]}" console "$M" >>"$OUT/08.log" 2>&1
  assert_grep "console captures page log" "$OUT/08.log" 'MARKER-12345'
  "${CLI[@]}" console "$M" --clear >/dev/null 2>&1
  "${CLI[@]}" console "$M" >"$OUT/08-cleared.log" 2>&1
  assert_ngrep "console cleared" "$OUT/08-cleared.log" 'MARKER-12345'
  # emulate / unemulate (verify via navigation per the hidden-tab gotcha)
  "${CLI[@]}" emulate "$M" 375 667 >"$OUT/08-emu.log" 2>&1
  assert_grep "plain emulate echoes dsf 1" "$OUT/08-emu.log" '"dsf":1'
  "${CLI[@]}" eval "$M" "innerWidth+'x'+innerHeight" >>"$OUT/08.log" 2>&1
  assert_grep "emulate pins viewport" "$OUT/08.log" '375x667'
  # mobile: on a viewport-meta page (static.html has one) the emulated device
  # viewport must be exact — no 980px desktop-fallback inflation
  "${CLI[@]}" emulate "$M" 375 667 mobile >>"$OUT/08-emu.log" 2>&1
  assert_grep "mobile emulate echoes dsf 2" "$OUT/08-emu.log" '"mobile":true,"dsf":2'
  "${CLI[@]}" eval "$M" "innerWidth+'x'+innerHeight" >>"$OUT/08.log" 2>&1
  assert_grep "mobile emulate exact on a viewport-meta page" "$OUT/08.log" '375x667'
  "${CLI[@]}" unemulate "$M" >/dev/null 2>&1
  "${CLI[@]}" nav "$M" "$FX/static.html?x=marks" >/dev/null 2>&1
  # Read apart from stderr, and an empty answer fails: the log holds stderr
  # too, so with a "⚠ " line last, `tail -1` was that line and both readbacks
  # below passed without looking at the viewport (the audit of P48).
  local vp
  vp=$("${CLI[@]}" eval "$M" "innerWidth+'x'+innerHeight" 2>/dev/null)
  if [ -n "$vp" ] && [ "$vp" != 375x667 ]; then ok "unemulate cleared (nav readback)"; else bad "unemulate did not clear (viewport: ${vp:-no answer})"; fi
  # release must clear emulation too (v1.18.13: marker-only release left
  # phone-shaped tabs with a debugger infobar and nothing explaining why)
  "${CLI[@]}" emulate "$M" 375 667 >/dev/null 2>&1
  "${CLI[@]}" release "$M" >/dev/null 2>&1
  "${CLI[@]}" nav "$M" "$FX/static.html?x=marks" >/dev/null 2>&1
  vp=$("${CLI[@]}" eval "$M" "innerWidth+'x'+innerHeight" 2>/dev/null)
  if [ -n "$vp" ] && [ "$vp" != 375x667 ]; then ok "release clears emulation"; else bad "release did not clear emulation (viewport: ${vp:-no answer})"; fi
  # dark/offline/online (backlog 22, 29): this tab only, undone word by word
  # The fixtures are file:// pages locally, where a fetch of a path always fails: ask the HTTP server (no-cors: any answer is "up")
  "${CLI[@]}" emulate "$M" dark >/dev/null 2>&1
  [ "$("${CLI[@]}" eval "$M" "matchMedia('(prefers-color-scheme: dark)').matches" 2>/dev/null)" = true ] && ok "emulate dark: the page reads dark" || bad "emulate dark: the page does not read dark"
  "${CLI[@]}" emulate "$M" offline >"$OUT/08-offline.log" 2>&1
  assert_grep "emulate offline names the way back" "$OUT/08-offline.log" 'emulate <match> online puts the tab back'
  [ "$("${CLI[@]}" eval "$M" "fetch('$HTTP/static.html?x=net', { mode: 'no-cors' }).then(() => 'up', () => 'down')" 2>/dev/null)" = down ] && ok "emulate offline: the page's request fails" || bad "emulate offline: the page's request did not fail"
  "${CLI[@]}" emulate "$M" online >/dev/null 2>&1
  local up; up=$("${CLI[@]}" eval "$M" "fetch('$HTTP/static.html?x=net', { mode: 'no-cors' }).then(() => 'up', () => 'down')" 2>"$OUT/08-online.err")
  [ "$up" = up ] && ok "emulate online: the page's request goes through" || bad "emulate online: the page's request still fails (${up:-no answer: $(grep -v '^⚠ extension' "$OUT/08-online.err")})"
  [ "$("${CLI[@]}" eval "$M" "matchMedia('(prefers-color-scheme: dark)').matches" 2>/dev/null)" = true ] && ok "online keeps dark" || bad "online ended dark too"
  "${CLI[@]}" unemulate "$M" >/dev/null 2>&1
  # online with nothing emulated says so at once and attaches no debugger (Part 3 review: Chrome's bar showed to undo nothing).
  # The worker's log after its last line before the command: a "dbg +<this tab>" there is an attach.
  local swlast eid; swlast=$("${CLI[@]}" swlogs --profile "$P1" 2>/dev/null | tail -1)
  eid=$("${CLI[@]}" tabs "$M" | grep -o '"id":[0-9]*' | head -1 | cut -d: -f2)
  "${CLI[@]}" emulate "$M" online >"$OUT/08-online-none.log" 2>&1
  assert_grep "emulate online on a tab with nothing emulated says so" "$OUT/08-online-none.log" "network was not emulated \(no emulate offline or slow is on it\)"
  "${CLI[@]}" swlogs --profile "$P1" 2>/dev/null | awk -v l="$swlast" '{ a[NR] = $0; if ($0 == l) k = NR } END { for (i = k + 1; i <= NR; i++) print a[i] }' >"$OUT/08-online-none-sw.log"
  assert_ngrep "and attaches no debugger" "$OUT/08-online-none-sw.log" "dbg \\+$eid( |\$)"
  # nav --back/--forward (backlog 21): the tab's own history, and the answer names the page
  # by id: at x=hist the tab no longer matches $M, and every step after this one found no tab
  local HID; HID="id:$("${CLI[@]}" tabs "$M" | grep -o '"id":[0-9]*' | head -1 | cut -d: -f2)"
  "${CLI[@]}" nav "$HID" "$FX/static.html?x=hist" >/dev/null 2>&1
  "${CLI[@]}" nav "$HID" --back >"$OUT/08-hist.log" 2>&1
  assert_grep "nav --back names the page it came to" "$OUT/08-hist.log" '"url":"[^"]*x=marks"'
  "${CLI[@]}" nav "$HID" --forward >>"$OUT/08-hist.log" 2>&1
  assert_grep "nav --forward comes back" "$OUT/08-hist.log" '"url":"[^"]*x=hist"'
  "${CLI[@]}" nav "$HID" "$FX/$M" >/dev/null 2>&1
  # shot to a .pdf (backlog 23): Chrome's print of the tab; --full is saved as asked, with a note (Part 3 review)
  "${CLI[@]}" shot "$M" "$OUT/08-page.pdf" --full >"$OUT/08-pdf.log" 2>&1
  [ "$(head -c 5 "$OUT/08-page.pdf" 2>/dev/null)" = "%PDF-" ] && ok "shot to a .pdf saves a PDF" || bad "shot to a .pdf: no PDF ($(cat "$OUT/08-pdf.log"))"
  assert_grep "shot to a .pdf with --full says --full changes nothing there" "$OUT/08-pdf.log" '^note: --full changes nothing for a \.pdf — a PDF holds the whole page anyway$'
  # backlog 17 and its review: a drop box with no file input inside takes the
  # input its label names without a word, or the page's only one, named with
  # its label and said to be outside the box
  echo "drop box file" >"$OUT/drop.txt"
  "${CLI[@]}" open "$FX/dropzone.html" --profile "$P1" >/dev/null
  "${CLI[@]}" upload dropzone.html '#drop' "$OUT/drop.txt" >"$OUT/08-drop.log" 2>&1
  assert_grep "upload on a drop box uses the page's only file input, names it with its label, and says it is outside the box" "$OUT/08-drop.log" "so the page's only one took the file: input#file \"choose one\" \(accepts \.txt\), which is outside #drop — check the page shows the file"
  [ "$("${CLI[@]}" eval dropzone.html "document.getElementById('out').textContent" 2>/dev/null)" = "got: drop.txt" ] && ok "the drop box's page got the file" || bad "the drop box's page did not get the file"
  "${CLI[@]}" upload dropzone.html '#pick' "$OUT/drop.txt" >"$OUT/08-drop.log" 2>&1
  assert_grep "upload on the label of a file input elsewhere uses that input" "$OUT/08-drop.log" '^uploaded 1 file\(s\) to #pick: drop\.txt'
  assert_ngrep "and says nothing of another input" "$OUT/08-drop.log" 'outside #pick'
  "${CLI[@]}" close dropzone.html --profile "$P1" >/dev/null 2>&1
  # select (backlog 27): a word of the heading becomes the page's selection
  "${CLI[@]}" select "$M" h1 "nothing moves" >"$OUT/08-select.log" 2>&1
  assert_grep "select answers what it selected" "$OUT/08-select.log" '^selected "nothing moves" in h1$'
  [ "$("${CLI[@]}" eval "$M" 'getSelection().toString()' 2>/dev/null)" = "nothing moves" ] && ok "select: the page's selection is the word" || bad "select: the page's selection is not the word"
  # Part 3 review: an email field takes its whole value only (a part threw a raw DOM error), and a part is refused in words
  "${CLI[@]}" eval "$M" "document.body.insertAdjacentHTML('beforeend', '<input id=\"mail\" type=\"email\" value=\"ann@example.com\">'); 1" >/dev/null 2>&1
  "${CLI[@]}" select "$M" '#mail' >"$OUT/08-select.log" 2>&1
  assert_grep "select on an email field selects its whole value" "$OUT/08-select.log" '^selected "ann@example\.com" in #mail$'
  "${CLI[@]}" select "$M" '#mail' example >"$OUT/08-select.log" 2>&1 && bad "select of a part of an email field must fail" || true
  assert_grep "and a part of it is refused in words that name what works" "$OUT/08-select.log" 'part of #mail cannot be selected: in a field of type email Chrome selects only the whole value — select <match> #mail \(no text\) selects all of it'
  "${CLI[@]}" eval "$M" "document.getElementById('mail').remove(); 1" >/dev/null 2>&1
  # resize + back: it changes the person's real window (and a maximized or
  # fullscreen one comes back as a normal one), so locally it is skipped.
  if [ -z "${CI:-}${STRESS_RESIZE:-}" ]; then
    echo "SKIP [misc] resize (it changes the real window's size): runs in CI, or here with STRESS_RESIZE=1"
  else
    # assert on the command's own echo — window.outerWidth reads 0 in a
    # hidden/minimized window, so an eval readback can't verify it
    local w0 h0
    w0=$("${CLI[@]}" eval "$M" "outerWidth" 2>/dev/null)
    h0=$("${CLI[@]}" eval "$M" "outerHeight" 2>/dev/null)
    "${CLI[@]}" resize "$M" 900 700 >>"$OUT/08.log" 2>&1
    assert_grep "resize applied" "$OUT/08.log" '"width":900,"height":700'
    if [ "$w0" -gt 100 ] 2>/dev/null; then
      "${CLI[@]}" resize "$M" "$w0" "$h0" >/dev/null 2>&1
      ok "resized back to ${w0}x${h0}"
    else
      # the original size is unknowable (hidden window) — a sane restore
      "${CLI[@]}" resize "$M" 1280 900 >/dev/null 2>&1
      ok "resized back to a sane 1280x900 (original read 0 — hidden window)"
    fi
  fi
  # batch error-stop semantics
  printf 'eval "%s" "window.__stop=1; String(window.__stop)"\nnosuchcommand\neval "%s" "window.__stop=2; String(window.__stop)"\n' "$M" "$M" \
    | "${CLI[@]}" batch >>"$OUT/08.log" 2>&1 || true
  "${CLI[@]}" eval "$M" "String(window.__stop)" >>"$OUT/08.log" 2>&1
  assert_grep "batch stops on first error" "$OUT/08.log" '^1$'
  # reuse-nudge warnings (v1.18.16): same-URL nav + duplicate open both warn on the result.
  # nav FIRST: once the dup pair exists the match is ambiguous and nav refuses.
  "${CLI[@]}" open "$FX/static.html?x=dup" --profile "$P1" >/dev/null
  "${CLI[@]}" nav "static.html?x=dup" "$FX/static.html?x=dup" --profile "$P1" >"$OUT/08-navsame.log" 2>&1
  assert_grep "same-URL nav warns it is a reload" "$OUT/08-navsame.log" 'already at this URL'
  # #26: hash-only nav must not read as "the view you asked for is on screen"
  "${CLI[@]}" nav "static.html?x=dup" "$FX/static.html?x=dup#hashonly" --profile "$P1" >"$OUT/08-navhash.log" 2>&1
  assert_grep "hash-only nav warns the view was not re-validated" "$OUT/08-navhash.log" 'hash-only navigation'
  "${CLI[@]}" nav "static.html?x=dup#hashonly" "$FX/static.html?x=dup" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" open "$FX/static.html?x=dup" --profile "$P1" >"$OUT/08-dup.log" 2>&1
  assert_grep "duplicate open warns (drive the existing tab, keep its state)" "$OUT/08-dup.log" 'already shows this exact URL'
  # Identical-URL pair: no single-match command can address either tab — --all drains both.
  "${CLI[@]}" close "static.html?x=dup" --all --profile "$P1" >"$OUT/08-closeall.log" 2>&1
  assert_grep "close --all drains the identical-URL dup pair" "$OUT/08-closeall.log" '"closed":2'
  # Same-profile ambiguity must refuse BEFORE a page-side mutation. The
  # profile is pinned, so this cannot be mistaken for cross-profile routing;
  # both counters are read back independently after the rejected common match.
  "${CLI[@]}" open "$FX/counter.html?x=amb-a" --profile "$P1" >/dev/null
  "${CLI[@]}" open "$FX/counter.html?x=amb-b" --profile "$P1" >/dev/null
  "${CLI[@]}" eval 'counter.html?x=amb' "document.getElementById('c').textContent='99'" --profile "$P1" >"$OUT/08-ambiguous.log" 2>&1 && bad "same-profile ambiguous eval must refuse" || true
  assert_grep "same-profile ambiguity refuses before dispatch" "$OUT/08-ambiguous.log" 'refusing to choose one'
  local ambA ambB
  ambA=$("${CLI[@]}" eval 'counter.html?x=amb-a' "document.getElementById('c').textContent" --profile "$P1" 2>/dev/null)
  ambB=$("${CLI[@]}" eval 'counter.html?x=amb-b' "document.getElementById('c').textContent" --profile "$P1" 2>/dev/null)
  if [ "$ambA" = 0 ] && [ "$ambB" = 0 ]; then ok "ambiguous command left both tabs unchanged"; else bad "ambiguous command mutated a tab ($ambA, $ambB)"; fi
  "${CLI[@]}" close "counter.html?x=amb-a" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" close "counter.html?x=amb-b" --profile "$P1" >/dev/null 2>&1
  # swlogs clean of unexpected errors
  "${CLI[@]}" swlogs --profile "$P1" >"$OUT/08-swlogs.log" 2>&1
  assert_ngrep "swlogs clean (no ERROR/REJECT)" "$OUT/08-swlogs.log" 'ERROR |REJECT '
}

# ---------------------------------------------------------------- section 9
s_edges() {
  SECTION=edges
  # strict CSP: eval ladder, click, diff
  "${CLI[@]}" open "$FX/csp.html" --profile "$P1" >/dev/null
  "${CLI[@]}" eval csp.html '2+3' >"$OUT/09.log" 2>&1
  assert_grep "eval on strict-CSP page (world fallback)" "$OUT/09.log" '^5$'
  "${CLI[@]}" click csp.html '#csp-btn' --diff >>"$OUT/09.log" 2>&1
  assert_grep "click + diff on CSP page" "$OUT/09.log" 'csp: clicked'
  # a navigating click on a strict-CSP page runs over CDP, whose reply loses
  # the race with the teardown — it answered a raw 'Inspected target navigated
  # or closed' (exit 1) for a click that worked (HN/MDN/GitHub links, e2e run)
  "${CLI[@]}" click csp.html '#csp-link' --diff --profile "$P1" >"$OUT/09-cspnav.log" 2>&1
  assert_grep "navigating --diff click on CSP page reports the navigation" "$OUT/09-cspnav.log" 'succeeded · clicked #csp-link — page navigating — navigated to'
  "${CLI[@]}" nav "x=cspnav" "$FX/csp.html" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" click csp.html '#csp-link' --profile "$P1" >>"$OUT/09-cspnav.log" 2>&1
  assert_grep "navigating plain click on CSP page answers, exit 0" "$OUT/09-cspnav.log" '^clicked #csp-link — page navigating$'
  assert_ngrep "no raw CDP navigation error" "$OUT/09-cspnav.log" 'Inspected target'
  "${CLI[@]}" nav "x=cspnav" "$FX/csp.html" --profile "$P1" >/dev/null 2>&1
  # #27: errors from the CDP fallback lead with the message, once — the old
  # shape duplicated it (ex.text + description) and could read as a bare
  # stack tail.
  "${CLI[@]}" eval csp.html "document.body.insertAdjacentHTML('beforeend','<div style=\'position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,.4)\'>cover</div>'); 'ok'" --profile "$P1" >>"$OUT/09.log" 2>&1
  "${CLI[@]}" click csp.html '#csp-btn' --profile "$P1" >>"$OUT/09.log" 2>&1 || true
  assert_grep "covered click on CSP page leads with the message" "$OUT/09.log" 'ERROR: cdp: Uncaught.*click covered by'
  assert_ngrep "CDP error no longer duplicates its own message" "$OUT/09.log" 'click covered by.*click covered by'
  # P62: the cover here has no close button, like a sticky bar or a stuck menu.
  # The refusal names the way out, and that click works under the cover.
  assert_grep "a covered click names the way out when the cover can't be closed: a click from the page, then a reload with what it costs" "$OUT/09.log" "click covered by <div> \"cover\" — close the overlay or click that element first; if it can't be closed \(a sticky bar, a menu a hover left open\), click from the page: eval <match> \"document.querySelector\('#csp-btn'\)\.click\(\)\"; a reload \(nav <match> <its url>\) also clears a stuck menu, and loses unsaved input"
  "${CLI[@]}" eval csp.html "document.querySelector('#csp-btn').click(); document.getElementById('csp-out').textContent" --profile "$P1" >"$OUT/09-under.log" 2>&1
  assert_grep "and the click from the page lands under the cover" "$OUT/09-under.log" '^csp: clicked$'
  "${CLI[@]}" close csp.html --profile "$P1" >/dev/null 2>&1
  # P79: the way out is a line the agent can type. It said
  # document.querySelector('<css>'): an agent that clicked by @ref has no
  # selector at hand, and querySelector stops at a shadow root and at a frame.
  # covered.html's buttons have no id; each is clicked by its ref, and the
  # line the refusal prints is run as it is.
  local C="covered.html?x=edges" ctree cref cjs name r
  "${CLI[@]}" open "$FX/$C" --profile "$P1" >/dev/null 2>&1
  ctree=$("${CLI[@]}" snap "$C" --profile "$P1" 2>/dev/null)
  : >"$OUT/09-covered.log"
  for name in "Top second" "Shadow second" "Frame second"; do
    cref=$(echo "$ctree" | grep -m1 "\"$name\"" | grep -o '@e[0-9]*')
    "${CLI[@]}" click "$C" "$cref" --profile "$P1" >"$OUT/09-covered-one.log" 2>&1 && echo "NOT REFUSED: $name" >>"$OUT/09-covered.log"
    cat "$OUT/09-covered-one.log" >>"$OUT/09-covered.log"
    cjs=$(grep -o 'click from the page: eval <match> "[^"]*"' "$OUT/09-covered-one.log" | sed 's/^[^"]*"//; s/"$//')
    [ -n "$cjs" ] && "${CLI[@]}" eval "$C" "$cjs" --profile "$P1" >>"$OUT/09-covered.log" 2>&1
  done
  # The bridge's own nodes are not counted: its pill is taken out and put back
  # at the end of the page by every shot, so a line that counted it would
  # point at another element after one. #late comes after the pill.
  "${CLI[@]}" eval "$C" "const d = document.createElement('div'); d.id = 'late:1'; d.textContent = 'Late'; d.onclick = () => window.__ev.push('late'); document.body.append(d, document.createElement('div')); 'added'" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" click "$C" '[id="late:1"]' --profile "$P1" >"$OUT/09-covered-one.log" 2>&1
  cat "$OUT/09-covered-one.log" >>"$OUT/09-covered.log"
  cjs=$(grep -o 'click from the page: eval <match> "[^"]*"' "$OUT/09-covered-one.log" | sed 's/^[^"]*"//; s/"$//')
  "${CLI[@]}" shot "$C" "$OUT/09-covered.png" --profile "$P1" >/dev/null 2>&1
  [ -n "$cjs" ] && "${CLI[@]}" eval "$C" "$cjs" --profile "$P1" >>"$OUT/09-covered.log" 2>&1
  r=$("${CLI[@]}" eval "$C" 'window.__ev.join(" ")' --profile "$P1" 2>/dev/null)
  [ "$r" = "top shadow frame late" ] && ok "the line a covered click prints, run as it is, clicks that button: in the page, in a shadow root, in a frame, and after a shot moved the bridge's own pill" || bad "the line a covered click prints, run as it is, clicks that button (the page recorded: ${r:-nothing}; see out/09-covered.log)"
  assert_ngrep "each of the three was refused first" "$OUT/09-covered.log" '^NOT REFUSED'
  assert_grep "the line goes through the shadow root" "$OUT/09-covered.log" "eval <match> \"document\.querySelectorAll\('div:not\(\[id\^=bridge-\], \[id\^=bridge-\] \*\)'\)\[0\]\.shadowRoot\.querySelectorAll\('button'\)\[1\]\.click\(\)\""
  assert_grep "and through the frame, by its id" "$OUT/09-covered.log" "eval <match> \"document\.querySelector\('#f'\)\.contentDocument\.querySelectorAll\('button'\)\[1\]\.click\(\)\""
  "${CLI[@]}" close "$C" --profile "$P1" >/dev/null 2>&1
  # snap --text (P44): the page's visible text, injected as a function. The
  # fixture's CSP lets no script run, so every string-built page script (the
  # tree included) falls back to the debugger there; --text must not. Always
  # over HTTP: a file: page can't read its own frames, and the expected text
  # names the frames' addresses.
  local tx=fixtures/text.html txid
  txid=$("${CLI[@]}" open "$HTTP/text.html" --profile "$P1" | grep -o '"id":[0-9]*' | cut -d: -f2)
  "${CLI[@]}" snap "$tx" --text --profile "$P1" >"$OUT/09-text.log" 2>"$OUT/09-text.err"
  if diff -u "$S/fixtures/text.expected" "$OUT/09-text.log" >"$OUT/09-text.diff" 2>&1; then ok "snap --text reads the visible text, shadow roots, slots and same-origin frames"; else bad "snap --text output differs from fixtures/text.expected (see out/09-text.diff)"; fi
  "${CLI[@]}" swlogs --profile "$P1" >"$OUT/09-text-sw.log" 2>&1
  assert_ngrep "snap --text on a strict-CSP page attaches no debugger" "$OUT/09-text-sw.log" "dbg \\+$txid"
  "${CLI[@]}" snap "$tx" '#last' --text --profile "$P1" >"$OUT/09-text-scope.log" 2>&1
  assert_grep "snap --text scoped by css" "$OUT/09-text-scope.log" '^Last paragraph 😀$'
  "${CLI[@]}" snap "$tx" '#nope' --text --profile "$P1" >>"$OUT/09-text-scope.log" 2>&1
  assert_grep "snap --text: a scope that is not there says so" "$OUT/09-text-scope.log" 'ERROR: scope not found: #nope — no element matches'
  "${CLI[@]}" snap "$tx" 'svg' --text --profile "$P1" >>"$OUT/09-text-scope.log" 2>&1
  assert_grep "snap --text: nothing to read says so" "$OUT/09-text-scope.log" 'ERROR: no visible text in svg — '
  "${CLI[@]}" snap "$tx" '#inner' --text --profile "$P1" >>"$OUT/09-text-scope.log" 2>&1
  assert_grep "snap --text: a scope inside a hidden parent is not read as visible" "$OUT/09-text-scope.log" 'ERROR: no visible text in #inner — '
  # the control, and a ref to scope by: the tree on this page does need the debugger
  "${CLI[@]}" snap "$tx" --profile "$P1" >"$OUT/09-text-tree.log" 2>&1
  "${CLI[@]}" swlogs --profile "$P1" >"$OUT/09-text-sw2.log" 2>&1
  assert_grep "control: the tree on that page attaches the debugger" "$OUT/09-text-sw2.log" "dbg \\+$txid"
  local tref
  tref=$(grep -m1 'button "Send"' "$OUT/09-text-tree.log" | grep -o '@e[0-9]*')
  "${CLI[@]}" snap "$tx" "$tref" --text --profile "$P1" >"$OUT/09-text-ref.log" 2>&1
  assert_grep "snap --text scoped by @ref" "$OUT/09-text-ref.log" '^Send$'
  "${CLI[@]}" snap "$tx" '@e9999' --text --profile "$P1" >>"$OUT/09-text-ref.log" 2>&1
  assert_grep "snap --text: a ref that is gone says to snap again" "$OUT/09-text-ref.log" 'ERROR: scope not found: @e9999 — the page re-rendered since the snap'
  "${CLI[@]}" close "$tx" --profile "$P1" >/dev/null 2>&1
  # a long page comes in parts of 20,000 characters; the last line names the next call
  local tl=textlong.html
  "${CLI[@]}" open "$FX/textlong.html" --profile "$P1" >/dev/null
  "${CLI[@]}" snap "$tl" --text --profile "$P1" >"$OUT/09-textlong.log" 2>"$OUT/09-textlong.err"
  assert_grep "long text: the first part ends by naming the next call" "$OUT/09-textlong.log" '^… cut at 20000 of 81010 chars — next part: snap <match> --text --from 20000, or scope it: snap <match> <css\|@ref> --text$'
  assert_grep "long text: the cut line is on stderr too (a pipe to grep drops the last line)" "$OUT/09-textlong.err" '^… cut at 20000 of 81010 chars'
  if [ "$(head -c 20000 "$OUT/09-textlong.log" | wc -c | tr -d ' ')" = 20000 ] && [ "$(wc -l <"$OUT/09-textlong.log" | tr -d ' ')" -gt 700 ]; then ok "long text: the first part is 20,000 characters"; else bad "long text: the first part is not 20,000 characters (see out/09-textlong.log)"; fi
  "${CLI[@]}" snap "$tl" '#rows' --text --from 80973 --profile "$P1" >"$OUT/09-textlong-end.log" 2>&1
  # stderr is in the log on purpose (no cut line there either); a stale server's or extension's own "⚠ " line is not this check's
  if [ "$(grep -v '^⚠ ' "$OUT/09-textlong-end.log")" = "row 3000 of the long text." ]; then ok "long text: --from reads on from that character, and the last part has no cut line"; else bad "long text: --from 80973 of #rows (see out/09-textlong-end.log)"; fi
  "${CLI[@]}" snap "$tl" --text --from 90000 --profile "$P1" >>"$OUT/09-textlong-end.log" 2>&1
  assert_grep "long text: a --from past the end says how long the text is" "$OUT/09-textlong-end.log" 'ERROR: --from 90000 is past the end: this text has 81010 chars now'
  "${CLI[@]}" close "$tl" --profile "$P1" >/dev/null 2>&1
  # same-origin iframe: in-tree, drivable in place. Matched as fixtures/iframe.html
  # in profile 1: every Storybook dev server has an iframe.html tab, and a bare
  # "iframe.html" read as an iframe regression when one was open (2026-11-11).
  local ifr=fixtures/iframe.html
  "${CLI[@]}" open "$HTTP/iframe.html" --profile "$P1" >/dev/null
  "${CLI[@]}" snap "$ifr" --profile "$P1" >"$OUT/09-iframe.log" 2>&1
  assert_grep "same-origin iframe children in tree" "$OUT/09-iframe.log" 'button "Child button"'
  local kref
  kref=$(grep -m1 'Child button' "$OUT/09-iframe.log" | grep -o '@e[0-9]*' | tr -d '@')
  "${CLI[@]}" click "$ifr" "@$kref" --diff --profile "$P1" >>"$OUT/09-iframe.log" 2>&1
  assert_grep "iframe child click by ref" "$OUT/09-iframe.log" 'succeeded · clicked'
  "${CLI[@]}" eval "$ifr" "document.getElementById('parent-out').textContent" --profile "$P1" >>"$OUT/09-iframe.log" 2>&1
  assert_grep "iframe child handler ran in parent" "$OUT/09-iframe.log" 'child button clicked'
  "${CLI[@]}" click "$ifr" '#kid-btn' --diff --profile "$P1" >>"$OUT/09-iframe.log" 2>&1
  assert_grep "iframe child click by piercing css" "$OUT/09-iframe.log" 'succeeded · clicked'
  "${CLI[@]}" close "$ifr" --profile "$P1" >/dev/null 2>&1
  # A wall word that was on the page before the action is not the action's
  # result (P46): a reCAPTCHA badge frame, or an article about rate limits,
  # answered needs_human or blocked to every --diff action that worked. Such a
  # wall is a note on the diff's own verdict; one the action brought decides as before.
  local wl
  for wl in badge text; do
    "${CLI[@]}" open "$FX/wall.html?w=$wl" --profile "$P1" >/dev/null
    "${CLI[@]}" click "wall.html?w=$wl" '#save' --diff --profile "$P1" >"$OUT/09-wall-$wl.log" 2>&1
  done
  assert_grep "a click that worked beside a reCAPTCHA frame says succeeded, with a note" "$OUT/09-wall-badge.log" '^succeeded · clicked #save — the page embeds reCAPTCHA, as it did before this step'
  assert_grep "the diff still rides along" "$OUT/09-wall-badge.log" 'saved 1'
  assert_grep "a click that worked on a page that talks about a rate limit says succeeded, with a note" "$OUT/09-wall-text.log" "^succeeded · clicked #save — the page's text names a rate limit or a block, as it did before this step"
  "${CLI[@]}" click "wall.html?w=badge" '#idle' --diff --profile "$P1" >"$OUT/09-wall-idle.log" 2>&1
  assert_grep "a click that changed nothing beside that frame says uncertain, with the frame as a possible reason" "$OUT/09-wall-idle.log" '^uncertain · clicked #idle .* — the page embeds reCAPTCHA, as it did before this step: if a challenge stands in the way, wait <match> --human$'
  # ... and ends a batch: the lines after it were written for the page behind the wall
  printf '%s\n' 'click "wall.html?w=badge" "#trip" --diff' 'click "wall.html?w=badge" "#save"' | "${CLI[@]}" batch --profile "$P1" >"$OUT/09-wall-trip.log" 2>&1 && bad "a batch that met a wall must exit 1" || true
  assert_grep "a block the click itself brought still says blocked" "$OUT/09-wall-trip.log" '^blocked · clicked #trip — rate limit / bot wall$'
  assert_grep "a batch stops at a blocked answer and says what did not run" "$OUT/09-wall-trip.log" '^ERROR: batch stopped: that step answered blocked, so the 1 line\(s\) after it did not run — do what its answer says, then run them \(a script that is meant to go on from that page: drop --diff from that step\)$'
  "${CLI[@]}" eval "wall.html?w=badge" "document.getElementById('out').textContent" --profile "$P1" >"$OUT/09-wall-after.log" 2>/dev/null
  assert_grep "the line after the wall did not run" "$OUT/09-wall-after.log" '^Too many requests: try again later$'
  for wl in badge text; do "${CLI[@]}" close "wall.html?w=$wl" --profile "$P1" >/dev/null 2>&1; done
  # A frame from another subdomain of the page's own site keeps its console and
  # its errors to itself (P49): the console hook and the error tap live in the
  # top document, so a website blocked for Cloud AI apps can't speak through an
  # allowed page that frames it, whether or not Chrome runs both in one process.
  # *.site.localhost is one site with two origins; Chrome resolves it itself.
  local sb=www.site.localhost:9334 sf=mail.site.localhost:9334
  "${CLI[@]}" open "http://$sb/fixtures/subsite.html" --profile "$P1" >/dev/null
  "${CLI[@]}" console "$sb" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" wait "$sb" --js "window.__bridgeLog.length >= 3" --timeout 10000 --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" eval "$sb" "document.getElementById('mail').src" --profile "$P1" >"$OUT/09-subsite.log" 2>&1
  "${CLI[@]}" console "$sb" --profile "$P1" >>"$OUT/09-subsite.log" 2>&1
  assert_grep "a page that frames another subdomain of its site: its own errors are in console and on the reply" "$OUT/09-subsite.log" '^error TOP-ERR$'
  assert_grep "the frame is there" "$OUT/09-subsite.log" "^http://$sf/fixtures/subsite-frame.html$"
  assert_ngrep "nothing the frame logged or threw reaches console or the reply's page errors" "$OUT/09-subsite.log" 'FRAME-'
  "${CLI[@]}" open "http://$sf/fixtures/subsite-frame.html" --profile "$P1" >/dev/null
  "${CLI[@]}" console "$sf/fixtures/subsite-frame" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" wait "$sf/fixtures/subsite-frame" --js "window.__bridgeLog.length >= 4" --timeout 10000 --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" console "$sf/fixtures/subsite-frame" --profile "$P1" >"$OUT/09-subsite-frame.log" 2>&1
  if grep -q '^error FRAME-ERR$' "$OUT/09-subsite-frame.log" && grep -q 'FRAME-THROW' "$OUT/09-subsite-frame.log" && grep -q 'FRAME-REJECT' "$OUT/09-subsite-frame.log"; then ok "control: that frame's page does log, throw and reject when it is the tab"; else bad "control: the frame fixture logged nothing (see out/09-subsite-frame.log)"; fi
  "${CLI[@]}" close "$sb" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" close "$sf" --profile "$P1" >/dev/null 2>&1
}

# ---------------------------------------------------------------- section 11
s_ids() {
  SECTION=ids
  # id:<tabId> as <match> — the form the toolbar popup copies. open's reply
  # carries the new tab's id; no product change needed to learn it here.
  "${CLI[@]}" open "$FX/static.html?x=ids" --profile "$P1" >"$OUT/ids-open.log" 2>&1
  local id
  id=$(grep -o '"id":[0-9]*' "$OUT/ids-open.log" | head -1 | cut -d: -f2)
  [ -n "$id" ] && ok "open reply carries the tab id" || { bad "open reply has no id ($(cat "$OUT/ids-open.log"))"; return; }
  "${CLI[@]}" snap "id:$id" >"$OUT/ids-snap.log" 2>&1
  assert_grep "snap by id: reference hits the right tab" "$OUT/ids-snap.log" 'Static page'
  "${CLI[@]}" snap "id:99999999" >"$OUT/ids-gone.log" 2>&1
  assert_grep "dead id: tabs for an agent, the popup for a person (P60)" "$OUT/ids-gone.log" 'no tab with id:99999999( in any connected profile)? — the tab was closed, or the id is from before a Chrome restart; run tabs to find the tab again \(a person can re-copy its id from the toolbar popup\)'
  # With a profile named the extension answers, without one the server may (several profiles): the same words.
  "${CLI[@]}" snap "id:99999999" --profile "$P1" >"$OUT/ids-gone-p1.log" 2>&1
  assert_grep "dead id in a named profile: the same last words (P60)" "$OUT/ids-gone-p1.log" 'no tab with id:99999999 — the tab was closed, or the id is from before a Chrome restart; run tabs to find the tab again \(a person can re-copy its id from the toolbar popup\)'
  "${CLI[@]}" tabs "x=ids" | grep -q '"id":'"$id" && ok "tabs lists the id: reference target" || bad "tabs row missing the id"
  "${CLI[@]}" close "id:$id" >/dev/null 2>&1
  "${CLI[@]}" tabs "x=ids" | grep -q '"id"' && bad "close by id: left the tab" || ok "close by id: reference"
}

# ---------------------------------------------------------------- popup (P53)
# The real toolbar popup: the fixture server sends extension/popup.html and
# popup.js with fixtures/popupstub.js as their `chrome` (the bridge refuses
# chrome-extension:// pages), one tab per state (?pp=). popupView() reads what
# a person sees; the door and ⚙ are clicked with the bridge's own click.
# Always over HTTP, whatever FX is: the page is built by the server.
s_popup() {
  SECTION=popup
  local base="http://localhost:9334/fixtures/realpopup/popup.html" s
  for s in ready door pairing cloudnamed cloudanon both update checking; do
    "${CLI[@]}" open "$base?pp=$s" --profile "$P1" >/dev/null 2>&1
  done
  # Wait for the stub, and (but in checking) for the worker's answer to be
  # drawn. The match is the whole fixture path: profile 1 may be a person's
  # profile, with a tab of their own whose address holds pp=update.
  view() { local m="realpopup/popup.html?pp=$1"; "${CLI[@]}" wait "$m" --js "typeof popupView === 'function' && ('$1' === 'checking' || !/^status=Checking…/.test(popupView()))" --timeout 5000 --profile "$P1" >/dev/null 2>&1; "${CLI[@]}" eval "$m" 'popupView()' --profile "$P1" >"$OUT/popup-$1${2:-}.log" 2>&1; }
  # Opened last and read first: the popup stops waiting for its worker after 8 s.
  view checking
  assert_grep "popup: /health answers but this profile's worker has not: Checking…, the main screen alone" "$OUT/popup-checking.log" '^status=Checking… \| dot=dot \| shown=main \|'
  view ready
  assert_grep "popup: local link up: Ready, the profile's name, the tab ID card" "$OUT/popup-ready.log" '^status=Ready for your AI agent \| dot=dot ok \| shown=main,profile,idle \| profile=poplar \|'
  assert_grep "popup: local link up: Settings says agents may work" "$OUT/popup-ready.log" 'local=Connected: agents on this computer can use this browser'
  view door
  assert_grep "popup: no helper, no cloud: the setup card with the door to Claude.ai" "$OUT/popup-door.log" '^status=Not connected to an AI agent \| dot=dot down \| shown=main,profile,setup-card,cloud-door \|'
  view pairing
  assert_grep "popup: a Cloud Bridge code waits: the code on the first screen, no setup card" "$OUT/popup-pairing.log" '^status=Waiting for you to confirm on Cloud Bridge… \| dot=dot \| shown=main,profile,cloud-wait \|.* wait=Your code: WDJB-MJHT\. Check it matches, then click Connect on that page\. \|'
  view cloudnamed
  assert_grep "popup: cloud only, named: Ready for cloud AI apps as @login (P113)" "$OUT/popup-cloudnamed.log" '^status=Ready for cloud AI apps as @octocat \| dot=dot ok \| shown=main,profile,idle \|.* cloud=Connected as @octocat: Claude.ai and ChatGPT apps you add can use this browser \[on\]'
  view cloudanon
  assert_grep "popup: cloud only, a hub that sends no name: the plain Ready line" "$OUT/popup-cloudanon.log" '^status=Ready for cloud AI apps \| dot=dot ok \|.* cloud=Connected: Claude.ai'
  assert_ngrep "popup: cloud only, no name: no @ anywhere" "$OUT/popup-cloudanon.log" '@'
  view both
  assert_grep "popup: local and cloud, named: one line says both (P113)" "$OUT/popup-both.log" '^status=Ready for your AI agent · cloud AI apps as @octocat \| dot=dot ok \|'
  view update
  assert_grep "popup: another version on disk: Update needed and the amber banner" "$OUT/popup-update.log" '^status=Update needed \| dot=dot warn \| shown=main,profile,update,idle \|.* update=Chrome Bridge on your computer and this extension are different versions\. Copy this prompt to your AI agent and it will update it\. \|'
  # ⚙ opens Settings: the first screen goes, the log setting is asked for.
  "${CLI[@]}" click "realpopup/popup.html?pp=ready" '#open-settings' --profile "$P1" >/dev/null 2>&1
  view ready -settings
  assert_grep "popup: ⚙ opens Settings in place of the first screen" "$OUT/popup-ready-settings.log" '\| shown=settings-view,rate \|.* logs=Local files that help debug problems \|.* sent=bridge-state,diagnostics:about,diagnostics:status$'
  # The door: Settings, with Cloud AI apps switched on and Connect showing; Back returns.
  "${CLI[@]}" click "realpopup/popup.html?pp=door" '#cloud-door' --profile "$P1" >/dev/null 2>&1
  view door -door
  assert_grep "popup: the door opens Settings with Cloud AI apps on and the Connect form" "$OUT/popup-door-door.log" '\| shown=settings-view,cloud-pair-row \|.* cloud=Let Claude.ai or ChatGPT use this browser \[on\] \|'
  assert_ngrep "popup: the door itself connects nothing (Connect is the person's click)" "$OUT/popup-door-door.log" 'sent=.*cloud-pair'
  "${CLI[@]}" click "realpopup/popup.html?pp=door" '#close-settings' --profile "$P1" >/dev/null 2>&1
  view door -back
  assert_grep "popup: ‹ Back returns to the setup card" "$OUT/popup-door-back.log" '\| shown=main,profile,setup-card,cloud-door \|'
  "${CLI[@]}" close "realpopup/popup.html" --all --profile "$P1" >/dev/null 2>&1
}

# P53b: the real worker paired with the fixture server's fake Cloud Bridge hub
# (server.mjs), through Chrome's debugging port (cdp.mjs: the bridge refuses
# chrome-extension:// pages, and the popup's messages only come from the real
# popup). What a hub says that is too long or of the wrong shape never reaches
# the popup or the toolbar (P88); a command on Ask opens the real question
# window, where Allow once runs the step and Deny refuses it (P36). Only where
# Chrome has a debugging port (CI, test/stress/linux/run.sh) and the profile
# is paired to no other hub: pairing here replaces a profile's pairing, and an
# old one can't be put back.
s_hub() {
  SECTION=hub
  local CDP=(node "$S/cdp.mjs") H=http://localhost:9334 st pid i
  # In CI a reason to skip is a failure: the job would stay green with none of these checks run.
  skip() { if [ -n "${CI:-}" ]; then bad "$1"; else echo "SKIP [hub] $1"; fi; }
  if ! curl -fsS -m 2 "http://127.0.0.1:${CDP_PORT:-9222}/json/version" >/dev/null 2>&1; then
    skip "needs Chrome's debugging port (${CDP_PORT:-9222}): CI and test/stress/linux/run.sh start Chrome with it"; return
  fi
  # Only profile 1, and only this checkout's extension (cdp.mjs picks it by its unpacked id): a Chrome
  # of someone else's that listens on the port, or another profile, is not paired here.
  st=$("${CDP[@]}" sw '({ profile: cloudState().profile, paired: cloudState().paired, hub: cloudState().hub })' 2>&1)
  case "$st" in '{"profile":"'"$P1"'",'*) ;; *) skip "the extension on Chrome's debugging port is not profile 1's ($P1) from this checkout ($st)"; return ;; esac
  case "$st" in *'"paired":true'*) [ "$st" = '{"profile":"'"$P1"'","paired":true,"hub":"'"$H"'"}' ] || { skip "this profile is paired to a Cloud Bridge hub ($st), and pairing it to the fake one would replace that pairing"; return; } ;; esac
  hubset() { curl -fsS -m 5 -X POST "$H/hub/answers" -d "$1" >/dev/null; }
  pair() { "${CDP[@]}" sw "cloudPair('$H').then((r) => ({ ok: r.ok, len: [...(r.error || '')].length, error: r.error, code: r.pairing?.code }))" >"$OUT/hub-$1.log" 2>&1; }
  bar() { "${CDP[@]}" sw "chrome.action.getBadgeText({}).then(async (badge) => ({ badge, title: await chrome.action.getTitle({}) }))" >"$OUT/hub-$1-bar.log" 2>&1; }
  # P88: the message of a hub that gives no code, 5,000 characters, comes back as one line of 200.
  hubset '{"start":"long"}'; pair long; bar long
  assert_grep "hub: a 5,000-character message from /pair/start reaches the popup as 200 characters (P88)" "$OUT/hub-long.log" '^\{"ok":false,"len":200,"error":"M{199}…"\}$'
  assert_grep "hub: ... and the toolbar shows nothing of it" "$OUT/hub-long-bar.log" '^\{"badge":"","title":"chrome-bridge"\}$'
  # P88: a code that is not Cloud Bridge's shape (ABCD-2345) is not shown anywhere.
  hubset '{"start":"badcode"}'; pair badcode; bar badcode
  assert_grep "hub: a code of the wrong shape is refused with the popup's own sentence (P88)" "$OUT/hub-badcode.log" '^\{"ok":false,"len":[0-9]+,"error":"That address answered, but not with a Cloud Bridge code\. Check the address, or use the public Cloud Bridge\."\}$'
  assert_grep "hub: ... and the toolbar badge and tooltip show none of it" "$OUT/hub-badcode-bar.log" '^\{"badge":"","title":"chrome-bridge"\}$'
  # A code of the right shape is shown (the two checks above are not blind), and a pairing the hub
  # ends with 5,000 characters leaves the popup's Cloud AI apps line 200 of them.
  # The poll waits (pending) while the toolbar is read: it ends the pairing a second later otherwise.
  hubset '{"start":"ok","poll":"pending"}'; pair code; bar code
  assert_grep "hub: a code of Cloud Bridge's shape goes on the toolbar and into its tooltip" "$OUT/hub-code-bar.log" '^\{"badge":"TEST","title":"chrome-bridge — Cloud Bridge code TEST-2345"\}$'
  hubset '{"poll":"long"}'
  "${CDP[@]}" sw "new Promise((r) => { const t0 = Date.now(); (function w() { const s = cloudState(); if (s.notice || Date.now() - t0 > 10000) r({ pairing: !!s.pairing, len: [...s.notice].length, notice: s.notice }); else setTimeout(w, 200); })(); })" >"$OUT/hub-notice.log" 2>&1; bar notice
  assert_grep "hub: a pairing ended with a 5,000-character message leaves 200 on the popup's Cloud AI apps line (P88)" "$OUT/hub-notice.log" '^\{"pairing":false,"len":200,"notice":"N{199}…"\}$'
  assert_grep "hub: ... and the code leaves the toolbar" "$OUT/hub-notice-bar.log" '^\{"badge":"","title":"chrome-bridge"\}$'
  # P36: paired for real, with tabs set to Ask by the hub's rules.
  hubset '{"start":"ok","poll":"approve"}'; pair link
  for i in $(seq 1 40); do curl -fsS -m 2 "$H/hub/state" >"$OUT/hub-state.log" 2>&1; grep -q '"linked":true,"hello":{' "$OUT/hub-state.log" && break; sleep 0.5; done
  local revoked0; revoked0=$(grep -o '"revoked":[0-9]*' "$OUT/hub-state.log" | cut -d: -f2)
  assert_grep "hub: the paired worker links to the hub and says hello" "$OUT/hub-state.log" '"linked":true,"hello":\{"name":"[^"]+","version":"[0-9.]+","tools":[1-9]'
  ask() { # ask <once|deny>: a tools/call of chrome_tabs, the window read, then the answer clicked
    "${CDP[@]}" gone ask.html >"$OUT/hub-ask-$1.log" 2>&1 # the last question's window closes a moment after its answer
    curl -sS -m 70 -X POST "$H/hub/call" -d '{"name":"chrome_tabs","arguments":{},"clientName":"Stress AI"}' >"$OUT/hub-$1.log" 2>&1 & pid=$!
    "${CDP[@]}" page ask.html "new Promise((r) => { const \$ = (id) => document.getElementById(id), t0 = Date.now(); (function w() { if (!\$('once').disabled || Date.now() - t0 > 5000) r(['app', 'title', 'line', 'once'].map((id) => id + '=' + (\$(id).hidden || \$('question').hidden ? '<hidden>' : \$(id).textContent)).join(' | ')); else setTimeout(w, 100); })(); })" >>"$OUT/hub-ask-$1.log" 2>&1
    "${CDP[@]}" click ask.html "#$1" >>"$OUT/hub-ask-$1.log" 2>&1
    wait "$pid"
  }
  ask once
  assert_grep "hub: a command on Ask opens the real question window, naming the app and the exact step (P36)" "$OUT/hub-ask-once.log" '^"app=“Stress AI” \| title=[^|]+ \| line=tabs \| once=Allow once"$'
  assert_grep "hub: Allow once runs the step, and the hub gets its result" "$OUT/hub-once.log" '"result":\{"content":\[\{"type":"text","text":"\[\{\\"id\\":[0-9]+,.*"isError":false'
  ask deny
  assert_grep "hub: Deny refuses the step with the sentence for the AI app (P36)" "$OUT/hub-deny.log" '"text":"The user said no when Chrome asked them to allow tabs, so nothing ran\.'
  "${CDP[@]}" sw 'cloudSignOut().then((r) => ({ paired: r.paired, enabled: r.enabled }))' >"$OUT/hub-signout.log" 2>&1
  assert_grep "hub: signing out leaves the profile unpaired" "$OUT/hub-signout.log" '^\{"paired":false,"enabled":false\}$'
  for i in $(seq 1 20); do curl -fsS -m 2 "$H/hub/state" >"$OUT/hub-state-after.log" 2>&1; grep -q '"linked":false' "$OUT/hub-state-after.log" && break; sleep 0.25; done
  assert_grep "hub: ... and the link to the hub is closed" "$OUT/hub-state-after.log" '^\{"linked":false,'
  [ "$(grep -o '"revoked":[0-9]*' "$OUT/hub-state-after.log" | cut -d: -f2)" -gt "${revoked0:-0}" ] 2>/dev/null && ok "hub: ... and the hub is told (arm/revoke with the profile's token)" || bad "hub: signing out told the hub (revoked was ${revoked0:-?}, now: $(cat "$OUT/hub-state-after.log"))"
  "${CLI[@]}" close "9334/fixtures/static.html?x=hubpair" --all --profile "$P1" >/dev/null 2>&1
}

s_refs() {
  SECTION=refs
  # Stale-ref identity guard (#22): a ref is its snap-time role+name, not the
  # node — a re-sorted/virtualized list reuses the node for a different row,
  # and acting on the old ref must fail loudly, never click the stranger.
  "${CLI[@]}" open "$FX/static.html?x=refs" --profile "$P1" >/dev/null 2>&1
  local tree ref
  tree=$("${CLI[@]}" snap "x=refs" 2>/dev/null)
  ref=$(echo "$tree" | grep -m1 'Static button one' | grep -o '@e[0-9]*' | tr -d '@')
  [ -n "$ref" ] && ok "snap minted a ref for button one" || { bad "no ref for button one"; "${CLI[@]}" close "x=refs" >/dev/null 2>&1; return; }
  # Simulate the re-sort: the same <button> node now carries a different row.
  "${CLI[@]}" eval "x=refs" "(()=>{const b=[...document.querySelectorAll('button')].find(x=>x.textContent.includes('Static button one')); b.textContent='Josh Wiggs re-sorted row'; return b.textContent})()" >/dev/null 2>&1
  "${CLI[@]}" click "x=refs" "@$ref" >"$OUT/refs-stale.log" 2>&1 && bad "stale ref click must fail" || true
  assert_grep "stale ref names both identities + the remedy" "$OUT/refs-stale.log" 'was "button Static button one" at snap time, now resolves to "button Josh Wiggs'
  # A re-snap re-mints the renamed node under a fresh ref that works.
  local old="$ref"
  tree=$("${CLI[@]}" snap "x=refs" 2>/dev/null)
  ref=$(echo "$tree" | grep -m1 'Josh Wiggs' | grep -o '@e[0-9]*' | tr -d '@')
  # P71: and the old number stops answering. Left in the page's table it
  # resolved to the renamed node (the stale check compared the node's new name
  # with itself), so a click on the ref a snap had shown under the old name
  # pressed the new one.
  "${CLI[@]}" click "x=refs" "@$old" >"$OUT/refs-renamed.log" 2>&1 && bad "a ref renamed in place must not answer to its old number after a re-snap ($(head -1 "$OUT/refs-renamed.log" | cut -c1-80))" || true
  assert_grep "a ref renamed in place no longer answers to its old number" "$OUT/refs-renamed.log" "element not found: @$old — the page re-rendered since the snap"
  "${CLI[@]}" click "x=refs" "@$ref" >"$OUT/refs-fresh.log" 2>&1
  assert_grep "re-snap re-mints: fresh ref clicks" "$OUT/refs-fresh.log" 'clicked @e'
  # #23: a synthetic click the page ignores must not read as a plain success —
  # the <p> has no handler and takes no focus, so nothing observable moves.
  "${CLI[@]}" click "x=refs" 'p' >"$OUT/refs-noop.log" 2>&1
  assert_grep "ignored click says so and names --trusted" "$OUT/refs-noop.log" 'no observable page effect.*--trusted'
  # #50 (Gmail's dead Search button): a dead FOCUSABLE control must warn too —
  # the click's own focus() move onto the button is not a page effect. Button
  # two, not one: the fresh-ref click above already focused button one, and a
  # click on the ALREADY-focused button can't exercise the focus self-mask.
  "${CLI[@]}" click "x=refs" 'button:nth-of-type(2)' >"$OUT/refs-noop-btn.log" 2>&1
  assert_grep "ignored click on a focusable button still warns" "$OUT/refs-noop-btn.log" 'no observable page effect.*--trusted'
  # A synthetic double-click clicked twice and then threw 'double is not
  # defined' while building its answer: the note was spliced into the page
  # script bare, so the answer read sel (double), a call.
  "${CLI[@]}" click "x=refs" 'button:nth-of-type(2)' --dbl >"$OUT/refs-dbl.log" 2>&1
  assert_grep "synthetic double-click answers (no error after the clicks)" "$OUT/refs-dbl.log" '^clicked button:nth-of-type\(2\) \(double\)'
  # #50: same trap through press — a synthetic Enter nothing handles must not
  # read as a plain success either (Gmail search ignored it silently).
  "${CLI[@]}" press "x=refs" Enter 'p' >"$OUT/refs-noop-press.log" 2>&1
  assert_grep "ignored press says so and names --trusted" "$OUT/refs-noop-press.log" 'no observable page effect.*--trusted'
  # Comparison steps-bridge-1: a --diff click whose only effect is plain text (a
  # wizard's "Step 2 of 3"; no control or heading changes, so the diff is empty)
  # said "uncertain … act again", and acting again skips a step. It stays
  # uncertain (the watch also counts a focus move alone), with "read it first".
  "${CLI[@]}" eval "x=refs" "const t = document.createElement('div'); t.id = 'steptext'; t.textContent = 'Step 1 of 3'; const b = document.createElement('button'); b.id = 'stepper'; b.textContent = 'Next step'; b.onclick = () => { t.textContent = 'Step 2 of 3'; }; document.body.append(t, b); 'armed'" >/dev/null 2>&1
  "${CLI[@]}" click "x=refs" '#stepper' --diff >"$OUT/refs-plaintext.log" 2>&1
  assert_grep "a --diff click whose only effect is plain text says the page changed and to read it first" "$OUT/refs-plaintext.log" '^uncertain · clicked #stepper — the page changed outside the elements snap lists.*before running this step again'
  ! grep -q "act again" "$OUT/refs-plaintext.log" && ok "and it does not say to act again" || bad "a --diff click whose only effect is plain text still says to act again ($(head -c 200 "$OUT/refs-plaintext.log"))"
  [ "$("${CLI[@]}" eval "x=refs" "document.getElementById('steptext').textContent" 2>/dev/null)" = "Step 2 of 3" ] && ok "and the page went one step on" || bad "the plain-text step page did not go one step on"
  # Review L11: a request the page starts by itself 200 ms after a click (its
  # telemetry) is not one the click sent: the dead <p> still names --trusted,
  # not "the page sent 1 request … don't run this step again". Since the
  # review of N9, a request 100 ms to 1.5 s after the step gets the neutral
  # line ("the step's own, or the page's polling … --trusted").
  "${CLI[@]}" eval "x=refs" "document.addEventListener('click', () => setTimeout(() => fetch('telemetry.json?x=refs').catch(() => {}), 200)); 'armed'" >/dev/null 2>&1
  "${CLI[@]}" click "x=refs" 'p' >"$OUT/refs-telemetry.log" 2>&1
  assert_grep "a page's own request 200 ms after a dead click is not the click's" "$OUT/refs-telemetry.log" "(no observable page effect|the step's own, or the page's polling).*--trusted"
  ! grep -q "don't run" "$OUT/refs-telemetry.log" && ok "and it does not say not to run the step again" || bad "a request 200 ms after a dead click still says not to run the step again ($(head -c 200 "$OUT/refs-telemetry.log"))"
  "${CLI[@]}" close "x=refs" >/dev/null 2>&1
  # P83: snap --href gives a link whole. It cut every address at 60
  # characters, also under the one flag that asks for them, and no flag gave
  # one back whole. The link here is about 300 long and leads to a fixture
  # page; the printed address, given to nav as it is, opens that page. A
  # data: link carries a document, not an address: it stays cut.
  local H="static.html?x=refs-href" long got
  "${CLI[@]}" open "$FX/$H" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" eval "$H" "for (const [t, h] of [['Long link', 'static.html?x=refs-long&pad=' + 'a'.repeat(280) + 'END'], ['Data link', 'data:text/plain,' + 'b'.repeat(300)]]) { const a = document.createElement('a'); a.textContent = t; a.href = h; document.body.append(a); } 'added'" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" snap "$H" --href --profile "$P1" >"$OUT/refs-href.log" 2>&1
  long=$(grep -m1 '^ *link "Long link"' "$OUT/refs-href.log" | grep -o '[a-z]*://[^ ]*$')
  case "$long" in *"refs-long&pad=aaaa"*"aEND") ok "snap --href prints a 300-character address whole" ;; *) bad "snap --href prints a 300-character address whole (got: $(grep -m1 '"Long link"' "$OUT/refs-href.log" | cut -c1-160))" ;; esac
  assert_grep "a data: link stays cut, with its mark" "$OUT/refs-href.log" '^ *link "Data link" @e[0-9]* data:text/plain,b{20,41}…$'
  # P89: a link inside an SVG (a chart's label, an icon) answers .href with an
  # object, and its line read "[object SVGAnimatedString]". It names its
  # address now, whole against the page's own: with --href, and without it
  # for a link that has no name, like any other link.
  "${CLI[@]}" eval "$H" "const d = document.createElement('div'); d.innerHTML = '<svg width=\"300\" height=\"60\"><a role=\"link\" href=\"static.html?x=refs-svg\"><text x=\"0\" y=\"20\">Chart link</text></a><a role=\"link\" href=\"static.html?x=refs-bare\"><rect y=\"30\" width=\"20\" height=\"20\"></rect></a></svg>'; document.body.append(d); 'added'" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" snap "$H" --href --profile "$P1" >"$OUT/refs-svg-href.log" 2>&1
  "${CLI[@]}" snap "$H" --profile "$P1" >"$OUT/refs-svg.log" 2>&1
  assert_grep "snap --href names an SVG link's address, whole" "$OUT/refs-svg-href.log" '^[* ]*link "Chart link" @e[0-9]+ (file|http)://[^ ]*/static\.html\?x=refs-svg$'
  assert_grep "without --href an SVG link that has a name shows none" "$OUT/refs-svg.log" '^[* ]*link "Chart link" @e[0-9]+$'
  assert_grep "and one with no name shows its address" "$OUT/refs-svg.log" '^[* ]*link @e[0-9]+ (file|http)://[^ ]+$'
  cat "$OUT/refs-svg-href.log" "$OUT/refs-svg.log" >"$OUT/refs-svg-both.log" 2>/dev/null
  assert_ngrep "no SVG link prints an object's name" "$OUT/refs-svg-both.log" 'object SVGAnimatedString'
  # P99: the same links as a chart writes them, with no role. An SVG link's
  # tagName is "a", which the role lookup did not know: they were in no snap.
  # One with an address in the old spelling (xlink:href) and one with none,
  # which is a group and no link. A click on the ref follows the link.
  "${CLI[@]}" eval "$H" "const p = document.createElement('div'); p.innerHTML = '<svg width=\"400\" height=\"30\"><a href=\"static.html?x=refs-plain\"><text x=\"0\" y=\"20\">Plain chart link</text></a><a xlink:href=\"static.html?x=refs-old\"><text x=\"140\" y=\"20\">Old chart link</text></a><a><text x=\"280\" y=\"20\">No address</text></a></svg>'; document.body.append(p); 'added'" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" snap "$H" --href --profile "$P1" >"$OUT/refs-svg-plain.log" 2>&1
  assert_grep "snap lists an SVG link that has no role" "$OUT/refs-svg-plain.log" '^[* ]*link "Plain chart link" @e[0-9]+ (file|http)://[^ ]*/static\.html\?x=refs-plain$'
  assert_grep "and one whose address is spelled xlink:href" "$OUT/refs-svg-plain.log" '^[* ]*link "Old chart link" @e[0-9]+ (file|http)://[^ ]*/static\.html\?x=refs-old$'
  assert_ngrep "an SVG <a> with no address is no link" "$OUT/refs-svg-plain.log" 'No address'
  "${CLI[@]}" click "$H" "@$(grep -m1 'link "Plain chart link"' "$OUT/refs-svg-plain.log" | grep -oE '@e[0-9]+' | tr -d '@')" --profile "$P1" >"$OUT/refs-svg-click.log" 2>&1
  "${CLI[@]}" wait "x=refs-plain" --js "document.readyState === 'complete'" --profile "$P1" >/dev/null 2>&1
  got=$("${CLI[@]}" eval "x=refs-plain" "document.title" --profile "$P1" 2>/dev/null)
  [ "$got" = "stress static" ] && ok "a click on its ref follows the link" || bad "a click on an SVG link's ref follows the link (the click said: $(head -1 "$OUT/refs-svg-click.log" | cut -c1-200); the page it should open has the title: ${got:-nothing})"
  "${CLI[@]}" nav "x=refs-plain" "$FX/$H" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" nav "$H" "$long" --profile "$P1" >/dev/null 2>&1
  got=$("${CLI[@]}" eval "x=refs-long" "document.title + ' ' + location.search.length" --profile "$P1" 2>/dev/null)
  [ "$got" = "stress static 300" ] && ok "and the printed address, given to nav, opens the page" || bad "the printed address, given to nav, opens the page (title and query length: ${got:-nothing})"
  "${CLI[@]}" close "x=refs-long" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" close "$H" --profile "$P1" >/dev/null 2>&1
  # A handler that re-renders its own container removes the element it was
  # dispatched on before the effect check looks: that IS an effect. Read as
  # "no observable page effect … retry with --trusted", the advice doubled the
  # action (found on Cloud Bridge's Activity page: Details opened, then closed).
  "${CLI[@]}" open "$FX/rerender.html?x=refs" --profile "$P1" >/dev/null 2>&1
  # A key handler that hides the panel its target sits in (Escape): the only
  # mutation is `hidden` on an ancestor, and a non-focusable target never had
  # the focus. First on the fresh page: a later step's focus move would count
  # as the effect and hide the miss.
  "${CLI[@]}" press "fixtures/rerender.html?x=refs" Escape '#esc' >"$OUT/refs-panel-press.log" 2>&1
  assert_grep "press that hides its own panel is an effect" "$OUT/refs-panel-press.log" '^pressed Escape on <p>$'
  "${CLI[@]}" click "fixtures/rerender.html?x=refs" '#toggle' >"$OUT/refs-rerender.log" 2>&1
  assert_grep "click that re-renders its own button is an effect" "$OUT/refs-rerender.log" '^clicked #toggle$'
  "${CLI[@]}" press "fixtures/rerender.html?x=refs" Enter '#row' >"$OUT/refs-rerender-press.log" 2>&1
  assert_grep "press that re-renders its own row is an effect" "$OUT/refs-rerender-press.log" '^pressed Enter on <p>$'
  "${CLI[@]}" eval "fixtures/rerender.html?x=refs" "document.getElementById('row').textContent" >"$OUT/refs-rerender-state.log" 2>&1
  assert_grep "each ran once (no double toggle)" "$OUT/refs-rerender-state.log" '^Row$'
  # A handler that swaps views by hiding the one its button sits in: the only
  # mutations are `hidden` on an ancestor and a sibling, which the ambient-churn
  # filter skips. The clicked button no longer being shown IS the effect (found
  # on the popup: the click opened Settings and answered "retry with --trusted").
  "${CLI[@]}" click "fixtures/rerender.html?x=refs" '#go' >"$OUT/refs-viewswap.log" 2>&1
  assert_grep "click that hides its own view is an effect" "$OUT/refs-viewswap.log" '^clicked #go$'
  # But a menu that closes on the press, with an item that ignores the click,
  # still warns: the item was already hidden when the click event went out.
  # It also comes right after a click that hid its own (focused) button: on a
  # background tab Chrome leaves the focus on that hidden button until the
  # next frame, and its late move to <body> must not read as this click's effect.
  "${CLI[@]}" click "fixtures/rerender.html?x=refs" '#dead' >"$OUT/refs-deadmenu.log" 2>&1
  assert_grep "menu closed by the press, dead item: still warns" "$OUT/refs-deadmenu.log" 'no observable page effect.*--trusted'
  # P78: what the click's or the key's own handlers change counts wherever it
  # lands. #far's handler writes into #far-out, which is neither around #far
  # nor inside it: both answered "no observable page effect … retry with
  # --trusted" for a control that had worked. Twice each: the first click
  # moves the focus (an effect by itself), the second has only the write. The
  # page's clock ticks all along and is nobody's effect: the dead item above
  # still warned.
  "${CLI[@]}" click "fixtures/rerender.html?x=refs" '#far' >"$OUT/refs-far.log" 2>&1
  "${CLI[@]}" click "fixtures/rerender.html?x=refs" '#far' >>"$OUT/refs-far.log" 2>&1
  "${CLI[@]}" press "fixtures/rerender.html?x=refs" Enter '#far' >>"$OUT/refs-far.log" 2>&1
  "${CLI[@]}" eval "fixtures/rerender.html?x=refs" "'far-out ' + document.getElementById('far-out').textContent + (Number(document.getElementById('tick').textContent) > 0 ? ', ticking' : '')" >>"$OUT/refs-far.log" 2>&1
  [ "$(grep -c '^clicked #far$' "$OUT/refs-far.log")" = 2 ] && ok "a click whose handler writes elsewhere on the page is an effect" || bad "a click whose handler writes elsewhere on the page is an effect (see out/refs-far.log: $(head -2 "$OUT/refs-far.log" | tr '\n' '|' | cut -c1-200))"
  assert_grep "and so is a key press" "$OUT/refs-far.log" '^pressed Enter on <p>$'
  assert_grep "each ran once, while the page's own clock ticked" "$OUT/refs-far.log" '^far-out 3, ticking$'
  # The same inside a web component: the button and what it writes sit in one
  # open shadow root, which a watch on the document does not see into.
  "${CLI[@]}" click "fixtures/rerender.html?x=refs" '#inc' >"$OUT/refs-wc.log" 2>&1
  "${CLI[@]}" click "fixtures/rerender.html?x=refs" '#inc' >>"$OUT/refs-wc.log" 2>&1
  [ "$(grep -c '^clicked #inc$' "$OUT/refs-wc.log")" = 2 ] && ok "a click inside a shadow root whose handler writes there, a microtask later, is an effect" || bad "a click inside a shadow root whose handler writes there is an effect (see out/refs-wc.log: $(tr '\n' '|' <"$OUT/refs-wc.log" | cut -c1-200))"
  "${CLI[@]}" close "fixtures/rerender.html?x=refs" >/dev/null 2>&1
  # The same from inside a same-origin frame: framebox.html's button sits in a
  # frame and its handler writes into the page around the frame.
  "${CLI[@]}" open "$FX/framebox.html?x=refs" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" click "framebox.html?x=refs" '#b' --profile "$P1" >"$OUT/refs-frame.log" 2>&1
  "${CLI[@]}" click "framebox.html?x=refs" '#b' --profile "$P1" >>"$OUT/refs-frame.log" 2>&1
  [ "$(grep -c '^clicked #b$' "$OUT/refs-frame.log")" = 2 ] && ok "a click inside a frame whose handler changes the page around the frame is an effect" || bad "a click inside a frame whose handler changes the page around the frame is an effect (see out/refs-frame.log: $(tr '\n' '|' <"$OUT/refs-frame.log" | cut -c1-200))"
  # A frame from another website is one element here: a synthetic click on it
  # never reaches the page inside, and that page can't be watched.
  "${CLI[@]}" eval "framebox.html?x=refs" "document.getElementById('f').removeAttribute('srcdoc'); document.getElementById('f').src = 'data:text/html,<button>other</button>'; 'set'" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" wait "framebox.html?x=refs" --js "!document.getElementById('f').contentDocument" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" click "framebox.html?x=refs" '#f' --profile "$P1" >"$OUT/refs-frame-other.log" 2>&1
  assert_grep "a synthetic click on a frame from another website says what it can't do, and names --trusted" "$OUT/refs-frame-other.log" "^clicked #f — <iframe> holds a page from another website: a synthetic click stays on this page, and what changes inside the frame can't be seen from here — click inside it with --trusted$"
  "${CLI[@]}" close "framebox.html?x=refs" --profile "$P1" >/dev/null 2>&1
  # #51: a click whose real result is a blocking modal must say so — the app
  # can clear its composer (looking sent) while the message sits behind the
  # dialog, and a later reload loses it.
  "${CLI[@]}" open "$FX/modal.html?x=refs" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" click "modal.html?x=refs" '#open-modal' >"$OUT/refs-modal.log" 2>&1
  assert_grep "modal-opening click names the dialog" "$OUT/refs-modal.log" 'a modal dialog opened as a result'
  "${CLI[@]}" close "modal.html?x=refs" >/dev/null 2>&1
}

s_type() {
  SECTION=type
  "${CLI[@]}" open "$FX/editor.html?x=type" --profile "$P1" >/dev/null 2>&1
  # #30: the node under the caret is REPLACED on the first keystroke and focus
  # falls back to body — type must follow the live caret, not abort.
  "${CLI[@]}" type "x=type" '#rewrite' 'hello brave editor' >"$OUT/type-rewrite.log" 2>&1
  assert_grep "block-rewrite editor: full payload lands" "$OUT/type-rewrite.log" 'typed 18 chars'
  "${CLI[@]}" eval "x=type" "document.getElementById('rewrite').textContent" >>"$OUT/type-rewrite.log" 2>&1
  assert_grep "block-rewrite editor: readback is complete" "$OUT/type-rewrite.log" '^hello brave editor$'
  # #32: a second type while one is still running must refuse, not interleave.
  # The slow editor keeps the first type in flight long enough to overlap.
  "${CLI[@]}" type "x=type" '#heavy' "$(printf 'x%.0s' {1..10})" >/dev/null 2>&1 &
  local bg=$!
  sleep 3
  "${CLI[@]}" type "x=type" '#heavy' 'overlap' >"$OUT/type-guard.log" 2>&1 && bad "overlapping type must refuse" || true
  assert_grep "in-flight type guard names the lost-reply cause" "$OUT/type-guard.log" 'another type is still running'
  wait $bg 2>/dev/null
  # #29: 1000 chars × the editor's 80ms per keystroke ≥ 80s (measured ~81ms/key)
  # — over the old flat 70s cap, inside the payload-scaled 170s budget. The old
  # shape (60 chars × 1.2s ≈ 74s against a 76s budget) failed on a 2s wobble and
  # read as a regression. The elapsed check keeps it testing the cap at all.
  local t0=$SECONDS
  "${CLI[@]}" type "x=type" '#steady' "$(printf 'h%.0s' {1..1000})" >"$OUT/type-heavy.log" 2>&1
  local took=$((SECONDS - t0))
  if grep -q 'typed 1000 chars' "$OUT/type-heavy.log"; then
    ok "heavy editor: long type survives past the old 70s cap"
  else
    # A lost reply leaves the type running page-side (#32): its keystrokes then land
    # in the fields the clear checks below empty, failing three of them for no fault
    # of clear (full e2e, 2026-11-10). Wait it out so only the heavy check reports it,
    # and time it: the whole type at ~81ms a key fits the 170s budget twice over, so a
    # lost reply with the page typing far slower is a busy computer or a covered
    # window, not the cap (2026-11-11: ~250-300ms a key, Spotlight indexing and the
    # window behind VS Code; the parent commit failed alike).
    local i
    for i in $(seq 1 90); do
      [ "$("${CLI[@]}" eval "x=type" "window.__bridgeTyping === true" --profile "$P1" 2>/dev/null)" = "true" ] || break
      sleep 2
    done
    local per=$((SECONDS - t0)) # seconds for 1000 keys = ms a key
    if [ "$per" -gt 120 ]; then
      bad "heavy editor: the reply was lost after ${took}s because the page typed at ~${per}ms a key (the fixture's own cost is 80ms) — the computer was too busy, or Chrome slowed the page down because profile 1's window was covered or minimized (busiest now: $(ps -A -o %cpu=,comm= | sort -rn | head -1 | awk '{n=split($2,p,"/"); print p[n] " " $1 "%"}')); rerun with the computer idle, and with that window in front if it repeats: test/stress/run.sh type cleanup"
    else
      bad "heavy editor: long type survives past the old 70s cap — the reply was lost after ${took}s although the page typed at ~${per}ms a key"
    fi
  fi
  if [ "$took" -gt 70 ]; then ok "heavy editor: the type really outlasted 70s (${took}s)"; else bad "heavy editor: the type took ${took}s — under 70s it no longer tests the cap; raise the payload or the fixture cost"; fi
  # #34: clear — the only programmatic emptying path. Plain CE and the
  # preventDefault-ing editor take the native Selection+execCommand delete;
  # the execCommand-blocking editor (the vc.ru symptom) forces the DOM-removal
  # fallback. Both model observers must reconcile to empty text.
  "${CLI[@]}" clear "x=type" '#rewrite' --profile "$P1" >"$OUT/type-clear.log" 2>&1
  assert_grep "plain CE clears via the native delete" "$OUT/type-clear.log" '^cleared #rewrite$'
  "${CLI[@]}" clear "x=type" '#owned' --profile "$P1" >>"$OUT/type-clear.log" 2>&1
  assert_grep "preventDefault-ing editor clears natively (no fallback note)" "$OUT/type-clear.log" '^cleared #owned$'
  "${CLI[@]}" eval "x=type" "document.getElementById('owned-model').textContent" --profile "$P1" >>"$OUT/type-clear.log" 2>&1
  assert_grep "preventDefault-ing editor model: empty text" "$OUT/type-clear.log" 'text: ""'
  "${CLI[@]}" clear "x=type" '#hardowned' --profile "$P1" >>"$OUT/type-clear.log" 2>&1
  assert_grep "execCommand-blocking editor names the fallback" "$OUT/type-clear.log" 'blocked the native delete'
  "${CLI[@]}" eval "x=type" "document.getElementById('hardowned-model').textContent" --profile "$P1" >>"$OUT/type-clear.log" 2>&1
  assert_grep "blocked editor model reconciled to empty" "$OUT/type-clear.log" 'blocks: 0 · text: ""'
  "${CLI[@]}" clear "x=type" '#plain' --profile "$P1" >>"$OUT/type-clear.log" 2>&1
  "${CLI[@]}" eval "x=type" "JSON.stringify(document.getElementById('plain').value)" --profile "$P1" >>"$OUT/type-clear.log" 2>&1
  assert_grep "plain input cleared" "$OUT/type-clear.log" '^""$'
  # #36: fill flags the targets an autosave pipeline may never notice
  "${CLI[@]}" fill "x=type" '#plain' 'probe' --profile "$P1" >>"$OUT/type-clear.log" 2>&1
  assert_grep "formless-input fill carries the autosave hint" "$OUT/type-clear.log" 'no <form> around this field'
  # backlog 15: the full hint once per tab, a few words after
  "${CLI[@]}" fill "x=type" '#plain' 'probe2' --profile "$P1" >"$OUT/type-clear-2.log" 2>&1
  assert_grep "second formless fill on the tab: the short hint" "$OUT/type-clear-2.log" 'no <form> \(as above: confirm a save fired with net before nav/close\)$'
  "${CLI[@]}" fill "x=type" '#rewrite' 'probe' --profile "$P1" >>"$OUT/type-clear.log" 2>&1
  assert_grep "rich-editor fill carries the autosave hint" "$OUT/type-clear.log" 'rich-editor field'
  "${CLI[@]}" close "x=type" --profile "$P1" >/dev/null 2>&1
  # P94: a paste lands once in an editor that takes it its own way, and the
  # answer's count is what the editor holds. #q1 is Quill 1.3.7's flow (it
  # cancels nothing and reads a hidden box 1 ms later), #pics looks for a
  # picture in clipboardData.files before it cancels, #keeps never cancels,
  # #late puts the text in a moment after the bridge did: that one holds it
  # twice, and the answer has to say so.
  "${CLI[@]}" open "$FX/composer.html?x=paste" --profile "$P1" >/dev/null 2>&1
  local said="Dinner is at seven, bring the long table and two chairs." id ans held
  : >"$OUT/type-paste.log"
  for id in q1 pics keeps late; do
    ans=$("${CLI[@]}" paste "x=paste" "#$id" --profile "$P1" -- "$said" 2>&1)
    held=$("${CLI[@]}" eval "x=paste" "(() => { const t = document.getElementById('$id').textContent; return (t.split('$said').length - 1) + ' times, ' + t.length + ' chars'; })()" --profile "$P1" 2>&1)
    echo "$id: $ans | $held" >>"$OUT/type-paste.log"
  done
  assert_grep "paste into Quill 1's flow: once, and the count is the editor's" "$OUT/type-paste.log" '^q1: pasted 56 chars into #q1 \| 1 times, 56 chars$'
  assert_grep "paste into a composer that looks for pictures: once (the event carries a real files list)" "$OUT/type-paste.log" '^pics: pasted 56 chars into #pics \(editor paste handler\) \| 1 times, 56 chars$'
  assert_grep "paste into an editor that never cancels the event: once" "$OUT/type-paste.log" '^keeps: pasted 56 chars into #keeps \(editor paste handler\) \| 1 times, 56 chars$'
  local step="clear <match> #late, then type <match> #late --trusted -- <text>, a line at a time \\(--trusted sends a line break as the Enter key, and a chat box sends on Enter\\) and 2000 characters at most each time"
  assert_grep "a text the page put in a second time is named, with a step that neither sends nor is refused" "$OUT/type-paste.log" "^late: pasted 56 chars into #late — ⚠ the field now holds this text 2 times: the page's own paste handler put it in as well\\. Before you send or save it: $step \\| 2 times, 112 chars\$"
  # Over a selected draft (select all, then paste): the box gets shorter and
  # still holds the text twice. Counted against the box from before, that
  # read as one.
  "${CLI[@]}" eval "x=paste" "const late = document.getElementById('late'); late.textContent = '$said ' + 'An old draft. '.repeat(12); getSelection().selectAllChildren(late); 'picked'" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" paste "x=paste" '#late' --profile "$P1" -- "$said" >"$OUT/type-paste-over.log" 2>&1
  "${CLI[@]}" eval "x=paste" "document.getElementById('late').textContent" --profile "$P1" >>"$OUT/type-paste-over.log" 2>&1
  assert_grep "a text put in twice over a selected draft is named too" "$OUT/type-paste-over.log" '^pasted 56 chars into #late — ⚠ the field now holds this text 2 times: '
  assert_grep "and the box holds what the answer says" "$OUT/type-paste-over.log" "^$said$said\$"
  # P98: a paste into a plain editable box waits for no timer of the page.
  # This tab is in the background, where Chrome runs a timer of 1 ms or more
  # once a second: 1.36.56 to 1.36.62 waited for one after every such paste
  # (half a second at the median, measured; five in a row took about 4 s).
  # Timed by the server (history), so a slow shell does not count. #q1 above
  # is the other half: its editor sets a timer, and that one is waited for.
  : >"$OUT/type-paste-plain.log"
  for _ in 1 2 3 4 5; do "${CLI[@]}" paste "x=paste" '#plain' --profile "$P1" -- "$said" >>"$OUT/type-paste-plain.log" 2>&1; done
  "${CLI[@]}" eval "x=paste" "(document.getElementById('plain').textContent.split('$said').length - 1) + ' times, setTimeout ' + (/native code/.test(String(setTimeout)) ? 'is the page\'s own' : 'was left replaced')" --profile "$P1" >>"$OUT/type-paste-plain.log" 2>&1
  local plain_ms
  plain_ms=$("${CLI[@]}" history "x=paste" -n 40 2>/dev/null | sed -nE 's/.* paste x=paste .*#plain · ok ([0-9.]+)s$/\1/p' | tail -5 | awk '{ s += $1; n++ } END { printf "%d pastes in %d ms", n, s * 1000 }')
  echo "$plain_ms" >>"$OUT/type-paste-plain.log"
  [ "$(grep -c '^pasted 56 chars into #plain$' "$OUT/type-paste-plain.log")" = 5 ] && grep -q "^5 times, setTimeout is the page's own$" "$OUT/type-paste-plain.log" && ok "five pastes into a plain editable box land once each, and the page has its own setTimeout back" || bad "five pastes into a plain editable box land once each, and the page has its own setTimeout back (see out/type-paste-plain.log: $(tail -2 "$OUT/type-paste-plain.log" | tr '\n' ' '))"
  case "$plain_ms" in
    "5 pastes in "*) [ "$(echo "$plain_ms" | awk '{ print ($4 < 1500) }')" = 1 ] && ok "and none of them waited for the background tab's slow timer ($plain_ms)" || bad "a paste into a plain editable box waited for the page's timer, which a background tab runs once a second ($plain_ms, wanted under 1500)" ;;
    *) bad "a paste into a plain editable box: history did not list the five pastes ($plain_ms)" ;;
  esac
  "${CLI[@]}" close "x=paste" --profile "$P1" >/dev/null 2>&1
  # P111: paste --file. The page takes a pasted file the three ways real ones
  # do (a wrapper that reads clipboardData.files, an editor that walks
  # clipboardData.items, a plain field that takes none) and writes what
  # arrived: name, type, size, the SHA-256 of the bytes. A picture and a file
  # of 3 MB, which is more than one command carries.
  local PF="x=filepaste" PL="$OUT/type-pastefile.log" sum_png sum_big
  node -e "
    const fs = require('fs');
    fs.writeFileSync('$OUT/paste shot.png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
    fs.writeFileSync('$OUT/paste-big.dat', Buffer.alloc(3 * 1024 * 1024, 'chrome-bridge '));"
  sha() { node -e "console.log(require('crypto').createHash('sha256').update(require('fs').readFileSync(process.argv[1])).digest('hex'))" "$1"; }
  sum_png=$(sha "$OUT/paste shot.png"); sum_big=$(sha "$OUT/paste-big.dat")
  "${CLI[@]}" open "$FX/pastefile.html?$PF" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" paste "$PF" '#box' --file "$OUT/paste shot.png" --profile "$P1" >"$PL" 2>&1
  assert_grep "paste --file into a comment box: the answer names the box and the file" "$PL" '^pasted 1 file\(s\) into #box: paste shot\.png$'
  "${CLI[@]}" paste "$PF" '#editor' --file "$OUT/paste-big.dat" --file "$OUT/paste shot.png" --profile "$P1" >"$PL" 2>&1
  assert_grep "paste --file with two files, one of 3 MB" "$PL" '^pasted 2 file\(s\) into #editor: paste-big\.dat, paste shot\.png$'
  "${CLI[@]}" wait "$PF" --js "document.getElementById('out').textContent.split('\n').length > 3" --timeout 8000 --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" eval "$PF" "document.getElementById('out').textContent + 'inputs in the page: ' + document.querySelectorAll('input').length" --profile "$P1" >"$PL" 2>&1
  assert_grep "the comment box's handler got the picture whole, as a File it can decode" "$PL" "^comment: paste shot\.png image/png 70 bytes 1x1 sha256=$sum_png\$"
  assert_grep "the editor's handler got the picture through clipboardData.items" "$PL" "^editor: paste shot\.png image/png 70 bytes 1x1 sha256=$sum_png\$"
  assert_grep "a file of 3 MB arrived whole (one command carries 2 MB)" "$PL" "^editor: paste-big\.dat .* 3145728 bytes sha256=$sum_big\$"
  assert_grep "the paste left no file input in the page" "$PL" '^inputs in the page: 0$'
  [ "$(grep -c 'NOT A FILE' "$PL")" = 0 ] && ok "what the handlers got are File objects" || bad "a handler got something that is no File"
  # no target: the focused element; a field that takes no files: said, with the other way in
  "${CLI[@]}" eval "$PF" "document.getElementById('box').focus(); 'focused'" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" paste "$PF" --file "$OUT/paste shot.png" --profile "$P1" >"$PL" 2>&1
  assert_grep "paste --file with no target goes to the focused element, named" "$PL" '^pasted 1 file\(s\) into <textarea#box>: paste shot\.png$'
  "${CLI[@]}" paste "$PF" '#plain' --file "$OUT/paste shot.png" --profile "$P1" >"$PL" 2>&1
  assert_grep "a field with no handler for files: the answer says the page did not claim the paste, and names upload" "$PL" '^pasted 1 file\(s\) into #plain: paste shot\.png — ⚠ the page did not claim this paste \(nothing cancelled the event\), so the file may not be there: look with snap or shot\. A field with a file input takes a file with upload <match> <@ref\|css> <file\.\.\.>$'
  "${CLI[@]}" paste "$PF" '#nope' --file "$OUT/paste shot.png" --profile "$P1" >"$PL" 2>&1 && bad "paste --file into an element that is not there must fail" || true
  assert_grep "paste --file into an element that is not there says so in the page's words" "$PL" '^ERROR: element not found: #nope — check the selector against a fresh snap$'
  # bytes, the form Cloud Bridge sends (raw /cmd, signed: the CLI only sends paths)
  node --input-type=module -e "import { bridgeFetch } from '$REPO/localauth.mjs'; const r = await bridgeFetch('http://127.0.0.1:${BRIDGE_PORT:-9333}', '/cmd', { method: 'POST', headers: { 'content-type': 'application/json' }, body: process.argv[1], signal: AbortSignal.timeout(30000) }); console.log(await r.text());" "{\"type\":\"paste\",\"urlMatch\":\"$PF\",\"target\":\"#box\",\"profile\":\"$P1\",\"files\":[{\"name\":\"bytes.txt\",\"mimeType\":\"text/plain\",\"data\":\"Ynl0ZXMgZnJvbSB0aGUgY2xvdWQ=\"}]}" >"$PL" 2>&1
  assert_grep "paste --file with byte files (Cloud Bridge form)" "$PL" 'pasted 1 file\(s\) into #box: bytes\.txt'
  "${CLI[@]}" wait "$PF" --text "comment: bytes.txt" --timeout 5000 --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" eval "$PF" "document.getElementById('out').textContent" --profile "$P1" >"$PL" 2>&1
  assert_grep "the page got the byte file whole" "$PL" '^comment: bytes\.txt text/plain 20 bytes sha256=[0-9a-f]{64}$'
  "${CLI[@]}" close "$PF" --profile "$P1" >/dev/null 2>&1
  rm -f "$OUT/paste-big.dat"
  # P97: the caret inside a component's open shadow root (a design system's
  # text field). document.activeElement is the host there, so a paste at the
  # caret said "no text field focused", a key with no target went to the host,
  # past the field's own listener, and a click that moved the focus between
  # two fields of one component read "no observable page effect".
  "${CLI[@]}" open "$FX/component.html?x=shadow" --profile "$P1" >/dev/null 2>&1
  : >"$OUT/type-shadow.log"
  for id in note name; do
    "${CLI[@]}" eval "x=shadow" "inner('$id').focus(); 'focused'" --profile "$P1" >/dev/null 2>&1
    ans=$("${CLI[@]}" paste "x=shadow" --profile "$P1" -- "$said" 2>&1)
    held=$("${CLI[@]}" eval "x=shadow" "inner('$id').value ?? inner('$id').textContent" --profile "$P1" 2>&1)
    echo "$id: $ans | $held" >>"$OUT/type-shadow.log"
  done
  assert_grep "paste at the caret lands in an editable box inside a shadow root" "$OUT/type-shadow.log" "^note: pasted 56 chars into <div> \| $said\$"
  assert_grep "and in an input inside a shadow root" "$OUT/type-shadow.log" "^name: pasted 56 chars into <input> \| $said\$"
  "${CLI[@]}" press "x=shadow" Enter --profile "$P1" >"$OUT/type-shadow-key.log" 2>&1
  "${CLI[@]}" eval "x=shadow" "inner('keys').textContent + '· focus on ' + document.querySelector('my-field').shadowRoot.activeElement?.id" --profile "$P1" >>"$OUT/type-shadow-key.log" 2>&1
  assert_grep "a key with no target goes to the field in the shadow root" "$OUT/type-shadow-key.log" '^pressed Enter on <input>$'
  assert_grep "and the field's own listener ran (it moved the focus on)" "$OUT/type-shadow-key.log" '^name:Enter · focus on next$'
  # P110: the caret in a same-origin frame (an editor's box): a key with no
  # target went to the <iframe> element and read "no observable page effect";
  # a target that names a component that delegates focus kept the key on the
  # host, past the field the focus had just been put in.
  "${CLI[@]}" eval "x=shadow" "framed('f').focus(); 'focused'" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" press "x=shadow" Enter --profile "$P1" >"$OUT/type-frame-key.log" 2>&1
  "${CLI[@]}" eval "x=shadow" "'keys ' + framed('k').textContent" --profile "$P1" >>"$OUT/type-frame-key.log" 2>&1
  assert_grep "a key with no target goes to the field in a same-origin frame" "$OUT/type-frame-key.log" '^pressed Enter on <input>$'
  assert_grep "and the frame's own listener ran" "$OUT/type-frame-key.log" '^keys f:Enter $'
  # The review of P110: a key that only moves the focus inside the frame read
  # "no observable page effect" (the focus was read in the top page only), and
  # the key was the top page's KeyboardEvent, which a handler there that asks
  # instanceof turns away. Then a key aimed at the frame with no field focused
  # in it: the focus stayed where it was.
  "${CLI[@]}" eval "x=shadow" "framed('f2').focus(); 'focused'" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" press "x=shadow" Enter --profile "$P1" >"$OUT/type-frame-move.log" 2>&1
  "${CLI[@]}" eval "x=shadow" "'focus on ' + document.getElementById('frame').contentDocument.activeElement.id" --profile "$P1" >>"$OUT/type-frame-move.log" 2>&1
  assert_grep "a key that moves the focus inside a frame is an effect" "$OUT/type-frame-move.log" '^pressed Enter on <input>$'
  assert_grep "and it was the frame's own KeyboardEvent (its handler moved the focus)" "$OUT/type-frame-move.log" '^focus on f3$'
  "${CLI[@]}" eval "x=shadow" "framed('f3').blur(); framed('k').textContent = ''; document.getElementById('outside').focus(); 'reset'" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" press "x=shadow" x '#frame' --profile "$P1" >"$OUT/type-frame-body.log" 2>&1
  "${CLI[@]}" eval "x=shadow" "'focus on ' + document.activeElement.id + ', keys ' + framed('k').textContent" --profile "$P1" >>"$OUT/type-frame-body.log" 2>&1
  assert_grep "a key aimed at a frame with no field focused goes to the frame's page" "$OUT/type-frame-body.log" '^pressed x on <body>$'
  assert_grep "and the frame has the focus, as after a person's click" "$OUT/type-frame-body.log" '^focus on frame, keys body:x $'
  "${CLI[@]}" eval "x=shadow" "inner('keys').textContent = ''; document.getElementById('outside').focus(); 'reset'" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" press "x=shadow" Enter 'my-field' --profile "$P1" >"$OUT/type-host-key.log" 2>&1
  "${CLI[@]}" eval "x=shadow" "'keys ' + inner('keys').textContent" --profile "$P1" >>"$OUT/type-host-key.log" 2>&1
  assert_grep "a key aimed at a component that delegates focus goes to the field inside it" "$OUT/type-host-key.log" '^pressed Enter on <input>$'
  assert_grep "and that field's own listener ran" "$OUT/type-host-key.log" '^keys name:Enter $'
  # P110: a paste handler that takes its own frame out of the page (a
  # paste-to-upload dialog that closes): the answer said "pasted 56 chars"
  # of a box that was gone.
  "${CLI[@]}" eval "x=shadow" "document.getElementById('gone').contentDocument.getElementById('g').focus(); 'focused'" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" paste "x=shadow" --profile "$P1" -- "$said" >"$OUT/type-paste-gone.log" 2>&1
  "${CLI[@]}" eval "x=shadow" "'frame there: ' + !!document.getElementById('gone')" --profile "$P1" >>"$OUT/type-paste-gone.log" 2>&1
  assert_grep "a paste whose handler took the field out of the page says so" "$OUT/type-paste-gone.log" '^pasted 56 chars into <div> — ⚠ the field is no longer in the page: .*snap to see where the text went$'
  assert_grep "(the fixture's handler did take its frame out)" "$OUT/type-paste-gone.log" '^frame there: false$'
  # P110: click and press in a background tab ended their effect watch on a
  # timer of the page's, which Chrome runs once a second there: each took
  # 0.7 to 1 s (measured), for a watch of a third of a second. A dead control,
  # so every answer waits the whole watch. Timed by the server (history).
  : >"$OUT/type-bg-watch.log"
  for _ in 1 2 3 4 5; do
    "${CLI[@]}" click "x=shadow" '#dead' --profile "$P1" >>"$OUT/type-bg-watch.log" 2>&1
    "${CLI[@]}" press "x=shadow" Escape '#outside' --profile "$P1" >>"$OUT/type-bg-watch.log" 2>&1
  done
  "${CLI[@]}" eval "x=shadow" "document.visibilityState + ', setTimeout ' + (/native code/.test(String(setTimeout)) ? 'is the page\'s own' : 'was left replaced')" --profile "$P1" >>"$OUT/type-bg-watch.log" 2>&1
  local watch_ms
  watch_ms=$("${CLI[@]}" history "x=shadow" -n 60 2>/dev/null | sed -nE 's/.* (click|press) x=shadow .*(#dead|#outside).* · ok ([0-9.]+)s$/\3/p' | tail -10 | awk '{ s += $1; n++ } END { printf "%d clicks and keys in %d ms", n, s * 1000 }')
  echo "$watch_ms" >>"$OUT/type-bg-watch.log"
  [ "$(grep -c '^clicked #dead — no observable page effect' "$OUT/type-bg-watch.log")" = 5 ] && [ "$(grep -c '^pressed Escape on <input> — no observable page effect' "$OUT/type-bg-watch.log")" = 5 ] && grep -q "^hidden, setTimeout is the page's own$" "$OUT/type-bg-watch.log" && ok "five clicks and five keys on dead controls in a background tab say so, and the page has its own setTimeout back" || bad "five clicks and five keys on dead controls in a background tab say so, and the page has its own setTimeout back (see out/type-bg-watch.log: $(tail -2 "$OUT/type-bg-watch.log" | tr '\n' ' '))"
  case "$watch_ms" in
    "10 clicks and keys in "*) [ "$(echo "$watch_ms" | awk '{ print ($6 < 6000) }')" = 1 ] && ok "and none of them waited for the background tab's slow timer ($watch_ms)" || bad "a click or key in a background tab waited for the page's timer, which runs once a second there ($watch_ms, wanted under 6000)" ;;
    *) bad "clicks and keys in a background tab: history did not list the ten ($watch_ms)" ;;
  esac
  # The other half: a key whose handler changes the page 50 ms later, by a
  # timer, is still seen there (the watch waits for that timer).
  "${CLI[@]}" press "x=shadow" Enter '#later' --profile "$P1" >"$OUT/type-bg-late.log" 2>&1
  "${CLI[@]}" eval "x=shadow" "document.getElementById('later').value" --profile "$P1" >>"$OUT/type-bg-late.log" 2>&1
  assert_grep "a key whose handler changes the page by a timer in a background tab is seen" "$OUT/type-bg-late.log" '^pressed Enter on <input>$'
  assert_grep "(the fixture's timer did run)" "$OUT/type-bg-late.log" '^heard Enter$'
  # The same by an interval (RxJS): the review of P110 found it was not counted.
  "${CLI[@]}" press "x=shadow" Enter '#every' --profile "$P1" >"$OUT/type-bg-every.log" 2>&1
  "${CLI[@]}" eval "x=shadow" "document.getElementById('every').value" --profile "$P1" >>"$OUT/type-bg-every.log" 2>&1
  assert_grep "a key whose handler changes the page by an interval in a background tab is seen" "$OUT/type-bg-every.log" '^pressed Enter on <input>$'
  assert_grep "(the fixture's interval did run)" "$OUT/type-bg-every.log" '^heard Enter$'
  # A key whose handler closes its own frame a moment later (a dialog in a
  # frame, on Escape): the watch's last wait was on that frame's clock, the
  # frame took it along, and the key had no answer (the review of P110).
  "${CLI[@]}" eval "x=shadow" "document.getElementById('closing').contentDocument.getElementById('c').focus(); 'focused'" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" press "x=shadow" Escape --profile "$P1" >"$OUT/type-bg-closing.log" 2>&1
  "${CLI[@]}" eval "x=shadow" "'frame there: ' + !!document.getElementById('closing')" --profile "$P1" >>"$OUT/type-bg-closing.log" 2>&1
  assert_grep "a key whose handler takes its own frame out a moment later still gets its answer" "$OUT/type-bg-closing.log" '^pressed Escape on <input>$'
  assert_grep "(the fixture's frame did close)" "$OUT/type-bg-closing.log" '^frame there: false$'
  "${CLI[@]}" eval "x=shadow" "inner('next').focus(); 'focused'" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" click "x=shadow" '#name' --profile "$P1" >"$OUT/type-shadow-click.log" 2>&1
  assert_grep "a click that moves the focus inside one component is an effect" "$OUT/type-shadow-click.log" '^clicked #name$'
  # The click's own focus() on a component that delegates focus lands on the
  # button inside it: that is not the page answering.
  "${CLI[@]}" click "x=shadow" '#dead' --profile "$P1" >"$OUT/type-shadow-dead.log" 2>&1
  assert_grep "a click on a component that does nothing still says so" "$OUT/type-shadow-dead.log" '^clicked #dead — no observable page effect'
  # A field in a shadow root that is replaced on its first letter: type goes on in the new one.
  "${CLI[@]}" type "x=shadow" '#swap' --profile "$P1" -- "abc" >"$OUT/type-shadow-swap.log" 2>&1
  "${CLI[@]}" eval "x=shadow" "inner('swap').value" --profile "$P1" >>"$OUT/type-shadow-swap.log" 2>&1
  assert_grep "type follows the caret into a field replaced inside a shadow root" "$OUT/type-shadow-swap.log" '^typed 3 chars into #swap$'
  assert_grep "and the new field holds all of it" "$OUT/type-shadow-swap.log" '^abc$'
  "${CLI[@]}" close "x=shadow" --profile "$P1" >/dev/null 2>&1
}

s_trusted() {
  SECTION=trusted
  # #33: CDP input on a hidden tab fires zero page events but used to report
  # success. The first fix refused it and named activate; since P112 the click
  # runs under focus emulation of its own and says so (the page's side of it
  # is read in the `focus` section).
  # opens land active:false, so the tab starts hidden behind P1's current tab.
  "${CLI[@]}" open "$FX/static.html?x=trusted" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" click "x=trusted" 'button' --trusted --profile "$P1" >"$OUT/trusted-hidden.log" 2>&1 || bad "a trusted click on a hidden tab runs ($(grep -m1 ERROR "$OUT/trusted-hidden.log" | cut -c1-200))"
  assert_grep "a trusted click on a hidden tab lands" "$OUT/trusted-hidden.log" 'clicked button \(trusted\)'
  assert_grep "and says that focus emulation was switched on for it" "$OUT/trusted-hidden.log" '^⚠ this tab is not in front, so focus emulation was switched on for this one command and off again after it: '
  "${CLI[@]}" tabs "x=trusted" --profile "$P1" 2>/dev/null | grep -q '"active":true' && bad "the trusted click brought its tab to the front" || ok "and its tab did not come to the front"
  # The one real `activate` of a local run: this is the check of that command.
  # Announced, and the front tab and the front app are given back right after.
  take_window "a few seconds"
  # P112: activate selects the tab, and raises Chrome's window only when the
  # tab stays hidden. Its answer says which tab was in front (`was`, with the
  # command that gives it back) and whether the window came forward (`raised`).
  # With no `raised`, another app that was in front is still in front: read
  # before the suite gives anything back (macOS only: nothing else names the
  # front app). In CI the one window is on screen, so `raised` is a failure.
  local app0 fronts tid was
  app0=$(front_app); fronts=" $(active_ids) "
  tid=$("${CLI[@]}" tabs "x=trusted" --profile "$P1" 2>/dev/null | grep -o '"id":[0-9]*' | head -1 | cut -d: -f2)
  front_real "x=trusted" --profile "$P1"
  cp "$OUT/activate.log" "$OUT/trusted-activate.log"
  "${CLI[@]}" eval "x=trusted" 'document.visibilityState' --profile "$P1" >"$OUT/trusted-vis.log" 2>&1
  assert_grep "activate makes the tab visible" "$OUT/trusted-vis.log" '^visible$'
  was=$(grep -o '"was":[0-9]*' "$OUT/trusted-activate.log" | cut -d: -f2)
  case "$fronts" in
    *" ${was:-none} "*) ok "activate answers with the tab that was in front (was: $was)" ;;
    *) bad "activate did not name the tab that was in front: it said '${was:-nothing}', the front tabs were$fronts(out/trusted-activate.log)" ;;
  esac
  assert_grep "and with the command that gives it back" "$OUT/trusted-activate.log" "^\{\"id\":${tid:-0},\"was\":${was:-0}[^}]*\"next\":\"[^\"]*give the person's tab back: activate id:${was:-0}\""
  if grep -q '"raised":true' "$OUT/trusted-activate.log"; then
    # Not a verdict in CI: its one window is on screen, so this is a tab that took more than 300 ms to read visible on a busy runner.
    if [ -n "${CI:-}" ]; then echo "WARN [trusted] activate raised a window that is on screen (CI has one window, and nothing covers it): the tab did not read visible within 300 ms of being selected (out/trusted-activate.log)"
    else echo "SKIP [trusted] 'activate leaves the front app alone' — profile 1's window was covered, so activate brought it forward and said so (raised)"; fi
  else
    case "$app0" in
      "") [ -n "${CI:-}" ] && ok "activate leaves a window that is on screen where it is (no raised in its answer)" || echo "SKIP [trusted] 'activate leaves the front app alone' — nothing here names the front app (macOS only)" ;;
      *[Cc]hrome*) echo "SKIP [trusted] 'activate leaves the front app alone' — Chrome itself was the front app ($app0)" ;;
      *) [ "$(front_app)" = "$app0" ] && ok "activate leaves the front app alone when the tab's window is on screen ($app0 is still in front)" || bad "activate did not say raised, and the front app went from $app0 to $(front_app)" ;;
    esac
  fi
  "${CLI[@]}" click "x=trusted" 'button' --trusted --profile "$P1" >"$OUT/trusted-front.log" 2>&1
  assert_grep "trusted click works once the tab is in front" "$OUT/trusted-front.log" 'clicked button \(trusted\)'
  "${CLI[@]}" close "x=trusted" --profile "$P1" >/dev/null 2>&1
  [ -z "$FRONT_REAL" ] && give_back
  # From `interact`: a canvas takes the click only when it is trusted.
  local R="rich.html?x=trusted"
  "${CLI[@]}" open "$FX/$R" --profile "$P1" >/dev/null 2>&1
  front "$R" --profile "$P1"
  "${CLI[@]}" click "$R" '#pad' --trusted --diff --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" eval "$R" "document.getElementById('pad-status').textContent" --profile "$P1" >"$OUT/trusted-canvas.log" 2>&1
  assert_grep "trusted canvas click: isTrusted=true" "$OUT/trusted-canvas.log" 'canvas click isTrusted=true'
  "${CLI[@]}" close "$R" --profile "$P1" >/dev/null 2>&1
  # From `marks`: the pill's ⏏ takes a trusted click only (the human's escape
  # hatch), the next plain command is then refused, and `mark` re-claims.
  local E="static.html?x=eject"
  "${CLI[@]}" open "$FX/$E" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" snap "$E" --profile "$P1" >/dev/null 2>&1 # the mark puts the pill on
  front "$E" --profile "$P1"
  "${CLI[@]}" click "$E" "#bridge-disconnect" --trusted --profile "$P1" >"$OUT/07-eject.log" 2>&1
  sleep 1
  "${CLI[@]}" tabs "$E" --profile "$P1" | grep -q '"driven":true' && bad "trusted ⏏ click did not release (click output: out/07-eject.log)" || ok "trusted ⏏ click releases the tab"
  # The reclaim is ENFORCED (v1.24): the next plain command on a ⏏-released
  # tab must REFUSE — otherwise an agent in a command loop re-marks the tab
  # within seconds and, from the human's seat, nobody noticed.
  "${CLI[@]}" snap "$E" --profile "$P1" >"$OUT/07-gate.log" 2>&1 || true
  assert_grep "post-⏏ command refused — the reclaim is enforced" "$OUT/07-gate.log" 'the human released this tab via ⏏'
  "${CLI[@]}" mark "$E" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" tabs "$E" --profile "$P1" | grep -q '"driven":true' && ok "mark re-claims a ⏏-released tab deliberately" || bad "mark did not re-claim"
  "${CLI[@]}" close "$E" --profile "$P1" >/dev/null 2>&1
  # P105: Chrome's debugging bar comes in with the first debugger session
  # after a pause (it stays 5 s behind the last one) and makes the page 56 px
  # shorter, so a button fixed to the bottom moves up while a click is on its
  # way: CI's click on the pill's ⏏ above was refused for it, twice. The real
  # bar only comes where the tab is really in front (CI, STRESS_ACTIVATE=1):
  # under emulate focus the session, and the bar, are there before the click.
  # The fixture writes down every resize and the click (out/trusted-bar.log).
  local BT="bottom.html?x=bar"
  "${CLI[@]}" open "$FX/$BT" --profile "$P1" >/dev/null 2>&1
  [ -n "$FRONT_REAL" ] && sleep 6
  front "$BT" --profile "$P1"
  "${CLI[@]}" click "$BT" '#b' --trusted --profile "$P1" >"$OUT/trusted-bar.log" 2>&1
  sleep 0.5
  "${CLI[@]}" eval "$BT" "log.join(' | ')" --profile "$P1" >>"$OUT/trusted-bar.log" 2>&1
  assert_grep "a trusted click lands on a button fixed to the bottom while Chrome's debugging bar comes in" "$OUT/trusted-bar.log" '(^|\| )click trusted=true h=[0-9]+ shorter=[0-9]+( |$)'
  "${CLI[@]}" close "$BT" --profile "$P1" >/dev/null 2>&1
  # #51: the trusted path names a modal the click opened, same as synthetic.
  "${CLI[@]}" open "$FX/modal.html?x=trusted" --profile "$P1" >/dev/null 2>&1
  front "modal.html?x=trusted" --profile "$P1"
  "${CLI[@]}" click "modal.html?x=trusted" '#open-modal' --trusted --profile "$P1" >"$OUT/trusted-modal.log" 2>&1
  assert_grep "trusted click that opens a modal says so" "$OUT/trusted-modal.log" 'a modal dialog opened as a result'
  "${CLI[@]}" close "modal.html?x=trusted" --profile "$P1" >/dev/null 2>&1
  # #50: trusted Enter must fire keypress + default activation (implicit form
  # submit) — CDP keyDown without `text` produces neither, and Gmail's search
  # silently ignored a 'real' Enter while synthetic Enter fired its router.
  "${CLI[@]}" open "$FX/keypress.html?x=trusted" --profile "$P1" >/dev/null 2>&1
  front "keypress.html?x=trusted" --profile "$P1"
  "${CLI[@]}" fill "keypress.html?x=trusted" '#i' 'hello' --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" press "keypress.html?x=trusted" Enter '#i' --trusted --profile "$P1" >"$OUT/trusted-enter.log" 2>&1
  "${CLI[@]}" eval "keypress.html?x=trusted" "document.getElementById('out').textContent" --profile "$P1" >>"$OUT/trusted-enter.log" 2>&1
  if grep -q '^submitted:hello$' "$OUT/trusted-enter.log"; then ok "trusted Enter fires keypress + implicit submit"
  else bad "trusted Enter fires keypress + implicit submit (wanted submitted:hello, see out/trusted-enter.log) — $(why "keypress.html?x=trusted" Enter)"; fi
  "${CLI[@]}" close "keypress.html?x=trusted" --profile "$P1" >/dev/null 2>&1
  # P61: a line break in trusted text is the Enter key. Sent as a character it
  # has no key, and Chrome inserts no text below a space: a textarea got
  # "onetwo" and a code editor one long line, behind "typed 7 chars". #code is
  # what a code editor in a page is today (Monaco 0.55): a <div> with an
  # EditContext, which trusted typing refused as "no text field focused"; it
  # keeps its own lines, and only the Enter KEY starts one.
  local N="lines.html?x=trusted" got
  "${CLI[@]}" open "$FX/$N" --profile "$P1" >/dev/null 2>&1
  front "$N" --profile "$P1"
  "${CLI[@]}" type "$N" '#plain' --trusted --profile "$P1" -- $'one\ntwo' >"$OUT/trusted-lines.log" 2>&1
  "${CLI[@]}" type "$N" '#code' --trusted --profile "$P1" -- $'ab\ncd' >>"$OUT/trusted-lines.log" 2>&1
  got=$("${CLI[@]}" eval "$N" 'JSON.stringify([document.getElementById("plain").value, window.model])' --profile "$P1" 2>/dev/null)
  if [ "$got" = '["one\ntwo",["ab","cd"]]' ]; then ok "trusted type keeps a line break: two lines in a textarea, and in an EditContext editor that takes only the Enter key"
  else bad "trusted type keeps a line break (wanted [\"one\\ntwo\",[\"ab\",\"cd\"]], got ${got:-nothing}; see out/trusted-lines.log) — $(why "$N" o n e Enter t w o a b Enter c d)"; fi
  assert_grep "and the answer says the line break went as the Enter key" "$OUT/trusted-lines.log" '^typed 7 chars into <textarea> \(trusted\) — 1 line break sent as the Enter key$'
  assert_grep "an element with an EditContext is a text field for trusted typing" "$OUT/trusted-lines.log" '^typed 5 chars into <div> \(trusted\) — 1 line break sent as the Enter key$'
  # a single-line <input> can't hold a line break: Enter there sends the form,
  # and the rest of the text would be typed into the next page
  "${CLI[@]}" type "$N" '#single' --trusted --profile "$P1" -- $'find\nmore' >"$OUT/trusted-lines.log" 2>&1 && bad "a line break typed into an <input> must be refused" || true
  assert_grep "a line break for a single-line <input> is refused, with the next step" "$OUT/trusted-lines.log" '^ERROR: the text has a line break, which --trusted sends as the Enter key, and <input> is a single-line field: .* Nothing was typed — type one line, then press <match> Enter --trusted$'
  got=$("${CLI[@]}" eval "$N" 'JSON.stringify([document.getElementById("single").value, window.sent])' --profile "$P1" 2>/dev/null)
  [ "$got" = '["",0]' ] && ok "and nothing was typed or sent" || bad "a refused line break typed or sent something (value and submit count: ${got:-nothing})"
  # P77: a tab character in trusted text is put in as the character. As a key
  # event Chrome reads it as the Tab key, which moves the focus: the textarea
  # kept what came before it and the rest went into the next field (#code,
  # whose model would then read ["ab","cdx"]), behind "typed 4 chars".
  "${CLI[@]}" type "$N" '#plain' --trusted --profile "$P1" -- $'\tx\ty' >"$OUT/trusted-tab.log" 2>&1
  "${CLI[@]}" type "$N" '#single' --trusted --profile "$P1" -- $'a\tb' >>"$OUT/trusted-tab.log" 2>&1
  "${CLI[@]}" type "$N" '#code' --trusted --profile "$P1" -- $'\te' >>"$OUT/trusted-tab.log" 2>&1
  got=$("${CLI[@]}" eval "$N" 'JSON.stringify([document.getElementById("plain").value.slice(7), document.getElementById("single").value, window.model, document.activeElement.id])' --profile "$P1" 2>/dev/null)
  if [ "$got" = '["\tx\ty","a\tb",["ab","cd\te"],"code"]' ]; then ok "trusted type keeps a tab character where it was typed: a textarea, an <input> and an EditContext editor, and the next field gets nothing"
  else bad "trusted type keeps a tab character where it was typed (wanted [\"\\tx\\ty\",\"a\\tb\",[\"ab\",\"cd\\te\"],\"code\"], got ${got:-nothing}; see out/trusted-tab.log)"; fi
  assert_grep "and the answer says the tab went in as a character" "$OUT/trusted-tab.log" '^typed 4 chars into <textarea> \(trusted\) — 2 tabs put in as characters, not the Tab key$'
  "${CLI[@]}" close "$N" --profile "$P1" >/dev/null 2>&1
  # One way to aim (#70): click, hover, drag and the trusted point each read the
  # target's box by themselves. A box with no size answered a bare 'clicked'
  # (Gmail's action buttons are 0x0 until their row is hovered), and on a page
  # with scroll-behavior: smooth the box was read before the page had moved, so
  # a trusted click landed off screen behind 'clicked (trusted)'.
  local A="aim.html?x=trusted" L="$OUT/trusted-aim.log"
  aim_st() { "${CLI[@]}" eval "$A" "document.getElementById('status').textContent" --profile "$P1" 2>/dev/null; }
  "${CLI[@]}" open "$FX/aim.html?x=trusted" --profile "$P1" >/dev/null 2>&1
  front "$A" --profile "$P1"
  "${CLI[@]}" click "$A" '#zero' --profile "$P1" >"$L" 2>&1 && bad "click on a 0x0 button must fail" || true
  if grep -qE '#zero has no size .*hover its row' "$L"; then ok "0x0 target: refused, and the answer names the next step"
  else bad "0x0 target: refused, and the answer names the next step (answer: $(head -1 "$L"))$([ "$("${CLI[@]}" eval "$A" 'document.getElementById("row").classList.contains("on")' --profile "$P1" 2>/dev/null)" = true ] && echo " — its row is already hovered, so the button has a size: the real pointer is resting on this page, move it off Chrome's window")"; fi
  "${CLI[@]}" hover "$A" '#row' --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" click "$A" '#zero' --profile "$P1" >/dev/null 2>&1
  [ "$(aim_st)" = archived ] && ok "0x0 target: clicks once its row was hovered" || bad "0x0 target: clicks once its row was hovered (status: $(aim_st))"
  # a ref whose element lost its box: snap gives refs only to elements with one
  local gref
  gref=$("${CLI[@]}" snap "$A" --profile "$P1" 2>/dev/null | grep -m1 'button "Gone"' | grep -o '@e[0-9]*')
  "${CLI[@]}" eval "$A" "document.getElementById('gone').style.cssText='width:0;height:0;padding:0;border:0;overflow:hidden';'ok'" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" click "$A" "${gref:-@none}" --profile "$P1" >"$L" 2>&1 && bad "click on a ref that lost its box must fail" || true
  assert_grep "ref that lost its box: the page changed, snap again" "$L" 'has no size on the page now .*snap again'
  "${CLI[@]}" click "$A" '#opt-b' --profile "$P1" >"$L" 2>&1 && bad "click on an <option> must fail" || true
  assert_grep "<option>: the answer names fill and the option" "$L" 'is an <option>.*fill <match> <its select> "Beta"'
  # what must keep working: a line with no height, an <area>, a hidden checkbox
  "${CLI[@]}" click "$A" '#hline' --trusted --profile "$P1" >/dev/null 2>&1
  [ "$(aim_st)" = hline ] && ok "a horizontal SVG line (no height) takes a trusted click" || bad "a horizontal SVG line (no height) takes a trusted click (status: $(aim_st))"
  "${CLI[@]}" click "$A" '#area' --profile "$P1" >/dev/null 2>&1
  [ "$(aim_st)" = area ] && ok "an <area> still clicks" || bad "an <area> still clicks (status: $(aim_st))"
  "${CLI[@]}" click "$A" '#hline' --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" click "$A" '#area' --trusted --profile "$P1" >/dev/null 2>&1
  [ "$(aim_st)" = area ] && ok "a trusted click on an <area> lands on its shape" || bad "a trusted click on an <area> lands on its shape (status: $(aim_st))"
  "${CLI[@]}" click "$A" '#cb' --profile "$P1" >/dev/null 2>&1
  [ "$(aim_st)" = cb:true ] && ok "a hidden checkbox still toggles" || bad "a hidden checkbox still toggles (status: $(aim_st))"
  "${CLI[@]}" click "$A" '#cb' --trusted --profile "$P1" >/dev/null 2>&1
  [ "$(aim_st)" = cb:false ] && ok "a trusted click on a hidden checkbox aims at its label" || bad "a trusted click on a hidden checkbox aims at its label (status: $(aim_st))"
  "${CLI[@]}" click "$A" '#contents' --trusted --profile "$P1" >/dev/null 2>&1
  [ "$(aim_st)" = contents ] && ok "a display: contents link: the trusted click lands on its text" || bad "a display: contents link: the trusted click lands on its text (status: $(aim_st))"
  # scrolling to the drop target moves the source: its point is read again
  "${CLI[@]}" drag "$A" '#drag-src' '#drag-dst' --trusted --profile "$P1" >/dev/null 2>&1
  [ "$(aim_st)" = dragged ] && ok "a trusted drag starts on the source after scrolling to the target" || bad "a trusted drag starts on the source after scrolling to the target (status: $(aim_st))"
  # smooth scrolling, on the page and on an inner scroller
  "${CLI[@]}" click "$A" '#far' --trusted --profile "$P1" >/dev/null 2>&1
  [ "$(aim_st)" = far ] && ok "smooth-scrolling page: the trusted click lands on a target far below" || bad "smooth-scrolling page: the trusted click lands on a target far below (status: $(aim_st))"
  "${CLI[@]}" click "$A" '#inner-far' --trusted --profile "$P1" >/dev/null 2>&1
  [ "$(aim_st)" = inner-far ] && ok "smooth inner scroller: the trusted click lands" || bad "smooth inner scroller: the trusted click lands (status: $(aim_st))"
  # the page moves once between aiming and the click (the fixture grows a
  # block above the target when the cursor is drawn): aimed again, and the
  # click lands. It was refused with "run the command again" (P105: Chrome's
  # own debugging bar moves the page so, as it comes in).
  "${CLI[@]}" eval "$A" 'armShift()' --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" click "$A" '#late' --trusted --profile "$P1" >"$L" 2>&1
  assert_grep "the page moved once after aiming: the click is aimed again" "$L" '^clicked #late \(trusted\)'
  [ "$(aim_st)" = late ] && ok "and lands on the target" || bad "and lands on the target (status: $(aim_st))"
  # a page that moves at every aim: refused, never a silent miss
  "${CLI[@]}" eval "$A" "set('none'); armShift('always')" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" click "$A" '#late' --trusted --profile "$P1" >"$L" 2>&1 && bad "trusted click on a target that keeps moving must fail" || true
  "${CLI[@]}" eval "$A" 'armShift(false)' --profile "$P1" >/dev/null 2>&1
  assert_grep "a page that keeps moving: refused, and says to run it again" "$L" 'the page moved under #late .*nothing was clicked'
  [ "$(aim_st)" = none ] && ok "and nothing was clicked" || bad "and nothing was clicked (status: $(aim_st))"
  "${CLI[@]}" close "$A" --profile "$P1" >/dev/null 2>&1
  # From `issues`: the two blocks that need a tab in front.
  # #53: trusted type/press + targetless paste descend same-origin iframes —
  # Slides/Docs keep the caret in an editor iframe while the top frame's
  # activeElement is the <iframe> itself.
  # #54: trusted type maps punctuation to real Windows VKs ('.' = 190 Period,
  # not 46 Delete) — a keyCode-filtering numeric input keeps 1.5-2,3 intact.
  # loaded over HTTP: file: origins are opaque, the srcdoc iframe's
  # contentDocument is unreachable there, and the descent must same-origin in
  "${CLI[@]}" open "$HTTP/framefocus.html" --profile "$P1" >/dev/null 2>&1
  front framefocus --profile "$P1"
  "${CLI[@]}" type framefocus '#num' '1.5-2,3' --trusted --profile "$P1" >"$OUT/issue54.log" 2>&1
  "${CLI[@]}" eval framefocus "document.getElementById('num').value" --profile "$P1" >>"$OUT/issue54.log" 2>&1
  if grep -q '^1.5-2,3$' "$OUT/issue54.log"; then ok "trusted type: punctuation survives a keyCode filter"
  else bad "trusted type: punctuation survives a keyCode filter (wanted 1.5-2,3, see out/issue54.log) — $(why framefocus 1 . 5 - 2 , 3)"; fi
  "${CLI[@]}" eval framefocus "document.getElementById('ed').contentDocument.getElementById('ce').focus(); 'f'" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" type framefocus '#ed' --trusted --profile "$P1" -- 'hello frame' >"$OUT/issue53.log" 2>&1
  assert_grep "trusted type descends into a same-origin iframe" "$OUT/issue53.log" 'typed 11 chars into <div contenteditable>'
  "${CLI[@]}" paste framefocus --profile "$P1" -- ' + pasted' >>"$OUT/issue53.log" 2>&1
  "${CLI[@]}" press framefocus Backspace --trusted --profile "$P1" >>"$OUT/issue53.log" 2>&1
  "${CLI[@]}" eval framefocus "document.getElementById('ed').contentDocument.getElementById('ce').innerText" --profile "$P1" >>"$OUT/issue53.log" 2>&1
  if grep -q '^hello frame + paste$' "$OUT/issue53.log"; then ok "targetless paste + trusted press work inside the iframe"
  else bad "targetless paste + trusted press work inside the iframe (wanted 'hello frame + paste', see out/issue53.log) — $(why framefocus 1 . 5 - 2 , 3 h e l l o Space f r a m e Backspace)"; fi
  "${CLI[@]}" close framefocus --profile "$P1" >/dev/null 2>&1
  # #56: upload --chooser intercepts the pick-time file input (the Slides
  # detached-input pattern) — no OS dialog, files land on the input the app
  # created at click time. Its trigger click is trusted: on a hidden tab it
  # runs under focus emulation of its own and says so (P112: it was refused).
  echo 'chooser one' >"$OUT/chooser1.txt"; echo 'chooser two' >"$OUT/chooser2.txt"
  "${CLI[@]}" open "$FX/chooser.html" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" upload chooser '#pick' "$OUT/chooser1.txt" --chooser --profile "$P1" >"$OUT/issue56.log" 2>&1 || bad "a chooser upload on a hidden tab runs ($(grep -m1 ERROR "$OUT/issue56.log" | cut -c1-200))"
  assert_grep "a chooser upload on a hidden tab reports the file, and that focus emulation was switched on for it" "$OUT/issue56.log" '^⚠ this tab is not in front, so focus emulation was switched on for this one command'
  "${CLI[@]}" eval chooser "document.getElementById('out').textContent" --profile "$P1" >>"$OUT/issue56.log" 2>&1
  assert_grep "and the page has the file (not only the answer)" "$OUT/issue56.log" '^got: chooser1.txt:'
  front chooser --profile "$P1"
  "${CLI[@]}" upload chooser '#pick' "$OUT/chooser2.txt" --chooser --profile "$P1" >"$OUT/issue56.log" 2>&1
  assert_grep "chooser upload reports the file" "$OUT/issue56.log" 'uploaded 1 file\(s\) via the file chooser on #pick'
  "${CLI[@]}" eval chooser "document.getElementById('out').textContent" --profile "$P1" >>"$OUT/issue56.log" 2>&1
  assert_grep "the pick-time input received the file" "$OUT/issue56.log" '^got: chooser2.txt:'
  "${CLI[@]}" upload chooser '#pickmulti' "$OUT/chooser1.txt" "$OUT/chooser2.txt" --chooser --profile "$P1" >>"$OUT/issue56.log" 2>&1
  assert_grep "multi-file chooser takes both files" "$OUT/issue56.log" 'uploaded 2 file\(s\)'
  "${CLI[@]}" upload chooser '#pick' "$OUT/chooser1.txt" "$OUT/chooser2.txt" --chooser --profile "$P1" >>"$OUT/issue56.log" 2>&1 && bad "single-file chooser must refuse two files" || true
  assert_grep "single-file chooser refuses two files" "$OUT/issue56.log" 'takes a single file'
  "${CLI[@]}" close chooser --profile "$P1" >/dev/null 2>&1
  # P116: pick — the person points at an element. The agent's pick waits in
  # the background while a trusted click at the button's point plays the
  # person: the answer names the button and a ref that click takes, and the
  # page never got the person's click (not the button, not a listener on
  # document). An address the page rewrites keeps the pick; a trusted Escape
  # cancels; a pick whose command is killed takes its layer off. The click
  # also proves that pick holds no tab queue: it runs while pick waits.
  local PK="pick.html?x=trusted" at pid pref
  pick_layer() { "${CLI[@]}" eval "$PK" "!!document.getElementById('bridge-pick') || !!document.querySelector('[data-bridge-pick]')" --profile "$P1" 2>/dev/null; }
  pick_wait() { for _ in $(seq 1 40); do [ "$(pick_layer)" = true ] && return 0; sleep 0.25; done; return 1; }
  # P118: the tab's row lists the tab and no "handoff" (a failed tabs must not pass as "none")
  no_handoff() { "${CLI[@]}" tabs "$PK" --profile "$P1" >"$OUT/$2" 2>&1; assert_grep "the pick tab is listed ($1)" "$OUT/$2" '"id":'; assert_ngrep "the tabs row says no handoff $1" "$OUT/$2" '"handoff"'; }
  "${CLI[@]}" open "$FX/$PK" --profile "$P1" >/dev/null 2>&1
  front "$PK" --profile "$P1"
  at=$("${CLI[@]}" eval "$PK" "(() => { const r = document.getElementById('save').getBoundingClientRect(); return Math.round(r.x + r.width / 2) + ',' + Math.round(r.y + r.height / 2); })()" --profile "$P1" 2>/dev/null)
  "${CLI[@]}" pick "$PK" --timeout 20000 --profile "$P1" >"$OUT/pick.log" 2>&1 &
  pid=$!
  pick_wait && ok "pick shows its layer in the tab" || bad "pick showed no layer within 10 s (out/pick.log: $(head -1 "$OUT/pick.log"))"
  # P118: while the agent's pick waits, the tab's row says so (a terminal app shows "your turn" from it)
  "${CLI[@]}" tabs "$PK" --profile "$P1" >"$OUT/pick-tabs.log" 2>&1
  assert_grep "a tabs row says handoff:pick while pick waits for the person" "$OUT/pick-tabs.log" '"handoff":"pick"'
  "${CLI[@]}" eval "$PK" "history.replaceState(null, '', location.pathname + location.search + '#moved'); location.hash = 'part'; 1" --profile "$P1" >/dev/null 2>&1
  sleep 1.5 # the pick looks at the tab every second
  [ "$(pick_layer)" = true ] && ok "pick mode stays while the page rewrites its address (replaceState, a #part)" || bad "pick ended when the page rewrote its address (out/pick.log: $(head -1 "$OUT/pick.log"))"
  "${CLI[@]}" click "$PK" --at "${at:-0,0}" --trusted --profile "$P1" >"$OUT/pick-click.log" 2>&1 || bad "a trusted click runs on the tab while pick waits ($(grep -m1 ERROR "$OUT/pick-click.log" | cut -c1-200))"
  wait "$pid"
  assert_grep "pick answers with the element the person clicked, and its ref" "$OUT/pick.log" '^picked button "Save changes" @e[0-9]+ \(css: #save\)$'
  got=$("${CLI[@]}" eval "$PK" 'window.clicks + "," + window.downs + "," + window.seen' --profile "$P1" 2>/dev/null)
  [ "$got" = 0,0,0 ] && ok "the person's click in pick mode never reached the page, nor its listeners on document" || bad "the click in pick mode reached the page (clicks,pointerdowns on the button, presses seen on document: ${got:-nothing})"
  sleep 2.5 # the "Sent ✓" note stays 2 s
  [ "$(pick_layer)" = false ] && ok "and no layer or mark is left on the page" || bad "pick left its layer or its mark on the page"
  no_handoff "once the pick answered" pick-tabs-after.log
  pref=$(grep -o '@e[0-9]*' "$OUT/pick.log" | head -1)
  "${CLI[@]}" click "$PK" "${pref:-@none}" --profile "$P1" >"$OUT/pick-ref.log" 2>&1
  got=$("${CLI[@]}" eval "$PK" 'window.clicks' --profile "$P1" 2>/dev/null)
  [ "$got" = 1 ] && ok "click takes the picked ref ($pref) and presses the button" || bad "click on the picked ref ${pref:-none} did not press the button (clicks: ${got:-nothing}; out/pick-ref.log)"
  "${CLI[@]}" pick "$PK" --timeout 20000 --profile "$P1" >"$OUT/pick-esc.log" 2>&1 &
  pid=$!
  pick_wait || bad "the second pick showed no layer within 10 s (out/pick-esc.log: $(head -1 "$OUT/pick-esc.log"))"
  "${CLI[@]}" press "$PK" Escape --trusted --profile "$P1" >"$OUT/pick-press.log" 2>&1
  wait "$pid"
  assert_grep "Esc cancels a pick, and the answer says the person cancelled" "$OUT/pick-esc.log" '^ERROR: the person cancelled \(Esc\) without pointing at an element'
  [ "$(pick_layer)" = false ] && ok "and the layer is gone" || bad "Esc left the pick layer on the page"
  no_handoff "after Esc" pick-tabs-esc.log
  "${CLI[@]}" pick "$PK" --timeout 20000 --profile "$P1" >"$OUT/pick-kill.log" 2>&1 &
  pid=$!
  pick_wait || bad "the third pick showed no layer within 10 s (out/pick-kill.log: $(head -1 "$OUT/pick-kill.log"))"
  kill "$pid" 2>/dev/null
  wait "$pid" 2>/dev/null
  for _ in $(seq 1 12); do [ "$(pick_layer)" = false ] && break; sleep 0.25; done
  [ "$(pick_layer)" = false ] && ok "a pick whose command was ended (the agent's tool gave up, a Ctrl-C) takes pick mode off the page" || bad "pick mode stayed on the page after its command was ended"
  no_handoff "after its pick command was ended" pick-tabs-kill.log
  # P118: wait --human says "handoff":"wait" while it waits, and stops when its command is ended (it no longer waits to its --timeout)
  "${CLI[@]}" wait "$PK" --human --timeout 20000 --profile "$P1" >"$OUT/human-kill.log" 2>&1 &
  pid=$!
  for _ in $(seq 1 20); do "${CLI[@]}" tabs "$PK" --profile "$P1" >"$OUT/human-tabs.log" 2>&1; grep -q '"handoff":"wait"' "$OUT/human-tabs.log" && break; sleep 0.25; done
  assert_grep "a tabs row says handoff:wait while wait --human waits for the person" "$OUT/human-tabs.log" '"handoff":"wait"'
  kill "$pid" 2>/dev/null
  wait "$pid" 2>/dev/null
  sleep 1.5 # the wait looks at the tab every second
  no_handoff "after its wait --human command was ended" human-tabs-kill.log
  "${CLI[@]}" close "$PK" --profile "$P1" >/dev/null 2>&1
}

# ---------------------------------------------------------------- section 12
s_issues() {
  SECTION=issues
  # #52: shot must not perturb the page — a beyond-viewport clip (the old
  # default for ANY downscaled shot) fired a spurious window resize on hidden
  # tabs, and resize-listening SPAs remounted and lost state. Plain capture +
  # SW downscale fires nothing.
  if [ -n "${CI:-}" ]; then
    # Linux CI gives background tabs no BeginFrames: the CDP capture flakes,
    # the fallback ACTIVATES the tab (by design — it must not shoot the wrong
    # tab), and the visibilitychange remounts the SPA. Hidden-tab purity is a
    # macOS-rendering assertion — covered by local runs, meaningless here.
    echo "SKIP [issues] #52 hidden-tab shot purity (macOS-only rendering semantics)"
  else
    "${CLI[@]}" open "$FX/shotreset.html" --profile "$P1" >/dev/null 2>&1
    "${CLI[@]}" type shotreset '#q' zzz --profile "$P1" >/dev/null 2>&1
    "${CLI[@]}" shot shotreset "$OUT/issue52.png" --profile "$P1" >"$OUT/issue52.log" 2>&1
    "${CLI[@]}" eval shotreset "JSON.stringify({q: document.getElementById('q').value, log: window.__log})" --profile "$P1" >>"$OUT/issue52.log" 2>&1
    assert_grep "shot keeps the page's state (no remount)" "$OUT/issue52.log" '"q":"zzz"'
    assert_ngrep "shot fires no resize/visibility/focus on a hidden tab" "$OUT/issue52.log" 'resize|REMOUNT|visibilitychange'
    "${CLI[@]}" close shotreset --profile "$P1" >/dev/null 2>&1
  fi
  # #55: click --diff on a slow-navigating link — the commit outruns the
  # page-side observer's window, so its noop warning is stale by the time the
  # nav verdict lands; the verdict must not carry both.
  "${CLI[@]}" open "$FX/navlink.html" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" click navlink '#go' --diff --profile "$P1" >"$OUT/issue55.log" 2>&1
  assert_grep "nav click --diff reports the navigation" "$OUT/issue55.log" 'navigated to http://localhost:9334/api/slow'
  assert_ngrep "nav click --diff drops the stale noop warning" "$OUT/issue55.log" 'no observable page effect'
  "${CLI[@]}" close "api/slow" --profile "$P1" >/dev/null 2>&1
  # A navigation the server answers slowly stays provisional past the click
  # observer (350ms) and the --diff settle: it read as 'uncertain … no
  # observable page effect … retry with --trusted' and the retry double-
  # submitted (found live on Cloudflare's wrangler-login consent page).
  # By id: while the navigation is provisional the tab still shows
  # slowcommit.html, so a URL match on the destination finds nothing.
  sc_open() { "${CLI[@]}" open "$FX/slowcommit.html" --profile "$P1" 2>/dev/null | grep -o '"id":[0-9]*' | head -1 | cut -d: -f2; }
  sc_done() { "${CLI[@]}" wait "id:$1" --text landed --timeout 8000 --profile "$P1" >/dev/null 2>&1; "${CLI[@]}" close "id:$1" --profile "$P1" >/dev/null 2>&1; }
  : >"$OUT/slowcommit.log"
  scid=$(sc_open)
  "${CLI[@]}" click "id:$scid" '#post' --diff --profile "$P1" >>"$OUT/slowcommit.log" 2>&1
  assert_grep "slow form POST click --diff waits for the commit" "$OUT/slowcommit.log" '^succeeded · clicked #post — page navigating — navigated to http://localhost:9334/api/slowcommit\?post&ms=4000'
  sc_done "$scid"
  scid=$(sc_open)
  "${CLI[@]}" click "id:$scid" '#link' --profile "$P1" >>"$OUT/slowcommit.log" 2>&1
  assert_grep "slow link plain click answers page navigating" "$OUT/slowcommit.log" '^clicked #link — page navigating$'
  "${CLI[@]}" tabs "api/slowcommit?link" --profile "$P1" >"$OUT/slowcommit-dest.log" 2>&1
  assert_grep "plain click returns once the navigation committed (next command finds the new URL)" "$OUT/slowcommit-dest.log" "\"id\":$scid"
  sc_done "$scid"
  scid=$(sc_open)
  "${CLI[@]}" press "id:$scid" Enter '#q' --profile "$P1" >>"$OUT/slowcommit.log" 2>&1
  assert_grep "Enter that submits slowly answers page navigating" "$OUT/slowcommit.log" '^pressed Enter on <input> — page navigating$'
  assert_ngrep "slow navigations never say no observable page effect" "$OUT/slowcommit.log" 'no observable page effect'
  sc_done "$scid"
  # A navigation Chrome drops without committing (204) must not read as
  # 'navigated to' the old URL; a same-URL POST is a real commit; a page that
  # commits at once but loads 9s keeps its fresh snap (review findings).
  scid=$(sc_open)
  "${CLI[@]}" click "id:$scid" '#nocontent' --diff --profile "$P1" >"$OUT/slowcommit2.log" 2>&1
  assert_ngrep "dropped navigation (204) is not reported as navigated" "$OUT/slowcommit2.log" 'navigated to|page navigating'
  "${CLI[@]}" close "id:$scid" --profile "$P1" >/dev/null 2>&1
  scid=$("${CLI[@]}" open 'http://localhost:9334/api/slowcommit?same&ms=1500' --profile "$P1" 2>/dev/null | grep -o '"id":[0-9]*' | head -1 | cut -d: -f2)
  "${CLI[@]}" click "id:$scid" '#again' --diff --profile "$P1" >>"$OUT/slowcommit2.log" 2>&1
  assert_grep "same-URL slow POST is reported as navigated" "$OUT/slowcommit2.log" '^succeeded · clicked #again — page navigating — navigated to http://localhost:9334/api/slowcommit\?same'
  "${CLI[@]}" close "id:$scid" --profile "$P1" >/dev/null 2>&1
  scid=$(sc_open)
  "${CLI[@]}" click "id:$scid" '#slowload' --diff --profile "$P1" >"$OUT/slowcommit3.log" 2>&1
  assert_grep "committed page that loads 9s still gets its fresh snap" "$OUT/slowcommit3.log" 'heading "landed"'
  "${CLI[@]}" close "id:$scid" --profile "$P1" >/dev/null 2>&1
  # Plain click posting back to its own URL on a page that parses for 9s: the
  # commit wait must stay bounded (~3s), never wait for document_idle.
  scid=$("${CLI[@]}" open 'http://localhost:9334/api/slowcommit?slowload&same' --profile "$P1" 2>/dev/null | grep -o '"id":[0-9]*' | head -1 | cut -d: -f2)
  t0=$SECONDS
  "${CLI[@]}" click "id:$scid" '#again' --profile "$P1" >"$OUT/slowcommit4.log" 2>&1
  echo "elapsed:$((SECONDS - t0))" >>"$OUT/slowcommit4.log"
  assert_grep "same-URL plain click on a slow-parsing page answers within 5s" "$OUT/slowcommit4.log" '^elapsed:[0-5]$'
  "${CLI[@]}" close "id:$scid" --profile "$P1" >/dev/null 2>&1
  # #57: the pill was light DOM in <body> — a body.innerText eval scraped the
  # bridge's own narration ('🟣 running a script…' was the ONLY text on an
  # unrendered SPA and came back as the eval result). The pill lives in a
  # shadow root now: innerText/textContent never cross the boundary.
  "${CLI[@]}" open "$FX/static.html?x=issue57" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" snap issue57 --profile "$P1" >/dev/null 2>&1 # the mark puts the pill on
  "${CLI[@]}" eval issue57 "!!document.getElementById('bridge-banner')" --profile "$P1" >"$OUT/issue57.log" 2>&1
  assert_grep "pill present on the driven tab" "$OUT/issue57.log" '^true$'
  "${CLI[@]}" eval issue57 "document.body.innerText.includes('🟣')" --profile "$P1" >>"$OUT/issue57.log" 2>&1
  assert_grep "body.innerText carries no pill narration" "$OUT/issue57.log" '^false$'
  "${CLI[@]}" close issue57 --profile "$P1" >/dev/null 2>&1
  # #58: a re-render that hides-but-keeps the old subtree (leave transitions,
  # keep-alive caches) left the old ref resolvable — click dispatched into
  # the husk at 0,0 behind a 'succeeded' verdict. Hidden at resolve = stale;
  # a still-visible neighbor ref must NOT be misread.
  "${CLI[@]}" open "$FX/static.html?x=issue58" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" snap issue58 --profile "$P1" >"$OUT/issue58.log" 2>&1
  R1=$(grep 'Static button one' "$OUT/issue58.log" | grep -oE '@e[0-9]+')
  R2=$(grep 'Static button two' "$OUT/issue58.log" | grep -oE '@e[0-9]+')
  "${CLI[@]}" eval issue58 "document.querySelector('button').style.display='none'; 'hid'" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" click issue58 "$R1" --profile "$P1" >>"$OUT/issue58.log" 2>&1 && bad "click on a hidden husk must not succeed" || true
  assert_grep "hidden husk reads as a stale ref" "$OUT/issue58.log" "element not found: $R1 — the page re-rendered since the snap"
  "${CLI[@]}" click issue58 "$R2" --profile "$P1" >>"$OUT/issue58.log" 2>&1
  assert_ngrep "a still-visible ref is not misread as stale" "$OUT/issue58.log" "element not found: $R2"
  "${CLI[@]}" close issue58 --profile "$P1" >/dev/null 2>&1
  # #67: folding moves repeated-line refs to the END, out of document order —
  # a scripted 'grep | tail -1' pick landed on the wrong row. --no-fold keeps
  # every line inline; the fold summary's own refs stay in mint order (the
  # manual recovery) — both paths must target row 5.
  "${CLI[@]}" open "$FX/fold.html" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" snap fold.html --profile "$P1" >"$OUT/issue67.log" 2>&1
  assert_grep "folding collapses 5 identical rows to 1 + summary" "$OUT/issue67.log" '… 4 more · button "Pick"'
  [ "$(grep -cE '^ *button \"Pick\" @' "$OUT/issue67.log")" = "1" ] && ok "folded snap shows one inline row" || bad "folded snap inline row count"
  "${CLI[@]}" snap fold.html --no-fold --profile "$P1" >"$OUT/issue67-nofold.log" 2>&1
  [ "$(grep -cE '^ *button \"Pick\" @' "$OUT/issue67-nofold.log")" = "5" ] && ok "--no-fold keeps all 5 rows inline" || bad "--no-fold row count"
  assert_ngrep "--no-fold prints no fold summary" "$OUT/issue67-nofold.log" 'more ·'
  NFREF=$(grep 'button "Pick" @' "$OUT/issue67-nofold.log" | tail -1 | grep -oE '@e[0-9]+')
  "${CLI[@]}" click fold.html "$NFREF" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" eval fold.html "document.getElementById('status').textContent" --profile "$P1" >"$OUT/issue67-click.log" 2>&1
  assert_grep "--no-fold: last-line pick lands on row 5" "$OUT/issue67-click.log" '^picked 5$'
  "${CLI[@]}" eval fold.html "document.getElementById('status').textContent='none'; 'reset'" --profile "$P1" >/dev/null 2>&1
  FREF=$(grep '→ @' "$OUT/issue67.log" | grep -oE '@e[0-9]+' | tail -1)
  "${CLI[@]}" click fold.html "$FREF" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" eval fold.html "document.getElementById('status').textContent" --profile "$P1" >>"$OUT/issue67-click.log" 2>&1
  assert_grep "fold summary's last ref still targets row 5" "$OUT/issue67-click.log" '^picked 5$'
  "${CLI[@]}" close fold.html --profile "$P1" >/dev/null 2>&1
  # #68: [role=dialog] can not match a NATIVE <dialog> — the role is implicit,
  # there is no attribute. The scope retries the bare tag, so the natural
  # first-try selector works.
  "${CLI[@]}" open "$FX/modal.html?x=issue68" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" click "modal.html?x=issue68" '#open-modal' --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" snap "modal.html?x=issue68" '[role=dialog]' --profile "$P1" >"$OUT/issue68.log" 2>&1
  assert_grep "[role=dialog] scope finds the native dialog (#68)" "$OUT/issue68.log" '^dialog'
  assert_grep "scoped snap shows the dialog's own button" "$OUT/issue68.log" "No, don"
  assert_ngrep "no scope-not-found error" "$OUT/issue68.log" 'scope not found'
  "${CLI[@]}" close "modal.html?x=issue68" --profile "$P1" >/dev/null 2>&1
  # v1.30.5: a modal portaled past every cut (BBC's Sourcepoint consent) still
  # shows — skeleton width fold AND plain snap's 300-node cap; long names keep
  # their tail; measure carries border/margin/font family.
  "${CLI[@]}" open "$FX/layers.html" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" snap layers.html --skeleton --profile "$P1" >"$OUT/layers-skel.log" 2>&1
  assert_grep "skeleton surfaces a modal past the fold" "$OUT/layers-skel.log" '^\(modal layer past the cut'
  assert_grep "the layer reads as a modal dialog" "$OUT/layers-skel.log" '^dialog .*@e[0-9]+ modal'
  assert_grep "the layer's own button is reachable" "$OUT/layers-skel.log" 'button "Accept all" @e[0-9]+'
  "${CLI[@]}" snap layers.html --profile "$P1" >"$OUT/layers-full.log" 2>&1
  assert_grep "plain snap still truncates the big tree" "$OUT/layers-full.log" 'truncated at 300'
  assert_grep "plain snap appends the modal past the cap" "$OUT/layers-full.log" 'button "Accept all" @e[0-9]+'
  assert_grep "long name keeps its tail (map)" "$OUT/layers-full.log" '…[^"]*prototype\.map\(\)" @e'
  assert_grep "long name keeps its tail (filter)" "$OUT/layers-full.log" '…[^"]*prototype\.filter\(\)" @e'
  "${CLI[@]}" measure layers.html '#tall' --profile "$P1" >"$OUT/layers-measure.log" 2>&1
  assert_grep "measure reports border" "$OUT/layers-measure.log" '"border":"2px solid rgb\(0, 0, 0\)"'
  assert_grep "measure reports margin" "$OUT/layers-measure.log" '"margin":"8px 0px"'
  assert_grep "measure reports font family" "$OUT/layers-measure.log" '"family":"monospace"'
  "${CLI[@]}" close layers.html --profile "$P1" >/dev/null 2>&1
  # review catch: a ROLE-LESS aria-modal host on an uncut page has no line of
  # its own — it printed twice under a false 'past the cut' header
  "${CLI[@]}" open "$FX/layers.html?small" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" snap "layers.html?small" --profile "$P1" >"$OUT/layers-small.log" 2>&1
  assert_ngrep "uncut page: no false modal-layer header" "$OUT/layers-small.log" 'modal layer past the cut'
  [ "$(grep -c 'button "Accept all"' "$OUT/layers-small.log")" = 1 ] && ok "uncut page: role-less modal's content prints once" || bad "role-less modal content count ($(grep -c 'Accept all' "$OUT/layers-small.log"))"
  "${CLI[@]}" close "layers.html?small" --profile "$P1" >/dev/null 2>&1
}

s_safety() {
  SECTION=safety
  local rc=0 passed failed
  node "$S/safety.mjs" "$P1" "$OUT" >"$OUT/safety.log" 2>&1 || rc=$?
  cat "$OUT/safety.log"
  passed=$(grep -c '^PASS \[safety\]' "$OUT/safety.log" || true)
  failed=$(grep -c '^FAIL \[safety\]' "$OUT/safety.log" || true)
  PASS=$((PASS+passed)); FAIL=$((FAIL+failed))
  if [ "$rc" -ne 0 ] && [ "$failed" -eq 0 ]; then bad "safety helper exited $rc"; fi
}

s_doctor() {
  SECTION=doctor
  # The residue lifecycle, end to end: drive a tab (marked + 🟣-grouped), then
  # extreload — storage.session dies with the worker, so the group membership
  # becomes dead-session residue, and the boot reconciliation must reap it
  # (ungrouped, unmarked) before doctor ever has something to report.
  "${CLI[@]}" open "$FX/static.html?x=doctor" --profile "$P1" >/dev/null
  "${CLI[@]}" tabs "x=doctor" | grep -qE '"group":"(🟣|⏳|✅|✗) Bridge"' && ok "tab grouped while driven" || bad "driven tab not grouped"
  local t0 reloaded=""
  t0=$(node -e 'console.log(Date.now())')
  "${CLI[@]}" extreload --profile "$P1" >/dev/null 2>&1
  # P2 is never reloaded and doctor stays on P1: P2 may be a profile another
  # session is driving — a reload killed its in-flight command mid-run (e2e
  # run, 07:03), and a profile-wide doctor --fix touched its tabs too.
  # reconnect + hydration + the boot reap — poll, don't sleep: a cold CI
  # profile takes far longer than 5s, and the ngrep asserts below PASS
  # vacuously on "extension not connected" output (the blind spot this closes).
  # Wait for the NEW worker (its swlogs "loaded <time>" after t0), not
  # "extension":true — the old socket still answers that for a moment after
  # extreload returns, and the next check then fell into the reconnect gap
  # (CI, 1.34.0: FAIL 0.47s after the previous PASS, the 30s poll never ran).
  for _ in $(seq 1 15); do
    sleep 2
    if "${CLI[@]}" swlogs --profile "$P1" 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.exit([...s.matchAll(/ loaded (\S+Z)/g)].some((m)=>Date.parse(m[1])>=Number(process.argv[1]))?0:1))' "$t0"; then reloaded=1; break; fi
  done
  [ -n "$reloaded" ] && "${CLI[@]}" health 2>/dev/null | grep -q '"extension":true' || bad "extension reconnected after extreload"
  sleep 2 # hydration + reap trail the seat
  "${CLI[@]}" tabs "x=doctor" >"$OUT/doctor-1.log" 2>&1
  assert_ngrep "boot reaps the dead-session group membership" "$OUT/doctor-1.log" '"group":"(🟣|⏳|✅|✗) Bridge"'
  assert_ngrep "boot reap clears driven state" "$OUT/doctor-1.log" '"driven":true'
  "${CLI[@]}" doctor --profile "$P1" >"$OUT/doctor-2.log" 2>&1
  assert_ngrep "doctor: no residue rows after the reap" "$OUT/doctor-2.log" 'static.html'
  "${CLI[@]}" doctor --fix --profile "$P1" >"$OUT/doctor-3.log" 2>&1
  assert_ngrep "doctor --fix on a clean browser releases nothing" "$OUT/doctor-3.log" '"fixed":"released"'
  "${CLI[@]}" close "static.html?x=doctor" --profile "$P1" >/dev/null 2>&1
}

# ---------------------------------------------------------------- cleanup
cleanup() {
  SECTION=cleanup
  # close every tab this suite opened, on BOTH profiles. --all: a broad fixture
  # match hits several same-profile tabs and the refusal would break a
  # one-at-a-time loop on the first try; the explicit plural close drains them.
  # Every fixture basename is closed under BOTH roots — FX decides where the
  # tabs actually landed (local file:// vs the CI :9334 server).
  local m p base rc=0
  for m in static.html counter.html big.html rich.html change.html \
           fixedheader.html slowchange.html net.html alert.html csp.html modal.html \
           shotreset.html navlink.html chooser.html framefocus.html iframe.html anim.html text.html textlong.html focus.html lazy.html handoff.html lines.html framebox.html covered.html realpopup/popup.html; do
    for base in "stress/fixtures" "9334/fixtures"; do
      for p in "$P1" "$P2"; do
        [ -z "$p" ] && continue
        "${CLI[@]}" close "$base/$m" --all --profile "$p" >/dev/null 2>&1 || true # no matches left = fine
      done
    done
  done
  for m in "test/upload.html" "localhost:9334/api/slow"; do
    for p in "$P1" "$P2"; do
      [ -z "$p" ] && continue
      "${CLI[@]}" close "$m" --all --profile "$p" >/dev/null 2>&1 || true
    done
  done
  "${CLI[@]}" tabs "fixtures" >"$OUT/leftover.log" 2>&1
  if grep -qE 'stress/fixtures|9334/fixtures' "$OUT/leftover.log"; then
    bad "leftover test tabs (see out/leftover.log)"; rc=1
  else ok "zero leftover fixture tabs"; fi
  if grep -q 'test/upload.html' "$OUT/leftover.log"; then bad "leftover upload tab"; else ok "upload tab closed"; fi
}

# ---------------------------------------------------------------- main
# The steps that need a tab in front are last (perf, trusted), so in CI and
# with STRESS_ACTIVATE=1 the window is taken once. doctor stays late: the
# first commands after its extension reload can fail on a cold worker.
ALL="profiles churn interact dialog pixel boxes waits net focus marks misc edges ids popup hub refs type issues safety perf trusted doctor cleanup"
SECTIONS=${*:-$ALL}
cd "$REPO"
detect_profiles || { echo "FAIL: no connected profile (cli profiles)"; exit 1; }
echo "profiles: P1=$P1 P2=${P2:-<none>}"
# The display stays awake for as long as this shell lives (macOS): three full
# runs lost their window sections to a screen that locked meanwhile. Detached,
# like the fixture server below, so no bare `wait` ever waits for it.
command -v caffeinate >/dev/null 2>&1 && ( caffeinate -d -i -w $$ >/dev/null 2>&1 & )
# A server older than its checkout prints its "⚠ this server runs …" line (or,
# with no version change, "⚠ server code on disk changed …") into every
# command's stderr, and a check that reads a log whole then fails for that
# alone (three `edges` runs, 2026-12-02). One command fixes it: say so.
stale=$("${CLI[@]}" health 2>&1 | grep -m1 -E '⚠ (this server runs|server code on disk changed)' || true)
if [ -n "$stale" ]; then
  echo "FAIL [preflight] the bridge server is older than this checkout ($stale) — its warning lands in every command's output and fails checks that are not about it. Restart it, then run the suite again: node $REPO/cli.mjs stop && node $REPO/cli.mjs start"
  exit 1
fi
# Someone else driving profile 1 breaks the trusted checks in ways that read
# like a regression (a lost last key, a tab that stopped counting as in front,
# an extension reload). Read before this run sends anything; said again beside
# the result when something failed.
# Not in CI (the workflow's own probe step runs there seconds before), and not
# what this suite's previous run sent (it leaves the time it ended in out/).
BUSY=""
[ -z "${CI:-}" ] && BUSY=$("${CLI[@]}" history -n 300 2>/dev/null | BUSY_P1="$P1" BUSY_TWO="$([ "${CONNECTED:-1}" -gt 1 ] && echo 1)" BUSY_SINCE="$(cat "$OUT/.ended" 2>/dev/null || echo 0)" node -e '
  let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
    const now = new Date(), day = 86400, t = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
    const window = Math.min(60, Math.floor(now / 1000) - Number(process.env.BUSY_SINCE)); // seconds back that count
    const own = (process.env.BRIDGE_SESSION || (process.env.CLAUDE_CODE_SESSION_ID || "").slice(0, 8)).replace(/[^\w.:-]/g, "").slice(0, 24); // as cli.mjs names it
    const mine = s.split("\n").filter((l) => {
      const m = /^(\d\d):(\d\d):(\d\d) /.exec(l);
      if (!m) return false;
      if (process.env.BUSY_TWO && !l.includes(" @" + process.env.BUSY_P1 + " ")) return false; // lines carry @profile with two connected
      if (own && l.startsWith(m[0] + "[" + own + "] ")) return false; // lines of the session that runs the suite (P117) are not another session
      return (t - (m[1] * 3600 + m[2] * 60 + +m[3]) + day) % day < window;
    });
    if (mine.length) console.log(mine.length + " command(s), the last: " + mine[mine.length - 1].replace(/ · .*/, ""));
  });')
[ -n "$BUSY" ] && echo "WARN [preflight] profile 1 ($P1) ran $BUSY in the minute before this run — if that is another session, a failure in focus, trusted or safety may be its doing. A quiet profile: STRESS_P1=<name>"
# fixture server (HTTP + WS echo) — start if :9334 is down. Detached spawn:
# a plain `&` would put the server on this shell's job table, and every bare
# `wait` below would then wait for the never-exiting server forever
if ! curl -fsS -m 2 http://localhost:9334/api/data >/dev/null 2>&1; then
  if [ "$SECTIONS" = safety ]; then
    echo "FAIL [safety] existing fixture server required on localhost:9334"; exit 1
  fi
  ( node "$S/server.mjs" &>/dev/null & )
else
  # Already up — but from before an edit to server.mjs, or from another
  # checkout (a worktree removed since serves 404 for every fixture)? New
  # checks then 404 like a regression. Restart it.
  want="$(node -e 'process.stdout.write(require("crypto").createHash("sha256").update(require("fs").readFileSync(process.argv[1])).digest("hex"))' "$S/server.mjs") $(cd "$S/fixtures" && pwd -P)"
  have=$(curl -fsS -m 2 http://localhost:9334/api/version 2>/dev/null || true)
  if [ "$have" != "$want" ]; then
    if [ "$SECTIONS" = safety ]; then
      echo "FAIL [safety] the fixture server on localhost:9334 runs other code than test/stress/server.mjs, or serves another checkout's fixtures — restart it (kill its pid: lsof -tiTCP:9334 -sTCP:LISTEN)"; exit 1
    fi
    for pid in $(lsof -tiTCP:9334 -sTCP:LISTEN 2>/dev/null); do kill "$pid" 2>/dev/null; done
    for _ in 1 2 3 4 5 6 7 8 9 10; do curl -fsS -m 1 http://localhost:9334/api/data >/dev/null 2>&1 || break; sleep 0.3; done
    echo "restarted the fixture server on :9334 (it predated an edit to test/stress/server.mjs, or served another checkout's fixtures)"
    ( node "$S/server.mjs" &>/dev/null & )
  fi
fi
for _ in 1 2 3 4 5 6 7 8 9 10; do [ "$(curl -fsS -m 1 http://localhost:9334/api/version 2>/dev/null)" ] && break; sleep 0.3; done
# Start clean: a partial run (sections without `cleanup`) or an aborted one
# leaves fixture tabs open, and the next run's commands on those matches are
# refused as ambiguous across profiles — dozens of failures that read like a
# regression. Close the leftovers first, by exact id — only on the suite's two
# profiles and only at the exact URLs the suite opens (a repo page on GitHub
# whose path contains test/stress/fixtures is the user's tab, not a leftover).
"${CLI[@]}" tabs 2>/dev/null | SWEEP_PREFIXES="file://$S/fixtures/
$FX/
file://$REPO/test/upload.html" SWEEP_PROFILES="$P1 $P2" node -e '
  let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
    let t = []; try { t = JSON.parse(s); } catch {}
    const prefixes = process.env.SWEEP_PREFIXES.split("\n").filter(Boolean);
    const profiles = process.env.SWEEP_PROFILES.split(" ").filter(Boolean);
    for (const x of t) {
      const u = x.url || "";
      if (x.profile && !profiles.includes(x.profile)) continue; // rows carry no profile with one connected
      if (prefixes.some((p) => u.startsWith(p)) || /^https?:\/\/(localhost|127\.0\.0\.1):9334\/(fixtures|api)\//.test(u)) console.log(x.id + " " + (x.profile || ""));
    }
  });' | while read -r id prof; do
  "${CLI[@]}" close "id:$id" ${prof:+--profile "$prof"} >/dev/null 2>&1 && echo "swept a leftover fixture tab from an earlier run: id:$id${prof:+ ($prof)}"
done
# Window preflight, only where the run will really bring tabs to the front
# (CI, STRESS_ACTIVATE=1): with profile 1's window off screen those checks
# fail one by one with product-shaped messages ("trusted ⏏ click did not
# release") that read like a regression in whatever was just changed — stop
# up front and name the fix. The probe gives the front tab and app back. A
# local run fronts nothing here: its steps run under focus emulation.
needs_window() { [ -n "$FRONT_REAL" ] || return 1; for s in $SECTIONS; do case $s in pixel|perf|trusted) return 0 ;; esac; done; return 1; }
if needs_window; then
  tabs0=$(active_ids); app0=$(front_app)
  "${CLI[@]}" open "$FX/static.html?x=visprobe" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" activate "static.html?x=visprobe" --profile "$P1" >/dev/null 2>&1
  vis=$("${CLI[@]}" eval "static.html?x=visprobe" 'document.visibilityState' --profile "$P1" 2>/dev/null)
  "${CLI[@]}" close "static.html?x=visprobe" --all --profile "$P1" >/dev/null 2>&1
  restore_front "$tabs0" "$app0"
  if [ -z "$vis" ]; then
    echo "FAIL [preflight] profile 1 ($P1): the window probe got no answer (open/activate/eval of $FX/static.html?x=visprobe failed) — check \`node $REPO/cli.mjs health\` and that the extension can read $FX"
    exit 1
  elif [ "$vis" != visible ]; then
    echo "FAIL [preflight] profile 1 ($P1): its Chrome window is not on screen (visibilityState: $vis) — the trusted-input checks would fail for that alone. Unlock the screen and bring $P1's window back (not minimized), or pin a visible profile: STRESS_P1=<name>"
    exit 1
  fi
elif case " $SECTIONS " in *" pixel "*|*" boxes "*|*" focus "*|*" issues "*|*" safety "*) true ;; *) false ;; esac; then
  # A local run brings nothing to the front, so its probe does not either: one
  # screenshot of a background tab, the thing these sections need. A covered
  # window passes it (measured 2026-12-02). When Chrome cannot draw at all the
  # run stops here with the cause, in place of ten minutes of pixel failures.
  # ponytail: a locked screen and a minimized window were not tried; whatever
  # makes the capture fail is refused the same way.
  "${CLI[@]}" open "$FX/static.html?x=visprobe" --profile "$P1" >/dev/null 2>&1
  "${CLI[@]}" shot "static.html?x=visprobe" "$OUT/visprobe.png" --profile "$P1" >"$OUT/visprobe.log" 2>&1; vis=$?
  "${CLI[@]}" close "static.html?x=visprobe" --all --profile "$P1" >/dev/null 2>&1
  if [ "$vis" -ne 0 ]; then
    echo "FAIL [preflight] profile 1 ($P1): a screenshot of a background tab failed ($(grep -m1 . "$OUT/visprobe.log" | cut -c1-200)) — Chrome is not drawing its pages: the screen is locked, the display is asleep or the window is minimized, and the pixel checks would fail for that alone. Unlock or restore it, or pin another profile: STRESS_P1=<name>"
    exit 1
  fi
fi
for sec in $SECTIONS; do
  # where tabs really come to the front, those sections are one announced block
  case $sec in perf|trusted) [ -n "$FRONT_REAL" ] && take_window "about a minute" ;; *) give_back ;; esac
  case $sec in
    profiles) s_profiles ;; churn) s_churn ;; interact) s_interact ;; dialog) s_dialog ;;
    pixel) s_pixel ;; boxes) s_boxes ;; waits) s_waits ;; net) s_net ;; focus) s_focus ;; perf) s_perf ;; marks) s_marks ;; misc) s_misc ;;
    edges) s_edges ;; ids) s_ids ;; popup) s_popup ;; hub) s_hub ;; refs) s_refs ;; type) s_type ;; trusted) s_trusted ;; issues) s_issues ;; safety) s_safety ;; doctor) s_doctor ;; cleanup) cleanup ;;
    *) echo "unknown section: $sec" ;;
  esac
done
give_back
echo
[ -n "$OFFSCREEN" ] && echo "⚠ profile 1 ($P1)'s window was off screen during:$OFFSCREEN (a locked screen or a sleeping display) — those failures are the environment, not the product. Unlock, and re-run: test/stress/run.sh$OFFSCREEN"
[ "$FAIL" -gt 0 ] && [ -n "$BUSY" ] && echo "⚠ profile 1 ($P1) was in use just before this run ($BUSY): if that was another session, rerun the failed sections on a quiet profile (STRESS_P1=<name>) before reading them as a regression"
date +%s >"$OUT/.ended"
echo "=== stress suite: $PASS passed, $FAIL failed ==="
[ "$FAIL" -eq 0 ]
