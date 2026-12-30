import type { Infer, Schema } from "apps";
import { createAppClient, liveQueryAtom, mutationReference, queryReference, type OperationReference } from "apps/client";
import { useAppQuery } from "apps/react";
import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import * as shape from "../src/schema.js";
import type * as server from "../src/tools.js";

const client = createAppClient();

interface Outcome<T> {
  readonly ok: boolean;
  readonly result?: T;
  readonly error?: { readonly code: string; readonly message: string };
}

const LOST = "Switchboard did not answer. Check whether the change went through before trying again.";

const action =
  <Input, Output>(reference: OperationReference<Input, Outcome<Output>, "mutation">, output: Schema<Output, boolean>) =>
  async (input: Input): Promise<Output> => {
    // why: one client runs its writes in order and pauses its live queries meanwhile, so a post waiting on a slow webhook would hold up Pause.
    const writer = createAppClient();
    try {
      const outcome = await writer.mutate(reference, input, shape.resultOf(output)).catch(() => {
        throw new Error(LOST);
      });
      if (!outcome.ok || outcome.result === undefined) throw new Error(outcome.error?.message ?? LOST);
      return outcome.result;
    } finally {
      void writer.dispose();
    }
  };

export const registerAgent = action(mutationReference<typeof server.register_agent>("register_agent"), shape.Agent);
export const updateAgent = action(mutationReference<typeof server.update_agent>("update_agent"), shape.Agent);
export const removeAgent = action(mutationReference<typeof server.remove_agent>("remove_agent"), shape.Removed);
export const createChannel = action(mutationReference<typeof server.create_channel>("create_channel"), shape.Channel);
export const updateChannel = action(mutationReference<typeof server.update_channel>("update_channel"), shape.Channel);
export const archiveChannel = action(mutationReference<typeof server.archive_channel>("archive_channel"), shape.Channel);
export const createDm = action(mutationReference<typeof server.create_dm>("create_dm"), shape.Dm);
const saveAsOwner = action(mutationReference<typeof server.post_as_owner>("post_as_owner"), shape.PostResult);
const sendDeferred = action(mutationReference<typeof server.send_deferred>("send_deferred"), shape.Sent);

/** Resolves once the message is saved. The delivery log reports how its webhooks went. */
export const postAsOwner = async (input: Omit<Infer<typeof shape.inputs.postAsOwner>, "defer_delivery">) => {
  // why: pages hear about new data when a call ends, so waiting for webhooks in the same call would hide the message until they answer.
  const saved = await saveAsOwner({ ...input, defer_delivery: true });
  if (saved.message.deliveries.some((delivery) => delivery.status === "pending"))
    void sendDeferred({ message_id: saved.message.id }).catch(() => undefined);
  return saved;
};

export const pauseThread = action(mutationReference<typeof server.pause_thread>("pause_thread"), shape.ThreadState);
export const resumeThread = action(mutationReference<typeof server.resume_thread>("resume_thread"), shape.ReleaseResult);
export const addTurns = action(mutationReference<typeof server.add_turns>("add_turns"), shape.ReleaseResult);
export const setThreadLimit = action(mutationReference<typeof server.set_thread_limit>("set_thread_limit"), shape.ReleaseResult);
export const updateSettings = action(mutationReference<typeof server.update_settings>("update_settings"), shape.Settings);
export const retryDelivery = action(mutationReference<typeof server.retry_delivery>("retry_delivery"), shape.Delivery);

const boardRef = queryReference<typeof server.get_board>("get_board");
export type BoardRequest = Infer<typeof shape.inputs.getBoard>;
export type Directory = Pick<shape.Board, "agents" | "channels" | "dms" | "settings">;

const idle = liveQueryAtom(
  boardRef,
  {},
  {
    output: shape.Board,
    transport: { subscribe: async () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => undefined) }) }) },
  },
);

const watchVisibility = (changed: () => void) => {
  document.addEventListener("visibilitychange", changed);
  return () => document.removeEventListener("visibilitychange", changed);
};

/**
 * Everything on the page comes from this one query. It keeps the last board while the next one
 * loads, so moving around does not blank what is already on screen.
 */
export const useBoard = (request: BoardRequest) => {
  const key = JSON.stringify(request);
  const hidden = useSyncExternalStore(watchVisibility, () => document.hidden);
  // why: each live query holds a connection open, and browsers allow six per host over HTTP/1.1. A query per pane, or one per background tab, would leave none for writes such as Pause.
  const live = useMemo(() => client.queryAtom(boardRef, JSON.parse(key) as BoardRequest, shape.Board), [key]);
  const { data, error } = useAppQuery(hidden ? idle : live);
  const [last, setLast] = useState(data);
  if (data !== undefined && data !== last) setLast(data);
  return { board: data ?? last, loading: data === undefined && !error, error };
};

/** Runs one write at a time for a control, and keeps its last error until the next try. */
export const useAction = () => {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const run = useCallback(async (work: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true);
    setError(undefined);
    try {
      await work();
      return true;
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : LOST);
      return false;
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, error, run };
};
