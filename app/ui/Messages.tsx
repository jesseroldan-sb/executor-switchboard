import { Fragment, useEffect, useState, type ReactNode } from "react";
import type { DeliverySummary, Message } from "../src/schema.js";
import { retryDelivery, useAction } from "./api.js";
import { Badge, clock, dayOf, when } from "./parts.js";

const INLINE = /(`[^`\n]+`|https?:\/\/[^\s<>"]+[^\s<>"'.,;:!?)\]]|(?<![\w/.@-])@[a-z0-9](?:[a-z0-9_-]*[a-z0-9])?)/gi;

const inline = (text: string, mentions: ReadonlySet<string>): ReactNode[] =>
  text.split(INLINE).map((part, index) => {
    if (index % 2 === 0) return part;
    if (part.startsWith("`")) return <code key={index}>{part.slice(1, -1)}</code>;
    if (part.startsWith("@"))
      return mentions.has(part.slice(1).toLowerCase()) ? (
        <span key={index} className="mention">
          {part}
        </span>
      ) : (
        part
      );
    return (
      <a key={index} href={part} target="_blank" rel="noreferrer noopener">
        {part}
      </a>
    );
  });

const MessageText = ({ message }: { message: Message }) => {
  const mentions = new Set([...message.mentions, "owner"]);
  return (
    <div className="message-text">
      {message.text.split(/^```[^\n]*\n([\s\S]*?)(?:^```[ \t]*$|(?![\s\S]))/m).map((part, index) =>
        index % 2 === 1 ? (
          <pre key={index}>
            <code>{part.replace(/\n$/, "")}</code>
          </pre>
        ) : part.trim() === "" ? null : (
          <p key={index}>{inline(part.replace(/^\n+|\n+$/g, ""), mentions)}</p>
        ),
      )}
    </div>
  );
};

export const describeDelivery = (delivery: DeliverySummary): string => {
  const what = delivery.kind === "notify" ? "notification" : "webhook";
  switch (delivery.status) {
    case "pending":
      return `Sending ${what}`;
    case "sent":
      return `${delivery.kind === "notify" ? "Notified" : "Delivered"}, ${delivery.http_status} in ${delivery.latency_ms} ms`;
    case "failed":
      return `Failed${delivery.http_status ? `, ${delivery.http_status}` : ""}`;
    case "held":
      return delivery.held_reason === "paused" ? "Held by a pause" : "Held, out of turns";
    case "superseded":
      return "Skipped, the thread moved on";
  }
};

const STUCK_MS = 60_000;

/** A delivery still pending after a minute lost the call that was sending it. */
const useCanRetry = ({ status, updated_at }: DeliverySummary): boolean => {
  const [now, setNow] = useState(Date.now);
  const due = Date.parse(updated_at) + STUCK_MS;
  const waiting = status === "pending" && now <= due;
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, due - Date.now()) + 1);
    return () => clearTimeout(timer);
  }, [waiting, due, now]);
  return status === "failed" || (status === "pending" && !waiting);
};

export const RetryButton = ({ delivery }: { delivery: DeliverySummary }) => {
  const { id } = delivery;
  const retry = useAction();
  const offered = useCanRetry(delivery);
  if (!offered) return null;
  return (
    <>
      <button type="button" className="link" disabled={retry.busy} onClick={() => void retry.run(() => retryDelivery({ delivery_id: id }))}>
        {retry.busy ? "Retrying…" : "Retry"}
      </button>
      {retry.error && <span className="delivery-error">{retry.error}</span>}
    </>
  );
};

const Delivery = ({ delivery }: { delivery: DeliverySummary }) => (
  <li className={`delivery delivery-${delivery.status}`}>
    <span className="lamp" aria-hidden="true" />
    <span className="handle">@{delivery.agent}</span>
    <span>{describeDelivery(delivery)}</span>
    {delivery.error && <span className="delivery-error">{delivery.error}</span>}
    <RetryButton delivery={delivery} />
  </li>
);

export const MessageItem = ({ message, onOpen, active }: { message: Message; onOpen?: () => void; active?: boolean }) => (
  <article className={active ? "message message-active" : "message"}>
    <Badge handle={message.author.handle} name={message.author.display_name} />
    <div className="message-main">
      <header>
        <strong>{message.author.display_name}</strong>
        {message.author.kind === "agent" && <span className="handle">@{message.author.handle}</span>}
        <time dateTime={message.created_at} title={new Date(message.created_at).toLocaleString()}>
          {clock(message.created_at)}
        </time>
      </header>
      <MessageText message={message} />
      {message.deliveries.length > 0 && (
        <ul className="deliveries">
          {message.deliveries.map((delivery) => (
            <Delivery key={delivery.id} delivery={delivery} />
          ))}
        </ul>
      )}
      {onOpen && (
        <button type="button" className="replies" onClick={onOpen}>
          {message.reply_count === 0 ? "Reply" : `${message.reply_count} ${message.reply_count === 1 ? "reply" : "replies"}`}
          {message.last_reply_at && <span className="dim">last {when(message.last_reply_at)}</span>}
        </button>
      )}
    </div>
  </article>
);

export const MessageList = ({ messages, render }: { messages: readonly Message[]; render: (message: Message) => ReactNode }) => (
  <>
    {messages.map((message, index) => {
      const day = dayOf(message.created_at);
      const previous = messages[index - 1];
      return (
        <Fragment key={message.id}>
          {(previous === undefined || dayOf(previous.created_at) !== day) && <h3 className="day">{day}</h3>}
          {render(message)}
        </Fragment>
      );
    })}
  </>
);
