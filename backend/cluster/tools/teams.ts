import { call, chatLine, entries, listIn, paged, pathId, send, textWithin } from "./shared.ts";
import type { ChatMessage, Tool } from "./shared.ts";

const TEAMS_ID = /^19:[\w.@-]{1,200}:\d{1,20}$/;

export const TEAMS_TOOLS: Tool[] = [
  paged("items", {
    name: "teams.messages",
    source: "teams",
    write: false,
    description: "Teams chat messages from the last seven days that may need you: direct messages and mentions of you, newest first. Each starts with its id (like 19:abc@thread.v2:1712345678901), for teams.send.",
    params: {},
    required: [],
    async run(args, ctx) {
      return entries(listIn<ChatMessage>(await call(ctx, "teams", "/api/teams/messages"), "messages", "teams"), chatLine, "Teams messages", args.skip);
    },
  }),
  {
    name: "teams.send",
    source: "teams",
    write: true,
    description: "Post a message in the Teams chat a message is in. id is a message id from teams.messages.",
    params: {
      id: { type: "string", description: "A message id from teams.messages; the message goes to its chat." },
      text: { type: "string", description: "The message to post." },
    },
    required: ["id", "text"],
    check: textWithin("text"),
    async run(args, ctx) {
      const id = pathId(args.id, TEAMS_ID, "id must be a Teams message id from teams.messages, like 19:abc@thread.v2:1712345678901.");
      await send(ctx, "teams", `/api/teams/messages/${id}/message`, { text: args.text }, "Whether the Teams message was sent is unknown");
      return "Sent the Teams message.";
    },
  },
];
