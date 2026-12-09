import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { NodeCard, NodeRunPart, NodeVisit } from "@hercule/client-core/node-details";
import { NodeCardContent } from "./node-card";

const NOW = "2026-10-11T12:00:00Z";

const WAITING: NodeRunPart = {
  state: "waiting",
  statusText: "Waiting on you",
  question: "Which branch should I review?",
  visits: [
    {
      number: 1,
      state: "failed",
      text: "Failed",
      startedAt: "2026-10-11T09:00:00Z",
      finishedAt: "2026-10-11T09:05:00Z",
      sessionId: "s-first",
    },
    {
      number: 2,
      state: "waiting",
      text: "Waiting on you",
      startedAt: "2026-10-11T09:12:00Z",
      finishedAt: undefined,
      sessionId: "s-second",
    },
  ],
  sessionId: "s-second",
};

const buildCard = (run: NodeRunPart | null): NodeCard => ({
  id: "review",
  kind: "agent",
  kindText: "Agent step",
  firesOn: null,
  facts: [
    { kind: "startTime", label: "Started", at: "2026-10-11T09:12:00Z" },
    {
      kind: "elapsed",
      label: "Running for",
      startedAt: "2026-10-11T09:12:00Z",
      finishedAt: undefined,
    },
    {
      kind: "elapsed",
      label: "Took",
      startedAt: "2026-10-11T09:00:00Z",
      finishedAt: "2026-10-11T09:05:00Z",
    },
    { kind: "text", label: "Error", value: "The diff is empty.", isCode: false, isError: true },
  ],
  texts: [{ label: "Prompt", text: "Review the diff.", isCode: false }],
  run,
});

const renderCard = (run: NodeRunPart | null, onOpenSession?: (sessionId: string) => void) =>
  render(
    <NodeCardContent
      card={buildCard(run)}
      pluginId={null}
      plugins={[]}
      timezone="UTC"
      onOpenSession={onOpenSession}
    />,
  );

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(NOW), toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("a node's card on a run", () => {
  it("renders status, question, formatted facts when on a run, and omits the run section off a run", () => {
    const { unmount } = renderCard(WAITING);
    expect(screen.getAllByText("Waiting on you").length).toBeGreaterThan(0);
    expect(screen.getByText("Which branch should I review?")).toBeTruthy();
    expect(screen.getByText("Today 09:12")).toBeTruthy();
    expect(screen.getByText("The diff is empty.")).toBeTruthy();
    unmount();

    renderCard(null);
    expect(screen.queryByText("Waiting on you")).toBeNull();
    expect(screen.queryByText(/^Ran /)).toBeNull();
  });

  it("wires each visit with a session to onOpenSession and leaves session-less visits non-interactive", async () => {
    const user = userEvent.setup();
    const onOpenSession = vi.fn();
    const done = (number: number, sessionId: string): NodeVisit => ({
      number,
      state: "done",
      text: "Done",
      startedAt: "2026-10-11T09:00:00Z",
      finishedAt: "2026-10-11T09:05:00Z",
      sessionId,
    });
    renderCard(
      {
        ...WAITING,
        visits: [
          done(1, "s-first"),
          {
            number: 2,
            state: "pending",
            text: "Waiting to start",
            startedAt: undefined,
            finishedAt: undefined,
            sessionId: undefined,
          },
        ],
      },
      onOpenSession,
    );

    expect(screen.getByText("Ran 2 times")).toBeTruthy();
    await user.click(screen.getByText("#1").closest("button")!);
    expect(onOpenSession).toHaveBeenLastCalledWith("s-first");

    const second = screen.getByText("#2").closest("button");
    expect(second).toBeNull();
    await user.click(screen.getByText("#2"));
    expect(onOpenSession).toHaveBeenCalledTimes(1);
  });

  it("opens the newest session from Open thread and hides the button when no handler or session exists", async () => {
    const user = userEvent.setup();
    const onOpenSession = vi.fn();
    const first = renderCard(WAITING, onOpenSession);
    await user.click(screen.getByRole("button", { name: "Open thread" }));
    expect(onOpenSession).toHaveBeenCalledWith("s-second");
    first.unmount();

    const noHandler = renderCard(WAITING);
    expect(screen.queryByRole("button")).toBeNull();
    noHandler.unmount();

    renderCard({ ...WAITING, visits: [], sessionId: undefined }, vi.fn());
    expect(screen.queryByRole("button", { name: "Open thread" })).toBeNull();
  });
});
