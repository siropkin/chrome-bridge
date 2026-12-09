#!/bin/bash
# CI's stress job, in a Linux container on this computer (P75): Chromium under
# xvfb at 1280x900 with this checkout's extension loaded, a bridge server and
# the fixture server of its own, and run.sh with CI=true. A red Linux push
# costs a round trip through CI; this finds it before the push.
# Usage: test/stress/linux/run.sh [section …]   (no sections: CI's list, read
# from .github/workflows/stress.yml). Needs Docker (on a Mac: colima start).
# Nothing reaches this computer's own bridge or Chrome: the container has its
# own network, home and key. The suite's logs land in test/stress/out/linux/.
# The checkout is sent in as it is on disk (through tar, not a mount: colima
# shares only the home folder), so a scratch copy with one line of the worker
# taken out runs the same way (a "fails before" run).
set -euo pipefail
REPO=$(cd "$(dirname "$0")/../../.." && pwd)
IMAGE=chrome-bridge-linux
command -v docker >/dev/null || { echo "docker is not installed (on a Mac: brew install colima docker, then colima start)" >&2; exit 1; }
docker info >/dev/null 2>&1 || { echo "Docker is not running (on a Mac with colima: colima start)" >&2; exit 1; }
docker build -q -t "$IMAGE" "$REPO/test/stress/linux" >/dev/null
SECTIONS="$*"
[ -n "$SECTIONS" ] || SECTIONS=$(sed -n 's|.*FX=http://localhost:9334/fixtures test/stress/run.sh ||p' "$REPO/.github/workflows/stress.yml")
[ -n "$SECTIONS" ] || { echo "no section list found in .github/workflows/stress.yml" >&2; exit 1; }
NAME=chrome-bridge-linux-$$
trap 'docker rm -f "$NAME" >/dev/null 2>&1 || true' EXIT
# The steps of stress.yml, in order. Root and --no-sandbox: Docker gives no
# user namespaces for Chromium's sandbox; --test-type keeps the "unsupported
# command-line flag" bar off the window, so every page has CI's height.
rc=0
tar --no-xattrs -C "$REPO" --exclude=./.git --exclude=./test/stress/out --exclude=./node_modules -cf - . |
docker run -i --name "$NAME" --shm-size=1g -e CI=true -e SLOW_MS=100 -e SECTIONS="$SECTIONS" "$IMAGE" bash -c '
  set -eu
  tar -C /repo --warning=no-unknown-keyword -xf -
  node cli.mjs start
  xvfb-run --server-args="-screen 0 1280x900x24" chromium --no-sandbox --test-type \
    --user-data-dir="$(mktemp -d)" --no-first-run --no-default-browser-check \
    --window-size=1280,900 \
    --disable-background-timer-throttling --disable-renderer-backgrounding \
    --disable-backgrounding-occluded-windows --remote-debugging-port=9222 \
    --load-extension=/repo/extension about:blank >/tmp/chrome.log 2>&1 &
  for i in $(seq 1 20); do curl -s localhost:9222/json/version >/dev/null && break; sleep 1; done
  node test/stress/devmode.mjs 9222
  for i in $(seq 1 30); do node cli.mjs health 2>/dev/null | grep -q "\"extension\":true" && break; sleep 3; done
  node cli.mjs health | grep -q "\"extension\":true" || { node cli.mjs health; tail -20 /tmp/chrome.log; exit 1; }
  echo "chromium: $(chromium --version 2>/dev/null) · node $(node -v) · sections: $SECTIONS"
  FX=http://localhost:9334/fixtures test/stress/run.sh $SECTIONS
' || rc=$?
rm -rf "$REPO/test/stress/out/linux"; mkdir -p "$REPO/test/stress/out"
docker cp "$NAME:/repo/test/stress/out" "$REPO/test/stress/out/linux" >/dev/null 2>&1 || true
exit $rc
