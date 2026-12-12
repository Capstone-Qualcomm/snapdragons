import { useId, useState } from "react";
import { Icon } from "../../components/Icon";
import { SourceLogo } from "../../components/ui";
import { boardName, sourceOf } from "../Cluster/cluster";
import type { Run } from "../Cluster/cluster";
import { duration, thoughtOf, turnWords } from "./agent";
import type { AgentStep, Turn } from "./agent";

// An agent job turn by turn: each time a board asked the model what to do next, what it did, and
// what came back. The Stage shows which board has which step; this is what the model saw and said.

const kindIcon: Record<Turn["kind"], string> = { tool: "search", apps: "plug", repair: "restart", final: "check", spawn: "merge", propose: "send" };

// Every step that has taken a turn, in the order the job made them, each with a part's goal.
export function StepTurns({ steps }: { steps: AgentStep[] }) {
  const shown = steps.filter((step) => step.turns?.length);
  return (
    <div className="step-turns">
      {shown.map((step) => (
        <section key={step.id} aria-label={step.label ?? step.input}>
          <h4>{step.label ?? step.input}</h4>
          {step.goal && <p className="muted">{step.goal}</p>}
          <TurnList turns={step.turns!} runs={step.runs} label={`Turns of ${step.label ?? step.input}`} />
        </section>
      ))}
    </div>
  );
}

export function TurnList({ turns, runs, label }: { turns: Turn[]; runs: Run[]; label: string }) {
  return (
    <ol className="turns" aria-label={label}>
      {turns.map((turn, index) => {
        // A run is a takeover only when another board had the step before; a board that restarts can be given its own step back.
        // The step's runs say whose the run before was even when that board died before its first turn; if they do not reach back, the earlier turns are asked.
        const before = runs[turn.run - 2]?.worker ?? turns.slice(0, index).filter((earlier) => earlier.run !== turn.run).at(-1)?.worker;
        const takeover = before !== undefined && before !== turn.worker;
        return <TurnRow key={turn.n} turn={turn} takeover={takeover} first={turns[index - 1]?.run !== turn.run} />;
      })}
    </ol>
  );
}

// One turn in a line, with the board that took it, opening to the model's exact reply and what it was
// shown in return. Both are text from the model and the person's apps, so they are drawn as text, never
// as markup or links. A turn from a run where another board took the step over is marked, and the first says so.
function TurnRow({ turn, takeover, first }: { turn: Turn; takeover: boolean; first: boolean }) {
  const [open, setOpen] = useState(false);
  const detailId = useId();
  const source = turn.tool ? sourceOf(turn.tool) : null;
  const repair = turn.kind === "repair";
  const thought = repair ? null : thoughtOf(turn.reply);
  return (
    <li className={`turn${repair ? " is-repair" : ""}`}>
      <button className="turn-row" type="button" aria-expanded={open} aria-controls={open ? detailId : undefined} onClick={() => setOpen(!open)}>
        <span className="turn-n num"><span className="sr-only">Turn </span>{turn.n}</span>
        {source ? <SourceLogo name={source} /> : <Icon name={kindIcon[turn.kind]} size={16} />}
        <span className="turn-what">
          <span className="turn-did">{turnWords(turn)}</span>
          {thought && <span className="turn-thought">{thought}</span>}
        </span>
        <span className={`turn-board${takeover ? " is-takeover" : ""}`}>{boardName(turn.worker)}{takeover && first && " took over"}</span>
        {turn.ok !== undefined && !repair && <span className={`badge ${turn.ok ? "is-ok" : "is-bad"}`}>{turn.ok ? "OK" : "Failed"}</span>}
        <span className="turn-ms num">{duration(turn.ms)}</span>
        <Icon name="chevron" size={14} className={`turn-chevron${open ? " is-open" : ""}`} />
      </button>
      {open && (
        <div className="turn-detail" id={detailId}>
          <h4>The model's reply</h4>
          <pre className="turn-text">{turn.reply || "None: the model was not asked on this turn."}</pre>
          {turn.observation !== undefined && (
            <>
              <h4>{repair ? "Why it could not be used" : "What it got back"}</h4>
              <pre className="turn-text">{turn.observation}</pre>
            </>
          )}
        </div>
      )}
    </li>
  );
}
