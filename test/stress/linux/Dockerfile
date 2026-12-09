# CI's stress job on this computer (P75): Debian with Chromium, xvfb and
# Node, built and run by run.sh next to this file. Chromium, not Chrome for
# Testing: CfT has no Linux build for arm64 (an Apple silicon Mac's Docker),
# and Chromium honors --load-extension as CfT does. Node 22, as CI: Debian's
# Node 20 has no WebSocket of its own, which devmode.mjs uses.
FROM debian:trixie
RUN apt-get update && apt-get install -y --no-install-recommends chromium xvfb xauth curl ca-certificates xz-utils procps lsof bubblewrap util-linux fonts-dejavu-core && rm -rf /var/lib/apt/lists/*
RUN arch=$(dpkg --print-architecture | sed 's/amd64/x64/') && d=https://nodejs.org/dist/latest-v22.x && \
    f=$(curl -fsSL $d/SHASUMS256.txt | grep -o "node-v22[.0-9]*-linux-$arch.tar.xz" | head -1) && \
    curl -fsSL $d/$f | tar -xJ -C /usr/local --strip-components=1 && node -v
WORKDIR /repo
