import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createSocket } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const EXECUTOR = "executor@2.0.0-beta.118";
const APP = new URL("../../app/", import.meta.url);

const freePort = () =>
  new Promise((resolve) => {
    const probe = createSocket().listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

export const until = async (what, check, seconds = 30) => {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(200);
  }
};

const stopTree = (child) =>
  new Promise((resolve) => {
    if (child.exitCode !== null) return resolve();
    child.once("exit", resolve);
    if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" });
    else process.kill(-child.pid, "SIGTERM");
  });

/** Starts a throwaway Executor with its own data, or uses the one in SWITCHBOARD_E2E_DATA and SWITCHBOARD_E2E_PORT. */
export const startExecutor = async () => {
  const reuse = process.env.SWITCHBOARD_E2E_DATA;
  const data = reuse ?? mkdtempSync(join(tmpdir(), "switchboard-e2e-"));
  const port = Number(process.env.SWITCHBOARD_E2E_PORT ?? (await freePort()));
  let log = "";
  let child;
  if (!reuse) {
    child = spawn(`npx --yes ${EXECUTOR} serve`, {
      shell: true,
      cwd: data,
      detached: process.platform !== "win32",
      env: {
        ...process.env,
        EXECUTOR_DATA_DIR: data,
        EXECUTOR_PORT: String(port),
        EXECUTOR_KEY_STORAGE: "file",
        EXECUTOR_NO_UPDATE_CHECK: "1",
        EXECUTOR_CATALOG_URL: "off",
        DO_NOT_TRACK: "1",
      },
    });
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (log = (log + chunk).slice(-4000)));
  }
  const stop = async () => {
    if (!child) return;
    await stopTree(child);
    rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  };
  const base = `http://127.0.0.1:${port}`;
  try {
    const key = await until(
      "Executor to start",
      async () => {
        if (child && child.exitCode !== null) throw new Error("Executor stopped early");
        try {
          const { apiKey } = JSON.parse(readFileSync(join(data, "keys.json"), "utf8"));
          return (await fetch(`${base}/v1/apps`, { headers: { authorization: `Bearer ${apiKey}` } })).ok && apiKey;
        } catch {
          return undefined;
        }
      },
      120,
    );
    return { base, key, stop };
  } catch (error) {
    await stop();
    throw new Error(`${error.message}\n${log}`);
  }
};

const appFiles = (folder = APP) =>
  readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const url = new URL(entry.name + (entry.isDirectory() ? "/" : ""), folder);
    return entry.isDirectory()
      ? appFiles(url)
      : [{ path: relative(fileURL(APP), fileURL(url)).replaceAll("\\", "/"), content: readFileSync(url, "utf8") }];
  });
const fileURL = (url) => decodeURIComponent(url.pathname).replace(/^\/(\w:)/, "$1");

export const deploy = async ({ base, key }, name) => {
  const request = async (method, path, body) => {
    const response = await fetch(base + path, {
      method,
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text.slice(0, 1500)}`);
    return JSON.parse(text);
  };
  const { app } = await request("POST", "/v1/apps/deploy", { owner: "local", name, files: appFiles() });
  const operation =
    (kind) =>
    async (tool, input = {}) => {
      const answer = await request("POST", `/v1/app-data/${kind}`, { app: app.id, name: tool, input });
      if (kind === "query") return answer;
      if (!answer.ok) throw new Error(`${tool}: ${answer.error.message}`);
      return answer.result;
    };
  return {
    app,
    read: operation("query"),
    write: operation("mutate"),
    linkCredential: (label, fields) =>
      request("POST", `/dashboard/api/apps/${app.id}/accounts/app/bots/connections`, { method: "credential", label, fields }),
    linkIdentity: (handle) =>
      request("POST", `/dashboard/api/apps/${app.id}/accounts/app/identities/connections`, {
        method: "identity",
        label: handle,
        fields: { handle },
      }),
    connectionFor: (name, tools) =>
      request("POST", "/dashboard/api/mcp/connections", {
        id: `e2e-${randomBytes(8).toString("hex")}`,
        name,
        apps: [{ app: app.id, runsAs: [{ kind: "app" }], tools: { kind: "selected", names: tools } }],
      }),
  };
};

const json = async (response) => {
  const text = await response.text();
  if (!response.ok) throw new Error(`${response.url}: ${response.status} ${text.slice(0, 500)}`);
  return JSON.parse(text);
};
const postJson = (url, body, headers = {}) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

/** Signs a new OAuth client in to one connection, as a hosted assistant does, with the owner pressing Connect. */
export const signIn = async ({ base, key }, { url }) => {
  const pair = await json(await postJson(`${base}/auth/pair`, {}, { authorization: `Bearer ${key}` }));
  const session = await postJson(`${base}/auth/exchange`, { token: new URL(pair.url).hash.replace("#pair=", "") }, { origin: base });
  const cookie = session.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  const meta = await json(await fetch(`${base}/.well-known/oauth-authorization-server`));
  const redirect = "http://127.0.0.1:9/callback";
  const { client_id } = await json(
    await postJson(meta.registration_endpoint, {
      client_name: "switchboard-e2e",
      redirect_uris: [redirect],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  );
  const verifier = randomBytes(32).toString("base64url");
  const query = new URLSearchParams({
    response_type: "code",
    client_id,
    redirect_uri: redirect,
    scope: "mcp offline_access",
    state: "e2e",
    resource: url,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  });
  const page = await json(await fetch(`${meta.authorization_endpoint}?${query}`, { headers: { cookie } }));
  const consent = new URL(page.url, base);
  const approved = await json(
    await postJson(`${base}/api/auth/oauth2/consent`, { accept: true, oauth_query: consent.search.slice(1) }, { cookie, origin: base }),
  );
  const token = await json(
    await fetch(meta.token_endpoint, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: new URL(approved.url).searchParams.get("code"),
        redirect_uri: redirect,
        client_id,
        code_verifier: verifier,
        resource: url,
      }),
    }),
  );
  return { url, key: token.access_token };
};

/** A minimal MCP client over Streamable HTTP, so the tools run the way an agent runs them. */
export const connectMcp = async ({ base, key, url = `${base}/mcp` }) => {
  let session;
  let id = 0;
  const send = async (method, params, notification = false) => {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(session && { "mcp-session-id": session }),
      },
      body: JSON.stringify({ jsonrpc: "2.0", ...(!notification && { id: ++id }), method, params }),
    });
    session ??= response.headers.get("mcp-session-id") ?? undefined;
    const text = await response.text();
    if (notification) return undefined;
    const body = response.headers.get("content-type")?.includes("event-stream")
      ? text
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5))
          .map((line) => JSON.parse(line))
          .find((message) => message.id === id)
      : JSON.parse(text);
    if (body?.error || body === undefined) throw new Error(`${method}: ${JSON.stringify(body?.error ?? text)}`);
    return body.result;
  };
  await send("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "switchboard-e2e", version: "1" } });
  await send("notifications/initialized", {}, true);
  return { list: () => send("tools/list", {}), call: (name, args) => send("tools/call", { name, arguments: args }) };
};

export const startBot = async () => {
  const received = [];
  let answer = () => ({ status: 200 });
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const call = { headers: request.headers, body: JSON.parse(body) };
    received.push(call);
    const { status, text = "" } = await answer(call);
    response.writeHead(status).end(text);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/hook`,
    received,
    onCall: (next) => (answer = next),
    stop: () => {
      server.closeAllConnections();
      server.close();
    },
  };
};
