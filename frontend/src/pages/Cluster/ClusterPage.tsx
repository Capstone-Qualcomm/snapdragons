import { ago, Stat } from "../../components/ui";
import { Activity } from "./Activity";
import { BoardCommands } from "./BoardCommands";
import { handoffs } from "./Boards";
import { boardName, lastRefresh, refreshes, send, stalled, waitingFor } from "./cluster";
import type { ClusterState } from "./cluster";
import { ClusterPanel } from "./ClusterPanel";
import { RefreshChart } from "./Refresh";
import { Timeline } from "./Timeline";

// The boards: who is up, who is orchestrator, what each is doing, how long refreshes take, and what happened.
export function ClusterPage({ cluster, failed, reload, serverNow, lastSeen }: { cluster: ClusterState | null; failed: boolean; reload: () => Promise<void>; serverNow: () => number; lastSeen?: Record<string, number> }) {
  async function run(path: string, body?: unknown) {
    const error = await send(path, body);
    void reload();
    return error;
  }

  const offset = serverNow() - Date.now();
  const now = Date.now() + offset;
  const nodes = cluster?.nodes ?? [];
  const up = nodes.filter((node) => node.up).length;
  const last = lastRefresh(cluster);
  const term = cluster?.terms.at(-1);
  const stuck = cluster && stalled(cluster);
  // Steps another board picked up from a board that went down, newest first. A lost step still in the
  // queue, or claimed again by the same board, has not moved.
  const moved = cluster ? handoffs(cluster).filter((handoff) => handoff.next && handoff.next.worker !== handoff.lost.worker) : [];
  // Before the first answer the cluster is only unreachable once a poll has failed.
  const missing = failed ? "Cluster not reachable" : "Connecting…";

  return (
    <div className="page">
      <header className="page-head">
        <div className="page-title">
          <h1>Cluster</h1>
          <p className="lede">The Arduino Uno Q boards doing the work. One is orchestrator and hands out the steps; when a board dies, another board carries its step on from the last checkpoint.</p>
        </div>
      </header>

      <ul className="stats" aria-label="Summary">
        <Stat label="Boards online" value={cluster ? `${up} / ${nodes.length}` : "—"} note={!cluster ? missing : up === nodes.length ? "All boards up" : `${nodes.length - up} down`} tone={cluster && up < nodes.length ? "is-bad" : ""} />
        <Stat
          label="Orchestrator"
          value={cluster?.orchestrator ? boardName(cluster.orchestrator) : cluster ? "None" : "—"}
          note={cluster?.orchestrator ? (term ? `Elected ${ago(now - term.at)}` : "Hands out the steps") : stuck ? `Waiting for ${waitingFor(stuck)}` : cluster ? "Boards are electing one" : missing}
          tone={cluster && !cluster.orchestrator ? "is-warn" : ""}
        />
        <Stat
          label="Steps moved"
          value={cluster ? String(moved.length) : "—"}
          note={moved[0] ? `Last: ${boardName(moved[0].lost.worker)} → ${moved[0].next ? boardName(moved[0].next.worker) : "the queue"}` : "After a board died"}
          tone={moved[0] && now - (moved[0].lost.end ?? moved[0].lost.heardAt) < 5 * 60_000 ? "is-ember" : ""}
        />
        <Stat label="Last refresh" value={last ? `${((last.doneAt! - last.queuedAt) / 1000).toFixed(1)} s` : "—"} note={last ? `On ${last.nodes} ${last.nodes === 1 ? "board" : "boards"}, ${ago(now - last.doneAt!)}` : "None finished yet"} />
        <Stat label="Steps done" value={cluster ? String(cluster.workers.reduce((sum, worker) => sum + worker.done, 0)) : "—"} note="Since each board joined" />
      </ul>

      <div className="page-body">
        <ClusterPanel cluster={cluster} failed={failed} lastSeen={lastSeen} />
        <BoardCommands cluster={cluster} run={run} />
        {cluster && <Timeline cluster={cluster} serverNow={serverNow} />}
        {cluster && (
          <div className="pair">
            <RefreshChart jobs={refreshes(cluster.jobs)} offset={offset} />
            <Activity events={cluster.events} tasks={cluster.tasks} offset={offset} />
          </div>
        )}
      </div>
    </div>
  );
}
