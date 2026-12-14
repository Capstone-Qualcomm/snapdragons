import { BoardsTable, Failover } from "./Boards";
import { stalled, waitingFor } from "./cluster";
import type { ClusterState } from "./cluster";
import "./Cluster.css";

// The boards and what each is doing. The commands that act on them are in Board commands.
export function ClusterPanel({ cluster, failed, lastSeen }: { cluster: ClusterState | null; failed: boolean; lastSeen?: Record<string, number> }) {
  const nodes = cluster?.nodes ?? [];
  const up = nodes.filter((node) => node.up).length;
  const stuck = cluster && stalled(cluster);

  return (
    <section className="panel" id="cluster" aria-labelledby="cluster-title">
      <header className="panel-head">
        <h2 id="cluster-title">Boards</h2>
        {cluster && <span className="panel-meta"><b className="num">{up} of {nodes.length}</b> boards online</span>}
      </header>
      {failed && (
        <div className="error-banner" role="alert">
          <p>{cluster ? "The cluster is not reachable. Showing the last received state." : "The cluster is not reachable."}</p>
        </div>
      )}
      {stuck && (
        <p className="notice" role="status">
          <strong>No orchestrator.</strong> {stuck.up} of {stuck.members} boards are up, and electing one takes {stuck.needed}. Waiting for {waitingFor(stuck)}: restart one in Board commands.
        </p>
      )}
      {cluster && <Failover cluster={cluster} />}
      {cluster && <BoardsTable cluster={cluster} lastSeen={lastSeen} />}
    </section>
  );
}
