import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Sql, SqlReader, SqlRow, SqlValue } from "apps";
import { registerAgent } from "../app/src/agents.js";
import { post, type Author, type Target } from "../app/src/messaging.js";
import type { Credential, Env, Identity } from "../app/src/requirements.js";

const migrations = new URL("../app/migrations/", import.meta.url);

const openSql = (): Sql => {
  const db = new DatabaseSync(":memory:");
  for (const file of readdirSync(migrations).sort()) db.exec(readFileSync(new URL(file, migrations), "utf8"));
  const total = db.prepare("SELECT total_changes() AS n");
  const reader: SqlReader = {
    exec: <Row extends SqlRow>(query: string, ...bindings: SqlValue[]) => {
      const before = Number(total.get()!.n);
      const rows = db.prepare(query).all(...(bindings as (string | number | null)[])) as Row[];
      return {
        columnNames: Object.keys(rows[0] ?? {}),
        rowsRead: rows.length,
        rowsWritten: Number(total.get()!.n) - before,
        toArray: () => rows,
        one: () => {
          if (rows.length !== 1) throw new Error(`Expected one row, got ${rows.length}`);
          return rows[0]!;
        },
        [Symbol.iterator]: () => rows[Symbol.iterator](),
      };
    },
  };
  return {
    ...reader,
    transaction: (work) => {
      db.exec("BEGIN");
      try {
        const value = work(reader);
        db.exec("COMMIT");
        return value;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
};

export interface Call {
  readonly url: string;
  readonly headers: Headers;
  readonly body: any;
}
type Endpoint = (call: Call, signal: AbortSignal) => Response | Promise<Response>;

/** A Switchboard over in-memory SQLite, with a fake network and a clock that only sleep advances. */
export const board = () => {
  let time = Date.UTC(2030, 0, 1);
  const calls: Call[] = [];
  const endpoints = new Map<string, Endpoint>();
  const credentials: Credential[] = [];
  const identities: Identity[] = [];
  const env: Env = {
    sql: openSql(),
    credentials,
    identities,
    signal: new AbortController().signal,
    now: () => time,
    sleep: async (ms) => {
      time += ms;
      await new Promise((resolve) => setImmediate(resolve));
    },
    fetch: async (url, init) => {
      const call = { url, headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) };
      calls.push(call);
      const endpoint = endpoints.get(url);
      return endpoint ? endpoint(call, init!.signal!) : new Response("ok");
    },
  };
  const link = (fields: Partial<Credential["fields"]> & { handle: string }) => {
    const id = `acc_${credentials.length + 1}`;
    const callback = `https://executor.test/api/webhooks/app/${id}`;
    credentials.push({ id, method: "credential", fields: { webhook_url: `https://${fields.handle}.test/hook`, ...fields } } as Credential);
    env.sql.exec("INSERT INTO inbound_endpoints (account_id, subscription_id, callback_url) VALUES (?, ?, ?)", id, `whk_${id}`, callback);
    return credentials.at(-1)!;
  };
  return {
    env,
    calls,
    link,
    identify: (handle: string) => void identities.push({ id: `idn_${handle}`, method: "identity", fields: { handle } } as Identity),
    advance: (ms: number) => void (time += ms),
    respond: (handle: string, endpoint: Endpoint) => void endpoints.set(`https://${handle}.test/hook`, endpoint),
    webhookBot: (handle: string) =>
      registerAgent(env, { handle, delivery_mode: "webhook", webhook_config: { url: `https://${handle}.test/hook` } }),
    pullAgent: (handle: string) => registerAgent(env, { handle, delivery_mode: "pull" }),
    say: (from: string, target: Target | string, text: string, waitSeconds?: number) => {
      const author: Author = from === "owner" ? { kind: "owner" } : { kind: "agent", handle: from };
      return post(env, {
        author,
        target: typeof target === "string" ? { channel: target } : target,
        text,
        ...(waitSeconds !== undefined && { waitSeconds }),
      });
    },
    woken: () => calls.map((call) => new URL(call.url).hostname.replace(".test", "")),
  };
};

export type Board = ReturnType<typeof board>;
