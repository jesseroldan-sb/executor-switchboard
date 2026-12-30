import type { Infer } from "apps";
import { listAgents } from "./agents.js";
import { findConversation, listChannels, listDms } from "./conversations.js";
import { loadThreads } from "./guard.js";
import type { ReadEnv } from "./requirements.js";
import type * as shape from "./schema.js";
import { showSettings } from "./settings.js";
import { getThread, listDeliveries, listMessages } from "./views.js";

const page = (before: number | undefined) => (before === undefined ? {} : { before });

/** Anything asked for that does not exist is left out, so an old link cannot take the rest of the page down. */
export const getBoard = (env: ReadEnv, { channel, thread, deliveries }: Infer<typeof shape.inputs.getBoard>): shape.Board => {
  const conversation = channel === undefined ? undefined : findConversation(env.sql, channel.id);
  const open = thread !== undefined && loadThreads(env.sql, [thread.id]).length > 0 ? thread : undefined;
  return {
    agents: listAgents(env),
    channels: listChannels(env.sql, true),
    dms: listDms(env.sql),
    settings: showSettings(env.sql),
    ...(conversation !== undefined && {
      feed: { channel_id: conversation.id, ...listMessages(env.sql, conversation.id, page(channel?.before)) },
    }),
    ...(open !== undefined && { thread: getThread(env.sql, open.id, page(open.before)) }),
    ...(deliveries !== undefined && { deliveries: listDeliveries(env.sql, deliveries) }),
  };
};
