import { MAX_LIST, MAX_OBSERVATION } from "./agent.ts";
import type { ToolSpec } from "./agent.ts";
import type { Json } from "./plan.ts";
import { GITHUB_TOOLS } from "./tools/github.ts";
import { JIRA_TOOLS } from "./tools/jira.ts";
import { NOTION_TOOLS } from "./tools/notion.ts";
import { OUTLOOK_TOOLS } from "./tools/outlook.ts";
import { SourceError } from "./tools/shared.ts";
import type { Tool, ToolContext } from "./tools/shared.ts";
import { SLACK_TOOLS } from "./tools/slack.ts";
import { TEAMS_TOOLS } from "./tools/teams.ts";

// The tools an agent job can use. Each is a route a source backend already serves the app's own
// pages, called as the person who asked, so a tool can do nothing that person's page could not.
// The gateway runs them: boards see only their specs and the text they return.
//
// Reads run when a board asks. Writes are declared here so the model can propose one, but only
// the gateway's executor runs a write, with the arguments the person approved.
//
// Each app's tools are in tools/<app>.ts, made with tools/shared.ts. This file gathers them, checks
// a call's arguments and runs it.

export { call, listIn, MAX_TEXT, SourceError, TITLES } from "./tools/shared.ts";
export type { Tool, ToolContext } from "./tools/shared.ts";
export { STORY_POINTS, ticketProblem } from "./tools/jira.ts";

// A source's routes as the browser behind sid, the way the app's own page calls them: with its sid
// cookie, and on a POST the app's origin, since the source backends take POSTs from the app only.
// A tool gets as long as the app's own page waits; a quick question can be given less.
export function fetchAs(sid: string, sourceUrl: (source: string) => string, appOrigin: string, timeoutMs = 55_000): ToolContext["fetchSource"] {
  return (source, path, body) => fetch(sourceUrl(source) + path, {
    method: body ? "POST" : "GET",
    headers: body ? { cookie: `sid=${sid}`, origin: appOrigin, "content-type": "application/json" } : { cookie: `sid=${sid}` },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

// Every app's tools, reads before writes, each in app order: the order the model is shown them in.
const ALL = [...JIRA_TOOLS, ...GITHUB_TOOLS, ...SLACK_TOOLS, ...OUTLOOK_TOOLS, ...TEAMS_TOOLS, ...NOTION_TOOLS];
export const TOOLS: Tool[] = [...ALL.filter((tool) => !tool.write), ...ALL.filter((tool) => tool.write)];

// What a step is told about the tools it may use, without what runs or checks them.
export function specsFor(names: string[]): ToolSpec[] {
  return TOOLS.filter((tool) => names.includes(tool.name)).map(({ run: _run, check: _check, ...spec }) => spec);
}

// The arguments as declared: no others, the required ones there, each of its type. Checked here as
// well as by the board's parser, since what reaches a source must not depend on a board being right.
export function argsError(tool: ToolSpec, args: unknown): string | null {
  if (!args || typeof args !== "object" || Array.isArray(args)) return "args must be an object.";
  for (const [name, value] of Object.entries(args)) {
    const param = Object.hasOwn(tool.params, name) ? tool.params[name] : undefined;
    if (!param) return `${tool.name} takes no argument ${name}.`;
    if (value === null && param.nullable) continue;
    if (param.type === "strings") {
      if (!Array.isArray(value)) return `${name} must be a list of strings.`;
      if (value.length > MAX_LIST) return `${name} must hold at most ${MAX_LIST} items.`;
      if (!value.every((item) => typeof item === "string" && item.trim())) return `${name} must hold only non-empty strings.`;
      if (param.enum && !value.every((item) => param.enum!.includes(item as string))) return `each item of ${name} must be one of: ${param.enum.join(", ")}.`;
      continue;
    }
    if (typeof value !== param.type || (param.type === "number" && !Number.isFinite(value))) return `${name} must be a ${param.type}.`;
    if (param.enum && !param.enum.includes(String(value))) return `${name} must be one of: ${param.enum.join(", ")}.`;
  }
  const missing = tool.required.find((name) => !Object.hasOwn(args, name));
  return missing ? `${tool.name} needs ${missing}.` : null;
}

// What the model is shown, cut to the size it would be cut to anyway, saying so.
function fit(text: string): string {
  if (text.length <= MAX_OBSERVATION) return text;
  const note = `\n…cut here: the rest of ${text.length} characters is not shown.`;
  return text.slice(0, MAX_OBSERVATION - note.length) + note;
}

// Runs a tool as the browser behind ctx. A failure is an answer too, in the source's own words, so
// the model can see why and try something else. It never throws. ok is null only for a write that was
// sent without a clear answer back, so may or may not have been made; for a read that is just a failure.
export async function runTool(name: string, args: Record<string, Json>, ctx: ToolContext): Promise<{ ok: boolean | null; text: string }> {
  const tool = TOOLS.find((candidate) => candidate.name === name);
  if (!tool) return { ok: false, text: `There is no tool called ${name}.` };
  const invalid = argsError(tool, args) ?? tool.check?.(args) ?? null;
  if (invalid) return { ok: false, text: invalid };
  try {
    return { ok: true, text: fit(await tool.run(args, ctx)) };
  } catch (cause) {
    return { ok: tool.write && cause instanceof SourceError && cause.unknown ? null : false, text: fit(cause instanceof Error ? cause.message : String(cause)) };
  }
}
