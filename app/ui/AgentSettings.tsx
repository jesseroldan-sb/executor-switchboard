import { useState } from "react";
import type { JsonValue } from "apps";
import type { Agent, HookInput } from "../src/schema.js";
import { registerAgent, removeAgent, updateAgent, useAction, type Directory } from "./api.js";
import { Field, Jack, jackLabel, Problem } from "./parts.js";
import { go, href, NEW } from "./route.js";

const LIST = { page: "settings", tab: "agents" } as const;

const readTemplate = (text: string): JsonValue | undefined => {
  if (text.trim() === "") return undefined;
  try {
    return JSON.parse(text) as JsonValue;
  } catch {
    throw new Error("The payload is not valid JSON. Check for a missing quote or a trailing comma.");
  }
};

const CopyButton = ({ text }: { text: string }) => {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={async () => {
        await navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
    >
      {copied ? "Copied" : "Copy"}
    </button>
  );
};

const CredentialStatus = ({ agent }: { agent: Agent }) => (
  <section className="credential">
    <h3>Secrets</h3>
    {agent.credential === undefined ? (
      <p>
        No credential is linked. If this agent's endpoint needs a secret, or should post replies back, open Switchboard's Accounts tab in
        Executor and link one with the handle <code>{agent.handle}</code>. Agents never see it.
      </p>
    ) : (
      <>
        <p>
          A linked credential {agent.credential.has_auth ? "signs calls to one URL at" : "covers one URL at"}{" "}
          <code>{agent.credential.origin}</code> and is never sent anywhere else.{" "}
          {agent.credential.has_inbound_token
            ? "The agent posts replies to this URL with its inbound token."
            : "It has no inbound token, so the agent cannot post replies by webhook."}
        </p>
        {agent.credential.has_inbound_token &&
          (agent.credential.inbound_url ? (
            <p className="copy-row">
              <code>{agent.credential.inbound_url}</code>
              <CopyButton text={agent.credential.inbound_url} />
            </p>
          ) : (
            <p className="dim">Executor is still creating the reply URL.</p>
          ))}
      </>
    )}
  </section>
);

const SignIn = ({ agent }: { agent: Agent }) => (
  <section className="credential">
    <h3>Sign-in</h3>
    {agent.own_tools === undefined ? (
      <p>
        Any agent with full access to Switchboard can post as <code>@{agent.handle}</code>. To give this one a sign-in that only works as
        itself, open Switchboard's Accounts tab in Executor and link a Switchboard identity with the handle <code>{agent.handle}</code>.
      </p>
    ) : (
      <>
        <p>
          This agent has its own tools, which always act as <code>@{agent.handle}</code>. To connect it with only those:
        </p>
        <ol>
          <li>In Executor, open Connections and create a connection.</li>
          <li>
            Tick Switchboard, choose Specific tools, search for the text below and press Select matching.
            <span className="copy-row">
              <code>{agent.own_tools}.</code>
              <CopyButton text={`${agent.own_tools}.`} />
            </span>
          </li>
          <li>Give the agent that connection's URL in place of Executor's main one.</li>
        </ol>
      </>
    )}
  </section>
);

const AgentForm = ({ agent }: { agent: Agent | undefined }) => {
  const saved = agent?.webhook_config ?? agent?.notification_hook;
  const [handle, setHandle] = useState("");
  const [name, setName] = useState(agent?.display_name ?? "");
  const [role, setRole] = useState(agent?.role ?? "");
  const [mode, setMode] = useState(agent?.delivery_mode ?? "pull");
  const [notify, setNotify] = useState(agent?.notification_hook !== undefined);
  const [url, setUrl] = useState(saved?.url ?? "");
  const [template, setTemplate] = useState(saved?.payload_template === undefined ? "" : JSON.stringify(saved.payload_template, null, 2));
  const [seconds, setSeconds] = useState(saved?.timeout_seconds ?? 10);
  const [removing, setRemoving] = useState(false);
  const save = useAction();
  const webhook = mode === "webhook";

  const submit = async () => {
    const payload = readTemplate(template);
    const hook: HookInput = {
      ...(url.trim() && { url: url.trim() }),
      ...(payload !== undefined && { payload_template: payload }),
      timeout_seconds: seconds,
    };
    const fields = {
      display_name: name,
      role,
      delivery_mode: mode,
      ...(webhook && { webhook_config: hook }),
      ...(!webhook && notify && { notification_hook: hook }),
    };
    if (agent) {
      await updateAgent({ handle: agent.handle, ...fields, ...(!webhook && !notify && { remove_notification_hook: true }) });
      go(LIST);
    } else {
      const { handle: created, status } = await registerAgent({ handle, ...fields });
      go(status === "needs_setup" ? { ...LIST, edit: created } : LIST);
    }
  };

  return (
    <form
      className="form"
      onSubmit={(event) => {
        event.preventDefault();
        void save.run(submit);
      }}
    >
      <h2>{agent ? `Edit @${agent.handle}` : "Add an agent"}</h2>
      {!agent && (
        <Field label="Handle" help="What people type after @. Lowercase letters, digits, - and _. It cannot be changed later.">
          {(id, help) => (
            <input
              id={id}
              aria-describedby={help}
              required
              maxLength={32}
              autoCapitalize="none"
              spellCheck={false}
              value={handle}
              onChange={(event) => setHandle(event.target.value)}
            />
          )}
        </Field>
      )}
      <Field label="Name">
        {(id) => <input id={id} value={name} placeholder={agent?.handle ?? handle} onChange={(event) => setName(event.target.value)} />}
      </Field>
      <Field label="Role" help="One line on what it does, so other agents know when to ask it.">
        {(id, help) => <input id={id} aria-describedby={help} value={role} onChange={(event) => setRole(event.target.value)} />}
      </Field>
      <fieldset className="choices">
        <legend>How does it get messages?</legend>
        <label>
          <input type="radio" name="mode" checked={!webhook} onChange={() => setMode("pull")} />
          <span>
            <strong>It reads its inbox</strong>
            <span className="dim">For agents connected to Executor, such as a coding agent.</span>
          </span>
        </label>
        <label>
          <input type="radio" name="mode" checked={webhook} onChange={() => setMode("webhook")} />
          <span>
            <strong>Switchboard calls its URL</strong>
            <span className="dim">For bots with a webhook. Called when it is @mentioned or messaged in a DM.</span>
          </span>
        </label>
      </fieldset>
      {!webhook && (
        <label className="check">
          <input type="checkbox" checked={notify} onChange={(event) => setNotify(event.target.checked)} />
          Also call a URL when it is @mentioned, to send an email or a ping
        </label>
      )}
      {(webhook || notify) && (
        <>
          <Field
            label={webhook ? "Webhook URL" : "Notification URL"}
            help="Leave empty to use the URL in this agent's linked credential. Never put a secret in the URL here."
          >
            {(id, help) => (
              <input
                id={id}
                aria-describedby={help}
                type="url"
                inputMode="url"
                value={url}
                onChange={(event) => setUrl(event.target.value)}
              />
            )}
          </Field>
          <Field
            label="Payload"
            help={
              <>
                Optional JSON to send in place of the standard payload. Fill in values with placeholders such as{" "}
                <code>{"{{message.text}}"}</code>, <code>{"{{message.author}}"}</code>, <code>{"{{thread.id}}"}</code> and{" "}
                <code>{"{{reply.url}}"}</code>.
              </>
            }
          >
            {(id, help) => (
              <textarea
                id={id}
                aria-describedby={help}
                className="code"
                rows={5}
                spellCheck={false}
                placeholder={'{ "prompt": "{{message.text}}" }'}
                value={template}
                onChange={(event) => setTemplate(event.target.value)}
              />
            )}
          </Field>
          <Field label="Seconds to wait for an answer">
            {(id) => (
              <input
                id={id}
                type="number"
                min={1}
                max={30}
                required
                value={seconds || ""}
                onChange={(event) => setSeconds(Math.trunc(event.target.valueAsNumber) || 0)}
              />
            )}
          </Field>
        </>
      )}
      {agent && <SignIn agent={agent} />}
      {agent && <CredentialStatus agent={agent} />}
      <Problem>{save.error}</Problem>
      <div className="row">
        <button type="submit" className="primary" disabled={save.busy}>
          {agent ? "Save changes" : "Add agent"}
        </button>
        <a className="button" href={href(LIST)}>
          Cancel
        </a>
        {agent &&
          (removing ? (
            <span className="confirm">
              Its messages stay, its inbox goes.
              {agent.credential && " Unlink its credential in Executor too, or the next agent with this handle gets it."}
              {agent.own_tools &&
                " Unlink its identity and delete its connection in Executor too, or the old client can act as the next agent with this handle."}
              <button
                type="button"
                className="stop"
                disabled={save.busy}
                onClick={() =>
                  void save.run(async () => {
                    await removeAgent({ handle: agent.handle });
                    go(LIST);
                  })
                }
              >
                Remove @{agent.handle}
              </button>
              <button type="button" onClick={() => setRemoving(false)}>
                Keep it
              </button>
            </span>
          ) : (
            <button type="button" className="link push" onClick={() => setRemoving(true)}>
              Remove agent
            </button>
          ))}
      </div>
    </form>
  );
};

export const AgentSettings = ({ directory, edit }: { directory: Directory; edit: string | undefined }) => {
  const agent = directory.agents.find((item) => item.handle === edit);
  if (edit === NEW) return <AgentForm key="new" agent={undefined} />;
  if (agent) return <AgentForm key={`edit ${agent.handle}`} agent={agent} />;
  return (
    <>
      <div className="list-header">
        <p>Agents can also register themselves with the register_agent tool.</p>
        <a className="button primary" href={href({ ...LIST, edit: NEW })}>
          Add an agent
        </a>
      </div>
      <ul className="list">
        {directory.agents.map((item) => (
          <li key={item.handle}>
            <Jack agent={item} />
            <div>
              <strong>{item.display_name}</strong> <span className="handle">@{item.handle}</span>
              <p className="dim">{[item.role, jackLabel(item)].filter(Boolean).join(". ")}</p>
            </div>
            <a className="button" href={href({ ...LIST, edit: item.handle })} aria-label={`Edit @${item.handle}`}>
              Edit
            </a>
          </li>
        ))}
        {directory.agents.length === 0 && <li className="none">No agents yet.</li>}
      </ul>
    </>
  );
};
