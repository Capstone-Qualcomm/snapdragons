import { call, entries, listIn, paged, part, pathId, snip, when } from "./shared.ts";
import type { Param } from "../agent.ts";
import type { Json, Tool } from "./shared.ts";

const NOTION_ID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/;

type NotionPage = { id: string; title: string; updatedAt: string; url?: string; parent?: string; properties?: string[]; content?: string };

// The id in a Notion id or link, checked like any id before it goes into a path. A notion.so or
// notion.site link ends its last part with the id, or names a page opened over a database with ?p=.
function notionId(value: Json, what: string): string {
  if (typeof value !== "string" || !/^https?:\/\//i.test(value)) return pathId(value, NOTION_ID, what);
  const url = URL.canParse(value) ? new URL(value) : null;
  const notion = url && (/(^|\.)notion\.so$/.test(url.hostname) || url.hostname.endsWith(".notion.site"));
  const opened = url?.searchParams.get("p");
  const last = /[0-9a-f]{32}$/i.exec(url?.pathname.split("/").filter(Boolean).at(-1) ?? "")?.[0];
  return pathId(notion ? (opened ?? last ?? "").toLowerCase() : "", NOTION_ID, what);
}

const PAGE_ID = "id must be a Notion page id or notion.so link, from notion.pages.";
// The page a tool takes, as the model is told to give it.
const pageParam: Param = { type: "string", description: "A page id from notion.pages, or a notion.so link to the page." };
const link = (url: string | undefined) => (url ? ` | ${url}` : "");

export const NOTION_TOOLS: Tool[] = [
  paged("items", {
    name: "notion.pages",
    source: "notion",
    write: false,
    description: "Every Notion page shared with this app, newest edited first: id, title, last edit and link. Use an id with notion.page to read one.",
    params: {},
    required: [],
    async run(args, ctx) {
      const pages = listIn<NotionPage>(await call(ctx, "notion", "/api/notion/pages"), "pages", "notion");
      return entries(pages, (page) => `${page.id} | ${snip(page.title, 200)} | edited ${when(page.updatedAt)}${link(page.url)}`, "Notion pages", args.skip);
    },
  }),
  paged("characters", {
    name: "notion.page",
    source: "notion",
    write: false,
    description: "One Notion page: its title, last edit, link, where it is, its properties as \"name: value\" lines when it is a row of a database, and its text, with headings marked \"#\", list items \"-\" or numbered, to-dos \"[x]\" or \"[ ]\", and links followed by their address. Child pages and databases are named with their ids: open a child page with notion.page. Reads at most 50,000 characters and five levels of nesting.",
    params: { id: pageParam },
    required: ["id"],
    async run(args, ctx) {
      const id = notionId(args.id, PAGE_ID);
      const page = (await call(ctx, "notion", `/api/notion/pages/${id}/content`)) as NotionPage;
      const properties = page.properties?.length ? `Properties:\n${page.properties.join("\n")}\n` : "";
      return part(`${snip(page.title, 200)} (edited ${when(page.updatedAt)})${link(page.url)}\n${page.parent ? `In ${page.parent}\n` : ""}${properties}${page.content || "The page is empty."}`, args.skip);
    },
  }),
];
