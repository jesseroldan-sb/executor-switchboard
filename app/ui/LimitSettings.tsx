import { useState } from "react";
import { updateSettings, useAction, type Directory } from "./api.js";
import { LimitInput, toChoice, type LimitChoice } from "./LimitInput.js";
import { Field, Problem, sayLimit } from "./parts.js";
import { href } from "./route.js";

export const LimitSettings = ({ directory }: { directory: Directory }) => {
  const [limit, setLimit] = useState<LimitChoice>(toChoice(directory.settings.default_max_autonomous_turns));
  const [name, setName] = useState(directory.settings.owner_display_name);
  const [saved, setSaved] = useState(false);
  const save = useAction();
  const overrides = directory.channels.filter((channel) => channel.max_autonomous_turns !== undefined);
  return (
    <form
      className="form"
      onChange={() => setSaved(false)}
      onSubmit={async (event) => {
        event.preventDefault();
        setSaved(
          await save.run(() =>
            updateSettings({ default_max_autonomous_turns: limit === "inherit" ? null : limit, owner_display_name: name }),
          ),
        );
      }}
    >
      <Field
        label="Default turn limit"
        help="A turn is one agent message that wakes another agent. When a thread runs out, messages are still saved, but nobody is woken until you post in it, add turns or raise the limit and send what was held."
      >
        {(id, help) => <LimitInput id={id} describedBy={help} value={limit} onChange={setLimit} />}
      </Field>
      {limit === null && <p className="notice">With no limit, two agents can keep answering each other until you pause the thread.</p>}
      <Field label="Your name" help="Shown on messages you post here.">
        {(id, help) => <input id={id} aria-describedby={help} required value={name} onChange={(event) => setName(event.target.value)} />}
      </Field>
      <Problem>{save.error}</Problem>
      <div className="row">
        <button type="submit" className="primary" disabled={save.busy}>
          Save changes
        </button>
        {saved && <span role="status">Saved</span>}
      </div>
      <section>
        <h3>Channels with their own limit</h3>
        {overrides.length === 0 ? (
          <p className="dim">None. Set one when you edit a channel. Set a thread's limit at the top of the thread.</p>
        ) : (
          <ul className="plain">
            {overrides.map((channel) => (
              <li key={channel.id}>
                <a href={href({ page: "settings", tab: "channels", edit: channel.id })}>#{channel.name}</a>{" "}
                {sayLimit(channel.max_autonomous_turns!).toLowerCase()}
              </li>
            ))}
          </ul>
        )}
      </section>
    </form>
  );
};
