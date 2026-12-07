# Cluster

The cluster on one laptop. Each node is one process standing in for one Uno Q board, and talks to the others only over HTTP, so the same code can run on the boards later.

Every node runs a Raft peer, its copy of the task queue, and a worker. The Raft leader is called the orchestrator here and the followers are workers, since every node also runs steps. The orchestrator appends each queue change to its log and copies it to the others; a change counts once a majority has it, and every node applies it in the same order. If the orchestrator dies, the others elect a new one and nothing committed is lost.

- `raft.ts` the Raft peer: terms, elections, log replication, commit, snapshots and one-at-a-time membership changes
- `queue.ts` the queue Raft replicates: steps, claims, checkpoints, completions and job times
- `worker.ts` the work loop: claim a step, report progress in each heartbeat, finish it
- `node.ts` one node process: the three above, plus the HTTP routes the other nodes call
- `server.ts` the gateway on port 3003 for the Cluster view and Today. It starts and stops node processes, reads each node's Raft status and the orchestrator's queue, and passes requests on. It holds no queue itself

## Assistant plans

Besides the fixed refresh, the queue runs plans: a person's job split into stages of steps. `plan.ts` says what a scenario is, and `scenarios/` holds five, each with its own made-up demo dataset and skills (`student`, `engineer`, `hiring`, `business`, `research`). Each stage turns the outputs of the stage before into the next steps, so the orchestrator fans work out from what came back. A step carries a plain-English instruction with a 2–4 word label and an icon for the page, its params and, once done, its output; the board that ran it computes the output with the step's skill and sends it with `complete`, so it is in the log like everything else.

- The orchestrator hands each step to a board (`assignee`); a step whose board is down or busy can be taken by any idle board, and a dead board's step goes back with its checkpoint.
- Planning and merging steps (`role: "orchestrator"`) only the current orchestrator runs, so a new orchestrator picks them up after an election. Other plan steps never go to the orchestrator while another board is up.
- Stage functions run inside `apply` on every node, so they are pure: only step outputs and the dataset.

## Refresh fetching

Each fetch step of a refresh really loads its source, on whichever board claims it, and Today shows what the boards loaded.

- **Who it fetches as.** A refresh asked for by the app's own page (its `Origin` is `APP_URL`'s) carries a random handle for that browser. The gateway keeps which `sid` each handle stands for, in memory only, for 10 minutes, so a browser's sign-in never reaches the log or a board's disk. An automatic refresh, or one from anywhere else, fetches as nobody and loads nothing.
- **How a board fetches.** It asks the services for `GET /sources/:source?asker=<handle>`, and the gateway loads that source's list from its backend on loopback (ports 3001, 3002, 3004, 3005 and 3006, or `JIRA_PORT`, `SLACK_PORT`, `GITHUB_PORT`, `OUTLOOK_PORT` and `TEAMS_PORT`; not `PORT`, which hosts often set to the gateway's own) with that browser's cookie. The board reports how many items came back, or the source's own reason it could not ("Slack is not connected. Connect Slack."). Only that sentence and the count go in the log; the board counts the items and drops them.
- **When a board dies mid-fetch.** Its step goes back in the queue like any other, and the board that takes it fetches again: a read is safe to repeat.
- **How Today gets the lists.** The gateway keeps each list a board loaded, in memory and for the same 10 minutes, under the refresh's job. When the job is done, Today asks `POST /api/cluster/refresh/:job/:source` for each source, and only the browser that asked for the refresh gets an answer. A list the gateway does not have (the board's fetch failed, the refresh was automatic, the gateway restarted) Today loads itself, as it does whenever the cluster is down. The first load when the app opens is also Today's own, since it cannot wait for a refresh.

## Run it

```
./scripts/start-cluster.sh
```

That starts the gateway and nodes Q-01 to Q-03 (`CLUSTER_NODES=3`) with auto refresh on (`CLUSTER_AUTO=1`). Each node saves its Raft term, vote and log to `CLUSTER_DATA` (a folder in the system temp dir by default), so restarting the cluster picks up where it was, with every node it had then. Delete that folder to start empty.

Kill a node from a terminal the way a board loses power:

```
./scripts/kill-worker.sh Q-02
```

## What happens when

- **A node dies mid-step.** The orchestrator stops hearing from it, and after `LEASE_MS` (2 s) puts its step back in the queue. The next node starts from the last checkpoint the dead one reported, not from zero.
- **The orchestrator dies.** The others stop getting its heartbeats, one times out (1.5 to 3 s, random), asks for votes and becomes the new orchestrator for a higher term. Work pauses for that long and then carries on. A node only votes for a candidate whose log has everything it has, so the new orchestrator has every committed change.
- **Most nodes die, or the orchestrator is cut off from them.** Nothing can commit without a majority. If a majority has not answered the orchestrator within the longest election timeout (3 s here, 8 s on the boards), it steps down, so the cluster shows no orchestrator instead of one that cannot do anything, and Today loads the sources itself. Once enough nodes are back, one is elected and the work carries on.
- **Remove.** The node finishes its step, leaves the queue, then takes itself out of the members through the log.
- **Add.** A new node starts empty and the orchestrator adds it to the members through the log, then sends it everything.
- **Every node restarts.** Each one reloads what it saved; they elect an orchestrator, which replays the log once its first entry commits.

## Real boards

With `CLUSTER_BOARDS` set (say `q-sanyam`), the gateway runs the real Uno Q boards instead of starting its own nodes. The boards and the gateway share a private tailnet, so each board is reached by name, `http://q-<name>:4101`.

- **Joining.** A board runs one command, shown under **Connect a board** on the Cluster page: `curl -fsSL <app>/api/cluster/join.sh | sh -s -- <name> <tailnet auth key>`. The script needs only Docker, which App Lab already runs. It starts the board's own Tailscale container and a `node:24-slim` container running `node.ts` in that container's network, so the node is reachable only on the tailnet. A board with nothing saved asks the app who is in the cluster and joins them, or starts the cluster if nobody is there. A board with a saved log rejoins as it was.
- **Kill and Restart** power a board off and on (`POST /power` on the node). It stops answering and drops its step, as if unplugged. Unlike pulling the real plug, it keeps what it had in memory, so an orchestrator powered on before another was elected is still the orchestrator, and gives every node a fresh lease.
- **Services.** Besides the cluster API, the gateway serves what every node can query, on port 4100 (`SERVICES_URL` on a board, over the tailnet only): the model (`POST /llm`, since boards have no key) and the demo company's mail (`/mail/inbox`, `/mail/messages/:id`), calendar (`/calendar/events`) and hiring req (`/hiring/role`), from `scenarios/data/interviews.json`, and each source's list in a refresh (`/sources/:source`). Boards do not get that file; they ask for what they need (`services.ts`).
- **The demo** (`scenarios/interviews.ts`, the Assistant's first card): a hiring manager's inbox of 77 made-up emails (31 applications with resumes, availability replies, withdrawals, referrals, a duplicate, a phishing email and everyday noise) and the panel's calendar. The orchestrator opens the inbox and splits it five ways; each board fetches its emails and reads them with the model four at a time, reporting real progress, what it found so far and a checkpoint (the emails it has read), so a board that takes over a dead board's share starts after them. The orchestrator then merges and ranks the applicants in code and books the best six around the calendar; each board writes one invite, streamed onto the page; the orchestrator writes the report. **Open the demo inbox** on the page shows the data. A run takes about a minute.
- **The live job** (`scenarios/ask.ts`): anything a person types, split into up to five parts the boards work at once, then combined.
- Raft needs a majority, so a failover needs at least three boards.
- **Testing on boards.** `node --test tests/integration/boards.test.ts` (needs Docker; CI runs it) starts three boards the way `join.sh` does, with its image, command and settings read from `join.sh` and the code from `/api/cluster/code.tgz`, and runs a refresh across them, a board losing power mid-fetch included. Tailscale is the one stand-in: a network with tailnet addresses and about 200 ms a round trip. They run on the machine's own architecture rather than the Uno Q's arm64.

The model runs on GCP. The gateway signs in with the service account in `GCP_AI_KEY` (see `backend/.env.example`). With `GCP_AI_ARMOR` set, the gateway sends each prompt and reply through a Model Armor template and fails the call if the template flags it or can't be reached.

## Gateway routes

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/cluster/state` | The queue, recent jobs and events, and each node's Raft status |
| POST | `/api/cluster/refresh` | Queue one morning refresh: a fetch for each of Jira, Slack, GitHub, Outlook and Teams, then a ranking step that waits for them |
| POST | `/api/cluster/refresh/:job/:source` | The list the boards loaded from one source in that refresh, for the browser that asked for it |
| GET/POST | `/api/cluster/reminders` | Read or save reminders for the current browser session; each session is limited to 100 reminders and the replicated queue to 10,000 total. Saves and clears prune reminders older than 180 days or more than 30 days past due |
| POST | `/api/cluster/reminders/clear` | `{ "id": "teams:<message-id>" }` clears a reminder |
| POST | `/api/today/rank` | Rank up to 2,000 Today items for a connected browser session; the gateway compares leading items across batches of at most 100, interleaves the remainder by within-batch rank, and limits each session to six requests per minute |
| POST | `/api/cluster/auto` | `{ "on": true }` starts the next refresh shortly after each one finishes |
| POST | `/api/cluster/nodes` | Add the next unused node, up to six. With every node down, start the saved members again |
| POST | `/api/cluster/nodes/:id/start` | Restart a dead node from what it saved |
| POST | `/api/cluster/nodes/:id/kill` | SIGKILL a node, like a board losing power |
| POST | `/api/cluster/nodes/:id/remove` | Remove a node after its current step |
| POST | `/api/cluster/restart` | Kill every node, then start them all again |
| GET | `/api/assistant/scenarios` | The demo scenarios: who each is for, its prompt, its demo data and its stages |
| POST | `/api/assistant/run` | `{ "scenario": "student", "prompt": "...", "pace": "normal" }` queues that scenario's plan. Auto refresh waits while it runs |
| POST | `/api/assistant/stop` | `{ "job": "J-4" }` stops a running plan: its unfinished steps are dropped |

Timings, all in milliseconds: `WORK_MS` (3000 per step), `LEASE_MS` (2000), `RAFT_HEARTBEAT_MS` (300), `RAFT_ELECTION_MIN_MS` and `RAFT_ELECTION_MAX_MS` (1500 and 3000), `RAFT_SEND_TIMEOUT_MS` (500). Real boards talk through Tailscale relays at 150 to 350 ms a round trip, so `join.sh` gives them 6000, 500, 4000 to 8000 and 30000 (a board that fell behind is sent the whole queue in one message, which can take many seconds through a relay): failover takes a few seconds longer than on one laptop, and does not fail on a slow message.

## Tests

```
cd backend/cluster && npm test
node --test tests/integration/cluster.test.ts   # from the repo root, real node processes
```
