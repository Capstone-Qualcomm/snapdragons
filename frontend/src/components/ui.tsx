import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { appPath } from "../lib/urls";
import { Icon } from "./Icon";

// The shared pieces every page is built from. Styles live in styles/panels.css.

// ok: live or done. busy: working right now, pulses. warn: waiting or turned
// off. bad: failed. off: idle or not connected.
export type Tone = "ok" | "busy" | "warn" | "bad" | "off";

export function StatusDot({ tone }: { tone: Tone }) {
  return <span className={`dot tone-${tone}`} aria-hidden="true" />;
}

export function SourceLogo({ name }: { name: "jira" | "slack" | "github" | "outlook" | "teams" | "notion" }) {
  if (name === "teams") return <Icon name="chat" className="logo logo-teams" />;
  return <img className={`logo logo-${name}`} src={appPath(`${name}-logo.png`)} alt="" />;
}

// action is what the person can do about it besides trying again, such as a link to Connections.
export function ErrorBanner({ message, onRetry, action }: { message: string; onRetry?: () => void; action?: ReactNode }) {
  return (
    <div className="error-banner" role="alert">
      <p>{message}</p>
      {action}
      {onRetry && <button className="text-button" type="button" onClick={onRetry}>Retry</button>}
    </div>
  );
}

// Placeholder rows until the first answer comes back.
export function SkeletonRows({ count = 3 }: { count?: number }) {
  return (
    <div className="skeleton" role="status" aria-label="Loading">
      {Array.from({ length: count }, (_, index) => <div className="skeleton-row" key={index}><i /><i /></div>)}
    </div>
  );
}

// The current time, updated every 30 seconds, for anything that says "4 min ago".
export function useNow(interval = 30_000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), interval);
    return () => clearInterval(timer);
  }, [interval]);
  return now;
}

export function relative(time: string | number, now = Date.now()) {
  const minutes = Math.round((now - new Date(time).getTime()) / 60000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} h ago`;
  return new Date(time).toLocaleDateString([], { month: "short", day: "numeric" });
}

export function RelativeTime({ value }: { value: string | number }) {
  const now = useNow();
  return <time dateTime={new Date(value).toISOString()} title={new Date(value).toLocaleString()}>{relative(value, now)}</time>;
}

// A stat card: a plain label, one big value with its unit, and a line saying what it counts.
// tag marks a value that is not the person's own, such as "Sample".
export function Stat({ label, value, note, tone = "", tag }: { label: string; value: string; note: string; tone?: string; tag?: string }) {
  return (
    <li className={`stat ${tone}`}>
      <span className="stat-label">{label}{tag && <span className="stat-tag">{tag}</span>}</span>
      <strong className="stat-value">{value}</strong>
      <span className="stat-note">{note}</span>
    </li>
  );
}

// "12 s ago", "3 min ago", "5 h ago", "9 d ago".
export function ago(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s} s ago` : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 48 * 3600 ? `${Math.floor(s / 3600)} h ago` : `${Math.floor(s / 86_400)} d ago`;
}

// When something happened, readable at a glance in a log: "12 s ago" within the hour,
// then "Today, 2:42 PM", "Yesterday, 9:51 AM" or "Dec 8, 9:51 AM".
export function stamp(at: number, now = Date.now()) {
  if (now - at < 3_600_000) return ago(now - at);
  const time = new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const day = (value: number) => new Date(value).toDateString();
  if (day(at) === day(now)) return `Today, ${time}`;
  if (day(at) === day(now - 86_400_000)) return `Yesterday, ${time}`;
  return `${new Date(at).toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}
