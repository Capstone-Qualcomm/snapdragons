# Mesh lab

A Docker lab on one machine for connecting the cluster's boards without Tailscale and without port
forwarding. Each simulated board sits behind its own NAT router; only the orsat stand-in has a "public"
address. The boards run the node code the gateway serves (`/api/cluster/code.tgz`) with join.sh's settings,
and the gateway runs in boards mode on the orsat stand-in, as on orsat.

```
node lab/mesh/lab.mjs relay   tcp443     all     # WebSocket relay through orsat (backend/cluster/relay.ts)
node lab/mesh/lab.mjs nebula  symmetric  all     # Nebula, lighthouse and relay on orsat
node lab/mesh/lab.mjs netbird tcp443     all     # NetBird, self-hosted server on the lab's backbone
node lab/mesh/lab.mjs <overlay> <campus> down    # remove the lab
```

Steps (comma-separated, or `all`): `up`, `measure`, `kill-board`, `kill-orsat`, `today`, `logs`, `down`.
Results go to `build/lab/out/<overlay>-<campus>-<time>.json` and `.log`; generated files (compose file,
code bundle, lab CA, NetBird config and setup key) go to `build/lab/work/` and are deleted by `down`.

## Topology

| Network | Range | What is on it |
|---|---|---|
| wan | 203.0.113.0/24 | orsat stand-in .10 (gateway, stub sources, front door on :443), NetBird server .11, router public sides |
| home1, home2, home3 | 172.31.11-13.0/24 | one board each (q-ann, q-bo, q-ed) behind a home router: MASQUERADE, anything out |
| campus | 10.130.0.0/24 | two boards (q-cy, q-di) behind the campus router |

Campus modes: `tcp443` lets only TCP to port 443 out (UDP, ICMP and other TCP ports dropped); `noudp` drops
all UDP; `symmetric` lets everything out with a random source port per flow (symmetric NAT).

Latency (tc netem on egress): orsat 140 ms +/- 20, each router 5 ms +/- 2, so a board to orsat is about
150 ms and a home board to another home board about 20 ms. The `today` step adds 80 ms +/- 40 on every
router, so a direct board-to-board path is about 160 ms and a board to orsat about 220 ms.

Each router counts the bytes it sends to orsat's addresses (203.0.113.0/28) and to anywhere else, by
protocol; the counts show whether board traffic went direct or through orsat.

## What each step does

- `up`: routers, orsat stand-in, then all five boards at once. Measures the seconds until each board
  reaches every other board's /status over the overlay, then until all five are members with an orchestrator.
- `measure`: cold and warm GET /status from every board to every other, and from the gateway to every
  board (plus ping for Nebula and `netbird status` for NetBird), then one refresh job through the queue.
- `kill-board`: kills every container of the orchestrator's board, times the next election, runs a job
  without it, powers it back on and times its rejoin.
- `kill-orsat`: kills every orsat container (gateway, front door, hub or lighthouse or NetBird server),
  records each board's role, term and commit index for 45 s, tests board-to-board reach, restarts orsat and
  times the recovery, then runs a job.
- `today`: adds the router latency above, measures again, watches 60 s for elections, runs a job.

## The relay (backend/cluster/relay.ts)

The lab runs the relay the boards run (it was lab/mesh/relay.mjs until it moved into the node's code).
`node relay.ts agent` runs next to node.ts on a board. It keeps one outbound WebSocket to the hub
(`RELAY_URL`, through Cloudflare on 443 in production) and listens on 127.0.0.1:4180 as an HTTP CONNECT
proxy. node.ts runs unchanged with `NODE_USE_ENV_PROXY=1 HTTP_PROXY=http://127.0.0.1:4180` and
`NODE_HOST=127.0.0.1`, so the node listens on loopback only. `node relay.ts hub` runs on orsat: it routes
streams by node id, connects streams for `q-orsat` to its own loopback (so the services check passes
unchanged), and serves the gateway the same CONNECT proxy. `RELAY_KEY` is the shared secret checked when a
WebSocket opens. Lab code: no TLS of its own, no per-stream flow control.

## Results on a Mac, 2026-12-08 (Docker Desktop 28.3.2, arm64)

Medians of per-pair warm GET /status times at base latency; "direct" and "relayed" from router byte counts,
ping, and `netbird status`. All three ran the refresh job to completion in every step.

| | relay (campus tcp443) | Nebula (campus symmetric) | Nebula (campus tcp443) | NetBird self-hosted (campus tcp443) |
|---|---|---|---|---|
| Campus boards join | yes | yes, relayed | no: UDP blocked, never reach the lighthouse | yes, relayed over TCP 443 |
| Home to home | 313 ms, via orsat | 45 ms, direct | 13 ms ping, direct | 46 ms, direct |
| Home to campus | 323 ms, via orsat | 319 ms, via orsat | unreachable | 322 ms, via relay |
| Orchestrator killed: next elected | 6.0 s | 5.2-5.9 s | not run | 6.4 s |
| orsat killed for 45 s | no orchestrator; boards reach no one | 3 home boards keep the orchestrator and commit; campus cut off | not run | same as Nebula |
