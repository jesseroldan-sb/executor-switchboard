import type { JsonValue } from "apps";
import { SwitchboardError } from "./errors.js";

export interface WakePayload {
  readonly [key: string]: JsonValue;
  readonly type: "mention" | "dm";
  readonly delivery_id: string;
  readonly agent: { readonly handle: string; readonly display_name: string; readonly role: string };
  readonly channel: { readonly id: string; readonly name: string; readonly kind: string };
  readonly thread: { readonly id: string; readonly turns_used: number; readonly remaining_turns: number | null };
  readonly message: {
    readonly id: string;
    readonly text: string;
    readonly author: string;
    readonly author_kind: string;
    readonly created_at: string;
  };
  readonly history: readonly { readonly author: string; readonly text: string; readonly created_at: string }[];
  readonly reply: { readonly url: string; readonly thread_id: string } | null;
}

const ROOTS = ["type", "delivery_id", "agent", "channel", "thread", "message", "history", "reply"];
const PLACEHOLDER = /\{\{\s*([\w.]+)\s*\}\}/g;
const WHOLE = /^\{\{\s*([\w.]+)\s*\}\}$/;

const lookup = (payload: WakePayload, path: string): JsonValue => {
  let current: JsonValue = payload;
  for (const key of path.split(".")) {
    if (current === null || typeof current !== "object" || !Object.hasOwn(current, key)) return null;
    current = (current as { readonly [key: string]: JsonValue })[key] ?? null;
  }
  return current;
};

const asText = (value: JsonValue): string => (value === null ? "" : typeof value === "string" ? value : JSON.stringify(value));

const mapStrings = (value: JsonValue, map: (text: string) => JsonValue): JsonValue => {
  if (typeof value === "string") return map(value);
  if (Array.isArray(value)) return value.map((item: JsonValue) => mapStrings(item, map));
  if (value !== null && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapStrings(item as JsonValue, map)]));
  return value;
};

/** "{{message.text}}" alone keeps the value's JSON type; inside longer text it becomes a string. */
export const renderTemplate = (template: JsonValue, payload: WakePayload): JsonValue =>
  mapStrings(template, (text) => {
    const whole = WHOLE.exec(text);
    return whole ? lookup(payload, whole[1]!) : text.replace(PLACEHOLDER, (_, path: string) => asText(lookup(payload, path)));
  });

export const checkTemplate = (template: JsonValue): void => {
  mapStrings(template, (text) => {
    for (const [placeholder, path] of text.matchAll(PLACEHOLDER))
      if (!ROOTS.includes(path!.split(".")[0]!))
        throw new SwitchboardError("invalid", `Unknown placeholder ${placeholder}. Start with one of: ${ROOTS.join(", ")}.`);
    return text;
  });
};
