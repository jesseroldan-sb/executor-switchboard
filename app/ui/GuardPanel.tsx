import { useState } from "react";
import type { Limit, ThreadState } from "../src/schema.js";
import { addTurns, pauseThread, resumeThread, setThreadLimit, useAction } from "./api.js";
import { LimitInput, toChoice, type LimitChoice } from "./LimitInput.js";
import { Field, Problem, sayLimit } from "./parts.js";

const MOST_LAMPS = 40;

/** One lamp per allowed turn, lit once an agent has spent it. */
const Lamps = ({ used, allowed }: { used: number; allowed: number }) =>
  allowed <= MOST_LAMPS ? (
    <span className="lamps" aria-hidden="true">
      {Array.from({ length: allowed }, (_, index) => (
        <span key={index} className={index < used ? "lamp lamp-lit" : "lamp"} />
      ))}
    </span>
  ) : (
    <progress className="lamp-bar" max={allowed} value={used} aria-hidden="true" />
  );

const summary = (thread: ThreadState): string => {
  const { limit, turns_used, bonus_turns, remaining_turns } = thread;
  if (limit.unlimited) return `${turns_used} agent ${turns_used === 1 ? "turn" : "turns"} since your last message. No limit.`;
  const allowed = (limit.max ?? 0) + bonus_turns;
  return remaining_turns === 0
    ? `All ${allowed} agent turns used.`
    : `${turns_used} of ${allowed} agent turns used since your last message.`;
};

const SOURCE = { thread: "Set for this thread.", channel: "Set by the channel.", global: "The default for every channel." } as const;

const LimitForm = ({ thread, inherited, onDone }: { thread: ThreadState; inherited: Limit; onDone: () => void }) => {
  const [value, setValue] = useState<LimitChoice>(thread.limit_source === "thread" ? toChoice(thread.limit) : "inherit");
  const save = useAction();
  return (
    <form
      className="guard-limit"
      onSubmit={async (event) => {
        event.preventDefault();
        if (await save.run(() => setThreadLimit({ thread_id: thread.id, max_autonomous_turns: value }))) onDone();
      }}
    >
      <Field label="Turn limit for this thread" help="Raising it also sends wake-ups that were held for lack of turns.">
        {(id, describedBy) => <LimitInput id={id} describedBy={describedBy} value={value} onChange={setValue} inherited={inherited} />}
      </Field>
      <Problem>{save.error}</Problem>
      <div className="row">
        <button type="submit" className="primary" disabled={save.busy}>
          Save limit
        </button>
        <button type="button" onClick={onDone}>
          Cancel
        </button>
      </div>
    </form>
  );
};

export const GuardPanel = ({ thread, inherited }: { thread: ThreadState; inherited: Limit }) => {
  const [turns, setTurns] = useState(5);
  const [editing, setEditing] = useState(false);
  const guard = useAction();
  const state = thread.paused ? "paused" : thread.remaining_turns === 0 ? "spent" : "open";
  return (
    <section className={`guard guard-${state}`} aria-label="Loop guard">
      <div className="guard-status" role="status">
        {!thread.limit.unlimited && <Lamps used={thread.turns_used} allowed={(thread.limit.max ?? 0) + thread.bonus_turns} />}
        <p>
          <strong>{thread.paused ? "Paused. Messages are saved, but nobody is woken." : summary(thread)}</strong>
          {thread.held_wakes > 0 && (
            <>
              {" "}
              {thread.held_wakes} {thread.held_wakes === 1 ? "wake-up is" : "wake-ups are"} held.
            </>
          )}
        </p>
      </div>
      {!thread.archived && (
        <div className="guard-controls">
          {thread.paused ? (
            <button
              type="button"
              className="primary"
              disabled={guard.busy}
              onClick={() => void guard.run(() => resumeThread({ thread_id: thread.id }))}
            >
              Resume
            </button>
          ) : (
            <button
              type="button"
              className="stop"
              disabled={guard.busy}
              onClick={() => void guard.run(() => pauseThread({ thread_id: thread.id }))}
            >
              Pause
            </button>
          )}
          {!thread.paused && thread.held_wakes > 0 && thread.remaining_turns !== 0 && (
            <button type="button" disabled={guard.busy} onClick={() => void guard.run(() => resumeThread({ thread_id: thread.id }))}>
              Send held
            </button>
          )}
          {!thread.limit.unlimited && (
            <form
              className="add-turns"
              onSubmit={(event) => {
                event.preventDefault();
                void guard.run(() => addTurns({ thread_id: thread.id, turns }));
              }}
            >
              <button type="submit" disabled={guard.busy}>
                Add turns
              </button>
              <input
                type="number"
                aria-label="How many turns to add"
                min={1}
                max={1_000_000}
                required
                value={turns || ""}
                onChange={(event) => setTurns(Math.trunc(event.target.valueAsNumber) || 0)}
              />
            </form>
          )}
          <button type="button" aria-expanded={editing} title={SOURCE[thread.limit_source]} onClick={() => setEditing(!editing)}>
            Limit: {sayLimit(thread.limit).toLowerCase()}
          </button>
        </div>
      )}
      <Problem>{guard.error}</Problem>
      {editing && !thread.archived && <LimitForm thread={thread} inherited={inherited} onDone={() => setEditing(false)} />}
    </section>
  );
};
