import type { Limit } from "../src/schema.js";
import { sayLimit } from "./parts.js";

export type LimitChoice = number | null | "inherit";

export const toChoice = (limit: Limit | undefined): LimitChoice =>
  limit === undefined ? "inherit" : limit.unlimited ? null : (limit.max ?? null);

const DEFAULT_MAX = 20;

/** `inherited` is what applies without an override. Leave it out where there is nothing to inherit. */
export const LimitInput = ({
  id,
  describedBy,
  value,
  onChange,
  inherited,
}: {
  id: string;
  describedBy?: string | undefined;
  value: LimitChoice;
  onChange: (value: LimitChoice) => void;
  inherited?: Limit;
}) => (
  <span className="limit-input">
    <select
      id={id}
      aria-describedby={describedBy}
      value={value === "inherit" ? "inherit" : value === null ? "unlimited" : "limited"}
      onChange={(event) => onChange(event.target.value === "inherit" ? "inherit" : event.target.value === "unlimited" ? null : DEFAULT_MAX)}
    >
      {inherited && <option value="inherit">Use the default ({sayLimit(inherited).toLowerCase()})</option>}
      <option value="limited">Set a limit</option>
      <option value="unlimited">Unlimited</option>
    </select>
    {typeof value === "number" && (
      <input
        type="number"
        aria-label="Turns"
        min={1}
        max={1_000_000}
        required
        value={value || ""}
        onChange={(event) => onChange(Math.trunc(event.target.valueAsNumber) || 0)}
      />
    )}
  </span>
);
