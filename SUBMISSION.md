# SnapDragons

CS 620 capstone, Qualcomm Team 1. A work assistant that pulls your Jira, Slack, GitHub, Outlook, Teams and Notion work into one place, and runs its jobs on a small cluster of Arduino Uno Q boards that keeps going when a board loses power.

- Repository: https://github.com/Capstone-Qualcomm/snapdragons
- Live app: https://qualcomm.sanyamgarg.com/snapdragons/

## Set-up

You need Node 22.18 or newer and a bash shell (on Windows, Git Bash works). The backends have no npm dependencies; only the frontend does.

1. Clone the repository and install the frontend:
   ```
   git clone https://github.com/Capstone-Qualcomm/snapdragons.git
   cd snapdragons/frontend && npm install && cd ..
   ```
2. Copy `backend/.env.example` to `backend/.env` and fill it in. Each source needs its own OAuth app; the steps for each are in `backend/jira/README.md`, `backend/slack/README.md`, `backend/github/README.md`, `backend/outlook/README.md`, `backend/teams/README.md` and `backend/notion/README.md`. You only need the sources you want to try. The model settings (`GCP_AI_*`) are needed for the Assistant and for ranking Today with the model; without them Today falls back to its local ranking. You can point `AI_ENDPOINT` and `AI_MODEL` at any OpenAI-compatible server (llama.cpp, Ollama, vLLM) instead of GCP.
3. Start the source backends and the app:
   ```
   ./scripts/start-dev.sh
   ```
   Open http://localhost:5173/snapdragons/ and connect your accounts on the Connections page.
4. In a second terminal, start the cluster (a gateway on port 3003 and three node processes standing in for three boards):
   ```
   ./scripts/start-cluster.sh
   ```
5. To watch failover, kill a node while it works: `./scripts/kill-worker.sh Q-02`. The Cluster page shows the step moving to another node, and a new orchestrator being elected if Q-02 was the orchestrator.
6. To run every test (backend, integration and frontend): `bash tests/local_tests.sh`. Pull requests run the same tests on GitHub.

To run the cluster on real Uno Q boards instead of local processes, set `CLUSTER_BOARDS` on the gateway and run the join command shown under **Connect a board** on the Cluster page on each board. It needs only Docker, which App Lab already runs. See `backend/cluster/README.md` and `docs/networking.md`.

## How the code works

The app has five pages:

- **Today** lists open work from Slack, Jira, GitHub, Outlook and Teams in one table, ranked by what needs you first. You can reply, comment, change a Jira ticket, delete an email, mark items done and set reminders without leaving the page.
- **Documents** shows your Notion pages.
- **Assistant** takes a typed request and runs it as a job on the boards. It also has demo scenarios on made-up data, such as a hiring manager's inbox of 77 emails that the boards split up, read and turn into interview invites.
- **Cluster** shows each board, the queue and what each board is doing, with buttons to kill, restart, add and remove boards.
- **Connections** is where you sign in to each source.

The code is in three parts:

- `frontend/` is the React and Vite app.
- `backend/jira/`, `backend/slack/`, `backend/github/`, `backend/outlook/`, `backend/teams/` and `backend/notion/` each handle one source's OAuth sign-in and API calls, on ports 3001 to 3007. Every connection has the same server, auth and API files, and shared code is in `backend/*.mts`.
- `backend/cluster/` is the cluster. Each board runs a Raft peer, its copy of the task queue and a worker. The Raft leader (the orchestrator) adds every queue change to a log and copies it to the other boards. A change counts once a majority has it, so if a board dies, its step goes back in the queue with its last checkpoint, and if the orchestrator dies, the others elect a new one without losing anything committed. The gateway (`server.ts`) starts and stops the nodes, serves the API the app calls and calls the model for the boards, since the boards hold no keys.

A refresh of Today is a cluster job: one board fetches each source at the same time, then a ranking step waits for all of them. The ranking is split up too: the boards divide the list into batches of 100 items, each board asks the model to rank its batch, and the orchestrator merges the batches into one order. Assistant requests are agent jobs. A board asks the model for the next step, runs read tools against your connected apps, and commits each turn to the log, so a board that takes over a dead board's job starts after the last finished turn. When the model wants to change something (send an email, update a ticket), the job stops and waits for you to approve it on the page, and the gateway carries out the change at most once.

The model runs on GCP. Every prompt and reply can be screened by a Model Armor template (`GCP_AI_ARMOR`).

## What works and what doesn't

Works:

- Sign-in and reading for all six sources: Jira, Slack, GitHub, Outlook, Teams and Notion.
- Actions from Today: Jira status, description and story point changes; GitHub comments; Outlook replies and deletes; Slack and Teams messages; marking items done; reminders.
- Agent tools that read all six sources, and writes that need your approval first: Jira (create, update, comment), GitHub (create, update, comment), Outlook (reply, send, forward, delete, mark, move), Slack and Teams (send) and Notion (create page, append, comment).
- Cross-source actions such as turning a Notion page into Jira tickets, or drafting a Slack reply from a Notion page.
- The cluster on one laptop and on real Uno Q boards: refreshes and jobs split across boards, a board can be killed mid-step and its work resumes from its checkpoint, and a new orchestrator takes over when the old one dies.

Doesn't work, or has limits:

- The boards cannot run the model. Every model call goes through the gateway to GCP (or your own model server).
- Failover needs at least three boards, since Raft needs a majority. With most boards down, the cluster stops and Today loads the sources itself.
- The gateway keeps some state only in memory: the lists boards loaded for a refresh, and an agent job's access to your apps. A gateway restart loses them. Today then loads each source itself, and a running agent job's tool calls are refused.
- Teams works only with Microsoft work or school accounts, and some organizations need an admin to approve the app. Outlook shows unread mail from the last 72 hours only.
- Today waits a fixed 30 seconds for a refresh before loading the sources itself, and when it opens and starts a refresh, each source is loaded twice (once by the page, once by the boards).
- A streamed model reply is checked by Model Armor only after it has finished, so a blocked reply has already been shown.

## What we would work on next

- More connections, and more of what each connection can change. Slack and Teams can only send messages today; Jira, GitHub and Notion could take more kinds of edits.
- Keep the gateway's in-memory state somewhere that survives a restart.
- Follow a refresh's progress on Today instead of waiting a fixed 30 seconds, and stop loading each source twice.
- Run a small model on the boards themselves, so simple jobs don't need GCP.
