import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { WorkflowDefinition } from "@hercule/contract";
import {
  buildGraphDrawing,
  type EdgeOnRun,
  type NodeRunState,
  type RunOverlay,
} from "@hercule/client-core/graph-model";
import type { NodeCard } from "@hercule/client-core/node-details";
import type { DesktopPlatform } from "../../../ipc/platform/desktop-platform";
import { WorkflowGraph } from "./workflow-graph";
import { layOutGraphDrawing } from "./workflow-graph-layout";

const REVIEW: WorkflowDefinition = {
  name: "Review",
  triggers: [{ id: "nightly", kind: "start", on: { schedule: "0 2 * * *" } }],
  steps: [
    { id: "review", kind: "agent", agent: "a-reviewer", prompt: "Review the diff." },
    { id: "fix", kind: "agent", agent: "a-coder", prompt: "Fix it." },
    { id: "open_pr", kind: "action", action: "github/pr.create" },
    { id: "wait", kind: "action", action: "sleep", terminal: true },
  ],
  edges: [
    { from: "review", to: "open_pr", condition: 'steps.review.output.verdict == "approved"' },
    { from: "review", to: "fix", condition: 'steps.review.output.verdict == "changes"' },
    { from: "fix", to: "review", maxTraversals: 3 },
    { from: "open_pr", to: "wait" },
  ],
};

const DRAWING = buildGraphDrawing(
  REVIEW,
  [
    { id: "a-reviewer", name: "Reviewer" },
    { id: "a-coder", name: "Coder" },
  ],
  [
    { id: "github/pr.create", displayName: "Open a GitHub pull request" },
    { id: "sleep", displayName: "Wait a while" },
  ],
);

const { size: SIZE } = layOutGraphDrawing(DRAWING);

const CARDS: Record<string, NodeCard> = {
  nightly: {
    id: "nightly",
    kind: "start",
    kindText: "Start trigger",
    firesOn: "schedule",
    facts: [{ kind: "time", label: "Next", at: "2026-10-12T02:00:00Z", direction: "future" }],
    texts: [],
    run: null,
  },
  review: {
    id: "review",
    kind: "agent",
    kindText: "Agent step",
    firesOn: null,
    facts: [{ kind: "text", label: "Agent", value: "Reviewer", isCode: false, isError: false }],
    texts: [{ label: "Prompt", text: "Review the diff.", isCode: false }],
    run: null,
  },
  fix: {
    id: "fix",
    kind: "agent",
    kindText: "Agent step",
    firesOn: null,
    facts: [],
    texts: [{ label: "Prompt", text: "Fix it.", isCode: false }],
    run: null,
  },
};

const stubPaneWidth = (width: number) => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(width);
};

const renderGraph = (platform: DesktopPlatform = "mac", overlay?: RunOverlay) =>
  render(
    <>
      <WorkflowGraph
        drawing={DRAWING}
        readCard={(nodeId) => CARDS[nodeId]}
        timezone="UTC"
        label="The steps of Review"
        plugins={[{ id: "github", displayName: "GitHub", mark: { paths: ["M0 0h16v16H0z"] } }]}
        overlay={overlay}
        platform={platform}
      />
      <button type="button">Outside</button>
      <input aria-label="Search" />
    </>,
  );

const readOpenCardName = () =>
  screen.getByRole("dialog", { hidden: true }).getAttribute("aria-label");

const readZoom = () => screen.getByRole("status", { name: "Zoom" }).textContent;

const buildOverlay = (
  states: Readonly<Record<string, NodeRunState>>,
  edges: Readonly<Record<string, EdgeOnRun>> = {},
  iterationLabels: Readonly<Record<string, string>> = {},
): RunOverlay => ({
  nodes: new Map(
    DRAWING.nodes.map((node) => [
      node.id,
      { state: states[node.id] ?? "unreached", iterationLabel: iterationLabels[node.id] },
    ]),
  ),
  edges: new Map(
    DRAWING.edges.map((edge) => [
      edge.id,
      edges[`${edge.from} ${edge.to}`] ?? {
        travel: "notYet",
        isFailedEdge: false,
        traversalBadge: undefined,
      },
    ]),
  ),
  endStubs: new Map(
    DRAWING.nodes
      .filter((node) => node.terminal)
      .map((node) => [node.id, states[node.id] === "done" ? "fired" : "notYet"]),
  ),
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a node's card", () => {
  it("opens, switches, toggles closed on second click, stays open on inside click, and closes on outside click", async () => {
    const user = userEvent.setup();
    renderGraph();
    const review = screen.getByRole("button", { name: "review, Reviewer" });
    expect(review.getAttribute("aria-expanded")).toBe("false");

    await user.click(review);
    expect(readOpenCardName()).toBe("review, Agent step");
    expect(review.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(screen.getByRole("dialog", { hidden: true }));

    await user.click(screen.getByText("Review the diff."));
    expect(readOpenCardName()).toBe("review, Agent step");

    await user.click(screen.getByRole("button", { name: "fix, Coder" }));
    expect(readOpenCardName()).toBe("fix, Agent step");

    await user.click(screen.getByRole("button", { name: "Outside" }));
    expect(readOpenCardName()).toBeNull();

    await user.click(review);
    await user.click(review);
    expect(readOpenCardName()).toBeNull();
    expect(review.getAttribute("aria-expanded")).toBe("false");
  });

  it("closes on Escape with focus return and stops propagation, but ignores Escape in text fields or when closed", async () => {
    const user = userEvent.setup();
    renderGraph();
    expect(fireEvent.keyDown(document.body, { key: "Escape" })).toBe(true);

    const node = screen.getByRole("button", { name: "review, Reviewer" });
    await user.click(node);

    const search = screen.getByRole("textbox", { name: "Search" });
    search.focus();
    expect(fireEvent.keyDown(search, { key: "Escape" })).toBe(true);
    expect(readOpenCardName()).toBe("review, Agent step");

    screen.getByRole("button", { name: "Outside" }).focus();
    const page = vi.fn();
    window.addEventListener("keydown", page);
    const isNotPrevented = fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    window.removeEventListener("keydown", page);

    expect(isNotPrevented).toBe(false);
    expect(page).not.toHaveBeenCalled();
    expect(readOpenCardName()).toBeNull();
    expect(document.activeElement).toBe(node);
  });
});

describe("the graph's zoom", () => {
  it("fits initial zoom to pane width with an 80% floor, and hides zoom controls when 100% fits", () => {
    stubPaneWidth(Math.round(SIZE.width * 0.5));
    const narrow = renderGraph();
    expect(readZoom()).toBe("80%");
    narrow.unmount();

    stubPaneWidth(Math.round(SIZE.width * 0.9) + 24);
    const medium = renderGraph();
    expect(readZoom()).toBe("90%");
    medium.unmount();

    stubPaneWidth(SIZE.width + 24);
    renderGraph();
    expect(screen.queryByRole("status", { name: "Zoom" })).toBeNull();
  });

  it("zooms via buttons and keeps focus on Zoom in when capped at 200%", async () => {
    stubPaneWidth(Math.round(SIZE.width * 0.5) + 24);
    const user = userEvent.setup();
    renderGraph();

    await user.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(readZoom()).toBe("100%");
    await user.click(screen.getByRole("button", { name: "Zoom out" }));
    expect(readZoom()).toBe("80%");
    await user.click(screen.getByRole("button", { name: "Fit" }));
    expect(readZoom()).toBe("50%");

    const zoomIn = screen.getByRole("button", { name: "Zoom in" });
    zoomIn.focus();
    for (let press = 0; press < 7; press += 1) await user.keyboard("{Enter}");
    expect(readZoom()).toBe("200%");
    expect(zoomIn.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(zoomIn);
  });

  it("names and handles platform zoom shortcuts inside the graph and ignores keys outside it", () => {
    stubPaneWidth(Math.round(SIZE.width * 0.5) + 24);
    const mac = renderGraph("mac");
    const pane = screen.getByRole("group", { name: "The steps of Review" });
    expect(screen.getByRole("button", { name: "Zoom out" }).title).toBe("Zoom out (⌘−)");
    expect(screen.getByRole("button", { name: "Zoom in" }).title).toBe("Zoom in (⌘+)");

    expect(fireEvent.keyDown(pane, { key: "=", metaKey: true })).toBe(false);
    expect(readZoom()).toBe("100%");
    fireEvent.keyDown(pane, { key: "+", metaKey: true });
    expect(readZoom()).toBe("125%");
    fireEvent.keyDown(pane, { key: "-", metaKey: true });
    expect(readZoom()).toBe("100%");
    fireEvent.keyDown(pane, { key: "!", code: "Digit1", shiftKey: true });
    expect(readZoom()).toBe("50%");
    fireEvent.keyDown(pane, { key: "0", metaKey: true });
    expect(readZoom()).toBe("100%");
    expect(fireEvent.keyDown(pane, { key: "f", metaKey: true })).toBe(true);
    fireEvent.keyDown(screen.getByRole("button", { name: "Outside" }), { key: "-", metaKey: true });
    expect(readZoom()).toBe("100%");
    mac.unmount();

    renderGraph("linux");
    expect(screen.getByRole("button", { name: "Zoom out" }).title).toBe("Zoom out (Ctrl+-)");
    expect(screen.getByRole("button", { name: "Zoom in" }).title).toBe("Zoom in (Ctrl++)");
    const linuxPane = screen.getByRole("group", { name: "The steps of Review" });
    expect(fireEvent.keyDown(linuxPane, { key: "=", metaKey: true })).toBe(true);
    expect(readZoom()).toBe("80%");
    expect(fireEvent.keyDown(linuxPane, { key: "=", ctrlKey: true })).toBe(false);
    expect(readZoom()).toBe("100%");
  });
});

describe("a run on the graph", () => {
  it("reflects run state in node accessible names, iteration counts, and traversal badges", () => {
    renderGraph(
      "mac",
      buildOverlay(
        { review: "waiting", nightly: "fired" },
        { "fix review": { travel: "fired", isFailedEdge: true, traversalBadge: "3/3" } },
        { review: "×2" },
      ),
    );
    expect(screen.getByRole("button", { name: "review, Reviewer, Waiting on you" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^nightly, .*, Started this run$/ })).toBeTruthy();
    expect(screen.getByText("×2")).toBeTruthy();
    expect(screen.getByText("3/3")).toBeTruthy();
    expect(screen.queryByText("≤ 3")).toBeNull();
  });
});
