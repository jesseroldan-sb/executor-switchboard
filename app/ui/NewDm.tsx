import { useState } from "react";
import { createDm, useAction, type Directory } from "./api.js";
import { Header, Jack, Problem } from "./parts.js";
import { go, href, NEW } from "./route.js";

export const NewDm = ({ directory }: { directory: Directory }) => {
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const open = useAction();
  const toggle = (handle: string) =>
    setChosen(new Set(chosen.has(handle) ? [...chosen].filter((other) => other !== handle) : [...chosen, handle]));
  return (
    <main className="page">
      <Header title="New DM" />
      <div className="page-body">
        {directory.agents.length === 0 ? (
          <p>
            There are no agents to message yet. <a href={href({ page: "settings", tab: "agents", edit: NEW })}>Add an agent</a>.
          </p>
        ) : (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void open.run(async () => go({ page: "conversation", id: (await createDm({ participants: ["owner", ...chosen] })).id }));
            }}
          >
            <fieldset className="choices">
              <legend>Who do you want to talk to?</legend>
              {directory.agents.map((agent) => (
                <label key={agent.handle}>
                  <input type="checkbox" checked={chosen.has(agent.handle)} onChange={() => toggle(agent.handle)} />
                  <Jack agent={agent} />
                  <strong>{agent.display_name}</strong>
                  <span className="handle">@{agent.handle}</span>
                  <span className="dim">{agent.role}</span>
                </label>
              ))}
            </fieldset>
            <Problem>{open.error}</Problem>
            <button type="submit" className="primary" disabled={open.busy || chosen.size === 0}>
              Open DM
            </button>
          </form>
        )}
      </div>
    </main>
  );
};
