import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import {
  CancelledMark,
  DecisionMark,
  DoneMark,
  FailedMark,
  PausedMark,
  QueuedMark,
  RunGlyph,
  SessionGlyph,
  SkippedMark,
  TaskGlyph,
  WorkStateMark,
  WorkflowGlyph,
  WorkingMark,
} from "./marks";

const stateMarks = {
  working: WorkingMark,
  decision: DecisionMark,
  queued: QueuedMark,
  paused: PausedMark,
  done: DoneMark,
  failed: FailedMark,
  cancelled: CancelledMark,
  skipped: SkippedMark,
};

const entityGlyphs = {
  task: TaskGlyph,
  run: RunGlyph,
  session: SessionGlyph,
  workflow: WorkflowGlyph,
};

const everyMark = { ...stateMarks, ...entityGlyphs };

describe("the mark family", () => {
  it("draws every mark as a 12px currentColor SVG hidden from screen readers", () => {
    for (const [name, Mark] of Object.entries(everyMark)) {
      const { container, unmount } = render(<Mark />);
      const svg = container.querySelector("svg");
      expect(svg, name).not.toBeNull();
      expect(svg!.dataset.mark, name).toBe(name);
      expect(svg!.getAttribute("viewBox"), name).toBe("0 0 12 12");
      expect(svg!.getAttribute("width"), name).toBe("12");
      expect(svg!.getAttribute("height"), name).toBe("12");
      expect(svg!.getAttribute("aria-hidden"), name).toBe("true");
      const markup = container.innerHTML;
      expect(markup, `${name} currentColor`).toContain("currentColor");
      expect(/#[0-9a-f]{3,6}|oklch\(|rgb\(/i.test(markup), `${name} no hardcoded colors`).toBe(
        false,
      );
      unmount();
    }
  });

  it("gives each state mark the fixed hue for its meaning", () => {
    const hues = {
      working: "text-live",
      decision: "text-attn",
      queued: "text-faint",
      paused: "text-attn",
      done: "text-ok",
      failed: "text-fail",
      cancelled: "text-faint",
      skipped: "text-faint",
    };
    for (const [name, hue] of Object.entries(hues)) {
      const Mark = stateMarks[name as keyof typeof stateMarks];
      const { container } = render(<Mark />);
      expect(container.querySelector("svg")!.classList.contains(hue), name).toBe(true);
    }
  });

  it("draws the skipped mark as a double chevron: two strokes pointing onward", () => {
    const { container } = render(<SkippedMark />);
    const svg = container.querySelector("svg")!;
    expect(svg.getAttribute("stroke-width")).toBe("1.15");
    // Two open chevrons, each a move and two lines, drawn with no fill.
    const drawing = [...svg.querySelectorAll("path")]
      .map((path) => path.getAttribute("d"))
      .join(" ");
    expect(drawing.match(/[Mm]/g)).toHaveLength(2);
    expect(svg.getAttribute("fill")).toBe("none");
  });

  it("gives the working mark three bars that a stylesheet can animate", () => {
    const { container } = render(<WorkingMark />);
    const svg = container.querySelector("svg")!;
    expect(svg.classList.contains("hercule-equalizer")).toBe(true);
    expect(svg.querySelectorAll("rect")).toHaveLength(3);
  });
});

describe("WorkStateMark", () => {
  it("maps every work state to its mark and draws nothing for unreached", () => {
    const cases = [
      ["pending", "queued"],
      ["running", "working"],
      ["completed", "done"],
      ["failed", "failed"],
      ["cancelled", "cancelled"],
      ["skipped", "skipped"],
    ] as const;
    for (const [state, mark] of cases) {
      const { container, unmount } = render(<WorkStateMark state={state} />);
      expect(container.querySelector("svg")?.dataset.mark, state).toBe(mark);
      unmount();
    }
    const { container } = render(<WorkStateMark state="unreached" />);
    expect(container.innerHTML).toBe("");
  });
});
