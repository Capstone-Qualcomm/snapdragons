import { Fragment, useState } from "react";
import type { CSSProperties } from "react";
import { ago, SourceLogo, stamp } from "../../components/ui";
import "./Boards.css";
import { boardName, majority, seconds, sourceOf, stalled, stepLabel, waitingFor } from "./cluster";
import type { ClusterState, RaftNode, Run, Task } from "./cluster";

type BoardState = "dead" | "left" | "joining" | "leaving" | "working" | "idle";

// What one board is doing right now, from the gateway's state.
export function boardOf(node: RaftNode, cluster: ClusterState) {
  const worker = cluster.workers.find((candidate) => candidate.id === node.id);
  const task = cluster.tasks.find((candidate) => candidate.status === "claimed" && candidate.worker === node.id);
  const state: BoardState = !node.up ? (node.member ? "dead" : "left") : !node.member ? "joining" : worker?.leaving ? "leaving" : task ? "working" : "idle";
  return { task, state, worker, isOrchestrator: node.id === cluster.orchestrator };
}

const status: Record<BoardState, { label: string; tone: string }> = {
  dead: { label: "Down", tone: "is-bad" },
  left: { label: "Removed", tone: "" },
  joining: { label: "Joining", tone: "is-warn" },
  leaving: { label: "Leaving", tone: "is-warn" },
  working: { label: "Online", tone: "is-ok" },
  idle: { label: "Online", tone: "is-ok" },
};

// The step a board lost when it went down, newest first, and who has it now.
export type Handoff = { task: Task; lost: Run; next: Run | null };

export function handoffs(cluster: ClusterState): Handoff[] {
  return cluster.tasks
    .flatMap((task) => task.runs.flatMap((run, index) => (run.outcome === "lost" ? [{ task, lost: run, next: task.runs[index + 1] ?? null }] : [])))
    .sort((a, b) => (b.lost.end ?? b.lost.heardAt) - (a.lost.end ?? a.lost.heardAt));
}

// The board that led before the current one, if it is down now.
function formerOrchestrator(cluster: ClusterState) {
  const terms = cluster.terms;
  const last = terms.at(-1);
  if (!last) return null;
  // No orchestrator now: the last one to lead is the former one.
  if (!cluster.orchestrator) return { id: last.orchestrator, next: null };
  const before = terms.at(-2);
  return before && before.orchestrator !== last.orchestrator ? { id: before.orchestrator, next: last } : null;
}

// The newest failover, if a board went down in the last five minutes: who died, what it was
// doing, where that step went, and who took over as orchestrator if it led.
export function Failover({ cluster }: { cluster: ClusterState }) {
  const newest = handoffs(cluster)[0];
  const at = newest ? newest.lost.end ?? newest.lost.heardAt : 0;
  if (!newest || cluster.now - at > 5 * 60_000) return null;
  const dead = boardName(newest.lost.worker);
  const step = `“${newest.task.label ?? newest.task.input}”`;
  const checkpoint = `${Math.round(newest.lost.to * 100)}%`;
  const former = formerOrchestrator(cluster);
  const led = former?.id === newest.lost.worker && former.next && former.next.at >= at ? former.next : null;
  return (
    <div className="failover" role="status">
      <span className="failover-mark" aria-hidden="true" />
      <p>
        <strong>{dead} went down {ago(cluster.now - at)}</strong> while running {step}.{" "}
        {newest.next
          ? <>{boardName(newest.next.worker)} picked it up at {checkpoint}, where {dead}’s last checkpoint left it.</>
          : <>The step goes back in the queue at {checkpoint} once {dead}’s lease runs out.</>}
        {led && <> {boardName(led.orchestrator)} was elected orchestrator {seconds(Math.max(0, led.at - at))} later.</>}
      </p>
    </div>
  );
}

// One row per board: whether it is up, its role, what it is doing, how much it
// has done and when it last answered. A board's Raft numbers open under it on a
// click. Commands for a board are in Board commands above.
export function BoardsTable({ cluster, lastSeen = {} }: { cluster: ClusterState; lastSeen?: Record<string, number> }) {
  const [open, setOpen] = useState<string | null>(null);
  // Only real boards reach the gateway through the relay; on one machine there is nothing to show.
  const links = cluster.nodes.some((node) => node.link);
  const columns = links ? 7 : 6;

  return (
    <table className="table boards-table" aria-label="Boards">
      <thead>
        <tr>
          <th>Board</th>
          <th>Status</th>
          <th>Role</th>
          <th>Current step</th>
          <th className="num">Steps done</th>
          <th className="num" title="When the gateway last got an answer from the board">Last seen</th>
          {links && <th>Link</th>}
        </tr>
      </thead>
      <tbody>
        {cluster.nodes.map((node) => (
          <Fragment key={node.id}>
            <BoardRow node={node} cluster={cluster} lastSeen={lastSeen} links={links} open={open === node.id} onToggle={() => setOpen(open === node.id ? null : node.id)} />
            {open === node.id && (
              <tr className="detail-row">
                <td colSpan={columns}>
                  <span className="raft">
                    <span>Network id {node.id}</span>
                    {node.up && (
                      <>
                        <span>term {node.term}</span>
                        <span>log {node.lastIndex}</span>
                        <span>commit {node.commitIndex}</span>
                        {node.quietFor != null && <span>heard from an orchestrator {quiet(node.quietFor)}</span>}
                      </>
                    )}
                  </span>
                </td>
              </tr>
            )}
          </Fragment>
        ))}
      </tbody>
    </table>
  );
}

function BoardRow({ node, cluster, lastSeen, links, open, onToggle }: { node: RaftNode; cluster: ClusterState; lastSeen: Record<string, number>; links: boolean; open: boolean; onToggle: () => void }) {
  const { task, state, worker, isOrchestrator } = boardOf(node, cluster);

  return (
    <tr className={`board-row is-${state}${isOrchestrator ? " is-orchestrator" : ""}`} aria-label={boardName(node.id)}>
      <td className="col-board">
        <button className="board-toggle" type="button" aria-expanded={open} onClick={onToggle} title="Show Raft details">
          <svg className="chevron" viewBox="0 0 16 16" aria-hidden="true"><path d={open ? "m4 6 4 4 4-4" : "m6 4 4 4-4 4"} /></svg>
          {boardName(node.id)}
        </button>
      </td>
      <td className="col-status">
        <span className={`badge ${status[state].tone}`}>
          <i className="badge-dot" aria-hidden="true" />
          {status[state].label}
        </span>
      </td>
      <td className={`col-role${isOrchestrator ? " is-orchestrator" : ""}`}>
        {isOrchestrator && <Crown />}
        {roleOf(node, cluster, isOrchestrator)}
      </td>
      <td className="col-task">
        <Work task={task} node={node} cluster={cluster} />
      </td>
      <td className="col-done-count num">{worker?.done ?? 0}</td>
      <td className="col-seen num">{seen(node, cluster, lastSeen)}</td>
      {links && <td className="col-link"><Link node={node} now={cluster.now} /></td>}
    </tr>
  );
}

// A board's part in Raft, in words. While there is no orchestrator and too few boards are up
// to elect one, every board is only waiting, so it says that rather than an election countdown.
function roleOf(node: RaftNode, cluster: ClusterState, isOrchestrator: boolean) {
  if (!node.up) {
    const former = formerOrchestrator(cluster);
    if (node.member && former?.id === node.id) return former.next ? `Was orchestrator, ${boardName(former.next.orchestrator)} took over` : "Was orchestrator";
    return "—";
  }
  if (!node.member) return "Joining";
  if (isOrchestrator) return "Orchestrator";
  const stuck = stalled(cluster);
  if (stuck) return `Waiting for ${waitingFor(stuck)}`;
  // While there is no orchestrator, each worker counts down its own random
  // timeout; the first to reach zero asks the others for their votes.
  if (node.role === "candidate") return `Candidate, ${node.votes?.length ?? 0} of ${majority(node.members?.length ?? 0)} votes`;
  if (!cluster.orchestrator) return `Worker, election in ${((node.electionIn ?? 0) / 1000).toFixed(1)} s`;
  return "Worker";
}

// When the gateway last got an answer from the board. An up board answered the poll this state
// came from. For a down one: when this page last saw it up, or when the orchestrator last heard
// from it mid-step, whichever is newer. The log's "stopped responding" is not used: it is when the
// orchestrator gave up on the board, a lease or an election after it was last heard from.
function seen(node: RaftNode, cluster: ClusterState, lastSeen: Record<string, number>) {
  if (node.up) return "Now";
  const heard = cluster.tasks.flatMap((task) => task.runs.filter((run) => run.worker === node.id).map((run) => run.heardAt));
  const times = [lastSeen[node.id], ...heard].filter((time): time is number => Number.isFinite(time));
  return times.length ? ago(cluster.now - Math.max(...times)) : "Unknown";
}

// Past a minute the silence reads like the rest of the app.
function quiet(ms: number) {
  return ms < 1000 ? `${ms} ms ago` : ms < 60_000 ? `${seconds(ms)} ago` : ago(ms);
}

// How a real board reaches the gateway: "Relay · 310 ms", or since when it has been cut off.
function Link({ node, now }: { node: RaftNode; now: number }) {
  const link = node.link;
  if (!link) return <span className="muted">—</span>;
  const via = link.via.charAt(0).toUpperCase() + link.via.slice(1);
  const since = link.since ? stamp(link.since, now) : null;
  if (!link.connected) {
    return <span className="link is-off" title={since ? `Not connected through the ${link.via} since ${new Date(link.since!).toLocaleString()}` : undefined}>{via} · not connected{since ? `, ${since}` : ""}</span>;
  }
  return (
    <span className="link" title={`Connected through the ${link.via} on orsat${since ? `, since ${new Date(link.since!).toLocaleString()}` : ""}`}>
      {via}{link.rttMs != null && <> · <span className="num">{Math.round(link.rttMs)} ms</span></>}
    </span>
  );
}

// The step a board is on, in words, with its progress. A step taken over from
// a dead board says so, and its bar starts where that board's checkpoint was.
// A dead board says what it lost and where that step went.
function Work({ task, node, cluster }: { task?: Task; node: RaftNode; cluster: ClusterState }) {
  if (!node.up) {
    const lower = (step: string) => stepLabel(step).replace(/^\w/, (letter) => letter.toLowerCase());
    // Still holding a step: the orchestrator has not taken it back yet, and cannot while there is none.
    if (task) {
      return (
        <span className="step-lost is-held" title={task.input}>
          <span className="step-title">
            <SourceIcon step={task.input} />
            <span className="step-name">Was {lower(task.input)} at {Math.round(task.progress * 100)}%</span>
          </span>
          <span className="moved">{cluster.orchestrator ? "Moves to another board once its lease runs out" : "Moves to another board once there is an orchestrator again"}</span>
        </span>
      );
    }
    // The step it lost, but only if it was the last thing the board did, not one from an earlier outage.
    const latest = Math.max(...cluster.tasks.flatMap((candidate) => candidate.runs.filter((run) => run.worker === node.id).map((run) => run.start)));
    const lost = handoffs(cluster).find((handoff) => handoff.lost.worker === node.id && handoff.lost.start >= latest);
    if (!lost) return <span className="muted">—</span>;
    return (
      <span className="step-lost" title={lost.task.input}>
        <span className="step-title">
          <SourceIcon step={lost.task.input} />
          <span className="step-name">Lost {lower(lost.task.input)} at {Math.round(lost.lost.to * 100)}%</span>
        </span>
        <span className="moved">{lost.next ? `Moved to ${boardName(lost.next.worker)}` : "Back in the queue for the next free board"}</span>
      </span>
    );
  }
  if (!task) return <span className="muted">Idle</span>;
  const run = task.runs.at(-1)!;
  const from = task.lostBy.at(-1);
  return (
    <span className="step-progress" title={task.input}>
      <span className="step-title">
        <SourceIcon step={task.input} />
        <span className="step-name">{stepLabel(task.input)}</span>
        <span className="step-meta num">{Math.round(task.progress * 100)}%</span>
      </span>
      <span className="bar" style={{ "--from": run.from, "--to": task.progress } as CSSProperties}>
        <i className="bar-before" />
        <i className="bar-now" />
      </span>
      {from && <span className="took-over">Taken over from {boardName(from)} at {Math.round(run.from * 100)}%</span>}
    </span>
  );
}

export function SourceIcon({ step }: { step: string }) {
  const source = sourceOf(step);
  return source ? <SourceLogo name={source} /> : (
    <svg className="logo logo-rank" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2.5 4h11M2.5 8h7.5M2.5 12h4" />
    </svg>
  );
}

// Drawn beside the word "Orchestrator", so it says nothing more to a screen reader.
function Crown() {
  return (
    <svg className="crown" viewBox="0 0 16 12" aria-hidden="true">
      <path d="M1 10.5h14L13.6 3 10.4 6.4 8 1.5 5.6 6.4 2.4 3z" />
    </svg>
  );
}
