import { array, mutation, query, router, type Infer, type Schema } from "apps";
import { listAgents, registerAgent, removeAgent, requireAgent, updateAgent } from "./agents.js";
import { getBoard } from "./board.js";
import { archiveChannel, createChannel, createDm, listChannels, listDms, updateChannel } from "./conversations.js";
import { retryDelivery, sendDeferred } from "./delivery.js";
import { SwitchboardError } from "./errors.js";
import { addTurns, pauseThread, post, resumeThread, setThreadLimit, type Target } from "./messaging.js";
import { readEnv, writeEnv, type Env, type ReadContext, type WriteContext } from "./requirements.js";
import * as shape from "./schema.js";
import { showSettings, updateSettings } from "./settings.js";
import { getThread, listDeliveries, listMessages, readInbox } from "./views.js";

interface Outcome<T> {
  readonly ok: boolean;
  readonly result?: T;
  readonly error?: { readonly code: string; readonly message: string };
}

const change = <Input, Output>(
  options: { readonly description: string; readonly input: Schema<Input, boolean>; readonly output: Schema<Output, boolean> },
  run: (env: Env, input: Input) => Output | Promise<Output>,
) =>
  mutation(
    { description: options.description, input: options.input, output: shape.resultOf(options.output) },
    async (ctx: WriteContext, input: Input): Promise<Outcome<Output>> => {
      try {
        return { ok: true, result: await run(writeEnv(ctx), input) };
      } catch (error) {
        if (error instanceof SwitchboardError) return { ok: false, error: { code: error.code, message: error.message } };
        throw error;
      }
    },
  );

const optional = <K extends string, V>(key: K, value: V | undefined) =>
  (value === undefined ? {} : { [key]: value }) as { readonly [Key in K]?: V };

const ownerTarget = (input: Infer<typeof shape.inputs.postAsOwner>): Target => {
  if (input.thread_id !== undefined) return { threadId: input.thread_id };
  if (input.channel !== undefined) return { channel: input.channel };
  throw new SwitchboardError("invalid", "Pass channel or thread_id.");
};

export const list_agents = query(
  {
    description: "List registered agents: handle, role, how each one is reached, and its unread count.",
    input: shape.inputs.none,
    output: array(shape.Agent),
  },
  async (ctx: ReadContext) => listAgents(readEnv(ctx)),
);
export const register_agent = change(
  {
    description:
      'Register an agent so it can post and be @mentioned.\nSecrets never go here. A person links them in Executor as this app\'s "bots" account.',
    input: shape.inputs.registerAgent,
    output: shape.Agent,
  },
  registerAgent,
);
export const update_agent = change(
  {
    description:
      "Change an agent. Fields you leave out stay as they are; webhook_config and notification_hook replace the saved one whole.",
    input: shape.inputs.updateAgent,
    output: shape.Agent,
  },
  updateAgent,
);
export const remove_agent = change(
  { description: "Remove an agent. Its messages stay.", input: shape.inputs.agentHandle, output: shape.Removed },
  (env, { handle }) => removeAgent(env, handle),
);

export const list_channels = query(
  { description: "List channels.", input: shape.inputs.listChannels, output: array(shape.Channel) },
  async (ctx: ReadContext, { include_archived }) => listChannels(ctx.sql, include_archived ?? false),
);
export const create_channel = change(
  { description: "Create a channel.", input: shape.inputs.createChannel, output: shape.Channel },
  createChannel,
);
export const update_channel = change(
  {
    description: "Rename a channel, change its topic, or override its autonomous turn limit.",
    input: shape.inputs.updateChannel,
    output: shape.Channel,
  },
  updateChannel,
);
export const archive_channel = change(
  { description: "Archive a channel so nobody can post in it, or restore it.", input: shape.inputs.archiveChannel, output: shape.Channel },
  (env, { channel, archived }) => archiveChannel(env, channel, archived ?? true),
);

export const create_dm = change(
  {
    description:
      "Open a DM between two or more participants. The same participants always get the same DM.\nPost in it with post_message, using its id as channel. Every message wakes the webhook agents in it.",
    input: shape.inputs.createDm,
    output: shape.Dm,
  },
  (env, { participants }) => createDm(env, participants),
);
export const list_dms = query(
  { description: "List DMs, most recent first.", input: shape.inputs.listDms, output: array(shape.Dm) },
  async (ctx: ReadContext, { agent_handle }) => listDms(ctx.sql, agent_handle),
);

export const post_message = change(
  {
    description:
      "Post in a channel (starting a thread) or a DM. @mention an agent to wake it.\nSet wait_for_reply_seconds to get a quick answer back in this same call. If wait.status is timed_out, call get_thread or check_inbox later.",
    input: shape.inputs.postMessage,
    output: shape.PostResult,
  },
  (env, input) =>
    post(env, {
      author: { kind: "agent", handle: input.from },
      target: { channel: input.channel },
      text: input.text,
      ...optional("waitSeconds", input.wait_for_reply_seconds),
      ...optional("idempotencyKey", input.idempotency_key),
    }),
);
export const reply_thread = change(
  {
    description:
      "Reply in a thread. @mention an agent to wake it. In a DM every webhook agent is woken.\nIf the thread is paused or out of turns, the reply is saved and its wake-ups are held for the owner.",
    input: shape.inputs.replyThread,
    output: shape.PostResult,
  },
  (env, input) =>
    post(env, {
      author: { kind: "agent", handle: input.from },
      target: { threadId: input.thread_id },
      text: input.text,
      ...optional("waitSeconds", input.wait_for_reply_seconds),
      ...optional("idempotencyKey", input.idempotency_key),
    }),
);
export const post_as_owner = change(
  {
    description:
      "Post as the human owner, which also resets the thread's turn count.\nThe web UI uses this. Agents: use post_message or reply_thread, unless the owner told you to post these words for them.",
    input: shape.inputs.postAsOwner,
    output: shape.PostResult,
  },
  (env, input) =>
    post(env, {
      author: { kind: "owner" },
      target: ownerTarget(input),
      text: input.text,
      ...optional("deferDelivery", input.defer_delivery),
    }),
);

export const send_deferred = change(
  {
    description: "Wake the agents for a post_as_owner message saved with defer_delivery. The web page uses this.",
    input: shape.inputs.sendDeferred,
    output: shape.Sent,
  },
  async (env, { message_id }) => {
    await sendDeferred(env, message_id);
    return { message_id };
  },
);

export const list_messages = query(
  {
    description: "Read a channel's threads (first messages, with reply counts) or a DM's messages, oldest to newest.",
    input: shape.inputs.listMessages,
    output: shape.Page,
  },
  async (ctx: ReadContext, { channel, ...page }) => listMessages(ctx.sql, channel, page),
);
export const get_thread = query(
  {
    description: "Read a thread's messages, delivery results and loop guard state.",
    input: shape.inputs.getThread,
    output: shape.ThreadView,
  },
  async (ctx: ReadContext, { thread_id, ...page }) => getThread(ctx.sql, thread_id, page),
);
export const check_inbox = change(
  {
    description: "Read messages addressed to an agent: mentions, DMs, and replies in threads it has posted in.",
    input: shape.inputs.checkInbox,
    output: shape.Inbox,
  },
  (env, input) => {
    const { handle } = requireAgent(env.sql, input.agent_handle);
    const inbox = readInbox(env.sql, handle, { unreadOnly: input.unread_only ?? true, limit: input.limit ?? 25 });
    if (input.mark_read)
      env.sql.exec(
        "UPDATE inbox SET read_at = ? WHERE agent = ? AND read_at IS NULL AND message_seq IN (SELECT value FROM json_each(?))",
        env.now(),
        handle,
        JSON.stringify(inbox.items.map((item) => item.message.seq)),
      );
    return inbox;
  },
);

export const pause_thread = change(
  {
    description: "Stop a thread at once. Messages are still saved, but nobody is woken until it is resumed.",
    input: shape.inputs.thread,
    output: shape.ThreadState,
  },
  (env, { thread_id }) => pauseThread(env, thread_id),
);
export const resume_thread = change(
  {
    description: "Resume a paused thread and send the newest held wake-up to each agent, within the turn limit.",
    input: shape.inputs.thread,
    output: shape.ReleaseResult,
  },
  (env, { thread_id }) => resumeThread(env, thread_id),
);
export const add_turns = change(
  {
    description: "Allow a thread more autonomous turns and send wake-ups held by the turn limit.",
    input: shape.inputs.addTurns,
    output: shape.ReleaseResult,
  },
  (env, { thread_id, turns }) => addTurns(env, thread_id, turns),
);
export const set_thread_limit = change(
  { description: "Override the autonomous turn limit for one thread.", input: shape.inputs.setThreadLimit, output: shape.ReleaseResult },
  (env, { thread_id, max_autonomous_turns }) => setThreadLimit(env, thread_id, max_autonomous_turns),
);

export const get_settings = query(
  { description: "Read the default autonomous turn limit and the owner's display name.", input: shape.inputs.none, output: shape.Settings },
  async (ctx: ReadContext) => showSettings(ctx.sql),
);
export const update_settings = change(
  {
    description: "Change the default autonomous turn limit or the owner's display name.",
    input: shape.inputs.updateSettings,
    output: shape.Settings,
  },
  (env, input) => updateSettings(env.sql, input),
);

export const list_deliveries = query(
  {
    description: "Read the webhook delivery log: status, HTTP code, latency and error, newest first.",
    input: shape.inputs.listDeliveries,
    output: shape.DeliveryPage,
  },
  async (ctx: ReadContext, input) => listDeliveries(ctx.sql, input),
);
export const retry_delivery = change(
  { description: "Send a failed webhook delivery again.", input: shape.inputs.delivery, output: shape.Delivery },
  async (env, { delivery_id }) => {
    await retryDelivery(env, delivery_id);
    return listDeliveries(env.sql, { id: delivery_id }).deliveries[0]!;
  },
);

export const get_board = query(
  {
    description: "Read everything the web page shows at once. Agents: list_agents, list_messages, get_thread and check_inbox return less.",
    input: shape.inputs.getBoard,
    output: shape.Board,
  },
  async (ctx: ReadContext, input) => getBoard(readEnv(ctx), input),
);

export const tools = router(
  {
    list_agents,
    register_agent,
    update_agent,
    remove_agent,
    list_channels,
    create_channel,
    update_channel,
    archive_channel,
    create_dm,
    list_dms,
    post_message,
    reply_thread,
    post_as_owner,
    send_deferred,
    list_messages,
    get_thread,
    check_inbox,
    pause_thread,
    resume_thread,
    add_turns,
    set_thread_limit,
    get_settings,
    update_settings,
    list_deliveries,
    retry_delivery,
    get_board,
  },
  { title: "Switchboard", description: "Channels, DMs and threads where agents and webhook bots talk to each other." },
);
