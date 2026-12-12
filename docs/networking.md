# Connecting the boards without Tailscale and without port forwarding

Written 2026-12-08 for the CS 620 demo on Tuesday 2026-12-15, and updated 2026-12-11 (new dates, the branch rebased onto `pranav/agent-runtime`, link info for the Cluster page, pre-vote, join.sh reruns, `deploy/cutover-orsat.sh`). Every number below was measured on the date given, or read that day; anything not tested is marked as such.

## Recommendation

Connect every node through a relay carried by the app's own public address: each board runs a small relay container that keeps one outbound WebSocket to `wss://qualcomm.sanyamgarg.com/snapdragons/relay` (HTTPS on 443, through the Cloudflare tunnel orsat already has), and a hub next to the gateway on orsat carries every Raft, gateway and services connection between them, so no node needs Tailscale, a VPN, an account, an open port or any router change. Merge it by Saturday 2026-12-12, move all five members (q-alex, q-matthew, q-pranav, q-sanyam and the fifth board q-orsat) onto it in one coordinated cutover that Saturday evening, test the boards on eduroam on campus on Sunday 2026-12-13 or Monday 2026-12-14, and keep a phone hotspot and the one-laptop cluster as fallbacks for the demo.

## Why this option

The deciding constraint is eduroam. No eduroam board was online on 2026-12-08 (q-alex last seen 2026-11-19, q-matthew 2026-12-02), so nothing was measured there. What is known: board traffic on campus went through Tailscale's DERP relays at 160-330 ms and direct paths did not form there (Personal System fact 77c6558e); UW's border blocks only TCP/UDP 135-139 and 445, UDP 161, UDP 1433-1434 and IPv4 multicast (https://kb.wisc.edu/ns/16575, read 2026-12-08); the UW pages read say nothing about eduroam's NAT or client isolation (https://kb.wisc.edu/ns/69078, https://it.wisc.edu/services/wireless-eduroam/, read 2026-12-08), and UW states that UWNet's NAT type cannot be changed (https://kb.wisc.edu/page.php?id=79127, read 2026-12-08). So the plan has to work when a campus board can do nothing but open an outbound TCP connection to port 443. Three shortlisted options were run in a Docker lab on the Mac (five simulated boards behind NAT routers, three "home" and two "campus", orsat stand-in about 150 ms away; `lab/mesh/`, results in `build/lab/out/`):

| | Relay through orsat (this) | Nebula, lighthouse and relay on orsat | NetBird, self-hosted on orsat |
|---|---|---|---|
| Campus allows only TCP 443 out | all 5 boards joined in 3.7 s, orchestrator 11.7 s later | the 2 campus boards never reached anyone, not even each other | joined, campus boards relayed over TCP 443 |
| Home board to home board (warm HTTP median) | 313-327 ms (through orsat) | 45 ms, direct (campus with UDP allowed) | 46 ms, direct |
| Home board to campus board | 313-327 ms | 319 ms through orsat (UDP allowed only) | 322 ms through its relay |
| Orchestrator killed: next elected | 6.0 s; job without it 12.1 s; rejoin 4.6 s | 5.2 s; 11.5 s; 7.0 s | 6.4 s; 12.5 s; 14.7 s |
| orsat killed for 45 s | no orchestrator, no board reaches another; all back 8.3 s after orsat returns | 3 home boards keep an orchestrator and commit | same as Nebula |
| "Today" latency (+80 ms ±40 per router) | board to board 465-486 ms; same orchestrator for 60 s; job 11.6 s | job 10.8 s, no election | job 10.8 s, no election |
| Needs on orsat | nothing new: the path is already published through the tunnel | a new inbound UDP port in Oracle's firewall | inbound TCP 443 and UDP 3478, or Cloudflare gRPC plus outside STUN |
| Account, cost | none, $0 | none, $0 | none self-hosted; NetBird Cloud needs an account |

Files: `build/lab/out/relay-tcp443-2026-12-08T17-36-12-948Z.json`, `nebula-symmetric-2026-12-08T17-48-43-941Z.json`, `nebula-tcp443-2026-12-08T18-03-02-037Z.json`, `netbird-tcp443-2026-12-08T18-14-03-511Z.json`. The Mac's load average was 120 to 290 during the Nebula and NetBird runs (other processes), so their multi-second outliers say little about the options.

The relay is the only one of the three that worked with TCP 443 alone and needs no change to orsat's firewall. From outside, orsat answered only on TCP 22 of the ports probed on 2026-12-08 (22, 2222, 3030, 4101, 8096, 13378, 51820/tcp), so Nebula and self-hosted NetBird would both need Oracle security-list changes, and Nebula still fails a campus network that drops UDP. NetBird Cloud would avoid the orsat change but needs an account (https://netbird.io/pricing, read 2026-12-08: Free plan, 5 users, 100 machines) and was not tested past the account step. Cloudflare Mesh is in beta, needs a Zero Trust organisation and one token per node, and Cloudflare recommends 4 vCPU and 4 GB per Mesh node (https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-mesh/platform/, read 2026-12-08); it was not tested. ZeroTier's free plan is non-commercial and capped at 10 devices (https://www.zerotier.com/pricing/, read 2026-12-08).

What the relay costs: every board-to-board message crosses orsat twice. From the Mac at home, a request through orsat's tunnel took 160-350 ms on a reused connection (median about 185 ms) and 0.5-0.83 s on a new one (`build/research/tunnel-rtt.txt`, Cloudflare colo DTW). The live direct Tailscale paths from orsat to q-sanyam and q-pranav were 148-277 ms on 2026-12-08, and eduroam boards were at 160-330 ms through DERP before (fact 77c6558e), so board to board through the relay (about 300 ms in the lab, 465-486 ms with extra jitter) is in the range the boards' Raft settings were already raised for. The other cost is that orsat becomes the one path between boards; the demo already depends on orsat for the page, the model and the demo data.

The current setup cannot carry the demo either way: on 2026-12-08 at 17:02 UTC the cluster had 2 of 5 members up and no orchestrator, and the capstone tailnet's trial ended 2026-11-17, so it cannot approve new devices (fact 967e30c7).

## What this replaces

On 2026-12-07 the plan was: existing boards keep Tailscale, new nodes use Cloudflare Tunnels, and Headscale was removed. His instruction on 2026-12-08, "and no tailscale", overrides the first half. This document replaces the second half as well:

- Every node, old and new, uses the same relay. There is no per-board Cloudflare Tunnel.
- A tunnel per board would need a tunnel token, a DNS record and an Access application per board in his Cloudflare zone, because node routes (`/client` changes membership, `/power` turns a board off) have no authentication and would otherwise be public (https://developers.cloudflare.com/cloudflare-one/access-controls/applications/non-http/cloudflared-authentication/arbitrary-tcp/, read 2026-12-08). `cloudflared` connects out on port 7844, not 443, which nobody has tested on eduroam (https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/tunnel-with-firewall/, read 2026-12-08). Peers would also need a fixed map of every other board's address, which changes every time a board joins.
- The relay uses the one tunnel orsat already runs for the app. Nothing is created in Cloudflare.

## How it works

```
board (any network with outbound HTTPS)                orsat, container snapdragons-main
  node.ts  --HTTP_PROXY-->  relay agent  ==wss 443==>  Cloudflare tunnel -> Caddy :80 -> hub 127.0.0.1:4199
  127.0.0.1:4101             127.0.0.1:4180                                                 |-> other boards' agents
                                                                                           |-> 127.0.0.1:4100 services
                                                          gateway 127.0.0.1:3003 --HTTP_PROXY--> hub proxy 127.0.0.1:4180
```

- `backend/cluster/relay.ts` is both ends. On a board, `node relay.ts agent` keeps the WebSocket open and listens on 127.0.0.1:4180 as an HTTP CONNECT proxy. `node.ts` is unchanged: it runs with `NODE_USE_ENV_PROXY=1` and `HTTP_PROXY=http://127.0.0.1:4180` (Node 24 reads these at startup; https://nodejs.org/docs/latest-v24.x/api/cli.html, read 2026-12-08, "Added in: v24.0.0"), so `fetch("http://q-bo:4101/raft/append")` becomes a stream the hub hands to q-bo's agent, which connects to q-bo's own 127.0.0.1:4101.
- Names: a node id is a key in the hub's table. No DNS, no overlay addresses. Ids stay as they are (`q-alex`, ...), so Raft membership does not change and no log is reset.
- Services: `http://q-orsat:4100` from a board reaches the hub, which connects to orsat's 127.0.0.1:4100, so the services address check (loopback or 100.64.0.0/10) passes without a change.
- Only port 4101 on a node and port 4100 on orsat can be reached through the hub. The node now listens on the board's loopback only, so nothing on the board's Wi-Fi can reach `/client` or `/power`.
- The cluster key (`RELAY_KEY`) is checked when a WebSocket opens. It is shared by the team: anyone holding it can connect a node under any name, so it goes only to teammates, by private message, never into git, the PR or a channel.
- Liveness: each side sends a beat every 5 s and drops a link that has been silent for 15 s, then the agent redials with backoff up to 5 s. This handles orsat vanishing without a TCP close (found and fixed in the lab: the first version never redialled).

## Timings

No Raft timing changes. join.sh keeps send timeout 30000 ms, heartbeat 500 ms, election 4000-8000 ms and lease 6000 ms; with them the lab elected, failed over and finished jobs at 313-486 ms board to board. The fixed 4000 ms follower-to-orchestrator `/client` timeout and the 500 ms worker beat held at those latencies. One thing to watch: the gateway's 2500 ms board status check missed 8 times in the lab's 60 s "today" run (Mac heavily loaded), which shows a board as missing for a few seconds on the Cluster page. If that shows on campus, raise `statusMs` in `server.ts` for boards mode; it was not changed here.

(Personal System fact 77c6558e records the send timeout as 3000 ms; `join.sh` on main has had 30000 since commit 2480996. The values running on the boards today were not read.)

### Pre-vote: why the term was in the hundreds of thousands

On 2026-12-11 the live cluster was reported with q-sanyam and q-pranav up out of five, at term 463725 (not read in this run). With three members down, neither can win an election, but each still timed out every 4 to 8 s, raised its term and asked for votes, and the other took on the higher term when asked. So the term rose by about one every few seconds for as long as the two were alone (consistent with weeks; when it started was not read). The number itself is harmless, but the same thing happens to a single board whose link drops: it raises its term two or three times in 15 s on its own, and when it is back its first answer to the orchestrator carries the higher term, which makes the orchestrator step down and the cluster hold an election (4 to 8 s with no orchestrator) for nothing. A unit test reproduces this with the old `raft.ts`.

`raft.ts` now asks for a pre-vote (Raft thesis, section 9.6) before raising its term: "would you vote for me at term + 1?", which changes nothing on the node asked. It raises its term only once a majority says yes. A node that cannot reach a majority keeps its term, and a board coming back no longer unseats a working orchestrator. Pre-votes go on the same `/raft/vote` route with `preVote: true`; a node still on the old code treats one as a real vote, which is safe (the candidate then runs for that term and the vote is already its own), so the boards do not have to move in lockstep. Elections take one extra round trip through the hub, about 0.3 s on top of the 4 to 8 s timeout. Tests: `raft.test.ts` (a cut-off node keeps its term and the orchestrator stays; two of five keep their term for 60 s and elect once a third is back; a pre-vote changes nothing; a node on the old code still helps elect), 40 repeated runs without a failure, and `tests/integration/cluster.test.ts` and `boards.test.ts` with it. Not tried on the real boards.

### How each board is connected, for the Cluster page

The hub measures each link: it sends a ping with its clock every 5 s (and as soon as a board connects), the board's agent sends it back, and the hub keeps the last round trip. `GET /api/cluster/state` now has `link` on every entry of `nodes`:

```
link: { via: "relay", connected: boolean, since: number | null, lastBeatAgeMs: number | null, rttMs: number | null } | null
```

- `connected`: the board's agent has a WebSocket open to the hub right now.
- `since`: when that WebSocket opened, in ms since 1970; null when not connected.
- `lastBeatAgeMs`: ms since the hub last heard anything from the board (a beat comes at least every 5 s; a link silent for 15 s is dropped); null when not connected.
- `rttMs`: the last round trip from the hub to the board and back, through Caddy, the Cloudflare tunnel and the board's network; board to board is about the two boards' `rttMs` added. Null until the first ping comes back, and always null for an agent running code from before this change.
- `link` itself is null when the gateway runs without a hub (one laptop, `scripts/start-cluster.sh`, or `CLUSTER_BOARDS` without `RELAY_KEY`). If the hub does not answer, every board shows `connected: false`, which is true: without the hub no board reaches anything.

The gateway reads the hub's `/status` on loopback (`RELAY_STATUS_URL`, set by `deploy/start.sh` when the hub runs). Nothing else in the state's shape changed, and the frontend does not show it yet.

## What each teammate runs on a board

Same as before, with the cluster key in place of the tailnet key, and the same name as before so the board keeps its place:

```
curl -fsSL https://qualcomm.sanyamgarg.com/snapdragons/api/cluster/join.sh | sh -s -- <your name> <cluster key>
```

The board needs Docker (App Lab has it) and outbound HTTPS, on eduroam, home Wi-Fi or a hotspot. The script:

1. Signs the board's old Tailscale container out of the capstone tailnet and removes it, if `~/continuum/compose.yaml` has one.
2. Downloads the code from the app, writes the key to `~/continuum/relay.env` (mode 600) and writes a compose file with two containers: `relay` (`node relay.ts agent`) and `node` (`node node.ts`, sharing the relay's network, listening on 127.0.0.1).
3. Starts them, keeping the node's saved log (`continuum_node-data`), and deletes the old Tailscale state volume.

Check: `cd ~/continuum && docker compose logs relay` shows `connected to qualcomm.sanyamgarg.com`, and the board shows up on the Cluster page within a minute.

Running the command again is safe. With the same name it downloads the code into `code.new` and swaps it in only once it is all there, rewrites the key and the compose file, restarts both containers (a few seconds without that board) and keeps the saved log; nothing removes the `continuum_node-data` volume. If the download fails, the board keeps running as it was. With a different name it stops before changing anything, since the saved log belongs to the name the board already runs as, and prints how to start over under the new name (`docker compose down -v` and removing `compose.yaml`, which deletes that board's log). `backend/cluster/join.test.ts` runs the script against a pretend board for each of these. No `/dev/net/tun`, `NET_ADMIN` or kernel module is used, so the boards' missing connmark (fact de26d803) does not matter.

## What runs on orsat

One container, `snapdragons-main` (`deploy/compose.yaml`), on `stacks_default`, where cloudflared finds it by that name:

- Caddy on :80, now also sending `/snapdragons/relay` to the hub (`deploy/Caddyfile`).
- The gateway on 127.0.0.1:3003, the services on 4100 and the source backends, as today.
- The hub on 127.0.0.1:4199 and its proxy on 127.0.0.1:4180, started by `deploy/start.sh` only when `.env` has both `CLUSTER_BOARDS` and `RELAY_KEY`. Without `RELAY_KEY` nothing changes, so merging the PR before the cutover is safe for orsat.

Gone: `snapdragons-ts`, the bridge (`bridge-caddy`, `bridge-in`, `bridge-out4100`, `bridge-out4101`, the iptables INPUT rule for port 14101) and the `ts-state` volume. The fifth board no longer needs his personal tailnet or two overlays; it dials the same URL as the others.

## When something is down

- A board: as today. Lab: next orchestrator in 6.0 s, the refresh finished on the other boards in 12.1 s, and the board rejoined 4.6 s after power-on. With five members, three must be up.
- orsat, its Cloudflare tunnel or the hub: no board reaches any other. The orchestrator steps down after about 8 s and nothing commits; the Cluster page is down too, since it is served from orsat. Every board keeps its log. Lab: all five back with an orchestrator 8.3 s after orsat returned, and the next refresh took 10.0 s. If only the hub process dies, `deploy/start.sh` exits and Docker restarts the container.
- Cloudflare ending WebSockets during its own restarts (https://developers.cloudflare.com/network/websockets/, read 2026-12-08): the agent redials at once; requests in flight fail and Raft resends them. Not tested against the real Cloudflare.
- A board's Wi-Fi drops or re-authenticates: the link goes silent, is dropped after at most 15 s and redialled. With pre-vote the board keeps its term meanwhile, so it rejoins without forcing an election.

## Plan

| Date | What | Who |
|---|---|---|
| Tue 12-08 | Relay, join.sh, orsat compose, tests and this document on `sanyam/mesh` | done |
| Fri 12-11 | Branch rebased onto `origin/pranav/agent-runtime` (PR #60); link info for the Cluster page, pre-vote, join.sh reruns and `deploy/cutover-orsat.sh` added; pushed to forgejo only | done |
| Sat 12-12, day | Review the branch, push it to GitHub, open the PR and merge it (after #60, or on top of it). Generate the cluster key. Send teammates the cutover time and ask that q-alex and q-matthew be powered on | him |
| Sat 12-12, evening | Cutover in one sitting: `deploy/cutover-orsat.sh --dry-run`, then the real run on orsat; then every board runs the new command within the hour. Check 5 members, an orchestrator, a refresh and the interview demo; leave it running overnight | him, team |
| Sun 12-13 or Mon 12-14 | All boards on eduroam on campus (Morgridge Hall if possible): demo scenario three times, kill a board mid-run, note times and each board's `rttMs`. First real eduroam measurement. **Go/no-go for the relay.** Read the relay logs for drops and redials; freeze the code after | team, him |
| Mon 12-14 | Rehearsal with the demo script; try fallback 1 (hotspot) and fallback 2 (laptop cluster) once each | team |
| Tue 12-15 | Boards on by 6:30 PM, Cluster page checked at 7:00 PM, demo 7:35 PM | team |

Fallbacks:

1. eduroam blocks or keeps dropping the WebSocket: put the boards on a phone hotspot (`nmcli dev wifi connect <ssid> password <password>` on each board). Same relay, no code change, since it needs only outbound HTTPS. Not tested.
2. orsat, the tunnel or the relay fails: run the cluster on one laptop (`./scripts/start-cluster.sh`, nodes as processes, the same Raft and the same page), without the boards. The model needs the GCP settings on that laptop.
3. If the eduroam test fails and the hotspot is not acceptable: NetBird Cloud (his account, a setup key in place of the cluster key, a different join.sh). About a day of work, tested in the lab only in self-hosted form.

## Taking every node off Tailscale

The ids stay the same, so the order only has to keep the gap short. Until orsat switches, a board that runs the new command has nothing to connect to, so nobody runs it early.

1. **orsat** (him, in `/opt/stacks/snapdragons`). `deploy/cutover-orsat.sh` does these steps: it prints every command before running it, only looks with `--dry-run`, asks before each change otherwise, keeps copies of `.env` and `compose.yaml`, never prints the key, skips what is already done, and ends with the hub's status and a WebSocket with a wrong key sent through Cloudflare (403 means the tunnel, Caddy and the hub all pass it). Run `bash /opt/stacks/snapdragons/repo/deploy/cutover-orsat.sh --dry-run` first and read its plan. It was tried only against stand-ins on the Mac, never on orsat. By hand, the steps are:
   1. Generate the key and add it to `.env`: `RELAY_KEY=` followed by the output of `openssl rand -hex 32`. Set `CLUSTER_BOARDS=q-sanyam,q-pranav,q-alex,q-matthew,q-orsat`.
   2. `docker exec snapdragons-ts tailscale logout` (orsat leaves the capstone tailnet).
   3. Replace `compose.yaml` with the repo's `deploy/compose.yaml`, then `docker compose up -d --build --remove-orphans`, then remove the old Tailscale state volume (`docker volume ls | grep ts-state` shows its name).
   4. `docker rm -f bridge-caddy bridge-in bridge-out4100 bridge-out4101`; find the rule `bridge/up.sh` added with `sudo iptables -S INPUT | grep 14101` and delete it with `sudo iptables -D INPUT ...` (the same rule text).
   5. Check: `docker exec snapdragons-main node -e "fetch('http://127.0.0.1:4199/status').then(r => r.text()).then(console.log)"` prints `{"nodes":[]}` until boards connect.
2. **q-pranav, q-alex, q-matthew**: each owner runs the command above with their usual name.
3. **q-sanyam on arnod1** (him). Personal System fact 641098c3 records this node as a hand-made stack in `~/capstone/compose.yaml` (a `ts` service named capstone-ts and the node sharing its network), not join.sh's `~/continuum`; it was not inspected in this run. Running join.sh as is would start a second q-sanyam next to the old one, so first:
   1. `cd ~/capstone && docker compose exec ts tailscale logout && docker compose down` (no `-v`: the node's saved log stays).
   2. Find the volume or folder the old node used for `/data` (`docker compose config` there) and copy it into the new one: `docker volume create continuum_node-data`, then `docker run --rm -v <old volume or folder>:/from:ro -v continuum_node-data:/to node:24-slim cp -a /from/. /to/`.
   3. Run the command with `sanyam`. It touches only the `continuum` compose project; the host's own Tailscale and the Iris hub are not part of it.
4. **The fifth board** (his). Fact 967e30c7 records it as set up with join.sh in `/home/arduino/continuum` (`ts` plus node), on his personal tailnet as q-board5-1, and joining the cluster as `q-orsat` through the bridge. Run the command with the name `orsat`, so its id stays `q-orsat`, the name in the members list (the hub keeps `q-orsat:4100` for orsat's services and sends `q-orsat:4101` to this board). Its `NODE_ID` was not read from the board in this run; check `grep NODE_ID ~/continuum/compose.yaml` there first. join.sh now refuses to run under a name other than the one in that file, so if it is not `q-orsat`, either use that name or start the board over as `orsat` (the script prints how; it deletes that board's log, which the other members still hold). The script signs that board's Tailscale container out of his personal tailnet; the stale `q-board5` entry there can be deleted at the same time.
5. **Tailnet clean-up**: in the capstone tailnet's admin console, remove any device still listed and revoke its auth keys; then delete the tailnet if nothing else uses it.

## What he has to do or approve

1. Review `sanyam/mesh`, push it to GitHub and open the PR (only forgejo has it). It is based on `origin/pranav/agent-runtime`, so open it against main once #60 is merged, or against `pranav/agent-runtime` before that. Merging to main redeploys orsat; with no `RELAY_KEY` in orsat's `.env` the hub does not start, so the merge alone changes nothing for the boards that still work, but the new join.sh is served at once, so teammates wait for the cutover.
2. Pick the cutover time (proposed: Saturday 2026-12-12 evening) and send the message below.
3. Make the cluster key on orsat (`openssl rand -hex 32` into `.env` as `RELAY_KEY=`). Send it to each teammate by direct message only; never into git, the PR, a channel or a log.
4. Approve and make the orsat changes in "Taking every node off Tailscale", step 1 (`deploy/cutover-orsat.sh`): new `compose.yaml`, `.env` entries, removing `snapdragons-ts`, the bridge containers, the iptables rule for 14101 and the old state volume.
5. Confirm two Cloudflare settings that were not read in this run, without changing anything: the tunnel's ingress for qualcomm.sanyamgarg.com sends every path to snapdragons-main:80, and no WAF or bot rule challenges a WebSocket upgrade from a non-browser client at `/snapdragons/relay`. If either is wrong, that is the one Cloudflare change needed.
6. Move q-sanyam on arnod1 and the fifth board himself (steps 3 and 4 above).
7. After the cutover works, remove the capstone tailnet's devices and auth keys (the reusable `tag:board` key recorded in fact 641098c3 is kept on his laptop, on arnode in `~/capstone/.env` and on orsat in `ts.env`), and delete those copies.
8. Book Sunday 2026-12-13 or Monday 2026-12-14 on campus with the boards for the eduroam test, and keep a phone hotspot for the demo.

Draft message to the team (his to edit and send):

> Hey all, we're moving the cluster off Tailscale this weekend so the boards connect straight from eduroam or home Wi-Fi with nothing to set up on the network. On Saturday 12/12 at [time], with your board on and online, run this on the board:
> `curl -fsSL https://qualcomm.sanyamgarg.com/snapdragons/api/cluster/join.sh | sh -s -- <your name> <cluster key>`
> Use the same name as before (alex, matthew, pranav). I'll DM each of you the cluster key, so please don't paste it anywhere else. The script removes the board's Tailscale container and starts the new setup, and the board shows up on the Cluster page within a minute. Please don't run it before then, since the server side switches over at that time. Running it twice is fine. Can everyone bring their board to campus on Sunday 12/13 or Monday 12/14 for a test run on eduroam?

## Tests run on 2026-12-11, after the rebase (on the Mac)

All on the final code commit, run one after another while the Mac's load average was about 17 to 21:

- `backend/cluster` `npm test`: 617 of 617 pass (607 right after the rebase, before the new tests). `npm run typecheck` passes.
- `tests/deploy.test.ts`: 2 of 2.
- `tests/integration/cluster.test.ts`: 15 of 15 (113 s).
- `tests/integration/boards.test.ts`: 3 of 3 (105 s), including the new check that each board's `link` says connected with a measured round trip, that a board whose power is cut shows `connected: false`, and that it is connected again after it rejoins.
- `frontend`: `vitest run` 158 of 158, `tsc --noEmit` and eslint on the one changed file pass (only a line of text changed there).
- `deploy/cutover-orsat.sh`: `--dry-run` and a real run against a stand-in stack on the Mac (stub `docker`, `iptables` and `curl`): the dry run changed nothing; the real run made each change once, kept `.env` at mode 600 with the other settings, never printed the key, and a second run found everything done.

## Tests run for this change (2026-12-08, on the Mac)

- `backend/cluster` `npm test`: 113 tests, including the new `relay.test.ts` (boards reach each other and the services through the hub, a 300 KB body comes through whole, only ports 4101 and 4100 are reachable, a wrong key is refused, a board named q-orsat works, agents reconnect after the hub restarts). First run: 110 pass and 3 failures in unchanged timing tests (node.test.ts damaged log, server.test.ts add timed out, worker plan heartbeat) while the load average was about 250 and Docker was starting; the next runs passed 113 of 113 (`build/final/cluster-unit*.txt`). `npm run typecheck` passes. `tests/deploy.test.ts` passes (2 of 2).
- `tests/integration/boards.test.ts`, rewritten for the relay: each board is join.sh's two services (relay and node, read from join.sh), the hub runs next to the gateway as `deploy/start.sh` runs it, on a network outside 100.64.0.0/10 with about 200 ms of delay. 2 of 2 pass (a refresh across three boards; a board losing power mid-fetch, the step redone on another board, and the board rejoining).
- `tests/integration/cluster.test.ts`: 15 of 15 pass (179 s).
- `caddy validate` (caddy:2 image) accepts `deploy/Caddyfile`, with the relay route first. With that Caddyfile in a real Caddy container in front of the hub, two boards' agents connected through it, board to board, board to `q-orsat:4100` and gateway to board all answered, and a wrong key was refused (`build/final/caddy-check/result.txt`). Through Caddy with TLS (its own local CA standing in for Cloudflare's certificate), an agent connected over `wss://` and board to board answered (`tls-result.txt`).

## Not tested

`deploy/cutover-orsat.sh` on orsat (or on any Linux host; it was run only against stand-ins on the Mac); the link info and pre-vote on the real boards, and the link info on the Cluster page (the frontend does not show it yet); real eduroam (NAT, client isolation, whether long-lived WebSockets survive); TLS and `wss://` through the real Cloudflare tunnel and Caddy on orsat (the boards test uses plain `ws://` and a stand-in for Caddy); whether the tunnel's ingress sends every path of the hostname to snapdragons-main and whether any Cloudflare security rule challenges a WebSocket from a non-browser client; the 88 KB snapshot catch-up over two legs; running for hours; Uno Q hardware (all runs used the Mac's arm64 Docker); the configuration on any board, on arnod1 or on the fifth board; the hotspot and laptop fallbacks; Cloudflare's terms for this traffic.
