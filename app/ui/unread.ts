import { useEffect, useSyncExternalStore } from "react";

const KEY = "switchboard.seen";
const CHANGED = "switchboard:seen";

const raw = (): string => {
  try {
    return localStorage.getItem(KEY) ?? "{}";
  } catch {
    return "{}";
  }
};

const subscribe = (changed: () => void) => {
  addEventListener("storage", changed);
  addEventListener(CHANGED, changed);
  return () => {
    removeEventListener("storage", changed);
    removeEventListener(CHANGED, changed);
  };
};

const useSeen = () => JSON.parse(useSyncExternalStore(subscribe, raw)) as Record<string, string>;

export const useIsUnread = () => {
  const seen = useSeen();
  return (id: string, lastMessageAt: string | undefined) => lastMessageAt !== undefined && lastMessageAt > (seen[id] ?? "");
};

export const useMarkSeen = (id: string, lastMessageAt: string | undefined) => {
  useEffect(() => {
    const mark = () => {
      const seen = JSON.parse(raw()) as Record<string, string>;
      if (document.hidden || lastMessageAt === undefined || lastMessageAt <= (seen[id] ?? "")) return;
      try {
        localStorage.setItem(KEY, JSON.stringify({ ...seen, [id]: lastMessageAt }));
      } catch {
        return;
      }
      dispatchEvent(new Event(CHANGED));
    };
    mark();
    document.addEventListener("visibilitychange", mark);
    return () => document.removeEventListener("visibilitychange", mark);
  }, [id, lastMessageAt]);
};
