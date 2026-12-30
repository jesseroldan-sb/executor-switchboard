import { useId, type ReactNode } from "react";
import type { Agent, Dm, Limit } from "../src/schema.js";
import { OWNER } from "../src/mentions.js";
import type { Directory } from "./api.js";

const hue = (handle: string): number => [...handle].reduce((sum, letter) => (sum * 31 + letter.charCodeAt(0)) % 6, 7);

export const Badge = ({ handle, name }: { handle: string; name: string }) => (
  <span className={handle === OWNER ? "badge badge-owner" : `badge badge-${hue(handle)}`} aria-hidden="true">
    {[...name.trim()][0]?.toUpperCase() ?? "?"}
  </span>
);

const jackLabel = (agent: Agent): string =>
  agent.status === "needs_setup"
    ? "Needs a webhook URL"
    : agent.delivery_mode === "webhook"
      ? "Called by webhook"
      : agent.notification_hook
        ? "Reads its inbox, pinged on @mention"
        : "Reads its inbox";

/** A plugged socket is called by webhook. An open one reads its inbox. */
export const Jack = ({ agent }: { agent: Agent }) => (
  <span
    className={`jack ${agent.status === "needs_setup" ? "jack-fault" : agent.delivery_mode === "webhook" ? "jack-plugged" : ""}`}
    role="img"
    aria-label={jackLabel(agent)}
    title={jackLabel(agent)}
  />
);
export { jackLabel };

export const Field = ({
  label,
  help,
  children,
}: {
  label: string;
  help?: ReactNode;
  children: (id: string, describedBy: string | undefined) => ReactNode;
}) => {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children(id, help ? `${id}-help` : undefined)}
      {help && (
        <p className="help" id={`${id}-help`}>
          {help}
        </p>
      )}
    </div>
  );
};

export const Problem = ({ children }: { children: ReactNode }) =>
  children ? (
    <p className="problem" role="alert">
      {children}
    </p>
  ) : null;

export const nameOf = (directory: Directory, handle: string): string =>
  handle === OWNER
    ? directory.settings.owner_display_name
    : (directory.agents.find((agent) => agent.handle === handle)?.display_name ?? handle);

export const dmTitle = (directory: Directory, dm: Dm): string =>
  dm.participants
    .filter((handle) => handle !== OWNER || dm.participants.length < 2)
    .map((handle) => nameOf(directory, handle))
    .join(", ") || "Empty DM";

export const sayLimit = (limit: Limit): string => (limit.unlimited ? "Unlimited" : `${limit.max} ${limit.max === 1 ? "turn" : "turns"}`);

const today = () => new Date().toDateString();
export const clock = (iso: string): string => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
export const when = (iso: string): string =>
  new Date(iso).toDateString() === today()
    ? clock(iso)
    : new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
export const dayOf = (iso: string): string =>
  new Date(iso).toDateString() === today()
    ? "Today"
    : new Date(iso).toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" });

/** The back arrow shows on phones, where one pane fills the screen. */
export const Header = ({
  title,
  detail,
  back = "#/",
  actions,
}: {
  title: string;
  detail?: ReactNode;
  back?: string;
  actions?: ReactNode;
}) => (
  <header className="pane-header">
    <a className="back" href={back} aria-label="Back">
      <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
        <path d="M10 3 5 8l5 5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </a>
    <div>
      <h1>{title}</h1>
      {detail && <p className="dim">{detail}</p>}
    </div>
    {actions}
  </header>
);
