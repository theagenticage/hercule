import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import type { MachineGraphs } from "@hercule/client-core/machine-graphs";
import type { MachineInstruments } from "@hercule/client-core/machine-page";
import { MachinePageInstruments } from "./machine-page-instruments";

const INSTRUMENTS: MachineInstruments = {
  sessions: {
    value: "12",
    unit: " of 16",
    level: "you",
    note: "5 waiting",
    drawing: {
      cellWidth: 5,
      cap: 16,
      running: 12,
      free: 4,
      waiting: 5,
      waitingDrawn: 5,
      isAway: false,
      runningText: "12",
      capText: " of 16",
      waitingText: "5 waiting",
    },
  },
  cpu: {
    value: "34",
    unit: "%",
    level: "normal",
    share: 0.34,
    note: "Peak 71% in the last minute",
  },
  memory: {
    value: "55",
    unit: "%",
    level: "normal",
    share: 0.55,
    note: "29.0 GB free of 64 GB",
  },
};

const GRAPHS: MachineGraphs = {
  sessions: {
    running: [
      [
        { x: 0.1, y: 0.5 },
        { x: 0.2, y: 0.5 },
      ],
      [
        { x: 0.6, y: 0.75 },
        { x: 0.7, y: 0.75 },
      ],
    ],
    waiting: [
      [
        { x: 0.6, low: 0.75, high: 1 },
        { x: 0.7, low: 0.75, high: 1 },
      ],
    ],
    capY: 0.8,
  },
  cpu: {
    average: [
      [
        { x: 0, y: 0.2 },
        { x: 1, y: 0.4 },
      ],
    ],
    peak: [
      [
        { x: 0, low: 0.2, high: 0.5 },
        { x: 1, low: 0.4, high: 0.7 },
      ],
    ],
  },
  memory: {
    inUse: [
      [
        { x: 0, y: 0.5 },
        { x: 1, y: 0.55 },
      ],
    ],
    highest: [
      [
        { x: 0, low: 0.5, high: 0.6 },
        { x: 1, low: 0.55, high: 0.65 },
      ],
    ],
    youY: 0.8,
    failY: 0.92,
  },
};

describe("MachinePageInstruments", () => {
  it("encodes multi-segment gaps, closed bands, and single-point strokes in SVG paths", () => {
    const { container, rerender } = render(
      <MachinePageInstruments instruments={INSTRUMENTS} graphs={GRAPHS} />,
    );

    const [sessions] = Array.from(container.querySelectorAll(".machine-page-instrument"));
    expect(sessions!.querySelector(".machine-graph-line")!.getAttribute("d")).toBe(
      "M10,20 L20,20 M60,10.5 L70,10.5",
    );
    expect(sessions!.querySelector(".machine-graph-waiting")!.getAttribute("d")).toBe(
      "M60,1 L70,1 L70,10.5 L60,10.5 Z",
    );
    expect(container.querySelector(".machine-graph-band-single")).toBeNull();

    rerender(
      <MachinePageInstruments
        instruments={INSTRUMENTS}
        graphs={{
          ...GRAPHS,
          cpu: {
            average: [[{ x: 0.5, y: 0 }]],
            peak: [
              [{ x: 0.5, low: 0, high: 0.5 }],
              [
                { x: 0.7, low: 0.1, high: 0.2 },
                { x: 0.8, low: 0.1, high: 0.3 },
              ],
            ],
          },
        }}
      />,
    );
    const cpu = container.querySelectorAll(".machine-page-instrument")[1]!;
    expect(cpu.querySelector(".machine-graph-line")!.getAttribute("d")).toBe("M50,39 L50,39");
    expect(cpu.querySelector(".machine-graph-band")!.getAttribute("d")).toBe(
      "M50,20 L50,39 Z M70,31.4 L80,27.6 L80,35.2 L70,35.2 Z",
    );
    expect(cpu.querySelector(".machine-graph-band-single")!.getAttribute("d")).toBe(
      "M50,20 L50,39",
    );
  });

  it("renders the note once inside the empty graph frame when a graph is null", () => {
    const sentence = "This machine's runner is too old to report CPU. Update it.";
    const { container } = render(
      <MachinePageInstruments
        graphs={{ ...GRAPHS, cpu: null }}
        instruments={{
          ...INSTRUMENTS,
          cpu: { value: "–", unit: "", level: "normal", share: null, note: sentence },
        }}
      />,
    );

    const cpu = container.querySelectorAll(".machine-page-instrument")[1]!;
    expect(cpu.querySelector("svg")).toBeNull();
    expect(cpu.textContent).toBe(`CPU–${sentence}`);
  });
});
