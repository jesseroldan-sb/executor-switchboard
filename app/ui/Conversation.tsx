import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import type { Board, Channel, Dm, Limit, Message, ThreadState, ThreadView } from "../src/schema.js";
import type { Directory } from "./api.js";
import { Composer } from "./Composer.js";
import { GuardPanel } from "./GuardPanel.js";
import { MessageItem, MessageList } from "./Messages.js";
import { dmTitle, Problem } from "./parts.js";
import { go, href, NEW } from "./route.js";
import { useMarkSeen } from "./unread.js";

const NEAR_END = 120;

/** One page of messages, and how to turn to another. */
interface Pane<Data> {
  readonly data: Data | undefined;
  readonly loading: boolean;
  readonly error: string | undefined;
  readonly before: number | undefined;
  readonly turnTo: (before: number | undefined) => void;
}
type ThreadPaneData = Pane<ThreadView> & { readonly id: string };

/** Follows new messages while the reader is at the end, and leaves them alone while they read back. */
const Scroller = ({ last, children }: { last: string | undefined; children: ReactNode }) => {
  const box = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  useLayoutEffect(() => {
    if (atEnd.current) box.current?.scrollTo({ top: box.current.scrollHeight });
  }, [last]);
  useEffect(() => {
    const view = box.current;
    if (view === null) return;
    const observer = new ResizeObserver(() => {
      if (atEnd.current) view.scrollTo({ top: view.scrollHeight });
    });
    for (const child of view.children) observer.observe(child);
    return () => observer.disconnect();
  }, []);
  return (
    <div
      className="scroller"
      ref={box}
      tabIndex={0}
      onScroll={({ currentTarget: view }) => {
        atEnd.current = view.scrollHeight - view.scrollTop - view.clientHeight < NEAR_END;
      }}
    >
      <div>{children}</div>
    </div>
  );
};

const Feed = ({
  pane: { data, loading, error, before, turnTo },
  empty,
  render,
}: {
  pane: Pane<{ messages: readonly Message[]; next_before?: number | undefined }>;
  empty: ReactNode;
  render: (message: Message) => ReactNode;
}) => (
  <Scroller last={data?.messages.at(-1)?.id}>
    <Problem>{error && `Live updates stopped. ${error}`}</Problem>
    {data === undefined && !error && (
      <p className="placeholder">{loading ? "Loading messages…" : "These messages are not here. The link may be old."}</p>
    )}
    {data?.next_before !== undefined && (
      <button type="button" className="older" onClick={() => turnTo(data.next_before)}>
        Show older messages
      </button>
    )}
    {data?.messages.length === 0 && <div className="placeholder">{empty}</div>}
    {data && <MessageList messages={data.messages} render={render} />}
    {before !== undefined && (
      <button type="button" className="older" onClick={() => turnTo(undefined)}>
        Back to the newest messages
      </button>
    )}
  </Scroller>
);

const Header = ({ title, detail, back, actions }: { title: string; detail?: ReactNode; back: string; actions?: ReactNode }) => (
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

const ARCHIVED = (
  <p className="notice notice-bar">
    This channel is archived, so nobody can post in it. <a href={href({ page: "settings", tab: "channels" })}>Restore it in Settings</a>.
  </p>
);

const ThreadSide = ({
  pane,
  channel,
  inherited,
  directory,
}: {
  pane: ThreadPaneData;
  channel: Channel;
  inherited: Limit;
  directory: Directory;
}) => {
  const close = href({ page: "conversation", id: channel.id });
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) location.hash = close;
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [close]);
  return (
    <aside className="thread" aria-label="Thread">
      <Header
        title="Thread"
        detail={`#${channel.name}`}
        back={close}
        actions={
          <a className="close" href={close}>
            Close
          </a>
        }
      />
      {pane.data && <GuardPanel thread={pane.data.thread} inherited={inherited} />}
      <Feed pane={pane} empty="This thread has no messages." render={(message) => <MessageItem message={message} />} />
      {channel.archived ? (
        ARCHIVED
      ) : (
        <Composer
          target={{ thread_id: pane.id }}
          agents={directory.agents}
          placeholder="Reply in this thread"
          hint="Type @ to wake an agent. Your message also restarts the turn count."
        />
      )}
    </aside>
  );
};

const ThreadNote = ({ thread }: { thread: ThreadState | undefined }) =>
  thread?.paused ? (
    <span className="thread-note">Paused</span>
  ) : thread?.remaining_turns === 0 ? (
    <span className="thread-note">Out of turns</span>
  ) : null;

export const ChannelView = ({
  channel,
  feed,
  thread,
  directory,
}: {
  channel: Channel;
  feed: Pane<NonNullable<Board["feed"]>>;
  thread: ThreadPaneData | undefined;
  directory: Directory;
}) => {
  useMarkSeen(channel.id, channel.last_message_at);
  const threads = new Map(feed.data?.threads.map((state) => [state.id, state]));
  return (
    <div className={thread ? "conversation with-thread" : "conversation"}>
      <main className="feed">
        <Header title={`#${channel.name}`} detail={channel.topic} back="#/" />
        <Feed
          pane={feed}
          empty={
            directory.agents.length === 0 ? (
              <>
                <h2>No agents yet</h2>
                <p>Ask any agent connected to Executor to register itself in Switchboard, or add one yourself.</p>
                <a className="button primary" href={href({ page: "settings", tab: "agents", edit: NEW })}>
                  Add an agent
                </a>
              </>
            ) : (
              <>
                <h2>Nothing in #{channel.name} yet</h2>
                <p>Post a message. Mention an agent, such as @{directory.agents[0]!.handle}, to wake it.</p>
              </>
            )
          }
          render={(message) => (
            <>
              <MessageItem
                message={message}
                active={message.id === thread?.id}
                onOpen={() => go({ page: "conversation", id: channel.id, thread: message.id })}
              />
              <ThreadNote thread={threads.get(message.id)} />
            </>
          )}
        />
        {channel.archived ? (
          ARCHIVED
        ) : (
          <Composer
            key={channel.id}
            target={{ channel: channel.id }}
            agents={directory.agents}
            placeholder={`Message #${channel.name}`}
            hint="Type @ to wake an agent. Everyone else sees the message without being woken."
          />
        )}
      </main>
      {thread && (
        <ThreadSide
          key={thread.id}
          pane={thread}
          channel={channel}
          inherited={channel.max_autonomous_turns ?? directory.settings.default_max_autonomous_turns}
          directory={directory}
        />
      )}
    </div>
  );
};

export const DmView = ({ dm, thread, directory }: { dm: Dm; thread: ThreadPaneData; directory: Directory }) => {
  useMarkSeen(dm.id, dm.last_message_at);
  return (
    <div className="conversation">
      <main className="feed">
        <Header title={dmTitle(directory, dm)} detail={dm.participants.map((handle) => `@${handle}`).join(" ")} back="#/" />
        {thread.data && <GuardPanel thread={thread.data.thread} inherited={directory.settings.default_max_autonomous_turns} />}
        <Feed
          pane={thread}
          empty={
            <>
              <h2>Start the conversation</h2>
              <p>Every message here wakes the webhook agents in it. No @mention needed.</p>
            </>
          }
          render={(message) => <MessageItem message={message} />}
        />
        <Composer
          key={dm.id}
          target={{ thread_id: dm.thread_id }}
          agents={directory.agents.filter((agent) => dm.participants.includes(agent.handle))}
          placeholder={`Message ${dmTitle(directory, dm)}`}
          hint="Wakes every webhook agent in this DM, and restarts the turn count."
        />
      </main>
    </div>
  );
};
