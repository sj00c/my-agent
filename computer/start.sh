#!/bin/sh
set -eu
# CDP stays loopback-bound in Chromium; the published relay authenticates every connection.
python3 /usr/local/bin/computer-proxy.py &
unset MYBOT_CDP_TOKEN
# This profile belongs to this single named container; stale process locks are not user data.
rm -f /profile/chromium/SingletonLock /profile/chromium/SingletonCookie /profile/chromium/SingletonSocket
# Chromium's setuid/user-namespace sandbox is unavailable with cap-drop/no-new-privileges.
# The dedicated nonroot, read-only, resource-limited Docker container is the isolation boundary.
exec chromium --headless=new --no-sandbox --disable-dev-shm-usage \
  --remote-debugging-address=127.0.0.1 --remote-debugging-port=9222 \
  --user-data-dir=/profile/chromium --no-first-run --no-default-browser-check \
  --disable-background-networking --password-store=basic --restore-last-session \
  --disable-extensions --disable-component-extensions-with-background-pages \
  --disable-features=BackForwardCache,Translate,OptimizationHints,MediaRouter,AutofillServerCommunication \
  --renderer-process-limit=4 \
  --window-size=1280,800 about:blank
