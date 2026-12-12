#!/bin/sh
# Joins this Uno Q board to the Continuum cluster. Run it once on the board:
#   curl -fsSL __APP_URL__/api/cluster/join.sh | sh -s -- <your name> <cluster key>
# It needs only Docker, which App Lab already runs, and outbound HTTPS. Everything lives in ~/continuum:
# the relay (relay.ts), which keeps one connection open to the app and carries the cluster's traffic
# through it, and the node, which shares the relay's network and listens on the board's loopback only.
# No VPN, no open port, nothing on the router. Run it again, with the same name, to update the code or
# change the key: the log is kept, and if the download fails nothing on the board changes. A board set up by
# an older version of this script (with a Tailscale container) is moved off it.
set -eu

NAME=$(printf '%s' "${1:-}" | tr 'A-Z' 'a-z' | tr -cd 'a-z0-9-')
KEY=${2:-}
if [ -z "$NAME" ] || [ -z "$KEY" ]; then
  echo "Usage: curl -fsSL __APP_URL__/api/cluster/join.sh | sh -s -- <your name> <cluster key>" >&2
  exit 1
fi
ID="q-$NAME"
APP="__APP_URL__"
# The relay's address: the app's own, as a WebSocket (https -> wss).
RELAY="ws${APP#http}/relay"
DIR="$HOME/continuum"

DOCKER=docker
docker info >/dev/null 2>&1 || DOCKER="sudo docker"

mkdir -p "$DIR"
cd "$DIR"
# The saved log (the continuum_node-data volume) belongs to the name the board already runs as.
if [ -f compose.yaml ]; then
  OLD_ID=$(sed -n 's/^ *NODE_ID: *//p' compose.yaml | head -n 1 | tr -d '"\r ')
  if [ -n "$OLD_ID" ] && [ "$OLD_ID" != "$ID" ]; then
    echo "This board already runs as $OLD_ID, and its saved log belongs to that name, so nothing was changed." >&2
    echo "Run this again with the name ${OLD_ID#q-}. To start over as $ID with nothing saved instead:" >&2
    echo "  cd $DIR && $DOCKER compose down -v && rm compose.yaml" >&2
    exit 1
  fi
fi
# The new code goes next to the old and replaces it only once it is all here, so a failed download
# leaves the board running as it was.
echo "Downloading the node's code..."
rm -rf code.new code.tgz.new
mkdir code.new
curl -fsSL "$APP/api/cluster/code.tgz" -o code.tgz.new
tar -xzf code.tgz.new -C code.new
rm -f code.tgz.new
if [ ! -f code.new/node.ts ] || [ ! -f code.new/relay.ts ]; then
  echo "The code from $APP is incomplete, so nothing was changed." >&2
  exit 1
fi
# An older setup ran the board's own Tailscale container: sign it out, so the board leaves the tailnet.
if [ -f compose.yaml ] && grep -q 'tailscale/tailscale' compose.yaml; then
  echo "Moving $ID off Tailscale..."
  $DOCKER compose exec -T ts tailscale logout >/dev/null 2>&1 || true
  $DOCKER compose down --remove-orphans >/dev/null 2>&1 || true
  rm -f ts.env
fi
rm -rf code.old
if [ -d code ]; then mv code code.old; fi
mv code.new code
(umask 077 && printf 'RELAY_KEY=%s\n' "$KEY" > relay.env)
chmod 600 relay.env

cat > compose.yaml <<EOF
name: continuum
services:
  relay:
    image: node:24-slim
    working_dir: /code
    command: node relay.ts agent
    restart: unless-stopped
    env_file: relay.env
    environment:
      NODE_ID: $ID
      RELAY_URL: $RELAY
    volumes: [./code:/code:ro]

  node:
    image: node:24-slim
    working_dir: /code
    command: node node.ts
    restart: unless-stopped
    network_mode: service:relay
    depends_on: [relay]
    environment:
      NODE_ID: $ID
      NODE_PORT: "4101"
      NODE_HOST: 127.0.0.1
      # Every peer (http://q-name:4101) and the services (http://q-orsat:4100) go through the relay.
      NODE_USE_ENV_PROXY: "1"
      HTTP_PROXY: http://127.0.0.1:4180
      NO_PROXY: 127.0.0.1,localhost
      CLUSTER_DATA: /data
      CLUSTER_JOIN_URL: $APP/api/cluster/join
      SERVICES_URL: http://q-orsat:4100
      # Board to board goes through orsat (about 300 ms a round trip from Madison, 500 on a slow day), so
      # Raft gets room: a message may take 30 s, since a board that fell behind is sent the whole queue at
      # once (one message at a time per board, so they never pile up); an orchestrator is presumed dead
      # after 4 to 8 s of silence; a board's step moves to another after 6 s without a heartbeat.
      RAFT_SEND_TIMEOUT_MS: "30000"
      RAFT_HEARTBEAT_MS: "500"
      RAFT_ELECTION_MIN_MS: "4000"
      RAFT_ELECTION_MAX_MS: "8000"
      LEASE_MS: "6000"
    volumes: [./code:/code:ro, node-data:/data]

volumes:
  node-data:
EOF

echo "Starting $ID..."
# Recreated even when nothing changed, so both run the new code: a few seconds without this board.
$DOCKER compose up -d --force-recreate --remove-orphans
rm -rf code.old
# The old Tailscale state is no longer used.
$DOCKER volume rm continuum_ts-state >/dev/null 2>&1 || true
echo "Done. $ID shows up on $APP/cluster within a minute."
echo "Logs: cd $DIR && $DOCKER compose logs -f node relay"
