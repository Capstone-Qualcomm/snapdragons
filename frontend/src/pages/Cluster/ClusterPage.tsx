import { ago, Stat } from "../../components/ui";
import { Activity } from "./Activity";
import { BoardCommands } from "./BoardCommands";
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
  // Before the first answer the cluster is only unreachable once a poll has failed.
  const missing = failed ? "Cluster not reachable" : "Connecting…";

  return (
    <div className="page">
      <header className="page-head">
        <div className="page-title">
          <h1>Cluster</h1>
          <p className="lede">The Arduino Uno Q boards doing the work. One leads as orchestrator; if it dies, the rest elect another.</p>
        </div>
      </header>

      <ul className="stats is-4" aria-label="Summary">
        <Stat label="Boards online" value={cluster ? `${up} / ${nodes.length}` : "—"} note={!cluster ? missing : up === nodes.length ? "All boards up" : `${nodes.length - up} down`} tone={cluster && up < nodes.length ? "is-bad" : ""} />
        <Stat
          label="Orchestrator"
          value={cluster?.orchestrator ? boardName(cluster.orchestrator) : cluster ? "None" : "—"}
          note={cluster?.orchestrator ? (term ? `Elected ${ago(now - term.at)}` : "Hands out the steps") : stuck ? `Waiting for ${waitingFor(stuck)}` : cluster ? "Boards are electing one" : missing}
          tone={cluster && !cluster.orchestrator ? "is-warn" : ""}
        />
        <Stat label="Last refresh" value={last ? `${((last.doneAt! - last.queuedAt) / 1000).toFixed(1)} s` : "—"} note={last ? `On ${last.nodes} ${last.nodes === 1 ? "board" : "boards"}, ${ago(now - last.doneAt!)}` : "None finished yet"} />
        <Stat label="Steps done" value={cluster ? String(cluster.workers.reduce((sum, worker) => sum + worker.done, 0)) : "—"} note="Since each board joined" />
      </ul>

      <div className="page-body">
        <BoardCommands cluster={cluster} run={run} />
        <ClusterPanel cluster={cluster} failed={failed} lastSeen={lastSeen} />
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
