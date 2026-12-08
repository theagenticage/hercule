/**
 * Tests where `useHeldChanges` waits for a still hand: at the lanes that are
 * drawn, whatever the board is grouped by, and at every copy of a card.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import { useRef, type JSX } from "react";
import { buildBoard, buildCard, buildPlace } from "@hercule/client-core/work/testing";
import { buildArrivalKey, type HeldChange } from "@hercule/client-core/work";
import type { WorkBoard, WorkCard } from "@hercule/contract";
import { useHeldChanges, type HeldContext } from "./use-held-changes";

const RETURNS = buildPlace("acme:project:returns", "Returns at the depots");
const PRICING = buildPlace("acme:project:pricing", "Pricing rules");

const buildPlaceBoard = (...cards: readonly WorkCard[]): WorkBoard => ({
  ...buildBoard(...cards),
  places: [RETURNS, PRICING],
  groupings: [{ kind: "acme/project", caption: "Acme project" }],
});

const NO_DELAYS: ReadonlyMap<string, number> = new Map();
let hoveredTestId: string | null = null;
const release = vi.fn<(change: HeldChange) => void>();
const beforeRelease = vi.fn<(change: HeldChange, context: HeldContext) => Promise<boolean>>();
const releasedKeys = (): string[] => release.mock.calls.map(([change]) => change.key);

function Harness({
  held,
  board,
  lanes,
  isCarrying = false,
  startDelays = NO_DELAYS,
}: {
  readonly held: readonly HeldChange[];
  readonly board: WorkBoard;
  readonly lanes: Readonly<Record<string, readonly string[]>>;
  readonly isCarrying?: boolean;
  readonly startDelays?: ReadonlyMap<string, number>;
}): JSX.Element {
  const scrollRef = useRef<HTMLDivElement>(null);
  useHeldChanges({
    held,
    board,
    projects: [],
    groupBy: "acme/project",
    isCarrying,
    scrollRef,
    startDelays,
    beforeRelease,
    release,
  });
  return (
    <div ref={scrollRef}>
      {Object.entries(lanes).map(([laneId, cardIds]) => (
        <section key={laneId} data-lane-id={laneId}>
          <div data-lane-id={laneId} data-stage="exploring" data-testid={`cell:${laneId}`}>
            {cardIds.map((id) => (
              <div key={id} data-card-id={id} data-testid={`card:${laneId}:${id}`} />
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  hoveredTestId = null;
  beforeRelease.mockResolvedValue(true);
  // oxlint-disable-next-line typescript/unbound-method
  const matches = Element.prototype.matches;
  vi.spyOn(Element.prototype, "matches").mockImplementation(function (this: Element, selector) {
    return selector === ":hover"
      ? hoveredTestId !== null && this.getAttribute("data-testid") === hoveredTestId
      : matches.call(this, selector);
  });
});

const setVisibility = (state: DocumentVisibilityState): void => {
  Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
};

afterEach(() => {
  setVisibility("visible");
  vi.useRealTimers();
  vi.restoreAllMocks();
  release.mockReset();
  beforeRelease.mockReset();
});

const renderAndWait = async (props: Parameters<typeof Harness>[0], ms: number) => {
  const view = render(<Harness {...props} />);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
  return view;
};

describe("useHeldChanges", () => {
  const arrival = buildCard("arriving", { contextRefs: [RETURNS.ref] });
  const arrivalHeld = [
    { kind: "arrival", cardId: "arriving", key: buildArrivalKey("arriving") } as const,
  ];
  const placeProps = {
    held: arrivalHeld,
    board: buildPlaceBoard(arrival),
    lanes: { [`place:${RETURNS.ref}`]: ["other"], "none:acme/project": [] },
  };

  it("waits up to 8s while pointer hovers target place cell, and releases immediately when hovering elsewhere", async () => {
    hoveredTestId = `cell:place:${RETURNS.ref}`;
    const view = await renderAndWait(placeProps, 5_000);
    expect(release).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
    });
    expect(releasedKeys()).toContain(buildArrivalKey("arriving"));
    view.unmount();

    release.mockReset();
    hoveredTestId = "cell:none:acme/project";
    await renderAndWait(placeProps, 0);
    expect(releasedKeys()).toContain(buildArrivalKey("arriving"));
  });

  it("pauses release and timers while document is hidden and resumes when visible", async () => {
    hoveredTestId = `cell:place:${RETURNS.ref}`;
    const view = await renderAndWait(placeProps, 1_000);

    setVisibility("hidden");
    hoveredTestId = null;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(release).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    setVisibility("visible");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(releasedKeys()).toEqual([buildArrivalKey("arriving")]);
    view.unmount();

    // Also holds changes arriving while already hidden.
    release.mockReset();
    setVisibility("hidden");
    await renderAndWait(placeProps, 10_000);
    expect(release).not.toHaveBeenCalled();
    setVisibility("visible");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(releasedKeys()).toEqual([buildArrivalKey("arriving")]);
  });

  it("waits while pointer hovers either copy of a card drawn in two lanes", async () => {
    const failing = buildCard("failing", { contextRefs: [RETURNS.ref, PRICING.ref] });
    const props = {
      held: [{ kind: "failure", cardId: "failing", key: "failure:run-1" } as const],
      board: buildPlaceBoard(failing),
      lanes: { [`place:${PRICING.ref}`]: ["failing"], [`place:${RETURNS.ref}`]: ["failing"] },
    };

    hoveredTestId = `card:place:${RETURNS.ref}:failing`;
    const first = await renderAndWait(props, 5_000);
    expect(release).not.toHaveBeenCalled();
    first.unmount();

    hoveredTestId = `card:place:${PRICING.ref}:failing`;
    await renderAndWait(props, 5_000);
    expect(release).not.toHaveBeenCalled();
  });

  it("gates release on beforeRelease (true releases, false blocks, removed change aborts signal)", async () => {
    const plain = buildCard("arriving");
    const props = { held: arrivalHeld, board: buildBoard(plain), lanes: { here: ["other"] } };

    let finish: (isReady: boolean) => void = () => undefined;
    beforeRelease.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    );

    const view = await renderAndWait(props, 0);
    expect(beforeRelease).toHaveBeenCalledOnce();
    expect(beforeRelease.mock.calls[0]![0]).toBe(arrivalHeld[0]);
    expect(beforeRelease.mock.calls[0]![1].card).toBe(plain);
    expect(release).not.toHaveBeenCalled();
    await act(async () => {
      finish(true);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(release).toHaveBeenCalledExactlyOnceWith(arrivalHeld[0]);
    view.unmount();

    // Resolving false never releases.
    release.mockReset();
    beforeRelease.mockResolvedValue(false);
    const blocked = await renderAndWait(props, 5_000);
    expect(release).not.toHaveBeenCalled();
    blocked.unmount();

    // Removing the held change aborts the signal passed to beforeRelease.
    beforeRelease.mockReset();
    beforeRelease.mockImplementation(() => new Promise<boolean>(() => undefined));
    const { rerender } = await renderAndWait(props, 0);
    const { signal } = beforeRelease.mock.calls[0]![1];
    expect(signal.aborted).toBe(false);
    rerender(<Harness {...props} held={[]} />);
    expect(signal.aborted).toBe(true);
  });

  it("respects startDelays and waits for an active drag to end before releasing", async () => {
    const props = {
      held: arrivalHeld,
      board: buildBoard(buildCard("arriving")),
      lanes: { here: ["other"] },
    };

    const delayed = await renderAndWait(
      { ...props, startDelays: new Map([[buildArrivalKey("arriving"), 1_500]]) },
      1_499,
    );
    expect(beforeRelease).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(releasedKeys()).toEqual([buildArrivalKey("arriving")]);
    delayed.unmount();

    release.mockReset();
    const { rerender } = await renderAndWait({ ...props, isCarrying: true }, 5_000);
    expect(release).not.toHaveBeenCalled();
    rerender(<Harness {...props} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(releasedKeys()).toEqual([buildArrivalKey("arriving")]);
  });
});
