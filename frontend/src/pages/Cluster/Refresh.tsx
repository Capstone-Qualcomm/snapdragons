import type { CSSProperties } from "react";
import type { Job } from "./cluster";

const SHOWN = 20;
// A refresh normally takes seconds. One that took longer than this sat in the queue, say while
// too few boards were up to elect an orchestrator, and would flatten every other column.
export const STALLED_S = 120;

// A clean top for the y axis: 2, 5 or 10 times a power of ten, at or above the slowest refresh.
function niceMax(value: number) {
  const step = 10 ** Math.floor(Math.log10(value));
  return [1, 2, 5, 10].map((factor) => factor * step).find((top) => top >= value) ?? value;
}

// "8.0 s", "14 min", "32 h", "6 d": short enough to sit over a column.
export function duration(s: number) {
  if (s < STALLED_S) return `${s.toFixed(1)} s`;
  if (s < 2 * 3600) return `${Math.round(s / 60)} min`;
  if (s < 48 * 3600) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86_400)} d`;
}

// The last 20 finished refreshes, oldest first, each with how long it took and whether it stalled.
// The average and the axis count only the ones that did not stall.
export function refreshTimes(jobs: Job[]) {
  const finished = jobs.filter((job) => job.doneAt !== null).slice(-SHOWN);
  const bars = finished.map((job) => {
    const seconds = (job.doneAt! - job.queuedAt) / 1000;
    return { job, seconds, stalled: seconds > STALLED_S };
  });
  const normal = bars.filter((bar) => !bar.stalled).map((bar) => bar.seconds);
  const average = normal.length ? normal.reduce((sum, time) => sum + time, 0) / normal.length : null;
  const top = niceMax(Math.max(...normal, 1));
  return { bars, average, top, stalled: bars.length - normal.length };
}

// A finish time on the axis: the clock time today, with the date before that.
function when(at: number) {
  const time = new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return new Date(at).toDateString() === new Date().toDateString() ? time : `${new Date(at).toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}

// How long each of the last 20 refreshes took, oldest to newest: one column per
// refresh, seconds up the side, the time it finished along the bottom. The
// newest column is in the accent and carries its value. A stalled refresh is
// drawn hatched and cut off at the top, with how long it really took above it.
export function RefreshChart({ jobs, offset }: { jobs: Job[]; offset: number }) {
  const { bars, average, top, stalled } = refreshTimes(jobs);
  // Gateway times, shown in this browser's clock.
  const at = (job: Job) => job.doneAt! - offset;

  return (
    <section className="panel refresh-panel" aria-labelledby="refresh-title">
      <header className="panel-head">
        <h2 id="refresh-title">Refresh time</h2>
        {bars.length > 0 && (
          <span className="panel-meta">
            {average !== null && <>Average <b className="num">{average.toFixed(1)} s</b> · </>}
            last {bars.length} {bars.length === 1 ? "refresh" : "refreshes"}
            {stalled > 0 && <>, <b className="num">{stalled}</b> stalled</>}
          </span>
        )}
      </header>
      {bars.length === 0 ? (
        <p className="panel-empty">No refresh has finished yet.</p>
      ) : (
        <figure className="column-chart" aria-label={`Seconds per refresh, last ${bars.length}`}>
          <span className="axis-title">Seconds</span>
          <div className="y-ticks" aria-hidden="true">
            {[top, top / 2, 0].map((tick) => <span key={tick}>{tick % 1 ? tick.toFixed(1) : tick}</span>)}
          </div>
          <ol className="plot">
            {bars.map(({ job, seconds, stalled }, index) => {
              const last = index === bars.length - 1;
              const words = `${duration(seconds)} on ${job.nodes ?? "?"} ${job.nodes === 1 ? "board" : "boards"}, finished ${new Date(at(job)).toLocaleString()}`;
              return (
                <li key={job.id} className={`${last ? "is-latest" : ""}${stalled ? " is-stalled" : ""}`} tabIndex={0} title={stalled ? `Stalled: ${words}` : words} style={{ "--h": stalled ? 1 : seconds / top } as CSSProperties}>
                  {(last || stalled) && <span className="column-value num">{duration(seconds)}</span>}
                  <i />
                  <span className="sr-only">{stalled ? "Stalled, " : ""}{duration(seconds)} on {job.nodes} boards</span>
                </li>
              );
            })}
          </ol>
          <div className="x-ticks" aria-hidden="true">
            <span>{when(at(bars[0].job))}</span>
            {bars.length > 1 && <span>{when(at(bars.at(-1)!.job))}</span>}
          </div>
          <figcaption className="axis-title x-title">Finished at</figcaption>
          {stalled > 0 && (
            <p className="chart-note">
              <i className="key-stalled" aria-hidden="true" />
              Stalled: took over {STALLED_S / 60} min. Drawn cut off at the top, with its real time above it, and left out of the average.
            </p>
          )}
        </figure>
      )}
    </section>
  );
}
