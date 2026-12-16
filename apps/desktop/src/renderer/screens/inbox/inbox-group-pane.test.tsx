import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { InboxGroupPaneView } from "@hercule/client-core/inbox";
import { InboxGroupHead, InboxGroupPane } from "./inbox-group-pane";
import { TEST_PLUGINS } from "./inbox-row.testing";

const VIEW: InboxGroupPaneView = {
  title: "Show the delivery cost before the payment step",
  waiting: "2 of them wait on you",
  members: [
    {
      ref: "github:pull:6244",
      pluginId: "github",
      title: "Show the delivery cost on the payment step",
      identifier: "#6244",
      why: { who: "Omar", rest: "mentioned you", more: 1, quiet: false },
      label: "Show the delivery cost on the payment step. Omar mentioned you",
    },
    {
      ref: "github:issue:9",
      pluginId: "github",
      title: "Cache the cost",
      why: { rest: "Issue", more: 0, quiet: true },
      label: "Cache the cost. Issue",
    },
  ],
  pairs: [
    {
      fromRef: "github:pull:6244",
      toRef: "github:issue:9",
      from: { pluginId: "github", name: "#6244", isIdentifier: true },
      to: { pluginId: "github", name: "Cache the cost", isIdentifier: false },
      claim: "You linked these",
      unlink: "Unlink",
    },
    {
      fromRef: "github:pull:6244",
      toRef: "github:issue:10",
      from: { pluginId: "github", name: "#6244", isIdentifier: true },
      to: { pluginId: "github", name: "#10", isIdentifier: true },
      claim: "GitHub reports this",
      unlink: undefined,
    },
    {
      fromRef: "github:issue:9",
      toRef: "sentry:issue:WEBSHOP-3DS",
      from: { pluginId: "github", name: "Cache the cost", isIdentifier: false },
      to: { pluginId: "sentry", name: "WEBSHOP-3DS", isIdentifier: true },
      claim: "Triage linked these",
      unlink: "Not related",
    },
  ],
  isCut: false,
};

const renderPane = (view: InboxGroupPaneView = VIEW) => {
  const calls = {
    onWalkTo: vi.fn(),
    onUnlink: vi.fn(),
    onStartThread: vi.fn(),
    onTakeOn: vi.fn(),
    onLink: vi.fn(),
    onDismiss: vi.fn(),
  };
  const rendered = render(<InboxGroupPane view={view} plugins={TEST_PLUGINS} {...calls} />);
  return { ...calls, rerender: rendered.rerender };
};

describe("InboxGroupPane", () => {
  it("walks to members, unlinks only user- or agent-claimed pairs with both ends, and shows cut note when truncated", async () => {
    const calls = renderPane();
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe(VIEW.title);
    expect(screen.queryByText(/so the list is cut/)).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Cache the cost. Issue" }));
    expect(calls.onWalkTo).toHaveBeenCalledWith("github:issue:9");

    expect(screen.getAllByRole("button", { name: /^Unlink/ })).toHaveLength(1);
    await userEvent.click(screen.getByRole("button", { name: "Unlink #6244 and Cache the cost" }));
    expect(calls.onUnlink).toHaveBeenCalledWith(
      { ref: "github:pull:6244", identifier: "#6244", title: "" },
      { ref: "github:issue:9", identifier: "", title: "Cache the cost" },
    );
    expect(screen.getByText("Triage linked these")).toBeTruthy();
    await userEvent.click(
      screen.getByRole("button", { name: "Cache the cost and WEBSHOP-3DS are not related" }),
    );
    expect(calls.onUnlink).toHaveBeenLastCalledWith(
      { ref: "github:issue:9", identifier: "", title: "Cache the cost" },
      { ref: "sentry:issue:WEBSHOP-3DS", identifier: "WEBSHOP-3DS", title: "" },
    );

    calls.rerender(
      <InboxGroupPane
        view={{ ...VIEW, isCut: true }}
        plugins={TEST_PLUGINS}
        onWalkTo={calls.onWalkTo}
        onUnlink={calls.onUnlink}
        onStartThread={calls.onStartThread}
        onTakeOn={calls.onTakeOn}
        onLink={calls.onLink}
        onDismiss={calls.onDismiss}
      />,
    );
    expect(screen.getByText(/so the list is cut/)).toBeTruthy();
  });

  it("wires footer actions (without hand-off) and renders InboxGroupHead", async () => {
    const calls = renderPane();
    await userEvent.click(screen.getByRole("button", { name: "Start a thread on all 2" }));
    await userEvent.click(screen.getByRole("button", { name: "Take on" }));
    await userEvent.click(screen.getByRole("button", { name: "Link another thing" }));
    await userEvent.click(screen.getByRole("button", { name: "Dismiss all 2" }));
    expect(calls.onStartThread).toHaveBeenCalledOnce();
    expect(calls.onTakeOn).toHaveBeenCalledOnce();
    expect(calls.onLink).toHaveBeenCalledOnce();
    expect(calls.onDismiss).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: /Hand to/ })).toBeNull();

    render(<InboxGroupHead words="Linked · 2 things in GitHub" />);
    expect(screen.getByText("Linked · 2 things in GitHub")).toBeTruthy();
  });
});
