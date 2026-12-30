import { useSyncExternalStore } from "react";

export const settingsTabs = ["agents", "channels", "limits", "deliveries"] as const;
export type SettingsTab = (typeof settingsTabs)[number];

/** The `edit` of a form for something new. The + keeps it from being anyone's handle. */
export const NEW = "+new";

export type Route =
  | { readonly page: "home" }
  | { readonly page: "conversation"; readonly id: string; readonly thread?: string }
  | { readonly page: "new-dm" }
  | { readonly page: "settings"; readonly tab: SettingsTab; readonly edit?: string };

export const href = (route: Route): string => {
  if (route.page === "conversation")
    return `#/c/${encodeURIComponent(route.id)}${route.thread ? `/t/${encodeURIComponent(route.thread)}` : ""}`;
  if (route.page === "settings") return `#/settings/${route.tab}${route.edit ? `/${encodeURIComponent(route.edit)}` : ""}`;
  return route.page === "new-dm" ? "#/new-dm" : "#/";
};

const decode = (part: string): string => {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
};

const parse = (hash: string): Route => {
  const [page, first, second, third] = hash.replace(/^#\/?/, "").split("/").map(decode);
  if (page === "c" && first) return { page: "conversation", id: first, ...(second === "t" && third && { thread: third }) };
  if (page === "new-dm") return { page: "new-dm" };
  if (page === "settings")
    return { page: "settings", tab: settingsTabs.find((tab) => tab === first) ?? "agents", ...(second && { edit: second }) };
  return { page: "home" };
};

export const go = (route: Route): void => {
  location.hash = href(route);
};

const subscribe = (changed: () => void) => {
  addEventListener("hashchange", changed);
  return () => removeEventListener("hashchange", changed);
};
export const useRoute = (): Route => parse(useSyncExternalStore(subscribe, () => location.hash));
