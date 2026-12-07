import { call, entries, listIn, paged, part, pathId, queryIn, queryWithin, send, snip, textWithin, when } from "./shared.ts";
import type { Param } from "../agent.ts";
import type { Json, Tool } from "./shared.ts";

const NOTION_ID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/;
// Notion takes a title of at most 2,000 characters.
const MAX_TITLE = 2_000;

type NotionPage = { id: string; title: string; updatedAt: string; url?: string; parent?: string; properties?: string[]; content?: string };
type NotionFound = { id: string; kind: string; title: string; updatedAt: string; url: string; parent: string };
type NotionRow = { id: string; title: string; updatedAt: string; url: string; properties: string[] };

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

const PAGE_ID = "id must be a Notion page id or notion.so link, from notion.pages, notion.search or notion.rows.";
// The page a tool takes, as the model is told to give it.
const pageParam: Param = { type: "string", description: "A page id from notion.pages, notion.search or notion.rows, or a notion.so link to the page." };
const link = (url: string | undefined) => (url ? ` | ${url}` : "");

export const NOTION_TOOLS: Tool[] = [
  paged("items", {
    name: "notion.pages",
    source: "notion",
    write: false,
    description: "Every Notion page shared with this app, newest edited first: id, title, last edit and link. Use an id with notion.page to read one; to find a page or database by its title, notion.search is quicker.",
    params: {},
    required: [],
    async run(args, ctx) {
      const pages = listIn<NotionPage>(await call(ctx, "notion", "/api/notion/pages"), "pages", "notion");
      return entries(pages, (page) => `${page.id} | ${snip(page.title, 200)} | edited ${when(page.updatedAt)}${link(page.url)}`, "Notion pages", args.skip);
    },
  }),
  paged("items", {
    name: "notion.search",
    source: "notion",
    write: false,
    description: "Find Notion pages and databases shared with this app by words in their titles, like \"roadmap\", \"Q3 planning\" or \"meeting notes\": each one's id, whether it is a page or a database, title, last edit, where it is (\"page <id>\", \"database <id>\" or \"workspace\") and link. Notion matches titles only, not the text inside pages, so open a page with notion.page to read it, and a database with notion.rows to see its rows. Leave query out for the most recently edited. Gives Notion's first 100 matches. It cannot see pages that were not shared with this app.",
    params: { query: { type: "string", description: "Words from the title, like \"roadmap\". Leave out for the most recently edited." } },
    required: [],
    check: queryWithin("query", "words", false),
    async run(args, ctx) {
      const query = queryIn(args, "query", "words");
      const data = await call(ctx, "notion", `/api/notion/search${query ? `?query=${encodeURIComponent(query)}` : ""}`);
      const found = listIn<NotionFound>(data, "results", "notion");
      const more = data.hasMore === true ? " (Notion's first 100; use more words to narrow it)" : "";
      return entries(found, (item) => `${item.id} | ${item.kind} | ${snip(item.title, 200)} | edited ${when(item.updatedAt)}${item.parent ? ` | in ${item.parent}` : ""}${link(item.url)}`, `Notion pages and databases${query ? ` with "${snip(query, 60)}" in the title` : ""}${more}`, args.skip);
    },
  }),
  paged("characters", {
    name: "notion.page",
    source: "notion",
    write: false,
    description: "One Notion page: its title, last edit, link, where it is, its properties as \"name: value\" lines when it is a row of a database, and its text, with headings marked \"#\", list items \"-\" or numbered, to-dos \"[x]\" or \"[ ]\", and links followed by their address. Child pages and databases are named with their ids: open them with notion.page or notion.rows. Reads at most 50,000 characters and five levels of nesting.",
    params: { id: pageParam },
    required: ["id"],
    async run(args, ctx) {
      const id = notionId(args.id, PAGE_ID);
      const page = (await call(ctx, "notion", `/api/notion/pages/${id}/content`)) as NotionPage;
      const properties = page.properties?.length ? `Properties:\n${page.properties.join("\n")}\n` : "";
      return part(`${snip(page.title, 200)} (edited ${when(page.updatedAt)})${link(page.url)}\n${page.parent ? `In ${page.parent}\n` : ""}${properties}${page.content || "The page is empty."}`, args.skip);
    },
  }),
  paged("items", {
    name: "notion.rows",
    source: "notion",
    write: false,
    description: "The rows of one Notion database, the 100 most recently edited: each row's page id, title, last edit, link and its properties (status, people, dates, tags and so on) as \"name: value\" lines. query keeps the rows whose title contains it, like \"login\". Use it for questions like \"what's in the roadmap\" or \"which tasks are blocked\". Open a row with notion.page to read its text.",
    params: {
      id: { type: "string", description: "A database id from notion.search, a database id named in a page from notion.page, or a notion.so link to the database." },
      query: { type: "string", description: "Words the row's title must contain. Leave out for every row." },
    },
    required: ["id"],
    check: queryWithin("query", "words", false),
    async run(args, ctx) {
      const id = notionId(args.id, "id must be a Notion database id or notion.so link, from notion.search or notion.page.");
      const query = queryIn(args, "query", "words");
      const data = await call(ctx, "notion", `/api/notion/databases/${id}/rows${query ? `?query=${encodeURIComponent(query)}` : ""}`);
      const rows = listIn<NotionRow>(data, "rows", "notion");
      const otherSources = Array.isArray(data.otherSources) ? data.otherSources as Array<{ id: string; name: string }> : [];
      const others = otherSources.length ? `; the database also holds ${otherSources.map((source) => `"${snip(source.name, 60)}" (id ${source.id})`).join(", ")}` : "";
      const more = data.hasMore === true ? ", the 100 most recently edited" : "";
      return entries(rows, (row) => [`${row.id} | ${snip(row.title, 200)} | edited ${when(row.updatedAt)}${link(row.url)}`, ...row.properties.map((line) => `  ${snip(line, 300)}`)].join("\n"),
        `rows in Notion database "${snip(data.title, 100)}"${query ? ` with "${snip(query, 60)}" in the title` : ""}${more}${others}`, args.skip);
    },
  }),
  {
    name: "notion.create_page",
    source: "notion",
    write: true,
    description: "Create a Notion page inside a page, or a new row in a database, with a title and a body. In text, lines starting \"# \" or \"## \" become headings, \"- \" bullets and \"[ ] \" to-dos; other lines, split at blank lines, become paragraphs; at most 100 of them. Notion may not allow this app to write: then nothing is made and the answer says so.",
    params: {
      parent: { type: "string", description: "The id of the page or database to create it in, from notion.search or notion.page, or its notion.so link." },
      parentKind: { type: "string", description: "Whether parent is a page or a database.", enum: ["page", "database"] },
      title: { type: "string", description: "The new page's title." },
      text: { type: "string", description: "The page's body as plain text. Leave out for an empty page." },
    },
    required: ["parent", "parentKind", "title"],
    check: (args) => (String(args.title).trim() && String(args.title).length <= MAX_TITLE ? textWithin("text", { blank: true })(args) : `title must be 1 to ${MAX_TITLE.toLocaleString("en-US")} characters.`),
    async run(args, ctx) {
      const parentId = notionId(args.parent, "parent must be a Notion page or database id, or a notion.so link, from notion.search or notion.page.");
      const where = args.parentKind === "database" ? "row" : "page";
      const created = await send(ctx, "notion", "/api/notion/pages", { parentId, parentKind: args.parentKind, title: args.title, text: args.text ?? "" }, `Whether the Notion ${where} "${snip(args.title, 100)}" was created is unknown`);
      return `Created the Notion ${where} "${snip(args.title, 100)}": ${created.url}`;
    },
  },
  {
    name: "notion.append",
    source: "notion",
    write: true,
    description: "Add text to the end of a Notion page, after what is there. In text, lines starting \"# \" or \"## \" become headings, \"- \" bullets and \"[ ] \" to-dos; other lines, split at blank lines, become paragraphs; at most 100 of them. It cannot change or remove what the page already has. Notion may not allow this app to write: then nothing is added and the answer says so.",
    params: {
      id: pageParam,
      text: { type: "string", description: "The text to add." },
    },
    required: ["id", "text"],
    check: textWithin("text"),
    async run(args, ctx) {
      const id = notionId(args.id, PAGE_ID);
      const added = await send(ctx, "notion", `/api/notion/pages/${id}/append`, { text: args.text }, "Whether the text was added to the Notion page is unknown");
      return `Added the text to the end of the Notion page: ${added.url}`;
    },
  },
  {
    name: "notion.comment",
    source: "notion",
    write: true,
    description: "Comment on a Notion page, as plain text. Notion may not allow this app to comment: then nothing is posted and the answer says so.",
    params: {
      id: pageParam,
      text: { type: "string", description: "The comment." },
    },
    required: ["id", "text"],
    check: textWithin("text"),
    async run(args, ctx) {
      const id = notionId(args.id, PAGE_ID);
      const comment = await send(ctx, "notion", `/api/notion/pages/${id}/comments`, { text: args.text }, "Whether the comment was posted on the Notion page is unknown");
      return `Commented on the Notion page: ${comment.url}`;
    },
  },
];
