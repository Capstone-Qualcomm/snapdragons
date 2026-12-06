import type { ReactNode } from "react";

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
