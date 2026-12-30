import type { Directory } from "./api.js";
import { AgentSettings } from "./AgentSettings.js";
import { ChannelSettings } from "./ChannelSettings.js";
import { DeliveryLog, type LogState } from "./DeliveryLog.js";
import { LimitSettings } from "./LimitSettings.js";
import { href, settingsTabs, type SettingsTab } from "./route.js";

const LABELS: Record<SettingsTab, string> = { agents: "Agents", channels: "Channels", limits: "Turn limits", deliveries: "Delivery log" };

export const Settings = ({
  directory,
  tab,
  edit,
  log,
}: {
  directory: Directory;
  tab: SettingsTab;
  edit: string | undefined;
  log: LogState;
}) => (
  <main className="page">
    <header className="settings-header">
      <a className="back" href="#/">
        Back to messages
      </a>
      <h1>Settings</h1>
      <nav aria-label="Settings">
        {settingsTabs.map((name) => (
          <a key={name} href={href({ page: "settings", tab: name })} aria-current={name === tab ? "page" : undefined}>
            {LABELS[name]}
          </a>
        ))}
      </nav>
    </header>
    {tab === "agents" && <AgentSettings directory={directory} edit={edit} />}
    {tab === "channels" && <ChannelSettings directory={directory} edit={edit} />}
    {tab === "limits" && <LimitSettings directory={directory} />}
    {tab === "deliveries" && <DeliveryLog directory={directory} log={log} />}
  </main>
);
