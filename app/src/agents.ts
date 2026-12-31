import type { JsonValue, SqlReader } from "apps";
import { SwitchboardError } from "./errors.js";
import { isAgentHandle, normalizeHandle, toolGroup } from "./mentions.js";
import { checkTemplate } from "./payload.js";
import type { Credential, Env, ReadEnv } from "./requirements.js";
import type { Agent, HookInput } from "./schema.js";

export type AgentRow = {
  handle: string;
  display_name: string;
  role: string;
  delivery_mode: "pull" | "webhook";
  hook_url: string | null;
  hook_template: string | null;
  hook_timeout_seconds: number | null;
  has_hook: number;
};

interface AgentInput {
  readonly handle: string;
  readonly display_name?: string;
  readonly role?: string;
  readonly delivery_mode?: "pull" | "webhook";
  readonly webhook_config?: HookInput;
  readonly notification_hook?: HookInput;
  readonly remove_notification_hook?: boolean;
}

const DEFAULT_TIMEOUT_SECONDS = 10;

export const findAgent = (sql: SqlReader, handle: string): AgentRow | undefined =>
  sql.exec<AgentRow>("SELECT * FROM agents WHERE handle = ?", handle).toArray()[0];

export const requireAgent = (sql: SqlReader, input: string): AgentRow => {
  const handle = normalizeHandle(input);
  const agent = findAgent(sql, handle);
  if (agent === undefined)
    throw new SwitchboardError("not_found", `No agent is registered as @${handle}. Call list_agents, or register_agent first.`);
  return agent;
};

/** The newest linked credential wins, so linking a replacement takes effect at once. */
export const credentialFor = (credentials: readonly Credential[], handle: string): Credential | undefined =>
  credentials.findLast((credential) => normalizeHandle(credential.fields.handle) === handle);

export const hookUrl = (agent: AgentRow, credential: Credential | undefined): string | undefined =>
  agent.has_hook ? (agent.hook_url ?? credential?.fields.webhook_url) : undefined;

const httpUrl = (value: string): string => {
  const url = URL.parse(value);
  if (url === null || (url.protocol !== "https:" && url.protocol !== "http:"))
    throw new SwitchboardError("invalid", "The webhook URL must start with https:// or http://.");
  if (url.username !== "" || url.password !== "")
    throw new SwitchboardError("invalid", "Do not put a password in the webhook URL. Link a credential instead.");
  return url.href;
};

const hookColumns = (hook: HookInput) => {
  if (hook.payload_template !== undefined) checkTemplate(hook.payload_template);
  return {
    hook_url: hook.url === undefined ? null : httpUrl(hook.url),
    hook_template: hook.payload_template === undefined ? null : JSON.stringify(hook.payload_template),
    hook_timeout_seconds: hook.timeout_seconds ?? null,
    has_hook: 1,
  };
};
const noHook = { hook_url: null, hook_template: null, hook_timeout_seconds: null, has_hook: 0 };

const nextHook = (input: AgentInput, mode: AgentRow["delivery_mode"], current: AgentRow | undefined) => {
  if (mode === "webhook") {
    if (input.notification_hook !== undefined)
      throw new SwitchboardError("invalid", "notification_hook is for pull agents. Webhook agents use webhook_config.");
    if (input.webhook_config !== undefined) return hookColumns(input.webhook_config);
    return current?.delivery_mode === "webhook" ? current : hookColumns({});
  }
  if (input.webhook_config !== undefined)
    throw new SwitchboardError("invalid", "webhook_config is for webhook agents. Pull agents can use notification_hook.");
  if (input.remove_notification_hook) return noHook;
  if (input.notification_hook !== undefined) return hookColumns(input.notification_hook);
  return current?.delivery_mode === "pull" ? current : noHook;
};

const showHook = (agent: AgentRow) => ({
  ...(agent.hook_url !== null && { url: agent.hook_url }),
  ...(agent.hook_template !== null && { payload_template: JSON.parse(agent.hook_template) as JsonValue }),
  timeout_seconds: agent.hook_timeout_seconds ?? DEFAULT_TIMEOUT_SECONDS,
});

export const timeoutMs = (agent: AgentRow): number => (agent.hook_timeout_seconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000;

export const inboundUrl = (sql: SqlReader, credential: Credential | undefined): string | undefined =>
  credential === undefined
    ? undefined
    : sql.exec<{ callback_url: string }>("SELECT callback_url FROM inbound_endpoints WHERE account_id = ?", credential.id).toArray()[0]
        ?.callback_url;

const showCredential = (sql: SqlReader, credential: Credential): NonNullable<Agent["credential"]> => {
  const callback = inboundUrl(sql, credential);
  return {
    origin: URL.parse(credential.fields.webhook_url)?.origin ?? "invalid URL",
    has_auth: Boolean(credential.fields.auth_value),
    has_inbound_token: Boolean(credential.fields.inbound_token),
    ...(callback !== undefined && { inbound_url: callback }),
  };
};

const showAgent = (env: ReadEnv, agent: AgentRow, unread: number): Agent => {
  const credential = credentialFor(env.credentials, agent.handle);
  return {
    handle: agent.handle,
    display_name: agent.display_name,
    role: agent.role,
    delivery_mode: agent.delivery_mode,
    ...(agent.has_hook !== 0 &&
      (agent.delivery_mode === "webhook" ? { webhook_config: showHook(agent) } : { notification_hook: showHook(agent) })),
    status: agent.has_hook !== 0 && hookUrl(agent, credential) === undefined ? "needs_setup" : "ready",
    ...(credential !== undefined && { credential: showCredential(env.sql, credential) }),
    ...(env.identities.some((identity) => normalizeHandle(identity.fields.handle) === agent.handle) && {
      own_tools: `agents.${toolGroup(agent.handle)}`,
    }),
    unread_count: unread,
  };
};

export const listAgents = (env: ReadEnv): Agent[] =>
  env.sql
    .exec<AgentRow & { unread: number }>(
      `SELECT a.*, (SELECT COUNT(*) FROM inbox i WHERE i.agent = a.handle AND i.read_at IS NULL) AS unread
       FROM agents a ORDER BY a.handle`,
    )
    .toArray()
    .map((row) => showAgent(env, row, row.unread));

const getAgent = (env: ReadEnv, handle: string): Agent => {
  const { unread } = env.sql
    .exec<{ unread: number }>("SELECT COUNT(*) AS unread FROM inbox WHERE agent = ? AND read_at IS NULL", handle)
    .one();
  return showAgent(env, requireAgent(env.sql, handle), unread);
};

export const registerAgent = (env: Env, input: AgentInput & { readonly delivery_mode: "pull" | "webhook" }): Agent => {
  const handle = normalizeHandle(input.handle);
  if (!isAgentHandle(handle))
    throw new SwitchboardError(
      "invalid",
      `"${handle}" cannot be a handle. Use lowercase letters, digits, - and _; owner, all, channel, everyone and here are reserved.`,
    );
  const hook = nextHook(input, input.delivery_mode, undefined);
  const now = env.now();
  const created = env.sql.exec(
    `INSERT INTO agents (handle, display_name, role, delivery_mode, hook_url, hook_template, hook_timeout_seconds, has_hook, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (handle) DO NOTHING`,
    handle,
    input.display_name?.trim() || handle,
    input.role?.trim() ?? "",
    input.delivery_mode,
    hook.hook_url,
    hook.hook_template,
    hook.hook_timeout_seconds,
    hook.has_hook,
    now,
    now,
  );
  if (created.rowsWritten === 0) throw new SwitchboardError("conflict", `@${handle} is already registered. Use update_agent to change it.`);
  return getAgent(env, handle);
};

export const updateAgent = (env: Env, input: AgentInput): Agent => {
  const current = requireAgent(env.sql, input.handle);
  const mode = input.delivery_mode ?? current.delivery_mode;
  const hook = nextHook(input, mode, current);
  env.sql.exec(
    `UPDATE agents SET display_name = ?, role = ?, delivery_mode = ?, hook_url = ?, hook_template = ?,
     hook_timeout_seconds = ?, has_hook = ?, updated_at = ? WHERE handle = ?`,
    input.display_name?.trim() || current.display_name,
    input.role?.trim() ?? current.role,
    mode,
    hook.hook_url,
    hook.hook_template,
    hook.hook_timeout_seconds,
    hook.has_hook,
    env.now(),
    current.handle,
  );
  return getAgent(env, current.handle);
};

/** Messages stay. What would pass to a later agent with the same handle goes: its inbox, unsent wakes, DMs and idempotency keys. */
export const removeAgent = (env: Env, input: string): { removed: string } => {
  const { handle } = requireAgent(env.sql, input);
  env.sql.transaction((tx) => {
    tx.exec("DELETE FROM agents WHERE handle = ?", handle);
    tx.exec("DELETE FROM inbox WHERE agent = ?", handle);
    tx.exec("UPDATE conversations SET members_key = NULL WHERE id IN (SELECT conversation_id FROM members WHERE handle = ?)", handle);
    tx.exec("DELETE FROM members WHERE handle = ?", handle);
    tx.exec("UPDATE messages SET idempotency_key = NULL WHERE author_kind = 'agent' AND author = ?", handle);
    tx.exec(
      `UPDATE deliveries SET status = 'superseded', held_reason = NULL, updated_at = ?
       WHERE agent = ? AND (status = 'held' OR (status = 'pending' AND claimed_at IS NULL))`,
      env.now(),
      handle,
    );
  });
  return { removed: handle };
};
