import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { flushSync } from "react-dom";
import type { Agent } from "../src/schema.js";
import { postAsOwner, useAction } from "./api.js";
import { Badge, Problem } from "./parts.js";

const MENTION = /(?:^|\s)@([a-z0-9_-]*)$/i;

const drafts = new Map<string, string>();

export const Composer = ({
  target,
  agents,
  placeholder,
  hint,
}: {
  target: { readonly channel: string } | { readonly thread_id: string };
  agents: readonly Agent[];
  placeholder: string;
  hint: string;
}) => {
  const key = JSON.stringify(target);
  const [text, setText] = useState(drafts.get(key) ?? "");
  const [query, setQuery] = useState<string>();
  const [choice, setChoice] = useState(0);
  const [missed, setMissed] = useState<readonly string[]>([]);
  const box = useRef<HTMLTextAreaElement>(null);
  const post = useAction();

  useEffect(() => {
    drafts.set(key, text);
    const area = box.current;
    if (area === null) return;
    area.style.height = "auto";
    area.style.height = `${Math.min(area.scrollHeight, 220)}px`;
  }, [key, text]);

  const matches =
    query === undefined
      ? []
      : agents.filter((agent) => agent.handle.includes(query) || agent.display_name.toLowerCase().includes(query)).slice(0, 6);
  const picked = matches[Math.min(choice, matches.length - 1)];

  const track = (area: HTMLTextAreaElement) => {
    setQuery(MENTION.exec(area.value.slice(0, area.selectionStart))?.[1]?.toLowerCase());
    setChoice(0);
  };
  const complete = (agent: Agent) => {
    const area = box.current;
    if (area === null || query === undefined) return;
    const start = area.selectionStart - query.length;
    const next = `${text.slice(0, start)}${agent.handle} ${text.slice(area.selectionStart)}`;
    // why: the caret must move before the next key arrives, or fast typing lands at the end of the text.
    flushSync(() => {
      setText(next);
      setQuery(undefined);
    });
    area.focus();
    area.setSelectionRange(start + agent.handle.length + 1, start + agent.handle.length + 1);
  };
  const send = async () => {
    const sent = text;
    if (sent.trim() === "" || post.busy) return;
    setText("");
    drafts.set(key, "");
    setQuery(undefined);
    setMissed([]);
    const ok = await post.run(async () => setMissed((await postAsOwner({ ...target, text: sent })).unknown_mentions));
    if (ok) return;
    const kept = [sent, drafts.get(key)].filter(Boolean).join("\n\n");
    drafts.set(key, kept);
    setText(kept);
  };
  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (picked !== undefined) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        setChoice((choice + (event.key === "ArrowDown" ? 1 : matches.length - 1)) % matches.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        complete(picked);
        return;
      }
      if (event.key === "Escape") {
        event.stopPropagation();
        setQuery(undefined);
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey && !matchMedia("(pointer: coarse)").matches) {
      event.preventDefault();
      void send();
    }
  };

  return (
    <form
      className="composer"
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
    >
      {matches.length > 0 && (
        <ul className="mention-menu" role="listbox" aria-label="Agents">
          {matches.map((agent) => (
            <li key={agent.handle} role="option" aria-selected={agent === picked}>
              <button type="button" tabIndex={-1} onPointerDown={(event) => event.preventDefault()} onClick={() => complete(agent)}>
                <Badge handle={agent.handle} name={agent.display_name} />
                <strong>{agent.display_name}</strong>
                <span className="handle">@{agent.handle}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <Problem>{post.error}</Problem>
      {missed.length > 0 && (
        <p className="notice">
          Saved, but nobody here is called {missed.map((handle) => `@${handle}`).join(", ")}, so they were not woken.
        </p>
      )}
      <div className="composer-box">
        <textarea
          ref={box}
          rows={1}
          value={text}
          placeholder={placeholder}
          aria-label={placeholder}
          onChange={(event) => {
            setText(event.target.value);
            track(event.target);
          }}
          onSelect={(event) => track(event.currentTarget)}
          onBlur={() => setQuery(undefined)}
          onKeyDown={onKey}
        />
        <button type="submit" className="primary" disabled={post.busy || text.trim() === ""}>
          {post.busy ? "Sending…" : "Send"}
        </button>
      </div>
      <p className="help">{hint}</p>
    </form>
  );
};
