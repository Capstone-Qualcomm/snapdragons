# Notion OAuth backend

This service connects each browser to a Notion workspace using Notion OAuth. Client credentials and OAuth tokens stay in the backend; never put them in frontend code or commit `backend/.env`.

## Create a Notion OAuth integration

1. Create an OAuth integration in the [Notion developer portal](https://www.notion.so/profile/integrations).
2. In its OAuth configuration, register this local redirect URI exactly:

   ```text
   http://localhost:3007/auth/notion/callback
   ```

   For the deployed app, register `https://qualcomm.sanyamgarg.com/snapdragons/auth/notion/callback` and set `NOTION_REDIRECT_URI` to that same value.
3. Copy the integration's OAuth client ID and client secret into `NOTION_CLIENT_ID` and `NOTION_CLIENT_SECRET` in `backend/.env`. Keep the secret private.
4. Copy `backend/.env.example` to `backend/.env` if needed, then start the app with `./scripts/start-dev.sh` and open `/auth/notion/start` under the app base path to authorize.

Notion asks the user to choose which pages to share with the integration. The OAuth callback stores the access and refresh tokens, workspace details, and owner details in the per-browser `notion-sessions.json` file under `DATA_DIR`. The token exchange and future API calls belong on the server.

The first sync searches shared page titles and returns each page's title, last edit time, and URL. It does not load page contents. Search results may not be a complete inventory and can take time to reflect newly shared pages; refresh the report after sharing pages.

- `GET /api/notion/pages` returns the shared page metadata shown in Documents.
- `GET /api/notion/pages/{id}/content` reads a shared page on demand for Assistant actions and agent jobs: its parent, its properties as `name: value` lines, and its blocks as text (headings marked with `#`, list items, to-dos with `[x]` or `[ ]`, links with their address, child pages and databases with their ids), up to 50,000 characters and five levels deep, with `cutAtLength` and `cutAtDepth` saying when it stopped short. Notion refuses a page that is not shared.
- `GET /api/notion/search?query=` finds shared pages and databases whose titles match, one page of up to 100 results. Notion's search matches titles, not the text inside pages.
- `GET /api/notion/databases/{id}/rows?query=` lists the first 100 rows of a database, newest edited first, with their properties; `query` keeps rows whose title contains it. The id may be a data source's or its database's.
- `GET /api/notion/api?path=` reads one path under `/v1` in Notion's API with a GET and returns Notion's JSON as `answer`, for an agent's last-resort read. The path is checked first, and an answer that is not JSON or is over 1 MB is not passed on. Notion's search and queries are POSTs, so they are not reached this way.
- `POST /api/notion/pages` with `{ parentId, parentKind: "page" | "database", title, text }` creates a page under a page or a row in a database.
- `POST /api/notion/pages/{id}/append` with `{ text }` adds text to the end of a page.
- `POST /api/notion/pages/{id}/comments` with `{ text }` comments on a page. It needs the integration's "insert comments" capability.

The changes turn `text` into Notion blocks: lines starting `# `, `## `, `- ` and `[ ] ` become headings, bullets and to-dos, and other lines, split at blank lines, become paragraphs; at most 100 of them at once. They need the integration's "insert content" capability in Notion's developer portal; without it the route answers 403 and nothing is changed.

See [Notion's authorization guide](https://developers.notion.com/guides/authorization/overview) for OAuth setup and token handling details.
The sync uses [Notion's Search API](https://developers.notion.com/reference/post-search), with pagination and the `2026-03-11` API version.
