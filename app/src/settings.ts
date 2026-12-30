import type { Sql, SqlReader } from "apps";
import type { Limit, Settings } from "./schema.js";
import type { TurnLimit } from "./turns.js";

type Row = { default_max_turns: number; owner_name: string };

export const showLimit = (limit: TurnLimit): Limit =>
  limit.kind === "unlimited" ? { unlimited: true } : { unlimited: false, max: limit.max };

export const showStoredLimit = (stored: number): Limit => (stored === 0 ? { unlimited: true } : { unlimited: false, max: stored });

/** null and 0 both mean unlimited, which is stored as 0. */
export const storeLimit = (input: number | null): number => input ?? 0;

export const storeOverride = (input: number | null | "inherit"): number | null => (input === "inherit" ? null : storeLimit(input));

export const readSettings = (sql: SqlReader): Row => sql.exec<Row>("SELECT default_max_turns, owner_name FROM settings WHERE id = 1").one();

export const showSettings = (sql: SqlReader): Settings => {
  const row = readSettings(sql);
  return {
    default_max_autonomous_turns: showStoredLimit(row.default_max_turns),
    owner_display_name: row.owner_name,
  };
};

export const updateSettings = (
  sql: Sql,
  input: { readonly default_max_autonomous_turns?: number | null; readonly owner_display_name?: string },
): Settings => {
  const current = readSettings(sql);
  sql.exec(
    "UPDATE settings SET default_max_turns = ?, owner_name = ? WHERE id = 1",
    input.default_max_autonomous_turns === undefined ? current.default_max_turns : storeLimit(input.default_max_autonomous_turns),
    input.owner_display_name?.trim() || current.owner_name,
  );
  return showSettings(sql);
};
