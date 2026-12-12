# Deploy

The live site runs on orsat from `/opt/stacks/snapdragons`. A cron job checks GitHub main every minute and rebuilds when it changes, so merging to main deploys.

The container runs `deploy/start.sh`, and Caddy routes with `deploy/Caddyfile`. Both come from the commit being deployed, so a new API route goes live with the code that needs it. When the frontend calls a new `/api/<name>` path, add it to `deploy/Caddyfile` (and to the proxy in `frontend/vite.config.js` if Jira, its catch-all, should not get it); `tests/deploy.test.ts` fails while the Caddyfile is missing it.

https://qualcomm.sanyamgarg.com/demo/ is the demo page we send our mentor. Its files (`index.html`, `demo.mp4`, `poster.jpg`) live on orsat in `/opt/stacks/snapdragons/demo`, mounted into the container at `/srv/demo`, so the video stays out of git. To update it, copy new files there; no deploy needed.

https://qualcomm.sanyamgarg.com/demo-website/ is the app with made-up work for recording demos. It is a build of the frontend with `--base=/demo-website/` plus a script that answers Today's source calls in the browser, kept in `demo/website` on orsat. Cluster and Assistant on it use the real boards.

The real boards connect through the relay (`backend/cluster/relay.ts`, and `docs/networking.md` for why). With `CLUSTER_BOARDS` and `RELAY_KEY` (the cluster key, a long random string, never in git) in orsat's `.env`, `start.sh` starts the relay's hub on 127.0.0.1:4199, Caddy sends the boards' WebSockets at `/snapdragons/relay` to it, and the gateway reaches the boards through it. Without `RELAY_KEY` no hub runs. `cutover-orsat.sh` moves orsat from the old Tailscale setup to this one, once (`--dry-run` first; `docs/networking.md`). `compose.yaml` here is the stack orsat runs from `/opt/stacks/snapdragons`, kept in git for review; Docker uses the copy on orsat.
