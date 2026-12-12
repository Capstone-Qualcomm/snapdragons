import { Fragment, useState } from "react";
import type { CSSProperties } from "react";
import { ago, SourceLogo, stamp } from "../../components/ui";
import "./Boards.css";
import { boardName, majority, seconds, sourceOf, stalled, stepLabel, waitingFor } from "./cluster";
import type { ClusterState, RaftNode, Task } from "./cluster";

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
        <Work task={task} node={node} />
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
  if (!node.up) return "—";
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
// came from. For a down one: when this page last saw it up, when the orchestrator last heard from
// it mid-step, or when the cluster logged it stopped responding, whichever is newest.
function seen(node: RaftNode, cluster: ClusterState, lastSeen: Record<string, number>) {
  if (node.up) return "Now";
  const heard = cluster.tasks.flatMap((task) => task.runs.filter((run) => run.worker === node.id).map((run) => run.heardAt));
  const logged = cluster.events.filter((event) => event.text === `${node.id} stopped responding`).map((event) => event.at);
  const times = [lastSeen[node.id], ...heard, ...logged].filter((time): time is number => Number.isFinite(time));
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
function Work({ task, node }: { task?: Task; node: RaftNode }) {
  if (!node.up) return <span className="muted">—</span>;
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
      {from && <span className="took-over">Taken over from {boardName(from)}</span>}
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
