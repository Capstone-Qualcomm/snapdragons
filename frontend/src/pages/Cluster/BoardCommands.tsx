import { useEffect, useState } from "react";
import { Icon } from "../../components/Icon";
import { StatusDot } from "../../components/ui";
import type { Tone } from "../../components/ui";
import { boardOf } from "./Boards";
import { boardName, majority } from "./cluster";
import type { ClusterState } from "./cluster";

// Sends a command to the gateway and reloads the state. Resolves to the
// gateway's error, or null when it took the command.
export type Run = (path: string, body?: unknown) => Promise<string | null>;

type Message = { text: string; ok: boolean };
// The command a second click must confirm, and the board it was asked for.
type Confirming = { id: string; action: "kill" | "remove" };

const tone: Record<ReturnType<typeof boardOf>["state"], Tone> = { dead: "bad", left: "off", joining: "warn", leaving: "warn", working: "busy", idle: "ok" };
const words: Record<ReturnType<typeof boardOf>["state"], string> = { dead: "down", left: "removed", joining: "joining", leaving: "leaving", working: "working", idle: "idle" };

// Every command the boards take, in one place: the ones for the whole cluster,
// then the ones for a single board, picked from the chips. Terminate and Remove
// each ask once more before they act: a terminated board stays down until it is
// restarted, and a removed one is out of the cluster for good.
export function BoardCommands({ cluster, run }: { cluster: ClusterState | null; run: Run }) {
  const [picked, setPicked] = useState<string | null>(null);
  // Holding the board's id, not a yes/no, means the confirming click can only
  // ever act on the board it named.
  const [confirming, setConfirming] = useState<Confirming | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  // Real boards join by themselves, so Add board becomes the command a new board runs.
  const [joining, setJoining] = useState(false);

  // A success note fades after a few seconds; an error stays until the next command.
  useEffect(() => {
    if (!message?.ok) return;
    const timer = setTimeout(() => setMessage(null), 6000);
    return () => clearTimeout(timer);
  }, [message]);

  const nodes = cluster?.nodes ?? [];
  const up = nodes.filter((node) => node.up).length;
  // The picked board, or the first one until one is picked or after the picked one is gone.
  const target = nodes.find((node) => node.id === picked) ?? nodes[0];
  const board = target && cluster ? boardOf(target, cluster) : null;
  const name = target ? boardName(target.id) : "board";
  const canTerminate = Boolean(target?.up);
  const canRestart = board?.state === "dead";
  const canRemove = board ? board.state === "dead" || (Boolean(target?.up) && board.state !== "leaving") : false;

  async function command(path: string, done: string, body?: unknown) {
    setConfirming(null);
    setBusy(true);
    const error = await run(path, body);
    setBusy(false);
    setMessage(error ? { text: error, ok: false } : { text: done, ok: true });
  }

  function pick(id: string) {
    setPicked(id);
    setConfirming(null);
  }

  const nodePath = (action: string) => `/api/cluster/nodes/${target!.id}/${action}`;
  // Raft needs a majority of the members up to elect an orchestrator or commit
  // anything. If this terminate leaves fewer, nothing recovers until a board restarts.
  const members = cluster?.members.length ?? 0;
  const needed = majority(members);
  const upAfter = nodes.filter((node) => node.up && node.member && node.id !== target?.id).length;
  const breaksQuorum = Boolean(target?.member) && upAfter < needed;
  const stall = `Only ${upAfter} of ${members} boards would be up and Raft needs ${needed}, so the cluster stops until you restart a board.`;
  const afterTerminate = breaksQuorum
    ? stall.replace("would be", "are")
    : board?.isOrchestrator ? "The other boards will elect a new orchestrator." : board?.task ? "Its step moves to another board once its lease runs out." : "It had no step, so no work moves.";
  // Confirm only while the board it was opened for is still the target and can still take it.
  const confirmed = confirming && confirming.id === target?.id && (confirming.action === "kill" ? canTerminate : canRemove) ? confirming.action : null;

  return (
    <section className="panel board-commands" aria-labelledby="commands-title">
      <header className="panel-head">
        <h2 id="commands-title">Board commands</h2>
      </header>

      <div className="command-groups">
        <div className="command-group" role="group" aria-labelledby="commands-cluster">
          <h3 className="command-label" id="commands-cluster">Cluster</h3>
          <div className="command-row">
            <button className="button small primary" type="button" disabled={!cluster?.orchestrator || busy} onClick={() => void command("/api/cluster/refresh", "Refresh queued.")}>
              <Icon name="play" size={14} />
              Run refresh
            </button>
            {cluster?.boards ? (
              <button className="button small" type="button" aria-expanded={joining} onClick={() => setJoining(!joining)}>
                <Icon name="plus" size={14} />
                Connect a board
              </button>
            ) : (
              <button className="button small" type="button" disabled={!cluster || nodes.length >= cluster.maxNodes || busy} onClick={() => void command("/api/cluster/nodes", "Adding a board.")}>
                <Icon name="plus" size={14} />
                Add board
              </button>
            )}
            <button className="button small" type="button" disabled={!up || busy} onClick={() => void command("/api/cluster/restart", "Restarting every board.")}>
              <Icon name="restart" size={14} />
              Restart all
            </button>
            <label className="switch">
              <input type="checkbox" checked={cluster?.auto ?? false} disabled={!cluster || busy} onChange={(event) => void command("/api/cluster/auto", `Auto refresh ${event.target.checked ? "on" : "off"}.`, { on: event.target.checked })} />
              <span className="switch-track" aria-hidden="true" />
              Auto refresh
            </label>
          </div>
          {joining && cluster?.join && (
            <div className="command-row join-board">
              <p>On the Uno Q, in a terminal or over SSH, run this once with your name and the tailnet key. The board sets itself up and joins in about a minute.</p>
              <code>{cluster.join}</code>
              <button className="button small" type="button" onClick={() => navigator.clipboard?.writeText(cluster.join!)}>
                Copy
              </button>
            </div>
          )}
        </div>

        <div className="command-group" role="group" aria-labelledby="commands-board">
          <h3 className="command-label" id="commands-board">Board</h3>
          <div className="command-row">
            <div className="chips target-chips" role="group" aria-label="Target board">
              {cluster && nodes.map((node) => {
                const { state, isOrchestrator } = boardOf(node, cluster);
                return (
                  <button key={node.id} className="chip-button" type="button" aria-pressed={node.id === target?.id} onClick={() => pick(node.id)}>
                    <StatusDot tone={tone[state]} />
                    {boardName(node.id)}
                    {isOrchestrator && <Icon name="crown" size={13} className="crown-icon" />}
                    <span className="sr-only">, {isOrchestrator ? "orchestrator, " : ""}{words[state]}</span>
                  </button>
                );
              })}
            </div>
          </div>
          <div className="command-row">
            {confirmed === "kill" ? (
              <>
                <button className="button small is-danger" type="button" disabled={busy} onClick={() => void command(`/api/cluster/nodes/${confirming!.id}/kill`, `Terminated ${name}. ${afterTerminate}`)}>
                  <Icon name="power" size={14} />
                  Confirm terminate
                </button>
                <button className="button small quiet" type="button" onClick={() => setConfirming(null)}>Cancel</button>
                <span className={`command-hint${breaksQuorum ? " is-warn" : ""}`}>{breaksQuorum ? stall : `${name} stops at once, like a board losing power. Restart brings it back.`}</span>
              </>
            ) : confirmed === "remove" ? (
              <>
                <button className="button small is-danger" type="button" disabled={busy} onClick={() => void command(`/api/cluster/nodes/${confirming!.id}/remove`, `${name} leaves the cluster after its current step.`)}>
                  <Icon name="trash" size={14} />
                  Confirm remove
                </button>
                <button className="button small quiet" type="button" onClick={() => setConfirming(null)}>Cancel</button>
                <span className="command-hint is-warn">{name} finishes its step and leaves the cluster for good. This can’t be undone; it would have to join again as a new board.</span>
              </>
            ) : (
              <>
                <button className="button small is-kill" type="button" disabled={!canTerminate || busy} onClick={() => setConfirming({ id: target!.id, action: "kill" })}>
                  <Icon name="power" size={14} />
                  Terminate {name}
                </button>
                <button className="button small" type="button" disabled={!canRestart || busy} onClick={() => void command(nodePath("start"), `Restarting ${name} from what it saved.`)}>
                  <Icon name="restart" size={14} />
                  Restart {name}
                </button>
                <span className="command-apart">
                  <button className="button small quiet is-kill" type="button" disabled={!canRemove || busy} onClick={() => setConfirming({ id: target!.id, action: "remove" })}>
                    <Icon name="trash" size={14} />
                    Remove {name} from the cluster
                  </button>
                  <span className="command-hint">Can’t be undone</span>
                </span>
              </>
            )}
          </div>
        </div>
      </div>

      {message && (
        <p className={`command-status ${message.ok ? "is-ok" : "is-bad"}`} role={message.ok ? "status" : "alert"}>
          {message.text}
        </p>
      )}
    </section>
  );
}
