#!/bin/bash
# Moves orsat's side of the cluster off Tailscale and onto the relay: docs/networking.md, "Taking every
# node off Tailscale", step 1. Run it on orsat, once the relay is merged and orsat has rebuilt from main:
#
#   bash /opt/stacks/snapdragons/repo/deploy/cutover-orsat.sh --dry-run   # looks, prints the plan, changes nothing
#   bash /opt/stacks/snapdragons/repo/deploy/cutover-orsat.sh             # asks before each change
#
# Every command is printed before it runs. Commands that only look run in both modes; each change is
# shown with what it would do and, without --dry-run, runs only after a "y". Running it again skips what
# is already done. It never prints the cluster key. Run it as the user that can write .env (sudo if root owns it).
#
# STACK (default /opt/stacks/snapdragons) is the stack folder, REPO (default $STACK/repo) the clone of
# GitHub main the cron job keeps up to date, BOARDS the members (default q-sanyam,q-pranav,q-alex,q-matthew,q-orsat), APP_URL the
# public address checked at the end.
set -euo pipefail
export PAGER=cat GIT_PAGER=cat

DRY=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY=1 ;;
    -h|--help) sed -n '2,14p' "$0"; exit 0 ;;
    *) echo "Unknown option: $arg (only --dry-run)" >&2; exit 2 ;;
  esac
done

STACK=${STACK:-/opt/stacks/snapdragons}
REPO=${REPO:-$STACK/repo}
BOARDS=${BOARDS:-q-sanyam,q-pranav,q-alex,q-matthew,q-orsat}
APP_URL=${APP_URL:-https://qualcomm.sanyamgarg.com/snapdragons}
# The Compose project, which names the stack's containers and volumes: the stack folder's name by default.
PROJECT=${PROJECT:-$(basename "$STACK")}
STAMP=$(date +%Y%m%d-%H%M%S)

step() { printf '\n== %s\n' "$*"; }
# A command that only looks: printed, then run. Its failure is reported, not fatal.
look() {
  printf '+ %s\n' "$1"
  bash -c "$1" || printf '  (exit %s)\n' "$?"
}
# A command that changes something: printed, then run only without --dry-run and after a "y".
change() {
  printf '+ %s\n' "$1"
  if [ "$DRY" = 1 ]; then
    printf '  (dry run: not run)\n'
    return 0
  fi
  local answer
  read -r -p "  Run it? [y/N] " answer < /dev/tty
  if [ "$answer" != y ] && [ "$answer" != Y ]; then
    printf '  Skipped. Stopping here; run the script again to continue.\n'
    exit 1
  fi
  bash -c "$1"
}
has() { bash -c "$1" > /dev/null 2>&1; }

[ "$DRY" = 1 ] && printf 'Dry run: nothing will be changed.\n'
cd "$STACK"

step "0. What is there now"
look "pwd"
look "git --no-pager -C '$REPO' log -1 --format='%h %ci %s'"
if [ ! -f "$REPO/backend/cluster/relay.ts" ] || [ ! -f "$REPO/deploy/compose.yaml" ]; then
  echo "$REPO has no relay (backend/cluster/relay.ts, deploy/compose.yaml): merge it and let orsat rebuild first." >&2
  exit 1
fi
look "docker ps -a --format '{{.Names}}  {{.Status}}' | grep -E '^(snapdragons|bridge-)' || true"
look "docker volume ls -q | grep ts-state || true"
look "sudo iptables -S INPUT | grep 14101 || true"
# Only whether the key is set, never its value.
look "grep -q '^RELAY_KEY=.' .env && echo 'RELAY_KEY is set' || echo 'RELAY_KEY is not set'"
look "grep '^CLUSTER_BOARDS=' .env || echo 'CLUSTER_BOARDS is not set'"

step "1. The cluster key and the members in .env (a copy of .env is kept first)"
if has "grep -q '^RELAY_KEY=.' .env" && has "grep -qx 'CLUSTER_BOARDS=$BOARDS' .env"; then
  echo "Already done."
else
  change "cp -p .env .env.bak-cutover-$STAMP"
  if ! has "grep -q '^RELAY_KEY=.' .env"; then
    change "(umask 077 && grep -v '^RELAY_KEY=' .env > .env.cutover && printf 'RELAY_KEY=%s\n' \"\$(openssl rand -hex 32)\" >> .env.cutover && cat .env.cutover > .env) && rm .env.cutover"
  fi
  if ! has "grep -qx 'CLUSTER_BOARDS=$BOARDS' .env"; then
    change "(umask 077 && grep -v '^CLUSTER_BOARDS=' .env > .env.cutover && echo 'CLUSTER_BOARDS=$BOARDS' >> .env.cutover && cat .env.cutover > .env) && rm .env.cutover"
  fi
fi

step "2. orsat leaves the capstone tailnet"
if has "docker ps --format '{{.Names}}' | grep -qx snapdragons-ts"; then
  change "docker exec snapdragons-ts tailscale logout"
else
  echo "No running snapdragons-ts: nothing to sign out."
fi

step "3. The stack from the repo's deploy/compose.yaml, without the Tailscale container (a copy of compose.yaml is kept first)"
if has "cmp -s compose.yaml '$REPO/deploy/compose.yaml'"; then
  echo "compose.yaml already matches the repo's."
else
  look "diff -u compose.yaml '$REPO/deploy/compose.yaml' || true"
  change "cp -p compose.yaml compose.yaml.bak-cutover-$STAMP"
  change "cp '$REPO/deploy/compose.yaml' compose.yaml"
fi
# Always, even when compose.yaml already matched: step 1 may have changed .env, or an earlier run may have
# stopped after the copy. Compose leaves a container that is already up to date alone.
change "docker compose up -d --build --remove-orphans"

step "4. The old Tailscale state volume (this stack's only, found by its Compose labels)"
for volume in $(docker volume ls -q --filter "label=com.docker.compose.project=$PROJECT" --filter "label=com.docker.compose.volume=ts-state" || true); do
  change "docker volume rm '$volume'"
done

step "5. The bridge for the fifth board, and its iptables rule"
for name in bridge-caddy bridge-in bridge-out4100 bridge-out4101; do
  if has "docker ps -a --format '{{.Names}}' | grep -qx $name"; then change "docker rm -f $name"; fi
done
while IFS= read -r rule; do
  [ -n "$rule" ] && change "sudo iptables ${rule/#-A /-D }"
done < <(sudo iptables -S INPUT 2>/dev/null | grep 14101 || true)

step "6. Check"
if [ "$DRY" = 1 ]; then
  echo "(dry run: the hub is checked after a real run)"
else
  look "for i in \$(seq 1 30); do docker exec snapdragons-main node -e \"fetch('http://127.0.0.1:4199/status').then(r => r.text()).then(console.log)\" 2>/dev/null && exit 0; sleep 2; done; echo 'The hub did not answer within a minute: docker logs snapdragons-main'; exit 1"
fi
# Through Cloudflare and Caddy, a WebSocket with a wrong key: the hub answers 403. 200 is the page (no
# relay route yet), 404 the hub without an upgrade, and anything else a Cloudflare rule in the way.
look "curl -s -o /dev/null -w 'relay through Cloudflare, wrong key: %{http_code} (403 expected once the hub runs)\n' --http1.1 -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' -H 'Authorization: Bearer not-the-key' '$APP_URL/relay?id=q-check'"
printf '\nNext: each board runs the join command (docs/networking.md). Send each teammate the key by direct message: grep ^RELAY_KEY= %s/.env\n' "$STACK"
