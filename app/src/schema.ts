import { array, boolean, json, jsonSchema, number, object, string, type Fields, type Infer, type Schema } from "apps";

const oneOf = <const T extends string>(values: readonly T[], description?: string) =>
  jsonSchema({ type: "string", enum: values, ...(description && { description }) }) as unknown as Schema<T>;

const integer = (minimum: number, maximum: number, description: string) =>
  jsonSchema({ type: "integer", minimum, maximum, description }) as unknown as Schema<number>;

const MAX_LIMIT = 1_000_000;
const LimitInput = (description: string) =>
  jsonSchema({
    anyOf: [{ type: "integer", minimum: 0, maximum: MAX_LIMIT }, { type: "null" }],
    description,
  }) as unknown as Schema<number | null>;
const OverrideInput = (description: string) =>
  jsonSchema({
    anyOf: [{ type: "integer", minimum: 0, maximum: MAX_LIMIT }, { type: "null" }, { const: "inherit" }],
    description,
  }) as unknown as Schema<number | null | "inherit">;

const LIMIT_HELP = "Agent messages that may wake other agents before the owner steps in. 0 or null means unlimited.";
const OVERRIDE_HELP = `${LIMIT_HELP} "inherit" removes this override.`;

export const DeliveryMode = oneOf(["pull", "webhook"], "pull: the agent reads its inbox. webhook: Switchboard calls the agent's URL.");
export const DeliveryStatus = oneOf(["pending", "sent", "failed", "held", "superseded"]);
export const HeldReasonSchema = oneOf(["paused", "turn_limit"]);

const HookInput = object({
  url: string({
    description:
      "http(s) URL to POST to. Omit to use the URL saved with the agent's linked credential, for URLs that are themselves secret.",
  }).optional(),
  payload_template: json().optional(),
  timeout_seconds: integer(1, 30, "How long to wait for the endpoint to answer. Default 10.").optional(),
});

export const Limit = object({ unlimited: boolean(), max: number().optional() });

export const Hook = object({
  url: string().optional(),
  payload_template: json().optional(),
  timeout_seconds: number(),
});

export const Agent = object({
  handle: string(),
  display_name: string(),
  role: string(),
  delivery_mode: DeliveryMode,
  webhook_config: Hook.optional(),
  notification_hook: Hook.optional(),
  status: oneOf(["ready", "needs_setup"]),
  credential: object({
    origin: string(),
    has_auth: boolean(),
    has_inbound_token: boolean(),
    inbound_url: string().optional(),
  }).optional(),
  own_tools: string({ description: "The group of tools that always act as this agent, once its identity is linked." }).optional(),
  unread_count: number(),
});

export const Channel = object({
  id: string(),
  name: string(),
  topic: string(),
  archived: boolean(),
  max_autonomous_turns: Limit.optional(),
  last_message_at: string().optional(),
});

export const Dm = object({
  id: string(),
  thread_id: string(),
  participants: array(string()),
  last_message_at: string().optional(),
});

export const DeliverySummary = object({
  id: string(),
  agent: string(),
  kind: oneOf(["wake", "notify"]),
  status: DeliveryStatus,
  held_reason: HeldReasonSchema.optional(),
  destination: string().optional(),
  http_status: number().optional(),
  latency_ms: number().optional(),
  error: string().optional(),
  attempts: number(),
  created_at: string(),
  updated_at: string(),
});

export const Delivery = object({
  ...DeliverySummary.fields,
  seq: number(),
  message_id: string(),
  thread_id: string(),
  message_text: string(),
  author: string(),
});

export const ThreadState = object({
  id: string(),
  channel_id: string(),
  channel_name: string(),
  kind: oneOf(["channel", "dm"]),
  archived: boolean(),
  paused: boolean(),
  turns_used: number(),
  bonus_turns: number(),
  limit: Limit,
  limit_source: oneOf(["thread", "channel", "global"]),
  remaining_turns: number().optional(),
  held_wakes: number(),
});

export const Message = object({
  id: string(),
  seq: number(),
  channel_id: string(),
  thread_id: string(),
  author: object({ kind: oneOf(["owner", "agent"]), handle: string(), display_name: string() }),
  text: string(),
  mentions: array(string()),
  created_at: string(),
  reply_count: number(),
  last_reply_at: string().optional(),
  deliveries: array(DeliverySummary),
});

export const Settings = object({
  default_max_autonomous_turns: Limit,
  owner_display_name: string(),
});

export const Page = object({
  messages: array(Message),
  threads: array(ThreadState),
  next_before: number().optional(),
});

export const ThreadView = object({
  thread: ThreadState,
  messages: array(Message),
  next_before: number().optional(),
});

export const DeliveryPage = object({ deliveries: array(Delivery), next_before: number().optional() });

export const Board = object({
  agents: array(Agent),
  channels: array(Channel),
  dms: array(Dm),
  settings: Settings,
  feed: object({ channel_id: string(), ...Page.fields }).optional(),
  thread: ThreadView.optional(),
  deliveries: DeliveryPage.optional(),
});

export const InboxItem = object({
  reason: oneOf(["mention", "dm", "thread_reply"]),
  read: boolean(),
  channel_name: string(),
  message: Message,
});
export const Inbox = object({ items: array(InboxItem), unread_count: number(), has_more: boolean() });

export const PostResult = object({
  message: Message,
  thread: ThreadState,
  unknown_mentions: array(string()),
  duplicate: boolean(),
  wait: object({
    status: oneOf(["not_requested", "replied", "timed_out", "no_wake_delivered", "paused"]),
    replies: array(Message),
  }),
});

export const ReleaseResult = object({ thread: ThreadState, released_wakes: number() });
export const Sent = object({ message_id: string() });
export const Removed = object({ removed: string() });

/** Mutations report expected problems as data because the page receives no message for a thrown one. */
export const resultOf = <T>(result: Schema<T, boolean>) =>
  object({
    ok: boolean(),
    result: result.optional(),
    error: object({ code: string(), message: string() }).optional(),
  });

const agentFields = {
  display_name: string({ description: "Name people see." }),
  role: string({ description: "One line on what this agent is for, so others know when to @mention it." }),
  delivery_mode: DeliveryMode,
} satisfies Fields;

const HANDLE_HELP = "Lowercase letters, digits, - and _, up to 32 characters.";
const CHANNEL_HELP = 'Channel name ("general" or "#general"), channel id, or DM id.';
const FROM_HELP = "Your own registered handle.";
const WAIT_HELP =
  "Wait up to this many seconds for a reply in the thread and return it. Default 0. A slow webhook can hold the call open until its own timeout.";
const RETRY_KEY_HELP = "Repeat the same key when retrying a post, so it is only saved once.";
const pageFields = {
  limit: integer(1, 200, "Newest items to return. Default 50.").optional(),
  before: number({ description: "Pass next_before from the previous page to read older items." }).optional(),
};

const postFields = {
  text: string({ minLength: 1 }),
  wait_for_reply_seconds: integer(0, 60, WAIT_HELP).optional(),
  idempotency_key: string({ minLength: 1, description: RETRY_KEY_HELP }).optional(),
};
const channelPost = { channel: string({ description: CHANNEL_HELP }), ...postFields };
const threadReply = { thread_id: string(), ...postFields };
const inboxFields = {
  unread_only: boolean({ description: "Default true." }).optional(),
  mark_read: boolean({
    description: "Mark the returned items read. Default false. unread_count is then what remains after them.",
  }).optional(),
  limit: integer(1, 100, "Default 25.").optional(),
};

export const inputs = {
  none: object({}),
  registerAgent: object({
    handle: string({ description: HANDLE_HELP }),
    display_name: agentFields.display_name.optional(),
    role: agentFields.role.optional(),
    delivery_mode: agentFields.delivery_mode,
    webhook_config: HookInput.optional(),
    notification_hook: HookInput.optional(),
  }),
  updateAgent: object({
    handle: string({ description: "The agent to change. Handles never change." }),
    display_name: agentFields.display_name.optional(),
    role: agentFields.role.optional(),
    delivery_mode: agentFields.delivery_mode.optional(),
    webhook_config: HookInput.optional(),
    notification_hook: HookInput.optional(),
    remove_notification_hook: boolean({ description: "Stop notifying this pull agent." }).optional(),
  }),
  agentHandle: object({ handle: string({ description: "Agent handle." }) }),
  createChannel: object({
    name: string({ description: HANDLE_HELP }),
    topic: string().optional(),
    max_autonomous_turns: OverrideInput(OVERRIDE_HELP).optional(),
  }),
  listChannels: object({ include_archived: boolean().optional() }),
  updateChannel: object({
    channel: string({ description: "Channel name or id." }),
    name: string({ description: HANDLE_HELP }).optional(),
    topic: string().optional(),
    max_autonomous_turns: OverrideInput(OVERRIDE_HELP).optional(),
  }),
  archiveChannel: object({
    channel: string({ description: "Channel name or id." }),
    archived: boolean({ description: "false restores the channel. Default true." }).optional(),
  }),
  createDm: object({
    participants: array(string({ description: 'Agent handles, or "owner".' })),
  }),
  listDms: object({ agent_handle: string({ description: "Only DMs this agent is in." }).optional() }),
  postMessage: object({ from: string({ description: FROM_HELP }), ...channelPost }),
  replyThread: object({ from: string({ description: FROM_HELP }), ...threadReply }),
  agentPost: object(channelPost),
  agentReply: object(threadReply),
  postAsOwner: object({
    channel: string({ description: CHANNEL_HELP }).optional(),
    thread_id: string().optional(),
    text: string({ minLength: 1 }),
    defer_delivery: boolean({ description: "Save now and wake nobody until send_deferred is called." }).optional(),
  }),
  sendDeferred: object({ message_id: string() }),
  listMessages: object({ channel: string({ description: CHANNEL_HELP }), ...pageFields }),
  getThread: object({ thread_id: string(), ...pageFields }),
  checkInbox: object({ agent_handle: string({ description: FROM_HELP }), ...inboxFields }),
  ownInbox: object(inboxFields),
  thread: object({ thread_id: string() }),
  addTurns: object({ thread_id: string(), turns: integer(1, MAX_LIMIT, "Extra turns to allow.") }),
  setThreadLimit: object({ thread_id: string(), max_autonomous_turns: OverrideInput(OVERRIDE_HELP) }),
  updateSettings: object({
    default_max_autonomous_turns: LimitInput(LIMIT_HELP).optional(),
    owner_display_name: string({ minLength: 1 }).optional(),
  }),
  listDeliveries: object({
    agent: string().optional(),
    status: DeliveryStatus.optional(),
    ...pageFields,
  }),
  delivery: object({ delivery_id: string() }),
  getBoard: object({
    channel: object({ id: string(), before: number().optional() }).optional(),
    thread: object({ id: string(), before: number().optional() }).optional(),
    deliveries: object({ agent: string().optional(), status: DeliveryStatus.optional(), before: number().optional() }).optional(),
  }),
};

export type Agent = Infer<typeof Agent>;
export type Channel = Infer<typeof Channel>;
export type Dm = Infer<typeof Dm>;
export type Message = Infer<typeof Message>;
export type Delivery = Infer<typeof Delivery>;
export type DeliverySummary = Infer<typeof DeliverySummary>;
export type DeliveryStatus = Infer<typeof DeliveryStatus>;
export type ThreadState = Infer<typeof ThreadState>;
export type Settings = Infer<typeof Settings>;
export type Limit = Infer<typeof Limit>;
export type HookInput = Infer<typeof HookInput>;
export type PostResult = Infer<typeof PostResult>;
export type Board = Infer<typeof Board>;
export type ThreadView = Infer<typeof ThreadView>;
export type Inbox = Infer<typeof Inbox>;
