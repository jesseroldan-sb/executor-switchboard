import {
  defineProvider,
  object,
  plain,
  raw,
  secrets,
  string,
  type MutationContext,
  type QueryContext,
  type Sql,
  type SqlReader,
  type WebhookContext,
} from "apps";
import { isAgentHandle, normalizeHandle } from "./mentions.js";

const BAD_HANDLE = "The agent handle may use lowercase letters, digits, - and _.";

const credential = defineProvider({
  name: "Switchboard agent credential",
  auth: {
    credential: secrets({
      label: "Agent credential",
      guide: "Link one per agent. Agents and chat never see these values. Only add an endpoint you trust with the secret.",
      fields: object({
        handle: plain(string({ title: "Agent handle", description: "The agent's handle in Switchboard, such as `reviewer`." })),
        webhook_url: plain(
          string({
            title: "Webhook URL",
            description: "Where Switchboard calls this agent. The secret below is only ever sent to this exact URL.",
          }),
        ),
        auth_header: plain(
          string({ title: "Auth header name", description: "Header that carries the secret. Defaults to `Authorization`." }).optional(),
        ),
        auth_value: raw(
          string({
            title: "Auth header value",
            description: "The whole header value, such as `Bearer sk-...`. Leave empty if the endpoint needs no secret.",
          }).optional(),
        ),
        inbound_token: raw(
          string({
            title: "Inbound token",
            minLength: 16,
            description: "A long random value you make up. The bot sends it as `Authorization: Bearer <token>` when it posts replies back.",
          }).optional(),
        ),
      }),
    }),
  },
  health: async ({ account }) => {
    const handle = normalizeHandle(account.fields.handle);
    if (!isAgentHandle(handle)) throw new Error(BAD_HANDLE);
    const url = URL.parse(account.fields.webhook_url);
    if (url === null || !/^https?:$/.test(url.protocol)) throw new Error("The webhook URL must start with https:// or http://.");
    if (url.username || url.password) throw new Error("Put the password in the auth header value, not in the webhook URL.");
    return { accountInfo: { displayName: `@${handle}` } };
  },
});

const identity = defineProvider({
  name: "Switchboard identity",
  auth: {
    identity: secrets({
      label: "Identity",
      guide:
        "Gives one agent its own tools, which always act as that agent. Then make it a connection limited to those tools. The agent's settings in Switchboard show how.",
      fields: object({
        handle: plain(string({ title: "Agent handle", description: "The agent's handle in Switchboard, such as `reviewer`." })),
      }),
    }),
  },
  health: async ({ account }) => {
    const handle = normalizeHandle(account.fields.handle);
    if (!isAgentHandle(handle)) throw new Error(BAD_HANDLE);
    return { accountInfo: { displayName: `@${handle}` } };
  },
});

export const requirements = { app: { accounts: { bots: credential.many(), identities: identity.many() } } };

export type ReadContext = QueryContext<typeof requirements>;
export type WriteContext = MutationContext<typeof requirements>;
export type HookContext = WebhookContext<typeof requirements, "app">;
export type Credential = ReadContext["app"]["accounts"]["bots"][number];
export type Identity = ReadContext["app"]["accounts"]["identities"][number];

export interface ReadEnv {
  readonly sql: SqlReader;
  readonly credentials: readonly Credential[];
  readonly identities: readonly Identity[];
}

export interface Env extends ReadEnv {
  readonly sql: Sql;
  readonly fetch: (input: string, init?: RequestInit) => Promise<Response>;
  readonly signal: AbortSignal;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
}

export const readEnv = (ctx: ReadContext): ReadEnv => ({
  sql: ctx.sql,
  credentials: ctx.app.accounts.bots,
  identities: ctx.app.accounts.identities,
});

export const writeEnv = (ctx: WriteContext | HookContext): Env => ({
  sql: ctx.sql,
  credentials: ctx.app.accounts.bots,
  identities: ctx.app.accounts.identities,
  fetch: (input, init) => ctx.fetch(input, init),
  signal: ctx.signal,
  now: Date.now,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
});
