import type { Board, Delivery, DeliveryStatus } from "../src/schema.js";
import type { BoardRequest, Directory } from "./api.js";
import { describeDelivery, RetryButton } from "./Messages.js";
import { Problem, when } from "./parts.js";

export type LogFilter = NonNullable<BoardRequest["deliveries"]>;
export interface LogState {
  readonly filter: LogFilter;
  readonly setFilter: (filter: LogFilter) => void;
  readonly page: Board["deliveries"];
  readonly error: string | undefined;
}

const STATUSES: Record<DeliveryStatus, string> = {
  sent: "Delivered",
  failed: "Failed",
  held: "Held",
  pending: "Sending",
  superseded: "Skipped",
};

const Row = ({ delivery }: { delivery: Delivery }) => (
  <tr className={`delivery-${delivery.status}`}>
    <td>
      <time dateTime={delivery.created_at}>{when(delivery.created_at)}</time>
    </td>
    <td>
      <span className="handle">@{delivery.agent}</span>
      <span className="dim destination">{delivery.destination}</span>
    </td>
    <td>
      <span className="lamp" aria-hidden="true" /> {delivery.status === "sent" ? STATUSES.sent : describeDelivery(delivery)}
      {delivery.attempts > 1 && <span className="dim"> after {delivery.attempts} tries</span>}
      {delivery.error && <span className="delivery-error">{delivery.error}</span>}
      <RetryButton delivery={delivery} />
    </td>
    <td className="number" data-label="HTTP">
      {delivery.http_status}
    </td>
    <td className="number" data-label="Latency">
      {delivery.latency_ms !== undefined && `${delivery.latency_ms} ms`}
    </td>
    <td className="excerpt">
      @{delivery.author}: {delivery.message_text}
    </td>
  </tr>
);

export const DeliveryLog = ({ directory, log: { filter, setFilter, page, error } }: { directory: Directory; log: LogState }) => {
  const { before, ...criteria } = filter;
  const handles = new Set([...directory.agents.map((item) => item.handle), ...(filter.agent ? [filter.agent] : [])]);
  const choose = (key: keyof typeof criteria, value: string) => {
    const { [key]: _, ...rest } = criteria;
    setFilter(value === "" ? rest : { ...rest, [key]: value });
  };
  return (
    <>
      <div className="filters">
        <label>
          Agent
          <select value={filter.agent ?? ""} onChange={(event) => choose("agent", event.target.value)}>
            <option value="">All</option>
            {[...handles].map((handle) => (
              <option key={handle} value={handle}>
                @{handle}
              </option>
            ))}
          </select>
        </label>
        <label>
          Result
          <select value={filter.status ?? ""} onChange={(event) => choose("status", event.target.value)}>
            <option value="">All</option>
            {Object.entries(STATUSES).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <Problem>{error}</Problem>
      {page?.deliveries.length === 0 && (
        <p className="placeholder">Nothing sent yet. Webhook calls show up here with their result and timing.</p>
      )}
      {page && page.deliveries.length > 0 && (
        <table className="log">
          <thead>
            <tr>
              <th>Time</th>
              <th>Agent</th>
              <th>Result</th>
              <th className="number">HTTP</th>
              <th className="number">Latency</th>
              <th>Message</th>
            </tr>
          </thead>
          <tbody>
            {page.deliveries.map((delivery) => (
              <Row key={delivery.id} delivery={delivery} />
            ))}
          </tbody>
        </table>
      )}
      <div className="row">
        {before !== undefined && (
          <button type="button" onClick={() => setFilter(criteria)}>
            Newest
          </button>
        )}
        {page?.next_before !== undefined && (
          <button type="button" onClick={() => setFilter({ ...criteria, before: page.next_before! })}>
            Older
          </button>
        )}
      </div>
    </>
  );
};
