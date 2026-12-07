import { call, entries, listIn, paged, part, pathId, snip, when } from "./shared.ts";
import type { Tool } from "./shared.ts";

const NOTION_ID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/;

type NotionPage = { id: string; title: string; updatedAt: string; content?: string };

export const NOTION_TOOLS: Tool[] = [
  paged("items", {
    name: "notion.pages",
    source: "notion",
    write: false,
    description: "The Notion pages shared with this app: id, title and last edit. Use an id with notion.page to read one.",
    params: {},
    required: [],
    async run(args, ctx) {
      const pages = listIn<NotionPage>(await call(ctx, "notion", "/api/notion/pages"), "pages", "notion");
      return entries(pages, (page) => `${page.id} | ${snip(page.title, 200)} | edited ${when(page.updatedAt)}`, "Notion pages", args.skip);
    },
  }),
  paged("characters", {
    name: "notion.page",
    source: "notion",
    write: false,
    description: "The text of one Notion page. id is a page id from notion.pages.",
    params: { id: { type: "string", description: "A page id from notion.pages." } },
    required: ["id"],
    async run(args, ctx) {
      const id = pathId(args.id, NOTION_ID, "id must be a Notion page id from notion.pages.");
      const page = (await call(ctx, "notion", `/api/notion/pages/${id}/content`)) as NotionPage;
      return part(`${snip(page.title, 200)} (edited ${when(page.updatedAt)})\n${page.content || "The page is empty."}`, args.skip);
    },
  }),
];
