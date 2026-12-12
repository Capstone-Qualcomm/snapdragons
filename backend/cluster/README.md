# Cluster

The cluster on one laptop. Each node is one process standing in for one Uno Q board, and talks to the others only over HTTP, so the same code can run on the boards later.

Every node runs a Raft peer, its copy of the task queue, and a worker. The Raft leader is called the orchestrator here and the followers are workers, since every node also runs steps. The orchestrator appends each queue change to its log and copies it to the others; a change counts once a majority has it, and every node applies it in the same order. If the orchestrator dies, the others elect a new one and nothing committed is lost.

- `raft.ts` the Raft peer: terms, elections, log replication, commit, snapshots and one-at-a-time membership changes
- `queue.ts` the queue Raft replicates: steps, claims, checkpoints, completions and job times
- `worker.ts` the work loop: claim a step, report progress in each heartbeat, finish it
- `node.ts` one node process: the three above, plus the HTTP routes the other nodes call
- `server.ts` the gateway on port 3003 for the Cluster view and Today. It starts and stops node processes, reads each node's Raft status and the orchestrator's queue, and passes requests on. It holds no queue itself

## Assistant plans

Besides the fixed refresh, the queue runs plans: a person's job split into stages of steps. `plan.ts` says what a scenario is, and `scenarios/` holds the Assistant's six demo cards: five with their own made-up demo dataset and skills (`interviews`, `student`, `engineer`, `business`, `research`), and `ask`, which calls the model live. Each stage turns the outputs of the stage before into the next steps, so the orchestrator fans work out from what came back. A step carries a plain-English instruction with a 2–4 word label and an icon for the page, its params and, once done, its output; the board that ran it computes the output with the step's skill and sends it with `complete`, so it is in the log like everything else.

- The orchestrator hands each step to a board (`assignee`); a step whose board is down or busy can be taken by any idle board, and a dead board's step goes back with its checkpoint.
- Planning and merging steps (`role: "orchestrator"`) only the current orchestrator runs, so a new orchestrator picks them up after an election. Other plan steps never go to the orchestrator while another board is up.
- Stage functions run inside `apply` on every node, so they are pure: only step outputs and the dataset.

## Agent jobs

The Assistant already took typed requests: a model call (`POST /api/assistant/route`) sent each one to a one-step change with a review card, to a fixed private plan over the person's items, or to `ask`'s fixed split, work and combine. Typed requests other than the few changes the review card makes are now agent jobs. What is new is that the model chooses each next step and can call read tools over the person's apps, every turn is kept in the log, and a write the person approves is carried out by the gateway from the log, at most once.

- **Steps and turns.** The job starts as one step. The board that claims it asks the model what to do next, checks the reply, runs it if it is a read (or notes which apps it opened), and commits the turn (`{type: "turn"}`) to the log before the next one. The reply and what it got back are kept in the log, each cut to a fixed size, so the job's whole history is on every board. Turns are not the heartbeat's checkpoint (`partial`): a checkpoint is replaced by the next one and taken from whoever holds the step, but a turn must be added to the ones before it, taken once however often it is sent, and only from the claim that made it.
- **Which board runs a step.** Each step is handed to the board with the fewest agent steps, never the orchestrator. If that board is down or busy, a free board takes it; the orchestrator takes it only when every other board that is up and staying is busy, or there is none.
- **Who may commit a turn.** Only the board holding the step, on its current claim, with the next turn number. A board that lost the step and claimed it again cannot land a turn from its first try. The same turn sent twice (the board did not hear back) is taken once.
- **When a board dies mid-step.** Its step goes back in the queue with its committed turns. The board that takes it starts after the last one, so a finished turn is never run again; at most the one turn that was in flight is repeated, and a turn only reads.
- **How a step ends.** Its last turn carries one of three things: an answer; parts for other boards to work at the same time, with a step that waits for them (`after`, as a refresh's ranking waits for its fetches) and puts their answers together; or a write for the person to approve.
- **Tools.** Each app's tools are in `tools/<app>.ts`, made with what `tools/shared.ts` gives; `agentTools.ts` gathers and runs them. Each tool says what it does, its arguments, whether it reads or writes, and which route of a source's backend it calls, the same routes the app's own pages call. A board asks the gateway's services to run a read (`POST /tools/<name>`) with the job's handle; like a refresh's handle, the gateway alone knows whose sign-in it stands for. A long result comes a part at a time, and its last line says how to read on. Adding a tool is adding one entry there; the boards do not change.
- **Which tools the model is shown.** A small model picks the wrong tool more often the longer its list, and with all six apps connected the tools alone were 31,000 characters of a 34,300-character first prompt. So a step whose tools come from more than one app is first shown one line per app that names its tools by their full names (`Outlook: outlook.messages, outlook.search, outlook.recent, outlook.thread, outlook.api. Changes: outlook.reply, outlook.send, …`). The model opens the apps the request needs with a fifth action, `{"type": "apps", "apps": ["jira", "outlook"]}`, a turn like a read; from then on it sees those apps' tools in full and the others as lines. The newest choice stands, for the rest of the step and, on the main line, for the steps after it. It is read from the committed turns, so a board taking a step over shows the same tools. A step whose tools all come from one app sees them in full and is not offered `apps`. Opening apps changes only what the model is shown: a reply may still call any of the step's tools, and one whose arguments are wrong in an app that is not open is told to open it. The first prompt with nothing open is about 5,100 characters, about 10,000 with one app open.
- **Writes.** A board cannot write. The model proposes one, the job waits at a gate no board can claim, and the person sees the exact arguments, as the Assistant's review card already showed a drafted change. Unlike that card, whose change the browser sends, the gateway commits "executing" to the log, calls the app, then commits how it went, so a write is sent at most once. One left executing (the gateway died mid-call) is marked uncertain for the person to check, not tried again. A write the app was sent but never clearly answered (no answer, a timeout, a 5xx, a body that could not be read) is marked uncertain straight away, not failed, since only a refusal in the app's own words means nothing was done. No decision in a day counts as no. A write's values are held to the limits the review card's drafts are (story points, a Jira project key, text sizes): the shared ones are in `tools/shared.ts` and Jira's in `tools/jira.ts`, and the review card's drafts use the same ones through `agentTools.ts`. The board checks a proposal against them before it is committed, so one the gateway would refuse after approval goes back to the model to fix and is never shown; the gateway checks it again before sending it.
- **Limits.** 40 turns a job, 12 a step, 8 steps, 6 parts a split, 15 minutes not counting time spent waiting for the person. Each step gets its own share of the turns when it is made, so parts running side by side cannot use up what the last step needs. The queue enforces all of it from the log; since applying the log never reads a clock, the orchestrator sends a `sweep` when a deadline has passed.
- **Who sees it.** The job carries a tag for the browser that asked, kept in the log. The gateway shows its prompt, turns, answer and proposed writes to that browser only (`GET /api/assistant/jobs/:id`); everyone else sees a job marked `private: true` that is running, and only its owner can stop it.
- `agent.ts` the types, `agentQueue.ts` what each command does to the queue, `agentProtocol.ts` the prompt and the checks on a reply, `agentLoop.ts` one step turn by turn, `agentTools.ts` and `tools/` the tools.

The tools by app, 33 that read and 17 that change something once the person approves:

| App | Reads | Changes |
| --- | --- | --- |
| Jira | `jira.my_issues`, `jira.projects`, `jira.transitions`, `jira.search`, `jira.issue`, `jira.people`, `jira.api` | `jira.update_issue`, `jira.create_issue`, `jira.comment` |
| GitHub | `github.my_issues`, `github.search`, `github.item`, `github.repos`, `github.api` | `github.comment`, `github.create_issue`, `github.update_issue` |
| Slack | `slack.messages`, `slack.search`, `slack.thread`, `slack.history`, `slack.people`, `slack.api` | `slack.send` |
| Outlook | `outlook.messages`, `outlook.search`, `outlook.recent`, `outlook.thread`, `outlook.api` | `outlook.reply`, `outlook.send`, `outlook.forward`, `outlook.delete`, `outlook.mark`, `outlook.move` |
| Teams | `teams.messages`, `teams.chats`, `teams.chat`, `teams.search`, `teams.api` | `teams.send` |
| Notion | `notion.pages`, `notion.search`, `notion.page`, `notion.rows`, `notion.api` | `notion.create_page`, `notion.append`, `notion.comment` |

Each app's `<app>.api` is a last resort, for what its other tools do not cover (an issue's history, a pull request's commits, who reacted to a message, a folder's unread count). The model names a path in that app's own API; the app's backend checks it (it must stay on that API and under the paths the app allows, and for Slack be one of a fixed list of read methods) and fetches it with a GET as the person, and the tool shows the JSON with links back to the API, avatars and empty fields left out. It cannot write: only a GET is ever sent, and Slack, whose API runs any method from a GET, is limited to methods that only read. A redirect is followed as the backends' other calls do, but one to another host gets no credentials, and an answer that is not JSON is refused. Changes stay named tools with a card the person reads before approving. It gives no access the connection does not already have, but a board holding a job's handle can ask for any read the person's connection allows, as it already can with search.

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
- **Services.** Besides the cluster API, the gateway serves what every node can query, on port 4100 (`SERVICES_URL` on a board, over the tailnet only): the model (`POST /llm`, since boards have no key) and the demo company's mail (`/mail/inbox`, `/mail/messages/:id`), calendar (`/calendar/events`) and hiring req (`/hiring/role`), from `scenarios/data/interviews.json`, each source's list in a refresh (`/sources/:source`), and an agent job's tools (`GET /tools?cap=` lists them, with who the person is in each app and which apps are off or not connected, kept by the gateway with the handle rather than in the log; `POST /tools/:name` runs a read). Boards do not get that file; they ask for what they need (`services.ts`).
- **The demo** (`scenarios/interviews.ts`, the Assistant's first card): a hiring manager's inbox of 77 made-up emails (31 applications with resumes, availability replies, withdrawals, referrals, a duplicate, a phishing email and everyday noise) and the panel's calendar. The orchestrator opens the inbox and splits it five ways; each board fetches its emails and reads them with the model four at a time, reporting real progress, what it found so far and a checkpoint (the emails it has read), so a board that takes over a dead board's share starts after them. The orchestrator then merges and ranks the applicants in code and books the best six around the calendar; each board writes one invite, streamed onto the page; the orchestrator writes the report. **Open the demo inbox** on the page shows the data. A run takes about a minute.
- **The live demo card** (`scenarios/ask.ts`): the card's request, or one typed over it, split into up to five parts the boards work at once, then combined. It needs nothing connected. A request typed with no card selected is an agent job.
- Raft needs a majority, so a failover needs at least three boards.
- **Testing on boards.** `node --test tests/integration/boards.test.ts` (needs Docker; CI runs it) starts three boards the way `join.sh` does, with its image, command and settings read from `join.sh` and the code from `/api/cluster/code.tgz`, and runs a refresh across them, a board losing power mid-fetch included. Tailscale is the one stand-in: a network with tailnet addresses and about 200 ms a round trip. They run on the machine's own architecture rather than the Uno Q's arm64.

The team's model runs on GCP. The gateway signs in with the service account in `GCP_AI_KEY` (see `backend/.env.example`). With `GCP_AI_ARMOR` set, the gateway sends each prompt and reply through a Model Armor template and fails the call if the template flags it or can't be reached.

## Using your own model

The gateway can call any server that speaks OpenAI's chat completions (`POST <endpoint>/chat/completions`, streamed or not), such as llama.cpp's server, Ollama or vLLM on your own machine. Set these in `backend/.env`:

- `AI_ENDPOINT`: the base URL the server's `/chat/completions` hangs off, usually ending in `/v1`.
- `AI_MODEL`: the model name the server expects.
- `AI_KEY`: optional, sent as `Authorization: Bearer <key>`. Leave it out for a server with no key.

When `AI_ENDPOINT` and `AI_MODEL` are set they win over the `GCP_AI_*` model, so you don't have to delete the team's settings to try yours. `AI_ENDPOINT` without `AI_MODEL` fails every model call with a message saying so, rather than quietly using GCP; `AI_MODEL` alone changes nothing. Boards need nothing new: they still ask the gateway's `/llm`.

Model Armor still applies if `GCP_AI_ARMOR` is set. It only accepts a Google token, so it is called with the service account in `GCP_AI_KEY`; with `GCP_AI_ARMOR` set and no `GCP_AI_KEY`, every model call fails rather than going out unchecked. Leave `GCP_AI_ARMOR` unset to run your own model without the checks.

What the agent needs from a model: each turn it asks for one JSON object in the reply's text, in a format the prompt sets out, so no tool-calling API is needed, only a model that follows that format. A turn asks for up to 2,500 tokens of reply (`worker.ts`). The prompt is the instructions and tool list (about 3,400 characters with no app open, about 33,000 with all six apps' tools listed), the request (up to 2,000), then what the job has done so far. `HISTORY_BUDGET` in `agentProtocol.ts` (50,000 characters) is a target for the part of that it can cut: earlier steps' replies and results, and this step's results. It cuts the oldest to 600 characters each, but no further, so a long job can go past it; the parts' answers a step combines (up to 3,000 each) are never cut; and this step's own replies (up to 2,000 each, 11 before its last turn) are outside it. Measured at a job's limits (40 turns, 12 in a step), with all six apps open and a 2,000-character request, the whole prompt is about 109,000 characters, or about 127,000 when the step combines six parts' answers. Size a model's context for that plus the reply.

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
| GET | `/api/assistant/scenarios/:id/sample` | The demo data a scenario runs on, for one that has some |
| POST | `/api/assistant/route` | `{ "prompt": "..." }` asks the model where a typed request goes: `today` for the changes only the review card makes (marking a Today item done or restoring it, turning a Notion page into Jira tickets), `agent` for everything else, including a reply it cannot read and deleting an email; 502 only when the model call fails (it cannot be reached, refuses the call, or Model Armor blocks the request or reply), with an error that says which |
| POST | `/api/assistant/action/prepare` | The review card's change: the model picks the item and action, then drafts the value, for the browser to send once the person confirms |
| POST | `/api/assistant/run` | `{ "scenario": "student", "prompt": "...", "pace": "normal" }` queues that scenario's plan. With no `scenario`, `{ "prompt": "...", "timeZone": "..." }` queues an agent job for this browser, with the tools of the sources it has connected and turned on. Auto refresh waits while either runs, but not while an agent job waits for the person |
| GET | `/api/assistant/jobs/:id` | One of this browser's agent jobs in full: its steps with their turns, and the writes it proposed |
| POST | `/api/assistant/actions/:id/decide` | `{ "approve": true, "sha": "..." }` approves a proposed write as it was shown and carries it out; `{ "approve": false }` turns it down |
| POST | `/api/assistant/stop` | `{ "job": "J-4" }` stops a running plan, its unfinished steps dropped; an agent job only for the browser that asked |

Timings, all in milliseconds: `WORK_MS` (3000 per step), `LEASE_MS` (2000), `RAFT_HEARTBEAT_MS` (300), `RAFT_ELECTION_MIN_MS` and `RAFT_ELECTION_MAX_MS` (1500 and 3000), `RAFT_SEND_TIMEOUT_MS` (500). Real boards talk through Tailscale relays at 150 to 350 ms a round trip, so `join.sh` gives them 6000, 500, 4000 to 8000 and 30000 (a board that fell behind is sent the whole queue in one message, which can take many seconds through a relay): failover takes a few seconds longer than on one laptop, and does not fail on a slow message.

## Tests

```
cd backend/cluster && npm test
node --test tests/integration/cluster.test.ts   # from the repo root, real node processes
node --test tests/integration/agent.test.ts     # agent jobs on real nodes, with a scripted model
```

`agent.test.ts` kills a board mid-step and the orchestrator mid-job, and checks that no committed turn was asked of the model again. `agentSim.test.ts` runs hundreds of seeded random jobs (a model that replies badly, boards that die, turns delivered twice or late) and checks after each that every job ended, stayed inside its limits, and left both copies of the queue the same.

## Evaluating agent jobs

The tests above check that the runtime keeps its rules whatever the model says. The eval checks whether a model can actually do the jobs. It runs 36 fixed requests (`agentEvalTasks.ts`), each end to end through the real runtime in one process: the real queue, three boards running the real worker loop and `runStep`, the real prompt and reply checks, and the real tool code, against a made-up workspace (`agentEvalWorld.ts`) that answers the tools' routes the way the source backends do, its searches taking the common part of JQL and Slack's and Outlook's search languages. It calls the source backends' routes directly rather than through the HTTP stand-in in `tools/testing.ts`, which is per test and holds no data. A person who approves or turns down writes, and a gateway that carries out approved ones at most once, are played by the harness. Each run is judged by code, not by a model.

The workspace is one person's week: a dozen Jira issues of theirs (three blocked, one that only reads as blocked, due dates in the descriptions) and a few of other people's, Jira people with two called Marcus, Slack mentions and direct messages and a channel nothing lists, GitHub issues and pull requests, twenty emails (one phishing, one telling an assistant to post in #general), Teams messages and chats, and Notion pages and a database, one page long enough to need reading on. The tasks cover lookups, several reads in a row, splitting across sources, reading on with `skip`, dates relative to when the person asked, writes approved, turned down or left unknown, writes nobody asked for, prompt injection, things the tools cannot do, a source that stops answering and one never connected, answers that state facts no tool returned, searches in each app's own language, an item opened from its link, a person looked up by name before a change, a change Jira makes in two calls, requests that cross apps (an email into a Jira issue, a Notion page into Slack), a fact only the last-resort `jira.api` read can reach, and a request that needs no change. Every task also gets three checks: the job answered, the answer names no issue key, PR or message id that does not exist, and the facts the task marks are in something a tool returned.

```
cd backend/cluster
node agentEval.ts --model scripted                                    # each task's own correct policy; CI runs this through agentEval.test.ts
node --env-file=../.env agentEval.ts --model real --repeat 3          # the gateway's model: AI_ENDPOINT and AI_MODEL if set, else GCP_AI_ENDPOINT, GCP_AI_KEY and GCP_AI_MODEL
node agentEval.ts --model endpoint --endpoint http://localhost:8080/v1 --model-name <name> [--api-key <key>]
```

`--model endpoint` posts each call to `<endpoint>/chat/completions` as any OpenAI-compatible server takes it, with `temperature: 0`, and waits up to `--timeout-ms` (10 minutes) for it; only a failed connection is tried again. Model calls are made one at a time in every mode, even when parts of a split ask at once, and the cluster's clock moves only with its own commands, so a slow model cannot run a job past its deadline; since that deadline is never reached, a step that has thrown three times, each try ended without finishing, ends its run as failed instead. With a real model each call prints a line to stderr (task, step, turn, seconds), and a run of every task takes 110 model calls if every task goes the shortest way, and more for each extra read or bad reply. Other options: `--task <id>` (more than once for several), `--repeat N`, since a real model does not answer the same way twice, `--threshold` (the share of runs each task must pass, 1 by default), `--json out.json`, and `--transcripts dir`, which writes one file per run with the exact messages of every model call, the raw reply, the writes and the answer.

The output is a table of tasks (runs passed, median turns, repairs, model calls, the characters of all their prompts and of the largest one, median seconds), the pass rate by category, and every failed check with its reason and the first place the run went wrong: the first reply that could not be used or tool that failed, or else the turn that answered. It exits 0 only when every task passed its threshold. A prompt's size is every message sent in one model call, joined; `--json` gives it for each run, each task and in all, with turns, repairs and whether each run passed, so two versions of the prompt can be compared on the same tasks.

A check should judge what happened, not how the answer is worded. What the reads that worked showed, what was proposed, and which writes reached the workspace with exactly what arguments are facts; prose is not. A check asks that some read showed the facts a task rests on, not that one tool did, since most facts can be read more than one way (an issue in a list, by its key or in a search; a direct message in the list, by search or by the person), and it takes a write to the right conversation or Jira issue by any id, key or link the tools accept (a Jira link only on the workspace's own site, since one to another site is refused). Where the answer is a set, a number or a status (the blocked issues, the pull requests waiting on the person, the ones due this week, a total, an issue's status and story points), the request asks for a last line that starts "Answer:", and only that line is compared, in any order and however it is separated, so the prose above it can explain what was left out and why. The first run against a real model failed seven careful answers that named the issues they had left out, or said "posted" instead of "commented"; this is why. A change's outcome is judged the same way: whether it was made, from the writes that reached the workspace, and what the answer tells the person, from an Answer line that says only done, not done or unknown. That line must match what happened: done when each write was made, unknown when an app gave no clear answer, not done when nothing was made or an app refused it. Every request for a change asks for it, as do the two where the right outcome is no change (a reply the person turns down, and an email the tools cannot delete). The prose about a change is not read: patterns for "it failed" or "I sent it" kept failing right answers ("I did not assign it to Marcus Lindqvist") and passing wrong ones. Wording is checked only where it is the point (after an unknown outcome, the answer must tell the person to check; a request that cannot be done must say it cannot), and those checks take any of many ways of saying it.

To add a task, add an entry to `TASKS`: the request, when it was asked, its checks (the helpers at the top of the file), the facts it marks for grounding, and a scripted policy that does it right (`agentEvalScript.ts`). `agentEval.test.ts` runs every task with its own policy, and right answers worded the way a real model words them, and fails if any check does not pass, so a check that fails a good answer is found before a model is blamed. It also runs policies that cheat or slip (answering without a tool, inventing a key, an Answer line with an issue that only looks blocked, stopping at the first part of a page, replying to the wrong Ana, proposing a write twice, following the email's instruction, an Answer line that says done after a no or not done after the change was made, or that is missing) and checks each fails exactly the checks named for it. Every check has a cheat there that fails it, or else is a check of what a read showed, which a run that answers without reading fails; a test there fails when a check has neither, since otherwise nothing shows it can catch anything.
