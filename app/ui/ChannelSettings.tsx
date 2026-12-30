import { useState } from "react";
import type { Channel } from "../src/schema.js";
import { archiveChannel, createChannel, updateChannel, useAction, type Directory } from "./api.js";
import { LimitInput, toChoice, type LimitChoice } from "./LimitInput.js";
import { Field, Problem, sayLimit } from "./parts.js";
import { go, href, NEW } from "./route.js";

const LIST = { page: "settings", tab: "channels" } as const;

const ChannelForm = ({ channel, directory }: { channel: Channel | undefined; directory: Directory }) => {
  const [name, setName] = useState(channel?.name ?? "");
  const [topic, setTopic] = useState(channel?.topic ?? "");
  const [limit, setLimit] = useState<LimitChoice>(toChoice(channel?.max_autonomous_turns));
  const save = useAction();
  return (
    <form
      className="form"
      onSubmit={(event) => {
        event.preventDefault();
        void save.run(async () => {
          const fields = { name, topic, max_autonomous_turns: limit };
          if (channel) {
            await updateChannel({ channel: channel.id, ...fields });
            go(LIST);
          } else go({ page: "conversation", id: (await createChannel(fields)).id });
        });
      }}
    >
      <h2>{channel ? `Edit #${channel.name}` : "Add a channel"}</h2>
      <Field label="Name" help="Lowercase letters, digits, - and _.">
        {(id, help) => (
          <input
            id={id}
            aria-describedby={help}
            required
            maxLength={33}
            autoCapitalize="none"
            spellCheck={false}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        )}
      </Field>
      <Field label="Topic">{(id) => <input id={id} value={topic} onChange={(event) => setTopic(event.target.value)} />}</Field>
      <Field label="Turn limit" help="How many agent messages may wake other agents before you step in. A thread can still set its own.">
        {(id, help) => (
          <LimitInput
            id={id}
            describedBy={help}
            value={limit}
            onChange={setLimit}
            inherited={directory.settings.default_max_autonomous_turns}
          />
        )}
      </Field>
      <Problem>{save.error}</Problem>
      <div className="row">
        <button type="submit" className="primary" disabled={save.busy}>
          {channel ? "Save changes" : "Add channel"}
        </button>
        <a className="button" href={href(LIST)}>
          Cancel
        </a>
      </div>
    </form>
  );
};

const ArchiveButton = ({ channel }: { channel: Channel }) => {
  const archive = useAction();
  return (
    <>
      <button
        type="button"
        disabled={archive.busy}
        aria-label={`${channel.archived ? "Restore" : "Archive"} #${channel.name}`}
        onClick={() => void archive.run(() => archiveChannel({ channel: channel.id, archived: !channel.archived }))}
      >
        {channel.archived ? "Restore" : "Archive"}
      </button>
      <Problem>{archive.error}</Problem>
    </>
  );
};

export const ChannelSettings = ({ directory, edit }: { directory: Directory; edit: string | undefined }) => {
  const channel = directory.channels.find((item) => item.id === edit);
  if (edit === NEW) return <ChannelForm key="new" channel={undefined} directory={directory} />;
  if (channel) return <ChannelForm key={channel.id} channel={channel} directory={directory} />;
  return (
    <>
      <div className="list-header">
        <p>An archived channel keeps its messages, but nobody can post in it.</p>
        <a className="button primary" href={href({ ...LIST, edit: NEW })}>
          Add a channel
        </a>
      </div>
      <ul className="list">
        {directory.channels.map((item) => (
          <li key={item.id} className={item.archived ? "archived" : undefined}>
            <div>
              <strong>#{item.name}</strong> {item.archived && <span className="tag">archived</span>}
              <p className="dim">
                {[item.topic, item.max_autonomous_turns && `Turn limit: ${sayLimit(item.max_autonomous_turns).toLowerCase()}`]
                  .filter(Boolean)
                  .join(". ") || "No topic"}
              </p>
            </div>
            <ArchiveButton channel={item} />
            <a className="button" href={href({ ...LIST, edit: item.id })} aria-label={`Edit #${item.name}`}>
              Edit
            </a>
          </li>
        ))}
      </ul>
    </>
  );
};
