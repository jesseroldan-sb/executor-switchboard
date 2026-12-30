import { StrictMode, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { useBoard, type BoardRequest } from "./api.js";
import { ChannelView, DmView } from "./Conversation.js";
import type { LogFilter } from "./DeliveryLog.js";
import { NewDm } from "./NewDm.js";
import { Header } from "./parts.js";
import { href, NEW, useRoute, type Route } from "./route.js";
import { Settings } from "./Settings.js";
import { Sidebar } from "./Sidebar.js";
import "./style.css";

type Pages = Readonly<Record<string, number | undefined>>;

const at = (id: string, pages: Pages) => ({ id, ...(pages[id] !== undefined && { before: pages[id] }) });

const requestFor = (route: Route, home: string | undefined, pages: Pages, log: LogFilter): BoardRequest => {
  if (route.page === "settings") return route.tab === "deliveries" ? { deliveries: log } : {};
  const id = route.page === "conversation" ? route.id : route.page === "home" ? home : undefined;
  if (id === undefined) return {};
  if (id.startsWith("dm_")) return { thread: at(id, pages) };
  return { channel: at(id, pages), ...(route.page === "conversation" && route.thread && { thread: at(route.thread, pages) }) };
};

const phone = matchMedia("(max-width: 720px)");
const watchPhone = (changed: () => void) => {
  phone.addEventListener("change", changed);
  return () => phone.removeEventListener("change", changed);
};

const App = () => {
  const route = useRoute();
  // why: a phone shows only the list at home, so opening the first channel behind it would mark it read unseen.
  const listOnly = useSyncExternalStore(watchPhone, () => phone.matches) && route.page === "home";
  const [pages, setPages] = useState<Pages>({});
  const [log, setLog] = useState<LogFilter>({});
  const [home, setHome] = useState<string>();
  const { board, loading, error } = useBoard(requestFor(route, listOnly ? undefined : home, pages, log));
  if (board === undefined) return <p className="splash">{error ? `Switchboard could not load. ${error}` : "Connecting…"}</p>;
  const { channels, dms, feed, thread } = board;
  const first = (
    channels.find((channel) => channel.name === "general" && !channel.archived) ?? channels.find((channel) => !channel.archived)
  )?.id;
  if (first !== home) setHome(first);
  const id = route.page === "conversation" ? route.id : listOnly ? undefined : first;
  const channel = channels.find((item) => item.id === id);
  const dm = dms.find((item) => item.id === id);
  const status = { loading, error };
  const turnTo = (page: string, before: number | undefined) => setPages((current) => ({ ...current, [page]: before }));
  return (
    <div className={route.page === "home" ? "app at-home" : "app"}>
      <Sidebar directory={board} route={route.page === "home" && id ? { page: "conversation", id } : route} />
      {route.page === "settings" ? (
        <Settings
          directory={board}
          tab={route.tab}
          edit={route.edit}
          log={{ filter: log, setFilter: setLog, page: board.deliveries, error }}
        />
      ) : route.page === "new-dm" ? (
        <NewDm directory={board} />
      ) : channel ? (
        <ChannelView
          key={channel.id}
          channel={channel}
          feed={{
            data: feed?.channel_id === channel.id ? feed : undefined,
            before: pages[channel.id],
            turnTo: (before) => turnTo(channel.id, before),
            ...status,
          }}
          thread={
            route.page === "conversation" && route.thread
              ? {
                  id: route.thread,
                  data: thread?.thread.id === route.thread ? thread : undefined,
                  before: pages[route.thread],
                  turnTo: (before) => turnTo(route.thread!, before),
                  ...status,
                }
              : undefined
          }
          directory={board}
        />
      ) : dm ? (
        <DmView
          key={dm.id}
          dm={dm}
          thread={{
            id: dm.id,
            data: thread?.thread.id === dm.id ? thread : undefined,
            before: pages[dm.id],
            turnTo: (before) => turnTo(dm.id, before),
            ...status,
          }}
          directory={board}
        />
      ) : (
        <main className="page">
          <Header title="That conversation is not here" />
          <div className="page-body">
            <p>
              The link may be old. Pick a channel, or <a href={href({ page: "settings", tab: "channels", edit: NEW })}>add one</a>.
            </p>
          </div>
        </main>
      )}
    </div>
  );
};

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
