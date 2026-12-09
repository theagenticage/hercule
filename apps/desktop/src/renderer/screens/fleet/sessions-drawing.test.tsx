import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { describeFleetPage } from "@hercule/client-core/fleet";
import { EMPTY_RUNNER_METRICS_HISTORY } from "@hercule/client-core/metrics-history";
import { buildRunner, NOW, TIMEZONE } from "./fleet.testing";
import { SessionsFigure } from "./sessions-drawing";

const draw = (cap: number, running: number, waiting: number, isAway = false) => {
  const runner = buildRunner({
    maxConcurrentSessions: cap,
    connectivity: isAway ? "offline" : "online",
  });
  const counts = {
    [runner.id]: { running, waiting, waitingThreads: waiting, openThreads: waiting },
  };
  const [machine] = describeFleetPage(
    [runner],
    counts,
    EMPTY_RUNNER_METRICS_HISTORY,
    null,
    TIMEZONE,
    NOW,
  ).machines;
  const view = render(<SessionsFigure drawing={machine!.drawing} size="card" />);
  return { figure: view.container.firstElementChild as HTMLElement, unmount: view.unmount };
};

const readSegments = (figure: HTMLElement): string[] =>
  [...figure.querySelectorAll<HTMLElement>(":scope > i")].map((segment) => {
    const kind = segment.classList.contains("is-wait")
      ? "wait"
      : `run ${segment.style.getPropertyValue("--fleet-running")}`;
    return `${segment.style.flexGrow || "cell"} ${kind}`;
  });

describe("SessionsFigure", () => {
  it("computes discrete integer cell widths for cap <= 30, placing cap rule for waiting or over-cap sessions", () => {
    for (const [cap, width] of [
      [4, "28px"],
      [16, "5px"],
      [30, "2px"],
    ] as const) {
      const { figure, unmount } = draw(cap, 3, 0);
      expect(figure.style.getPropertyValue("--fleet-cell")).toBe(width);
      expect(readSegments(figure)).toEqual([
        ...Array<string>(3).fill("cell run 100%"),
        ...Array<string>(cap - 3).fill("cell run 0%"),
      ]);
      expect(figure.querySelector(".fleet-sessions-rule")).toBeNull();
      unmount();
    }

    const withWaiting = draw(16, 12, 5);
    expect(readSegments(withWaiting.figure)).toEqual([
      ...Array<string>(12).fill("cell run 100%"),
      ...Array<string>(4).fill("cell run 0%"),
      ...Array<string>(5).fill("cell wait"),
    ]);
    expect(withWaiting.figure.children[16]?.className).toBe("fleet-sessions-rule");
    withWaiting.unmount();

    const overCap = draw(4, 6, 0);
    expect(overCap.figure.style.getPropertyValue("--fleet-cell")).toBe("18px");
    expect(overCap.figure.style.getPropertyValue("--fleet-cells")).toBe("6");
    expect(overCap.figure.style.getPropertyValue("--fleet-rule")).toBe("3.5px");
    expect(overCap.figure.children[4]?.className).toBe("fleet-sessions-rule");
  });

  it("switches to continuous 10-session fill segments above cap 30 and zeros running when away", () => {
    const cont = draw(31, 15, 0);
    expect(cont.figure.style.getPropertyValue("--fleet-cell")).toBe("");
    expect(readSegments(cont.figure)).toEqual([
      "10 run 100%",
      "10 run 50%",
      "10 run 0%",
      "1 run 0%",
    ]);
    cont.unmount();

    const contWaiting = draw(100, 100, 12);
    expect(readSegments(contWaiting.figure)).toEqual([
      ...Array<string>(10).fill("10 run 100%"),
      "10 wait",
      "2 wait",
    ]);
    expect(contWaiting.figure.children[10]?.className).toBe("fleet-sessions-rule");
    contWaiting.unmount();

    const away = draw(16, 3, 2, true);
    expect(readSegments(away.figure)).toEqual([
      ...Array<string>(16).fill("cell run 0%"),
      ...Array<string>(2).fill("cell wait"),
    ]);
  });
});
