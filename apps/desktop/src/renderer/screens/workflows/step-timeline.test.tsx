import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { Run, Session, StepRecord } from "@hercule/contract";
import { buildSession } from "@hercule/client-core/threads/testing";
import { StepTimelineHead, StepTimelineRows, useStepTimeline } from "./step-timeline";

const START = "2026-09-24T12:00:00.000Z";
const at = (ms: number): string => new Date(Date.parse(START) + ms).toISOString();
const RUN_ID = "01a06d02-c111-7a0e-8b3d-9c1f1f3a9c2e";
const REVIEW_SESSION_ID = "01a06d02-c111-7a0e-8b3d-9c1f00005e55";

const RUN_FIELDS = {
  id: RUN_ID,
  workflowId: null,
  plan: {
    name: "Release",
    inputs: [],
    triggers: [{ id: "labeled", kind: "start", on: { kind: "github.issue.labeled" } }],
    steps: [
      { id: "build", kind: "action", action: "task.create" },
      { id: "review", kind: "agent", agent: "a-reviewer", prompt: "Review the release." },
      { id: "ship", kind: "action", action: "task.update", terminal: true },
    ],
    edges: [
      { from: "build", to: "review" },
      { from: "review", to: "ship" },
    ],
  },
  inputs: {},
  origin: { kind: "trigger", triggerId: "labeled", eventId: 1 },
  subscriptions: [],
  createdAt: START,
  edgeTraversals: [1, 0],
} as const satisfies Partial<Run>;

const BUILD: StepRecord = {
  stepId: "build",
  iteration: 1,
  status: "completed",
  startedAt: START,
  finishedAt: at(20_000),
  output: { ok: true },
};

const RUNNING: Run = {
  ...RUN_FIELDS,
  status: "running",
  startedAt: START,
  steps: [
    BUILD,
    {
      stepId: "review",
      iteration: 1,
      status: "running",
      startedAt: at(25_000),
      sessionId: REVIEW_SESSION_ID,
    },
  ],
};

const FAILED: Run = {
  ...RUN_FIELDS,
  status: "failed",
  failureReason: "step-failed",
  failedStepId: "review",
  startedAt: START,
  finishedAt: at(40_000),
  steps: [
    BUILD,
    {
      stepId: "review",
      iteration: 1,
      status: "failed",
      startedAt: at(25_000),
      finishedAt: at(40_000),
      error: { code: "session_failed", message: "The session exited." },
      sessionId: REVIEW_SESSION_ID,
    },
  ],
};

const QUIET: Session = buildSession({
  id: REVIEW_SESSION_ID,
  runId: RUN_ID,
  stepId: "review",
  openRequests: [],
});

function Timeline({
  run,
  onOpenSession,
}: {
  readonly run: Run;
  readonly onOpenSession: (sessionId: string) => void;
}) {
  const steps = useStepTimeline(run, [QUIET], true);
  if (steps === undefined) return null;
  return (
    <>
      <StepTimelineHead steps={steps} />
      <StepTimelineRows steps={steps} onOpenSession={onOpenSession} />
    </>
  );
}

const stubAxisWidth = () => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    const width = this.classList.contains("axis-probe")
      ? 7
      : this.classList.contains("track")
        ? 700
        : 0;
    return {
      width,
      height: 0,
      top: 0,
      left: 0,
      right: width,
      bottom: 0,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    };
  });
};

const readTransformNumber = (element: Element | null): number =>
  Number(/^\w+\(([^%)]+)%?\)$/.exec((element as HTMLElement | null)?.style.transform ?? "")?.[1]);

const findRow = (container: HTMLElement, stepId: string) =>
  [...container.querySelectorAll<HTMLElement>(".table-rows > .table-row")].find(
    (row) => row.querySelector(".record-name")?.firstChild?.textContent === stepId,
  )!;

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(at(43_000)), toFake: ["Date", "setTimeout", "clearTimeout"] });
  stubAxisWidth();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("step timeline", () => {
  it("advances live bar transforms and lengthens the axis as the clock ticks", () => {
    const { container } = render(<Timeline run={RUNNING} onOpenSession={vi.fn()} />);
    expect([...container.querySelectorAll(".axis-tick")].map((tick) => tick.textContent)).toEqual([
      "0",
      "10s",
      "20s",
      "30s",
      "40s",
      "50s",
    ]);
    expect(container.querySelector(".axis-now")?.textContent).toBe("now 43s");

    const review = findRow(container, "review");
    const bar = review.querySelector<HTMLElement>(".run-bar")!;
    expect(bar.style.getPropertyValue("--at")).toBe("50%");
    expect(bar.style.getPropertyValue("--span")).toBe("50%");
    const line = bar.querySelector<HTMLElement>(".run-bar-line")!;
    const end = bar.querySelector<HTMLElement>(".run-bar-end")!;
    expect(readTransformNumber(line)).toBeCloseTo(0.72);
    expect(readTransformNumber(end)).toBeCloseTo(-28);

    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(readTransformNumber(line)).toBeCloseTo(0.74);
    expect(bar.style.getPropertyValue("--span")).toBe("50%");
    for (const layer of container.querySelectorAll<HTMLElement>(".now-at")) {
      expect(readTransformNumber(layer)).toBeCloseTo(87);
    }
    expect(container.querySelector(".axis-now")?.textContent).toBe("now 44s");

    act(() => {
      vi.advanceTimersByTime(7_000);
    });
    expect([...container.querySelectorAll(".axis-tick")].at(-1)?.textContent).toBe("1m");
    expect(
      findRow(container, "build")
        .querySelector<HTMLElement>(".run-bar")!
        .style.getPropertyValue("--span"),
    ).toBe(`${String((20 / 60) * 100)}%`);
  });

  it("opens a step's thread from its row and leaves steps without a session non-interactive", () => {
    const onOpenSession = vi.fn();
    render(<Timeline run={RUNNING} onOpenSession={onOpenSession} />);
    const review = screen.getByRole("button", { name: "review, Working" });
    fireEvent.click(review);
    expect(onOpenSession).toHaveBeenCalledWith(REVIEW_SESSION_ID);
    expect(screen.queryByRole("button", { name: /^build/ })).toBeNull();
  });

  it("renders queued notes, failed step errors, and omits the now line on ended runs", () => {
    const queued: Run = {
      ...RUNNING,
      steps: [BUILD, { stepId: "review", iteration: 1, status: "pending" }],
    };
    const { container, rerender } = render(<Timeline run={queued} onOpenSession={vi.fn()} />);
    expect(screen.getByText("Waiting to start")).toBeTruthy();

    rerender(<Timeline run={FAILED} onOpenSession={vi.fn()} />);
    expect(container.querySelector(".axis-now, .now-line")).toBeNull();
    expect(screen.getByText("The session exited.")).toBeTruthy();
    expect(findRow(container, "ship").querySelector(".track-note")).toBeNull();
  });
});
