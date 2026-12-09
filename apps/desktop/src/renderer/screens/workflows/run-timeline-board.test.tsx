import { useState, type JSX } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import type { TimelineBar } from "@hercule/client-core/run-timeline";
import type { RunRow } from "@hercule/client-core/workflow-detail-rows";
import { stubCssAnimations, stubIntersectionObserver } from "../../app/testing";
import { TimelineDayStepper, TimelineLanes } from "./run-timeline-board";

const OLDEST = 2;

function Stepper({
  onStepOn,
  onStepBack = () => undefined,
}: {
  readonly onStepOn: () => void;
  readonly onStepBack?: () => void;
}): JSX.Element {
  const [daysBack, setDaysBack] = useState(1);
  return (
    <TimelineDayStepper
      dayText={daysBack === 0 ? "Today" : `${String(daysBack)} days ago`}
      isToday={daysBack === 0}
      isOldest={daysBack === OLDEST}
      onStepBack={() => {
        onStepBack();
        setDaysBack(daysBack + 1);
      }}
      onStepOn={() => {
        onStepOn();
        setDaysBack(daysBack - 1);
      }}
      onShowToday={() => {
        setDaysBack(0);
      }}
    />
  );
}

describe("the timeline's day stepper", () => {
  it("retains focus and disables action at today and oldest boundaries", async () => {
    const user = userEvent.setup();
    const onStepOn = vi.fn();
    const onStepBack = vi.fn();
    const first = render(<Stepper onStepOn={onStepOn} />);
    const stepOn = screen.getByRole("button", { name: "Show the day after" });
    await user.click(stepOn);
    expect(stepOn.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(stepOn);
    await user.keyboard("{Enter}");
    expect(onStepOn).toHaveBeenCalledTimes(1);
    first.unmount();

    render(<Stepper onStepOn={vi.fn()} onStepBack={onStepBack} />);
    const stepBack = screen.getByRole("button", { name: "Show the day before" });
    await user.click(stepBack);
    expect(stepBack.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(stepBack);
    await user.keyboard("{Enter}");
    expect(onStepBack).toHaveBeenCalledTimes(1);
  });

  it("moves focus to step back when Today disappears on click", async () => {
    const user = userEvent.setup();
    render(<Stepper onStepOn={vi.fn()} />);

    await user.click(screen.getByRole("button", { name: "Today" }));
    expect(screen.queryByRole("button", { name: "Today" })).toBeNull();
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Show the day before" }),
    );
  });
});

const LIVE_BAR: TimelineBar = {
  row: {
    id: "run-1",
    state: "working",
    statusText: "At review",
    statusTone: "muted",
    startedByText: "nightly",
    startedByFiresOn: null,
    createdAt: "2026-10-11T09:58:48.000Z",
    startedAt: "2026-10-11T09:58:48.000Z",
    finishedAt: null,
    isLive: true,
  },
  from: 0.4,
  to: null,
  track: 0,
  startsBefore: false,
  endsAfter: false,
};

const buildBar = (runId: string, state: RunRow["state"]): TimelineBar => ({
  ...LIVE_BAR,
  row: { ...LIVE_BAR.row, id: runId, state },
});

const renderLanes = (
  bars: ReadonlyArray<TimelineBar>,
): ((bars: ReadonlyArray<TimelineBar>) => void) => {
  const router = createRouter({
    routeTree: createRootRoute(),
    history: createMemoryHistory(),
  });
  const buildLanes = (shown: ReadonlyArray<TimelineBar>): JSX.Element => (
    <RouterContextProvider router={router}>
      <TimelineLanes
        label="Runs, Today"
        hours={[]}
        now={null}
        bars={shown}
        trackCount={1}
        fires={[]}
        emptyText="No runs today"
        timezone="UTC"
      />
    </RouterContextProvider>
  );
  const { rerender } = render(buildLanes(bars));
  return (next) => {
    rerender(buildLanes(next));
  };
};

describe("a bar on the timeline", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("ticks live duration while visible, pauses timer off-screen, and catches up on return", () => {
    vi.useFakeTimers({
      now: new Date("2026-10-11T10:00:00.000Z"),
      toFake: ["Date", "setTimeout", "clearTimeout"],
    });
    const reportOnScreen = stubIntersectionObserver();
    renderLanes([LIVE_BAR]);
    const bar = screen.getByRole("link");
    expect(bar.getAttribute("aria-label")).toBe(
      "At review, started by nightly, 09:58, running for 1m 12s",
    );
    expect(vi.getTimerCount()).toBe(1);

    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(bar.getAttribute("aria-label")).toBe(
      "At review, started by nightly, 09:58, running for 1m 13s",
    );

    reportOnScreen(bar, false);
    expect(vi.getTimerCount()).toBe(0);
    vi.setSystemTime(new Date("2026-10-11T10:00:11.000Z"));
    expect(bar.getAttribute("aria-label")).toBe(
      "At review, started by nightly, 09:58, running for 1m 13s",
    );

    reportOnScreen(bar, true);
    expect(bar.getAttribute("aria-label")).toBe(
      "At review, started by nightly, 09:58, running for 1m 23s",
    );
    expect(vi.getTimerCount()).toBe(1);
  });

  it("staggers initial arrival for the first 8 bars, pops marks on live updates, and clears motion after animations end", () => {
    stubIntersectionObserver();
    const setPlaying = stubCssAnimations();
    const bars = Array.from({ length: 10 }, (_, index) =>
      buildBar(`run-${String(index)}`, index === 0 ? "working" : "done"),
    );
    const redraw = renderLanes(bars);
    expect(screen.getAllByRole("link").map((bar) => bar.style.getPropertyValue("--order"))).toEqual(
      ["0", "1", "2", "3", "4", "5", "6", "7", "", ""],
    );

    redraw([buildBar("run-0", "done"), ...bars.slice(1)]);
    const lanes = screen.getByRole("group");
    setPlaying(true);
    fireEvent.animationEnd(lanes);
    expect(lanes.classList.contains("is-arriving")).toBe(true);

    setPlaying(false);
    fireEvent.animationEnd(lanes);
    expect(lanes.classList.contains("is-arriving")).toBe(false);
    expect(screen.getAllByRole("link").some((bar) => bar.classList.contains("is-new"))).toBe(false);
  });

  it("skips arrival and update motion when prefers-reduced-motion is active", () => {
    stubIntersectionObserver();
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query) => ({ matches: query === "(prefers-reduced-motion: reduce)" }) as MediaQueryList,
    );
    const redraw = renderLanes([buildBar("run-1", "working")]);
    redraw([buildBar("run-1", "done"), buildBar("run-2", "working")]);

    expect(screen.getByRole("group").classList.contains("is-arriving")).toBe(false);
    expect(screen.getAllByRole("link").some((bar) => bar.classList.contains("is-new"))).toBe(false);
  });
});
