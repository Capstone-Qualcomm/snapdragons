import { outputsOf, pagePreview, plural } from "../plan.ts";
import type { Json, Stage } from "../plan.ts";

// Scenarios the Assistant no longer runs, kept only so a saved log replays as it was written.
//
// A board that restarts replays the tail of its Raft log that no snapshot holds yet (up to 300 entries),
// and an old plan command in it plans its first stage inside apply(). If its scenario were gone, that
// command would make no job, every later job and step would get a different id from the one it had,
// and the claims and completes saved after it would name the wrong ones. So each retired scenario keeps
// its title and its stages' planning, exactly as they were, and nothing else: it is not offered on the
// page, the run route refuses it, its steps have no skill to run (a board that takes one finishes it as
// failed), and the gateway shows its jobs to nobody, since they hold someone's own items.
//
// Delete this file once no board holds a log from before agent jobs: any board whose log has been
// snapshotted since, or whose saved data was cleared.

type Retired = { id: string; title: string; stages: Stage[] };

// "Your work, answered by the boards": a question about the person's own items, which the agent answers now.
type Item = { source: string; id: string; title: string; context: string; details: string };
type Found = { label: string; bullets: string[] };
const CHUNK = 30;
const NAMES: Record<string, string> = { jira: "Jira", github: "GitHub", outlook: "Outlook", slack: "Slack", teams: "Teams" };

const itemsOf = (context: Json | undefined): Item[] =>
  (Array.isArray(context) ? context : []).filter((item): item is Item => typeof item === "object" && item !== null && !Array.isArray(item) && typeof item.source === "string");

function chunksOf(items: Item[]): Array<{ label: string; items: Item[] }> {
  const sources = [...new Set(items.map((item) => item.source))];
  return sources.flatMap((source) => {
    const own = items.filter((item) => item.source === source);
    const count = Math.ceil(own.length / CHUNK);
    return Array.from({ length: count }, (_, at) => ({ label: `${NAMES[source] ?? source}${count > 1 ? ` ${at + 1}` : ""}`, items: own.slice(at * CHUNK, (at + 1) * CHUNK) }));
  });
}

const mywork: Retired = {
  id: "mywork",
  title: "Your work, answered by the boards",
  stages: [
    {
      label: "Read each app at once",
      short: "Read",
      icon: "doc",
      plan: (_done, prompt, context) =>
        chunksOf(itemsOf(context)).map((chunk) => ({
          skill: "read",
          instruction: `Read ${plural(chunk.items.length, "open item")} from ${chunk.label} for the question`,
          label: chunk.label,
          icon: "doc" as const,
          preview: pagePreview("doc", [{ url: chunk.label, lines: chunk.items.slice(0, 4).map((item) => item.title) }]),
          params: { prompt, label: chunk.label, items: chunk.items } as unknown as Json,
          ms: 3000,
        })),
    },
    {
      label: "Combine the answer",
      short: "Combine",
      icon: "merge",
      plan: (done, prompt) => {
        const parts = outputsOf<Found | null>(done, "read").filter((part): part is Found => part !== null);
        const failed = done.filter((step) => step.skill === "read" && step.output.data === null).map((step) => (step.params as { label?: string } | null)?.label ?? "an app");
        return [{ skill: "combine", instruction: `Combine ${plural(parts.length, "part")} into one answer`, label: "Combine answer", icon: "merge", preview: pagePreview("doc", [{ url: "Answer", lines: parts.map((part) => part.label) }]), params: { prompt, parts, failed } as unknown as Json, ms: 3000, role: "orchestrator" }];
      },
    },
  ],
};

export const retiredById = (id: string): Retired | undefined => [mywork].find((scenario) => scenario.id === id);
