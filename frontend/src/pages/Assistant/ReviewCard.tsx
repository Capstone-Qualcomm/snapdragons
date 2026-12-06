import { useRef, useState } from "react";
import type { ReactNode } from "react";
import { Icon } from "../../components/Icon";
import { actionWords, argWords, clearedWords, decide, isOpen, toolWords } from "./agent";
import type { Action, Json } from "./agent";

// A change to the person's apps, shown before anything is sent: what it is, then each thing that
// will be sent, as text. A Today action and a write an agent job proposed are both reviewed here.
// name, when given, makes the card a region a screen reader can find by it; why says what the change is for.
export function ReviewCard({ name, heading, why, fields, fieldsLabel, children }: { name?: string; heading: ReactNode; why?: string; fields: Array<[string, string]>; fieldsLabel?: string; children: ReactNode }) {
  return (
    <section className="review-card" aria-label={name}>
      <p>{heading}</p>
      {why && <p className="review-why">Why: {why}</p>}
      {fields.length > 0 && (
        <dl aria-label={fieldsLabel}>
          {fields.map(([term, value]) => (
            <div key={term}>
              <dt>{term}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {children}
    </section>
  );
}

// An argument exactly as it will be sent: text as written, null as what it removes, anything else as JSON.
const shownValue = (tool: string, key: string, value: Json) => (value === null ? clearedWords(tool, key) : typeof value === "string" ? value : JSON.stringify(value, null, 2));

// A write an agent job proposed, with every argument as it will be sent, each labelled in words. The card changes only on
// the server's answer: the buttons are off while a decision is on its way, and a refused one shows
// the server's reason while the job is asked for again (onDecided).
export function ActionReview({ action, onDecided }: { action: Action; onDecided: () => void }) {
  const [answer, setAnswer] = useState<Action | null>(null);
  const [busy, setBusy] = useState(false);
  // Set in the same tick as the click, so a double click sends one decision.
  const sending = useRef(false);
  const [error, setError] = useState<string | null>(null);
  // The decision's answer is shown until the next read of the job has caught up with it.
  const record = answer?.id === action.id && isOpen(action) && !isOpen(answer) ? answer : action;
  const outcome = actionWords(record);
  const args = Object.entries(record.args).map(([key, value]): [string, string] => [argWords(record.tool, key), shownValue(record.tool, key, value)]);

  async function choose(approve: boolean) {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError(null);
    try {
      setAnswer((await decide(record, approve)).action);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      sending.current = false;
      setBusy(false);
      onDecided();
    }
  }

  const title = toolWords(record.tool);
  return (
    <ReviewCard name={title} heading={<strong>{title}</strong>} why={record.why} fields={args} fieldsLabel="What will be sent">
      {!args.length && <p className="muted">It sends no arguments.</p>}
      <p className={`review-outcome ${outcome.tone}`} role="status">{outcome.text}</p>
      {error && <p className="review-outcome is-bad" role="alert">{error}</p>}
      {isOpen(record) && (
        <div className="review-buttons">
          <button className="button primary" type="button" disabled={busy} onClick={() => void choose(true)}>
            <Icon name="check" size={14} />
            Approve
          </button>
          <button className="button" type="button" disabled={busy} onClick={() => void choose(false)}>
            <Icon name="x" size={14} />
            Reject
          </button>
        </div>
      )}
    </ReviewCard>
  );
}
