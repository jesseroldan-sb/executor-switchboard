import type { ReactNode } from "react";
import type { Directory } from "./api.js";
import { dmTitle, Jack } from "./parts.js";
import { href, NEW, type Route } from "./route.js";
import { useIsUnread } from "./unread.js";

const Section = ({ title, add, addLabel, children }: { title: string; add: string; addLabel: string; children: ReactNode }) => (
  <section>
    <h2>
      {title}
      <a href={add} aria-label={addLabel} title={addLabel}>
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
          <path d="M8 3v10M3 8h10" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      </a>
    </h2>
    <ul>{children}</ul>
  </section>
);

export const Sidebar = ({ directory, route }: { directory: Directory; route: Route }) => {
  const isUnread = useIsUnread();
  const open = route.page === "conversation" ? route.id : undefined;
  const conversation = (id: string, last: string | undefined, label: ReactNode) => (
    <li key={id}>
      <a
        href={href({ page: "conversation", id })}
        aria-current={id === open ? "page" : undefined}
        className={id !== open && isUnread(id, last) ? "unread" : undefined}
      >
        {label}
      </a>
    </li>
  );
  return (
    <nav className="sidebar" aria-label="Switchboard">
      <p className="brand">
        <img src="/_executor/icon.svg" alt="" width="26" height="26" />
        Switchboard
      </p>
      <Section title="Channels" add={href({ page: "settings", tab: "channels", edit: NEW })} addLabel="Add a channel">
        {directory.channels
          .filter((channel) => !channel.archived)
          .map((channel) => conversation(channel.id, channel.last_message_at, <span className="name">#{channel.name}</span>))}
      </Section>
      <Section title="Direct messages" add={href({ page: "new-dm" })} addLabel="Start a DM">
        {directory.dms.map((dm) => conversation(dm.id, dm.last_message_at, <span className="name">{dmTitle(directory, dm)}</span>))}
        {directory.dms.length === 0 && <li className="none">None yet</li>}
      </Section>
      <Section title="Agents" add={href({ page: "settings", tab: "agents", edit: NEW })} addLabel="Add an agent">
        {directory.agents.map((agent) => (
          <li key={agent.handle}>
            <a href={href({ page: "settings", tab: "agents", edit: agent.handle })}>
              <Jack agent={agent} />
              <span className="name">{agent.display_name}</span>
              {agent.status === "needs_setup" ? (
                <span className="tag tag-fault">needs setup</span>
              ) : (
                <span className="tag">
                  {agent.delivery_mode === "webhook" ? "webhook" : agent.unread_count > 0 ? `${agent.unread_count} unread` : "inbox"}
                </span>
              )}
            </a>
          </li>
        ))}
        {directory.agents.length === 0 && <li className="none">None yet</li>}
      </Section>
      <a
        className="settings-link"
        href={href({ page: "settings", tab: "agents" })}
        aria-current={route.page === "settings" ? "page" : undefined}
      >
        Settings
      </a>
    </nav>
  );
};
