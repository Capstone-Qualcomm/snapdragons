# Slack backend

OAuth server for the Slack integration. Connects a user's Slack workspace so the report can show unanswered DMs and mentions from the last 24 hours.

- `slack-auth.ts` — OAuth 2.0 flow (start, callback, token exchange, reset)
- `slack-api.ts` — message fetching (mentions via `search.messages`, unanswered DMs via `conversations.history`), text cleanup
- `server.ts` — HTTP server wiring all Slack routes

## Routes

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/slack/connection` | Current connection status |
| GET | `/api/slack/messages` | Mentions and unanswered DMs |
| GET | `/api/slack/messages/:channel:timestamp/context` | Unread messages in that conversation |
| POST | `/api/slack/messages/:channel:timestamp/message` | Send a new message in the message's channel |
| POST | `/api/slack/messages/:channel:timestamp/reply` | Reply in the message's thread (`{ "text": "..." }`) |
| GET | `/api/slack/messages/:channel:timestamp/thread` | The thread the message is in, from its first message |
| POST | `/api/slack/conversations/:channel/message` | Send a new message in a conversation (`{ "text": "..." }`) |
| GET | `/api/slack/conversations/:channel/messages` | A conversation's messages, newest first; optional `before` and `after` are Slack times |
| GET | `/api/slack/search?query=` | Search the messages the person can see |
| GET | `/api/slack/api?path=` | One of Slack's read methods with its parameters, like `/conversations.history?channel=C1&limit=1`, returned as `answer` (an agent's last-resort read). Only the methods in `SLACK_READS` in `slack-api.ts` can be called; any other is refused, as Slack runs writes from a GET too |
| GET | `/api/slack/people?name=` | People in the workspace whose name matches, with the direct message the person has with each, and who the person is |
| GET | `/api/slack/activity` | Recent message sync activity |
| GET | `/auth/slack/start` | Start OAuth flow |
| GET | `/auth/slack/callback` | OAuth callback |
| POST | `/api/slack/connection/enabled` | Toggle on/off |
| POST | `/api/slack/connection/disconnect` | Remove token |

## Scopes

User scopes: `search:read`, `channels:history`, `groups:history`, `im:read`, `im:history`, `im:write`, `mpim:history`, `users:read`, `chat:write`

The app reads messages as the user who authorizes it; no bot token or workspace-wide access.
