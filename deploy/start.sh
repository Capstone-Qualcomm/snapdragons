#!/bin/bash
# The live site's processes: the source backends, the simulated cluster and Caddy in front.
cd /app/backend
APP_URL="${APP_URL:-https://qualcomm.sanyamgarg.com/snapdragons}"
TEAMS_REDIRECT_URI="${TEAMS_REDIRECT_URI:-${APP_URL%/}/auth/teams/callback}"
NOTION_REDIRECT_URI="${NOTION_REDIRECT_URI:-${APP_URL%/}/auth/notion/callback}"
export APP_URL TEAMS_REDIRECT_URI NOTION_REDIRECT_URI
PORT=3001 node jira/server.ts &
SLACK_PORT=3002 node slack/server.ts &
GITHUB_PORT=3004 node github/server.ts &
OUTLOOK_PORT=3005 node outlook/server.ts &
TEAMS_PORT=3006 node teams/server.ts &
NOTION_PORT=3007 node notion/server.ts &
# With real boards (CLUSTER_BOARDS) and the cluster key (RELAY_KEY) in .env, the relay's hub takes the
# boards' connections (Caddy sends /snapdragons/relay to it) and the gateway reaches the boards through it.
GATEWAY_ENV=""
if [ -n "${CLUSTER_BOARDS:-}" ] && [ -n "${RELAY_KEY:-}" ]; then
  RELAY_PORT=4199 node cluster/relay.ts hub &
  # RELAY_STATUS_URL: the Cluster page shows how each board is connected (the hub's /status, on loopback).
  GATEWAY_ENV="NODE_USE_ENV_PROXY=1 HTTP_PROXY=http://127.0.0.1:4180 NO_PROXY=127.0.0.1,localhost RELAY_STATUS_URL=http://127.0.0.1:4199/status"
fi
# Without CLUSTER_BOARDS the gateway starts the nodes itself (ports 4101+) and keeps their logs in /tmp.
env $GATEWAY_ENV CLUSTER_PORT=3003 CLUSTER_NODES=5 CLUSTER_AUTO=1 node cluster/server.ts &
caddy run --config /app/deploy/Caddyfile --adapter caddyfile &
# If any process dies, exit so Docker restarts the whole thing.
wait -n
exit 1
