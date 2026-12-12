import { describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ConnectionType } from "@hercule/client-core";
import {
  GITHUB_CONNECTION_TYPE,
  type Connection,
  type EventCountsByConnection,
} from "@hercule/contract";
import type { AgentTools } from "./agent-tools";
import { ConnectionTable } from "./connection-table";

const GITHUB: ConnectionType = {
  type: GITHUB_CONNECTION_TYPE,
  displayName: "GitHub",
  pluginName: "GitHub",
  setup: [{ kind: "device" }],
  hasPublicClient: false,
  clientSetupFields: [],
  registeredRedirectUris: [],
  feeds: [],
};

const CONNECTION: Connection = {
  id: "01a06d02-7700-7000-8000-000000000001",
  type: GITHUB_CONNECTION_TYPE,
  label: "rogier",
  displayName: "rogier",
  status: "connected",
  labels: [],
  config: {},
  feedIntervals: {},
  credentials: [],
  createdAt: "2026-09-05T09:00:00.000Z",
  updatedAt: "2026-09-05T09:00:00.000Z",
};

const FAILED: Connection = {
  ...CONNECTION,
  id: "01a06d02-7700-7000-8000-000000000002",
  label: "work",
  status: "error",
  statusDetail: "token revoked",
};

const COUNTS: EventCountsByConnection = {
  connections: [
    { connectionId: CONNECTION.id, hourly: [...Array.from({ length: 23 }, () => 0), 1200] },
  ],
};

const TOOLS: ReadonlyMap<string, readonly AgentTools[]> = new Map([
  [CONNECTION.id, [{ text: "agent tools on", tone: "on", serverId: "s-1" }]],
  [FAILED.id, [{ text: "agent tools: needs sign-in", tone: "fail", serverId: null }]],
]);

describe("ConnectionTable", () => {
  it("renders summary totals, per-row event counts, and agent tools buttons only when present", () => {
    const { rerender } = render(
      <ConnectionTable
        connections={[CONNECTION, FAILED]}
        counts={COUNTS}
        types={[GITHUB]}
        plugins={[]}
        agentTools={TOOLS}
        onReconnect={vi.fn()}
        onConfigure={vi.fn()}
        onOpenAgentTools={vi.fn()}
        onDelete={vi.fn()}
      />,
    );

    const stat = (label: string) => screen.getByText(label).parentElement!.textContent;
    expect(stat("events in 24 hours")).toBe("1,200events in 24 hours");
    expect(stat("event sources")).toBe("2event sources");
    expect(stat("failing")).toBe("1failing");
    expect(screen.getByRole("button", { name: "agent tools on" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "agent tools: needs sign-in" })).toBeTruthy();

    rerender(
      <ConnectionTable
        connections={[CONNECTION, FAILED]}
        counts={COUNTS}
        types={[GITHUB]}
        plugins={[]}
        agentTools={undefined}
        onReconnect={vi.fn()}
        onConfigure={vi.fn()}
        onOpenAgentTools={vi.fn()}
        onDelete={vi.fn()}
      />,
    );
    expect(screen.queryByRole("button", { name: /^agent tools/ })).toBeNull();
  });

  it("draws a connected Connection's source warning as its health, wrapped, in the attention tone, and counts it as not failing", () => {
    const warning =
      "Hercule was not connected to Slack from 09:12 to 10:05 UTC on 12 Dec, so some mentions may be missing. Check Slack for them.";
    render(
      <ConnectionTable
        connections={[{ ...CONNECTION, sourceWarning: warning }]}
        counts={COUNTS}
        types={[GITHUB]}
        plugins={[]}
        agentTools={undefined}
        onReconnect={vi.fn()}
        onConfigure={vi.fn()}
        onOpenAgentTools={vi.fn()}
        onDelete={vi.fn()}
      />,
    );

    const health = screen.getByText(warning);
    expect(health.className).toBe("health health--attention");
    expect(health.querySelector(".dot")?.className).toBe("dot dot--attention");
    expect(health.closest(".conn")?.className).toBe("conn");
    expect(screen.getByText("failing").parentElement!.textContent).toBe("0failing");
  });

  it("wires row menu items (Reconnect, Configure, Agent tools, Delete) and omits Agent tools when absent", async () => {
    const callbacks = {
      onReconnect: vi.fn(),
      onConfigure: vi.fn(),
      onOpenAgentTools: vi.fn(),
      onDelete: vi.fn(),
    };
    const { rerender } = render(
      <ConnectionTable
        connections={[CONNECTION]}
        counts={COUNTS}
        types={[GITHUB]}
        plugins={[]}
        agentTools={TOOLS}
        {...callbacks}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "agent tools on" }));
    expect(callbacks.onOpenAgentTools).toHaveBeenCalledExactlyOnceWith(
      TOOLS.get(CONNECTION.id)![0],
    );

    const more = screen.getByRole("button", { name: "More for GitHub · rogier" });
    const menu = document.getElementById(more.getAttribute("popovertarget")!)!;
    const pick = async (item: string) => {
      await userEvent.click(within(menu).getByRole("menuitem", { name: item, hidden: true }), {
        pointerEventsCheck: 0,
      });
    };

    await pick("Reconnect…");
    await pick("Configure…");
    await pick("Agent tools…");
    await pick("Delete…");

    expect(callbacks.onReconnect).toHaveBeenCalledExactlyOnceWith(CONNECTION, GITHUB);
    expect(callbacks.onConfigure).toHaveBeenCalledExactlyOnceWith(CONNECTION);
    expect(callbacks.onOpenAgentTools).toHaveBeenCalledTimes(2);
    expect(callbacks.onDelete).toHaveBeenCalledExactlyOnceWith(CONNECTION);

    rerender(
      <ConnectionTable
        connections={[CONNECTION]}
        counts={COUNTS}
        types={[GITHUB]}
        plugins={[]}
        agentTools={undefined}
        {...callbacks}
      />,
    );
    expect(within(menu).queryByRole("menuitem", { name: "Agent tools…", hidden: true })).toBeNull();
  });
});
