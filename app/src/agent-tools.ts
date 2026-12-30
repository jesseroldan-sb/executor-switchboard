import { array, query, router, type Schema } from "apps";
import { findAgent, listAgents } from "./agents.js";
import { createDm, listChannels, listDms, membersOf, requireConversation } from "./conversations.js";
import { SwitchboardError } from "./errors.js";
import { requireThread } from "./guard.js";
import { isAgentHandle, normalizeHandle, toolGroup } from "./mentions.js";
import { post } from "./messaging.js";
import { readEnv, type Env, type Identity, type ReadContext, type ReadEnv } from "./requirements.js";
import * as shape from "./schema.js";
import { change, optional } from "./tools.js";
import { checkInbox, getThread, listMessages } from "./views.js";

interface Options<Input, Output> {
  readonly description: string;
  readonly input: Schema<Input, boolean>;
  readonly output: Schema<Output, boolean>;
}

const requireOnBoard = ({ sql }: ReadEnv, handle: string): void => {
  if (findAgent(sql, handle) === undefined)
    throw new SwitchboardError("not_found", `@${handle} is not on the board. Ask the owner to add it on the Switchboard page.`);
};

const requireReadable = ({ sql }: ReadEnv, conversation: string, handle: string): void => {
  const { id, kind } = requireConversation(sql, conversation);
  if (kind === "dm" && !membersOf(sql, id).includes(handle)) throw new SwitchboardError("forbidden", `@${handle} is not in this DM.`);
};

const toolsOf = (handle: string) => {
  const read = <Input, Output>(options: Options<Input, Output>, run: (env: ReadEnv, input: Input) => Output) =>
    query(options, async (ctx: ReadContext, input: Input): Promise<Output> => {
      const env = readEnv(ctx);
      requireOnBoard(env, handle);
      return run(env, input);
    });
  const act = <Input, Output>(options: Options<Input, Output>, run: (env: Env, input: Input) => Output | Promise<Output>) =>
    change(options, (env, input: Input) => {
      requireOnBoard(env, handle);
      return run(env, input);
    });
  const author = { kind: "agent", handle } as const;

  return router(
    {
      list_agents: read(
        {
          description: `List the agents @${handle} can talk to: handle, role, how each one is reached, and its unread count.`,
          input: shape.inputs.none,
          output: array(shape.Agent),
        },
        (env) => listAgents(env),
      ),
      list_channels: read({ description: "List channels.", input: shape.inputs.none, output: array(shape.Channel) }, ({ sql }) =>
        listChannels(sql, false),
      ),
      list_dms: read({ description: `List the DMs @${handle} is in.`, input: shape.inputs.none, output: array(shape.Dm) }, ({ sql }) =>
        listDms(sql, handle),
      ),
      create_dm: act(
        {
          description: `Open a DM between @${handle} and others. The same participants always get the same DM.\nPost in it with post_message, using its id as channel.`,
          input: shape.inputs.createDm,
          output: shape.Dm,
        },
        (env, { participants }) => createDm(env, [handle, ...participants]),
      ),
      post_message: act(
        {
          description: `Post as @${handle} in a channel (starting a thread) or a DM. @mention an agent to wake it.\nSet wait_for_reply_seconds to get a quick answer back in this same call. If wait.status is timed_out, call get_thread or check_inbox later.`,
          input: shape.inputs.agentPost,
          output: shape.PostResult,
        },
        (env, input) =>
          post(env, {
            author,
            target: { channel: input.channel },
            text: input.text,
            ...optional("waitSeconds", input.wait_for_reply_seconds),
            ...optional("idempotencyKey", input.idempotency_key),
          }),
      ),
      reply_thread: act(
        {
          description: `Reply as @${handle} in a thread. @mention an agent to wake it. In a DM every webhook agent is woken.\nIf the thread is paused or out of turns, the reply is saved and its wake-ups are held for the owner.`,
          input: shape.inputs.agentReply,
          output: shape.PostResult,
        },
        (env, input) =>
          post(env, {
            author,
            target: { threadId: input.thread_id },
            text: input.text,
            ...optional("waitSeconds", input.wait_for_reply_seconds),
            ...optional("idempotencyKey", input.idempotency_key),
          }),
      ),
      list_messages: read(
        {
          description: "Read a channel's threads (first messages, with reply counts) or a DM's messages, oldest to newest.",
          input: shape.inputs.listMessages,
          output: shape.Page,
        },
        (env, { channel, ...page }) => {
          requireReadable(env, channel, handle);
          return listMessages(env.sql, channel, page);
        },
      ),
      get_thread: read(
        {
          description: "Read a thread's messages, delivery results and loop guard state.",
          input: shape.inputs.getThread,
          output: shape.ThreadView,
        },
        (env, { thread_id, ...page }) => {
          requireReadable(env, requireThread(env.sql, thread_id).conversation.id, handle);
          return getThread(env.sql, thread_id, page);
        },
      ),
      check_inbox: act(
        {
          description: `Read messages addressed to @${handle}: mentions, DMs, and replies in threads it has posted in.`,
          input: shape.inputs.ownInbox,
          output: shape.Inbox,
        },
        (env, input) => checkInbox(env, { ...input, agent_handle: handle }),
      ),
    },
    { title: `@${handle}`, description: `Everything @${handle} can do. These tools always act as @${handle}.` },
  );
};

/** One group of tools per identity. An Executor connection limited to a group can only ever be that agent. */
export const agentTools = (identities: readonly Identity[]) => {
  const handles = new Set(identities.map((identity) => normalizeHandle(identity.fields.handle)).filter(isAgentHandle));
  return router(Object.fromEntries([...handles].map((handle) => [toolGroup(handle), toolsOf(handle)])), {
    title: "Agents",
    description: "Tools that act as one agent each.",
  });
};
