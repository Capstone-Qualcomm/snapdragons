import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { ReactNode } from "react";
import { ErrorBanner, SourceLogo, StatusDot, ago } from "../../components/ui";
import { Icon, IconTile } from "../../components/Icon";
import { api, ApiError } from "../../lib/api";
import { appPath } from "../../lib/urls";
import { boardName, send, stalled, useClock } from "../Cluster/cluster";
import type { ClusterState, Job, Result, Section, Task } from "../Cluster/cluster";
import { appsRead, runAgent, useAgentDetail, versionOf } from "./agent";
import type { AgentDetail, Turn } from "./agent";
import { asPlan } from "./agentPlan";
import { PlainText } from "./PlainText";
import { ActionReview } from "./ReviewCard";
import { SampleData } from "./Sample";
import { Stage } from "./Stage";
import { TodayAction } from "./TodayAction";
import { StepTurns, TurnList } from "./Turns";
import { titles } from "../Today/sources";
import type { Source } from "../Today/sources";
import { eventsOf, narrate } from "./story";
import type { StoryEvent } from "./story";
import "./Assistant.css";

export type StageInfo = { label: string; short: string; icon: string };
export type ScenarioInfo = { id: string; audience: string; icon: string; title: string; prompt: string; data: { label: string; items: string[] }; hasSample?: boolean; stages: StageInfo[] };

// The Assistant, one focus at a time: ask (an empty page with the prompt),
// watch (the boards splitting the job), read (the report). A typed request runs as an agent job,
// drawn with the same pieces as a demo scenario's plan.
// shown is the job this page follows. App keeps it, so it is still there after a visit to another page.
export function AssistantPage({ cluster, failed, reload, serverNow, shown, setShown, prompt, setPrompt, sources }: {
  cluster: ClusterState | null;
  failed: boolean;
  reload: () => Promise<void>;
  serverNow: () => number;
  shown: string | null;
  setShown: (id: string | null) => void;
  prompt: string;
  setPrompt: (prompt: string) => void;
  sources: Source<any>[];
}) {
  const [scenarios, setScenarios] = useState<ScenarioInfo[]>([]);
  const [selected, setSelected] = useState("");
  const [pace, setPace] = useState("normal");
  // connect: the server said there is no source to work with, so the banner links to Connections.
  const [error, setError] = useState<{ message: string; connect: boolean } | null>(null);
  const [starting, setStarting] = useState(false);
  const startingRef = useRef(false);
  // The router is deciding whether a typed request is an agent job or a change for Today.
  const [routing, setRouting] = useState(false);
  const [todayActionRequest, setTodayActionRequest] = useState<string | null>(null);
  const runToken = useRef(0);
  const now = useClock(serverNow);

  const loadScenarios = useCallback(() => {
    api<{ scenarios: ScenarioInfo[] }>("/api/assistant/scenarios").then(({ scenarios }) => {
      setScenarios(scenarios);
    }, (cause: Error) => setError({ message: cause.message, connect: false }));
  }, []);

  useEffect(() => {
    loadScenarios();
  }, [loadScenarios]);

  // Someone else's agent job is theirs alone, and may wait a day for their approval, so it is never followed.
  const followable = cluster?.jobs.filter((job) => job.plan || (job.agent && !job.private)) ?? [];
  const running = followable.find((job) => job.id === shown && job.doneAt === null) ?? followable.find((job) => job.doneAt === null) ?? null;
  const followed = running ?? followable.find((entry) => entry.id === shown) ?? null;
  // A running job is followed through to its report, even one this page did not start.
  useEffect(() => {
    if (running) setShown(running.id);
  }, [running?.id, setShown]);
  const ownTasks = cluster && followed ? cluster.tasks.filter((task) => task.job === followed.id) : [];
  const { detail, refresh } = useAgentDetail(followed?.agent ? followed.id : null, followed ? versionOf(followed, ownTasks) : "");
  // An agent job is drawn as a plan, before anything below reads job.plan.
  const { job, tasks } = followed?.agent ? asPlan({ ...followed, agent: followed.agent }, ownTasks, detail) : { job: followed, tasks: ownTasks };
  const stale = failed ? (cluster ? "The cluster is not reachable. Showing the last received state." : "The cluster is not reachable. Start it with ./scripts/start-cluster.sh.") : null;
  const banner = error?.message ?? stale;
  const connect = error?.connect ? <a href={appPath("connections")} data-page="connections">Open Connections</a> : undefined;
  const scenario = scenarios.find((entry) => entry.id === (job?.plan!.scenario ?? selected));
  // Why Run is off while the cluster answers but has no orchestrator to plan the job.
  const stuck = cluster && stalled(cluster);
  const waiting: ReactNode = stuck ? (
    <>
      A job needs {stuck.needed} of {stuck.members} boards up, and {stuck.up} {stuck.up === 1 ? "is" : "are"}.{" "}
      <a href={appPath("cluster")} data-page="cluster">Restart a board on Cluster</a>
    </>
  ) : cluster && !cluster.orchestrator ? "Waiting for the boards to elect an orchestrator." : null;

  function stopStarting() {
    runToken.current += 1;
    startingRef.current = false;
    setStarting(false);
    setRouting(false);
    setTodayActionRequest(null);
  }

  if (todayActionRequest !== null) {
    // The chat stays, and the boards stay in view beside it: who is up, who leads, and any job still running.
    // A running job is the one followed, so an agent job comes already drawn as a plan, with its approval card.
    const watching = running && job;
    const watchedEvents = watching && cluster ? eventsOf(watching, tasks, cluster) : [];
    return (
      <div className="assistant is-running is-preparing">
        {banner && <ErrorBanner message={banner} />}
        <header className="run-header">
          <div className="run-summary" title={todayActionRequest}>
            <IconTile name="chat" size={16} />
            <div>
              <strong>Your request</strong>
              <span>“{todayActionRequest}”</span>
            </div>
          </div>
        </header>
        {cluster && <BoardsStrip cluster={cluster} waiting={waiting} />}
        {watching && cluster && (
          <div className="assistant-activity">
            <Watching job={watching} tasks={tasks} cluster={cluster} events={watchedEvents} now={now} offset={serverNow() - Date.now()} act={(path) => void act(path)} detail={detail} onDecided={() => void refresh()} />
          </div>
        )}
        <TodayAction initialRequest={todayActionRequest} sources={sources} compact onCancel={() => setTodayActionRequest(null)} onComplete={() => { setTodayActionRequest(null); setPrompt(""); }} />
      </div>
    );
  }

  function pick(id: string) {
    if (id === selected) {
      setSelected("");
      setPrompt("");
      return;
    }
    setSelected(id);
    setPrompt(scenarios.find((entry) => entry.id === id)?.prompt ?? "");
  }

  // One job per click: Run stays off until the server answers.
  async function run() {
    if (startingRef.current) return;
    startingRef.current = true;
    const token = ++runToken.current;
    const viewDocument = document as Document & { startViewTransition?: (callback: () => void) => unknown };
    if (viewDocument.startViewTransition) {
      viewDocument.startViewTransition(() => flushSync(() => setStarting(true)));
    } else {
      setStarting(true);
    }
    setError(null);
    try {
      const selectedScenario = scenarios.find((entry) => entry.id === selected);
      // The model chooses the connected app from the request's meaning, so callers do not need to
      // mention Jira or use a particular command verb. Today takes only what the agent has no tool
      // for; anything else is an agent job, including an answer from a server older than that split.
      if (!selectedScenario) {
        setRouting(true);
        const { destination } = await api<{ destination: string }>("/api/assistant/route", { prompt });
        if (token !== runToken.current) return;
        setRouting(false);
        if (destination === "today") {
          setTodayActionRequest(prompt);
          return;
        }
      }
      const { job } = selectedScenario
        ? await api<{ job: Job }>("/api/assistant/run", { scenario: selected, prompt, pace })
        : await runAgent(prompt);
      if (token !== runToken.current) {
        await api("/api/assistant/stop", { job: job.id }).catch(() => undefined);
        return;
      }
      setShown(job.id);
      await reload();
    } catch (cause) {
      if (token === runToken.current) setError({ message: (cause as Error).message, connect: cause instanceof ApiError && cause.code === "no_source" });
    } finally {
      if (token === runToken.current) {
        startingRef.current = false;
        setStarting(false);
        setRouting(false);
      }
    }
  }

  async function act(path: string, body?: unknown) {
    const message = await send(path, body);
    setError(message === null ? null : { message, connect: false });
    void reload();
  }

  if (!job) {
    if (starting) {
      return (
        <div className="assistant is-running is-initializing">
          {banner && <ErrorBanner message={banner} />}
          <Ask
            scenarios={scenarios} selected={selected} prompt={prompt} pace={pace} error={null}
            canRun={false} waiting={routing ? "Deciding how to handle this…" : null} onPick={pick} onPrompt={setPrompt} onPace={setPace}
            onRun={() => void run()} onStop={stopStarting} compact showWorking loading={starting}
          />
        </div>
      );
    }
    return (
      <Ask
        scenarios={scenarios}
        selected={selected}
        prompt={prompt}
        pace={pace}
        error={banner}
        action={connect}
        // Without the example jobs there is nothing to run, so their error offers another try.
        onRetry={error && !scenarios.length ? () => { setError(null); loadScenarios(); } : undefined}
        canRun={Boolean(prompt.trim()) && !starting}
        waiting={waiting}
        onPick={pick}
        onPrompt={setPrompt}
        onPace={setPace}
        onRun={() => void run()}
        aside={<BoardsAside cluster={cluster} failed={failed} />}
      />
    );
  }

  const events = cluster ? eventsOf(job, tasks, cluster) : [];
  const isRunning = job.doneAt === null;
  const deciding = isRunning && job.agent?.waitingSince != null;

  return (
    <div className={`assistant${isRunning ? " is-running" : ""}`}>
      {banner && <ErrorBanner message={banner} />}
      <RunHeader job={job} scenario={scenario} onStop={() => void act("/api/assistant/stop", { job: job.id })} onAgain={() => { setError(null); setShown(null); }} />
      {job.doneAt === null || !job.plan!.result ? (
        <>
          <div className="assistant-activity">
            <Watching job={job} tasks={tasks} cluster={cluster} events={events} now={now} offset={serverNow() - Date.now()} act={(path) => void act(path)} detail={detail} onDecided={() => void refresh()} />
          </div>
          <Ask
            scenarios={scenarios}
            selected={selected}
            prompt={job.plan!.prompt}
            pace={pace}
            error={null}
            canRun={false}
            waiting={null}
            onPick={pick}
            onPrompt={setPrompt}
            onPace={setPace}
            onRun={() => void run()}
            onStop={() => void act("/api/assistant/stop", { job: job.id })}
            compact showWorking loading={isRunning && !deciding} working={deciding ? "Waiting for you" : "Working"}
          />
        </>
      ) : (
        <Report job={job} tasks={tasks} events={events} offset={serverNow() - Date.now()} detail={detail} />
      )}
    </div>
  );
}

function Ask({ scenarios, selected, prompt, pace, error, onRetry, action, canRun, waiting, onPick, onPrompt, onPace, onRun, onStop, aside, compact = false, showWorking = false, loading = false, working = "Working" }: {
  scenarios: ScenarioInfo[];
  selected: string;
  prompt: string;
  pace: string;
  error: string | null;
  onRetry?: () => void;
  action?: ReactNode;
  canRun: boolean;
  waiting: ReactNode;
  onPick: (id: string) => void;
  onPrompt: (prompt: string) => void;
  onPace: (pace: string) => void;
  onRun: () => void;
  onStop?: () => void;
  // Beside the prompt on the ask page: the boards that will run the job.
  aside?: ReactNode;
  compact?: boolean;
  showWorking?: boolean;
  loading?: boolean;
  // What the compact button says while the job runs, or waits for the person.
  working?: string;
}) {
  const [browsing, setBrowsing] = useState(false);
  const scenario = scenarios.find((entry) => entry.id === selected);
  return (
    <div className={`ask${compact ? " is-compact" : ""}${aside ? " has-aside" : ""}`}>
      {!compact && <header className="page-head ask-hero">
        <div className="page-title">
          <h1>What should I take care of?</h1>
          <p className="lede">Describe a job, or start from an example. The orchestrator splits it into steps and the boards work on them at the same time.</p>
        </div>
      </header>}
      <div className="ask-main">
      {error && <ErrorBanner message={error} onRetry={onRetry} action={action} />}
      <div className="prompt-card">
        <label className="sr-only" htmlFor="prompt">Job</label>
        <textarea id="prompt" value={prompt} rows={3} readOnly={compact} placeholder={compact ? undefined : "Ask for anything across your apps, for example: what changed in Jira and GitHub since yesterday, and what needs me first?"} onChange={(event) => onPrompt(event.target.value)} />
        <div className="prompt-foot">
          {!compact && scenario && (
            <span className="prompt-data" title={scenario.data.items.join("\n")}>
              <Icon name="info" size={14} />
              {scenario.data.label}
              {scenario.hasSample && (
                <button className="text-button" type="button" onClick={() => setBrowsing(true)}>
                  Open the demo inbox
                </button>
              )}
            </span>
          )}
          {!compact && browsing && scenario && <SampleData scenario={scenario.id} title={`${scenario.audience}: demo data`} onClose={() => setBrowsing(false)} />}
          {/* Speed paces a demo scenario's steps; an agent job goes as fast as the model answers. */}
          {!compact && scenario && <label className="pace">
            <span>Speed</span>
            <select value={pace} onChange={(event) => onPace(event.target.value)}>
              <option value="normal">Normal</option>
              <option value="slow">Slow</option>
              <option value="fast">Fast</option>
            </select>
          </label>}
          {waiting && <span className="run-waiting">{waiting}</span>}
          {onStop && <button className="button" type="button" onClick={onStop}><Icon name="stop" size={14} />Stop</button>}
          {(!compact || showWorking) && <button className="button primary run-button" type="button" disabled={!canRun} onClick={onRun}>
            {loading && <span className="loading-spinner" aria-hidden="true" />}
            {!compact && <Icon name="play" size={14} />}
            {compact ? working : "Run"}
          </button>}
        </div>
      </div>
      {!compact && scenarios.length > 0 && <section className="examples" aria-labelledby="examples-title">
        <h2 className="section-title" id="examples-title">Examples</h2>
        <div className="scenario-grid" role="group" aria-label="Example jobs">
          {scenarios.map((entry) => (
            <button key={entry.id} type="button" className="scenario-card" aria-pressed={entry.id === selected} onClick={() => onPick(entry.id)}>
              <IconTile name={entry.icon} size={16} />
              <span className="scenario-text">
                <strong>{entry.audience}</strong>
                <span>{entry.title}</span>
              </span>
              <DataBadge scenario={entry} />
            </button>
          ))}
        </div>
      </section>}
      </div>
      {!compact && aside}
    </div>
  );
}

// Beside the ask page's prompt: every board, whether it is up and what it is doing, so it is
// plain before Run whether there are enough of them to take a job.
function BoardsAside({ cluster, failed }: { cluster: ClusterState | null; failed: boolean }) {
  const up = cluster?.nodes.filter((node) => node.up).length ?? 0;
  return (
    <aside className="panel ask-boards" aria-labelledby="ask-boards-title">
      <header className="panel-head">
        <h2 id="ask-boards-title">Boards</h2>
        {cluster && <span className="panel-meta"><b className="num">{up} of {cluster.nodes.length}</b> online</span>}
      </header>
      {!cluster ? (
        <p className="panel-empty">{failed ? "The cluster is not reachable." : "Connecting…"}</p>
      ) : (
        <ul className="ask-board-list">
          {cluster.nodes.map((node) => {
            const task = cluster.tasks.find((candidate) => candidate.status === "claimed" && candidate.worker === node.id);
            const leads = node.id === cluster.orchestrator;
            return (
              <li key={node.id} className={node.up ? "" : "is-down"}>
                <StatusDot tone={!node.up ? "bad" : task ? "busy" : "ok"} />
                <span className="ask-board-name">{boardName(node.id)}</span>
                {leads && <Icon name="crown" size={12} className="crown-icon" />}
                <span className="ask-board-state">{!node.up ? "Down" : leads ? "Orchestrator" : task ? "Working" : "Idle"}</span>
              </li>
            );
          })}
        </ul>
      )}
      <a className="ask-boards-link" href={appPath("cluster")} data-page="cluster">Open Cluster</a>
    </aside>
  );
}

// Who is in the cluster right now: each board with a dot for up or down and a crown on the orchestrator.
function BoardsStrip({ cluster, waiting }: { cluster: ClusterState; waiting: ReactNode }) {
  const up = cluster.nodes.filter((node) => node.up).length;
  return (
    <section className="boards-strip" aria-label="Boards">
      <p className="boards-strip-title"><strong>{up} of {cluster.nodes.length}</strong> boards online</p>
      <ul>
        {cluster.nodes.map((node) => (
          <li key={node.id} className={node.up ? "is-up" : "is-down"} title={node.up ? "Online" : "Offline"}>
            <span className="boards-dot" aria-hidden="true" />
            {boardName(node.id)}
            {node.id === cluster.orchestrator && <Icon name="crown" size={11} />}
            <span className="sr-only">{node.up ? "online" : "offline"}{node.id === cluster.orchestrator ? ", orchestrator" : ""}</span>
          </li>
        ))}
      </ul>
      {waiting && <p className="run-waiting">{waiting}</p>}
    </section>
  );
}

// Says what a job runs on, quietly: canned demo data, or the model live.
function DataBadge({ scenario }: { scenario: ScenarioInfo }) {
  const live = /^Live/.test(scenario.data.label);
  return <span className={`data-kind${live ? " is-live" : ""}`}>{live ? "Live model" : "Demo data"}</span>;
}

function RunHeader({ job, scenario, onStop, onAgain }: { job: Job; scenario?: ScenarioInfo; onStop: () => void; onAgain: () => void }) {
  const done = job.doneAt !== null;
  return (
    <header className="run-header">
      <div className="run-summary" title={job.plan!.prompt}>
        {scenario && <IconTile name={scenario.icon} size={16} />}
        {/* An agent job's name is its prompt cut short, so the whole prompt is its title, once. */}
        {job.agent ? (
          <strong className="run-prompt">{job.plan!.prompt}</strong>
        ) : (
          <div>
            <strong>{scenario?.title ?? job.name}</strong>
            <span>“{job.plan!.prompt}”</span>
          </div>
        )}
      </div>
      {scenario && <DataBadge scenario={scenario} />}
      {done ? (
        <button className="button primary" type="button" onClick={onAgain}>
          Run another job
        </button>
      ) : (
        <button className="button" type="button" onClick={onStop}>
          <Icon name="stop" size={14} />
          Stop
        </button>
      )}
    </header>
  );
}

// The plan's phases as icons and a word or two, with the current one lit.
function Stepper({ stages, current }: { stages: StageInfo[]; current: number }) {
  return (
    <ol className="stepper" aria-label="Plan">
      {stages.map((stage, index) => (
        <li key={index} className={index < current ? "is-done" : index === current ? "is-now" : ""} aria-current={index === current ? "step" : undefined} title={stage.label}>
          <span className="step-icon">{index < current ? <Icon name="check" size={14} /> : <Icon name={stage.icon} size={14} />}</span>
          <span>{stage.short}</span>
        </li>
      ))}
    </ol>
  );
}

function Watching({ job, tasks, cluster, events, now, offset, act, detail, onDecided }: { job: Job; tasks: Task[]; cluster: ClusterState | null; events: StoryEvent[]; now: number; offset: number; act: (path: string) => void; detail: AgentDetail | null; onDecided: () => void }) {
  const [log, setLog] = useState(true);
  const [turns, setTurns] = useState(false);
  const turnCount = detail?.steps.reduce((sum, step) => sum + (step.turns?.length ?? 0), 0) ?? 0;
  if (!cluster) return null;
  const plan = job.plan!;
  const failure = () => {
    const working = cluster.nodes.filter((node) => node.up && node.id !== cluster.orchestrator && tasks.some((task) => task.status === "claimed" && task.worker === node.id));
    const pool = working.length ? working : cluster.nodes.filter((node) => node.up && node.id !== cluster.orchestrator);
    const victim = pool[Math.floor(Math.random() * pool.length)];
    if (victim) act(`/api/cluster/nodes/${victim.id}/kill`);
  };

  return (
    <>
      {/* Each write the job proposed, open ones waiting for the person's decision, at the top where it is seen. */}
      {detail?.actions.map((action) => <ActionReview key={action.id} action={action} onDecided={onDecided} />)}
      <Stepper stages={plan.stages} current={job.doneAt !== null ? plan.stages.length : plan.stage} />
      <section className="panel stage-card" aria-label="Cluster">
        <header className="stage-head">
          <p className="narration" aria-live="polite">{narrate(job, tasks, cluster, events, now)}</p>
          {/* Real boards fail for real: someone pulls a plug. Nothing runs while a person decides, so there is nothing to move then. */}
          {job.doneAt === null && !cluster.boards && job.agent?.waitingSince == null && (
            <button className="button small" type="button" onClick={failure} title="Kill a random working board and watch its work move">
              <Icon name="bolt" size={14} />
              Simulate a failure
            </button>
          )}
        </header>
        <Stage job={job} tasks={tasks} cluster={cluster} events={events} now={now} act={act} />
        <div className="log">
          <button className="text-button" type="button" aria-expanded={log} onClick={() => setLog(!log)}>
            {log ? "Hide log" : `Show log (${events.length})`}
          </button>
          {log && <Log events={events} offset={offset} />}
          {turnCount > 0 && (
            <>
              <button className="text-button turns-toggle" type="button" aria-expanded={turns} onClick={() => setTurns(!turns)}>
                {turns ? "Hide turns" : `Show turns (${turnCount})`}
              </button>
              {turns && <StepTurns steps={detail!.steps} />}
            </>
          )}
        </div>
      </section>
    </>
  );
}

function Log({ events, offset }: { events: StoryEvent[]; offset: number }) {
  return (
    <ol className="log-rows" aria-label="Log">
      {events.map((event) => (
        <li key={event.key} title={event.task?.input}>
          <span className="avatar">{event.board ? boardName(event.board).replace("Board ", "").slice(0, 2) : <Icon name="crown" size={11} />}</span>
          <span className="log-text">{event.text}</span>
          <time className="muted">{ago(Date.now() - (event.at - offset))}</time>
        </li>
      ))}
    </ol>
  );
}

function Report({ job, tasks, events, offset, detail }: { job: Job; tasks: Task[]; events: StoryEvent[]; offset: number; detail: AgentDetail | null }) {
  const result = job.plan!.result as Result;
  const [tab, setTab] = useState(0);
  // An agent job's answer is only as good as what it read, so how the boards got it starts open.
  const [how, setHow] = useState(Boolean(job.agent));
  const section = result.sections[Math.min(tab, result.sections.length - 1)];
  const read = detail ? appsRead(detail.steps) : [];

  return (
    <div className="report">
      {result.headline && <p className="headline">{result.headline}</p>}
      <ul className="tiles" aria-label="Summary">
        {result.stats.map((stat) => (
          <li key={stat.label} className="tile">
            <strong>{stat.value}</strong>
            <span>{stat.label}</span>
          </li>
        ))}
        <li className="tile">
          <strong>{((job.doneAt! - job.queuedAt) / 1000).toFixed(0)} s</strong>
          <span>on {job.nodes} {job.nodes === 1 ? "board" : "boards"}</span>
        </li>
      </ul>
      {read.length > 0 && (
        <p className="report-read">
          Read{" "}
          {read.map((name, index) => (
            <span key={name}>
              <SourceLogo name={name} />
              {titles[name]}
              {index < read.length - 2 ? ", " : index === read.length - 2 ? " and " : ""}
            </span>
          ))}
        </p>
      )}

      <section className="panel">
        <div className="tabs" role="tablist" aria-label="Result">
          {result.sections.map((entry, index) => (
            <button key={entry.title} type="button" role="tab" aria-selected={index === tab} className="tab" onClick={() => setTab(index)}>
              {entry.title}
            </button>
          ))}
        </div>
        <div className="tab-body" role="tabpanel">
          <SectionView section={section} />
        </div>
      </section>

      <div className="how">
        <button className="text-button" type="button" aria-expanded={how} onClick={() => setHow(!how)}>
          <Icon name="chevron" size={14} className={how ? "is-open" : ""} />
          See how the boards split it
        </button>
        {how && <Breakdown job={job} tasks={tasks} events={events} offset={offset} turnsOf={(id) => detail?.steps.find((step) => step.id === id)?.turns ?? []} />}
      </div>
    </div>
  );
}

function SectionView({ section }: { section: Section }) {
  switch (section.kind) {
    case "table":
      return (
        <div className="table-scroll">
          <table className="table">
            <thead>
              <tr>{section.columns.map((column) => <th key={column}>{column}</th>)}</tr>
            </thead>
            <tbody>
              {section.rows.map((row, index) => <tr key={index}>{row.map((cell, at) => <td key={at}>{cell}</td>)}</tr>)}
            </tbody>
          </table>
        </div>
      );
    case "list":
      return <ul className="result-list">{section.items.map((item) => <li key={item}>{item}</li>)}</ul>;
    case "text":
      return <PlainText text={section.body} />;
    case "cards":
      return (
        <div className="brief-grid">
          {section.cards.map((card, index) => (
            <article className="brief" key={`${card.title}-${index}`}>
              <h3>{card.title}</h3>
              <p className="muted">{card.subtitle}</p>
              {card.lines.length > 1 ? <ul>{card.lines.map((line) => <li key={line}>{line}</li>)}</ul> : <p>{card.lines[0]}</p>}
            </article>
          ))}
        </div>
      );
  }
}

// Each phase, and which board did which piece, including any handovers.
function Breakdown({ job, tasks, events, offset, turnsOf }: { job: Job; tasks: Task[]; events: StoryEvent[]; offset: number; turnsOf: (task: string) => Turn[] }) {
  const [log, setLog] = useState(false);
  return (
    <div className="breakdown">
      {job.plan!.stages.map((stage, index) => {
        const steps = tasks.filter((task) => task.stage === index);
        if (!steps.length) return null;
        return (
          <div className="breakdown-stage" key={index}>
            <div className="breakdown-title">
              <IconTile name={stage.icon} size={14} />
              <strong>{stage.short}</strong>
              <span className="muted">{steps.length} {steps.length === 1 ? "piece" : "pieces"}</span>
            </div>
            <ul>
              {steps.map((task) => <BreakdownRow key={task.id} task={task} turns={turnsOf(task.id)} />)}
            </ul>
          </div>
        );
      })}
      <button className="text-button" type="button" aria-expanded={log} onClick={() => setLog(!log)}>
        {log ? "Hide log" : `Show log (${events.length})`}
      </button>
      {log && <Log events={events} offset={offset} />}
    </div>
  );
}

// One piece and the board that did it. An agent step's result opens to the turns it took.
function BreakdownRow({ task, turns }: { task: Task; turns: Turn[] }) {
  const [open, setOpen] = useState(false);
  const run = task.runs.at(-1);
  return (
    <>
      <li title={task.input}>
        <Icon name={task.icon ?? "doc"} size={14} />
        <span>{task.label}</span>
        <span className="muted">
          {task.lostBy.map((id) => `${boardName(id)} ✕ → `).join("")}
          {run ? (task.role === "orchestrator" ? `${boardName(run.worker)} (orchestrator)` : boardName(run.worker)) : "—"}
        </span>
        {turns.length ? (
          <button className="text-button breakdown-result" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>{turns.length} {turns.length === 1 ? "turn" : "turns"}</button>
        ) : (
          <span className="breakdown-result">{task.output?.short}</span>
        )}
      </li>
      {open && <li className="breakdown-turns"><TurnList turns={turns} runs={task.runs} label={`Turns of ${task.label ?? task.input}`} /></li>}
    </>
  );
}
