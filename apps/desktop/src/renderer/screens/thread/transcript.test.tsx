import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, within } from "@testing-library/react";
import { buildSessionAgentState, buildThreadBlocks, type Pose } from "@hercule/client-core";
import { composePrompt, formatReviewContext } from "@hercule/contract";
import {
  buildNextRows,
  RUNNING_ITEM_ID,
  setVisibility,
  stubElementSize,
  THREAD_FIXTURES,
} from "../../app/testing";
import { Transcript } from "./transcript";

const THREAD = THREAD_FIXTURES.running;

/**
 * The running thread once its agent has finished the message and runs a
 * command: a stretch of work that is still going, whose label counts.
 */
const ROWS = [
  ...THREAD.transcript,
  ...buildNextRows(
    THREAD.session.id,
    THREAD.transcript,
    {
      _tag: "item.completed",
      turnId: "turn-1",
      itemId: RUNNING_ITEM_ID,
      kind: "assistant_message",
      status: "completed",
    },
    {
      _tag: "item.started",
      turnId: "turn-1",
      itemId: "turn-1-fix-test",
      kind: "command_execution",
      detail: { command: "bun test test/webhooks" },
    },
  ),
];

/** When the command started: `buildNextRows` gives the new rows the last row's time. */
const COMMAND_STARTED_AT = Date.parse(THREAD.transcript.at(-1)!.at);

beforeEach(() => {
  vi.useFakeTimers({
    now: COMMAND_STARTED_AT + 12_000,
    toFake: ["setTimeout", "clearTimeout", "Date"],
  });
  stubElementSize(800, 800);
});

afterEach(() => {
  setVisibility("visible");
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Transcript", () => {
  it("counts a live stretch on the one shared timer, and on none while the window is hidden", () => {
    render(
      <Transcript
        sessionId={THREAD.session.id}
        faceSeed={THREAD.session.id}
        blocks={buildThreadBlocks(ROWS, buildSessionAgentState(THREAD.session))}
        pose="working"
        describeAgent={() => "Claude Code · Claude Sonnet 5"}
        attachOpenParagraph={() => undefined}
        composerStack={null}
        onBottomChange={() => {}}
      />,
    );
    const divider = screen.getByRole("button", { name: /^Working for/ });
    expect(divider.getAttribute("aria-label")).toBe("Working for 12s, ran 1 command");
    // The stretch's label and the transcript's watch for midnight, after which
    // a message's time also shows its date, share the age clock's one timer.
    expect(vi.getTimerCount()).toBe(1);

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(divider.getAttribute("aria-label")).toBe("Working for 13s, ran 1 command");
    expect(vi.getTimerCount()).toBe(1);

    setVisibility("hidden");
    expect(vi.getTimerCount()).toBe(0);
    vi.setSystemTime(COMMAND_STARTED_AT + 73_000);
    // Shown again, the label catches up at once, and counts on.
    setVisibility("visible");
    expect(divider.getAttribute("aria-label")).toBe("Working for 1m 13s, ran 1 command");
    expect(vi.getTimerCount()).toBe(1);
  });

  it("animates the face of the message the agent is writing only while the thread works", () => {
    // The running fixture's agent is writing its answer, so its message holds
    // the working face.
    const blocks = buildThreadBlocks(THREAD.transcript, buildSessionAgentState(THREAD.session));
    expect(blocks.at(-1)).toMatchObject({ kind: "agent", open: true, live: true });
    const renderTranscript = (pose: Pose) => (
      <Transcript
        sessionId={THREAD.session.id}
        faceSeed={THREAD.session.id}
        blocks={blocks}
        pose={pose}
        describeAgent={() => "Claude Code · Claude Sonnet 5"}
        attachOpenParagraph={() => undefined}
        composerStack={null}
        onBottomChange={() => {}}
      />
    );
    const { container, rerender } = render(renderTranscript("working"));
    const animated = [...container.querySelectorAll(".cr--animated")];
    expect(animated.map((face) => face.closest(".msg")?.textContent)).toEqual([
      expect.stringContaining("Claude Code · Claude Sonnet 5"),
    ]);

    rerender(renderTranscript("waiting"));
    expect(container.querySelector(".cr--animated")).toBeNull();
  });

  it("draws a status line, and no face or agent row, while the turn has drawn nothing yet", () => {
    // The turn has started and no step or message has followed the user's
    // message yet.
    const rowsBeforeFirstStep = THREAD.transcript.slice(
      0,
      THREAD.transcript.findIndex(
        (row) => "itemId" in row.event && row.event.itemId === "turn-1-rerun",
      ),
    );
    const blocks = buildThreadBlocks(rowsBeforeFirstStep, buildSessionAgentState(THREAD.session));
    expect(blocks.at(-1)?.kind).toBe("pending");

    const { container } = render(
      <Transcript
        sessionId={THREAD.session.id}
        faceSeed={THREAD.session.id}
        blocks={blocks}
        pose="working"
        describeAgent={() => "Claude Code · Claude Sonnet 5"}
        attachOpenParagraph={() => undefined}
        composerStack={null}
        onBottomChange={() => {}}
      />,
    );

    const status = screen.getByRole("status");
    expect(status.querySelector("b")?.textContent).toMatch(/^Working for \d+s$/);
    // A screen reader hears the state, not the count.
    expect(status.querySelector(".visually-hidden")?.textContent).toBe("Working");
    expect(container.querySelector(".msg")).toBeNull();
    expect(container.querySelector(".cr")).toBeNull();
  });

  it("draws the lead first, as the column's first item, so it scrolls with the blocks", () => {
    const blocks = buildThreadBlocks(ROWS, buildSessionAgentState(THREAD.session));
    const { container } = render(
      <Transcript
        sessionId={THREAD.session.id}
        faceSeed={THREAD.session.id}
        blocks={blocks}
        lead={<p className="test-lead">The brief</p>}
        pose="working"
        describeAgent={() => "Claude Code · Claude Sonnet 5"}
        attachOpenParagraph={() => undefined}
        composerStack={null}
        onBottomChange={() => {}}
      />,
    );
    const items = [...container.querySelectorAll(".column.tx > .tx-item")];
    expect(items[0]!.getAttribute("data-index")).toBe("0");
    expect(items[0]!.textContent).toBe("The brief");
    // The first block follows the lead in the same scrolling column.
    expect(items[1]!.getAttribute("data-index")).toBe("1");
    expect(items[1]!.querySelector(".test-lead")).toBeNull();
    expect(items).toHaveLength(blocks.length + 1);
  });

  it("draws what renderSpawnLines returns under a stretch of work, given its items", () => {
    const seen: string[][] = [];
    render(
      <Transcript
        sessionId={THREAD.session.id}
        faceSeed={THREAD.session.id}
        blocks={buildThreadBlocks(ROWS, buildSessionAgentState(THREAD.session))}
        pose="working"
        describeAgent={() => "Claude Code · Claude Sonnet 5"}
        attachOpenParagraph={() => undefined}
        composerStack={null}
        onBottomChange={() => {}}
        renderSpawnLines={(items, onScreen) => {
          seen.push(items.map((item) => item.itemId));
          return <p>Spawn lines {onScreen ? "on screen" : "off screen"}</p>;
        }}
      />,
    );
    // The live stretch gets its own lines, drawn after its divider.
    const divider = screen.getByRole("button", { name: /^Working for/ });
    const lines = within(divider.closest(".tx-item")!).getByText(/^Spawn lines/);
    expect(lines.textContent).toBe("Spawn lines on screen");
    expect(divider.compareDocumentPosition(lines) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(seen).toContainEqual(["turn-1-fix-test"]);
  });

  it("draws a runtime error as a note named Error, with the runner's text", () => {
    const message = "Could not load skill review. The Thread did not start.";
    const rows = [
      ...THREAD.transcript,
      ...buildNextRows(THREAD.session.id, THREAD.transcript, {
        _tag: "runtime.error",
        class: "HarnessNotInstalled",
        message,
      }),
    ];
    const { container } = render(
      <Transcript
        sessionId={THREAD.session.id}
        faceSeed={THREAD.session.id}
        blocks={buildThreadBlocks(rows, buildSessionAgentState(THREAD.session))}
        pose="working"
        describeAgent={() => "Claude Code · Claude Sonnet 5"}
        attachOpenParagraph={() => undefined}
        composerStack={null}
        onBottomChange={() => {}}
      />,
    );

    const note = container.querySelector(".error-note")!;
    expect(within(note as HTMLElement).getByRole("img", { name: "Error" })).toBeDefined();
    expect(note.querySelector("p")?.firstChild?.textContent).toBe(message);
  });

  it("folds the Review Comments a later message carried under its bubble, with its words above", () => {
    const words = "Fix these before you push.";
    const text = composePrompt(
      words,
      formatReviewContext(
        words,
        [
          {
            id: "01a23c00-0000-7000-8000-0000000000a1",
            path: "src/webhooks/retry.ts",
            side: "new",
            startLine: 3,
            endLine: 3,
            excerpt: "retry();",
            body: "Back off between retries.",
            author: "user",
          },
        ],
        () => "0a1b2c3d",
      ),
    );
    const rows = [
      ...THREAD.transcript,
      ...buildNextRows(THREAD.session.id, THREAD.transcript, {
        _tag: "item.started",
        turnId: "turn-1",
        itemId: "turn-1-review",
        kind: "user_message",
        detail: { text, steered: true },
      }),
    ];
    render(
      <Transcript
        sessionId={THREAD.session.id}
        faceSeed={THREAD.session.id}
        blocks={buildThreadBlocks(rows, buildSessionAgentState(THREAD.session))}
        pose="working"
        describeAgent={() => "Claude Code · Claude Sonnet 5"}
        attachOpenParagraph={() => undefined}
        composerStack={null}
        onBottomChange={() => {}}
      />,
    );

    const fold = screen.getByRole("button", { name: "Review · 1 comment" });
    const message = fold.closest<HTMLElement>(".msg--me")!;
    // The bubble holds the words only: the block is folded, never drawn as text.
    expect(message.querySelector(".bubble")?.textContent).toBe(words);
    expect(fold.getAttribute("aria-expanded")).toBe("false");
  });

  it("draws a runtime notice as a note named Notice, with the runner's text", () => {
    const message = "Recalled 3 memories";
    const rows = [
      ...THREAD.transcript,
      ...buildNextRows(THREAD.session.id, THREAD.transcript, {
        _tag: "runtime.notice",
        message,
      }),
    ];
    const { container } = render(
      <Transcript
        sessionId={THREAD.session.id}
        faceSeed={THREAD.session.id}
        blocks={buildThreadBlocks(rows, buildSessionAgentState(THREAD.session))}
        pose="working"
        describeAgent={() => "Claude Code · Claude Sonnet 5"}
        attachOpenParagraph={() => undefined}
        composerStack={null}
        onBottomChange={() => {}}
      />,
    );

    const note = container.querySelector(".runtime-notice-note")!;
    expect(within(note as HTMLElement).getByRole("img", { name: "Notice" })).toBeDefined();
    expect(note.querySelector("p")?.firstChild?.textContent).toBe(message);
  });

  /** Renders the thread with one more runtime error row, and returns what render returns. */
  const renderWithRuntimeError = (message: string, errorClass: string) => {
    const rows = [
      ...THREAD.transcript,
      ...buildNextRows(THREAD.session.id, THREAD.transcript, {
        _tag: "runtime.error",
        class: errorClass,
        message,
      }),
    ];
    return render(
      <Transcript
        sessionId={THREAD.session.id}
        faceSeed={THREAD.session.id}
        blocks={buildThreadBlocks(rows, buildSessionAgentState(THREAD.session))}
        pose="working"
        describeAgent={() => "Claude Code · Claude Sonnet 5"}
        attachOpenParagraph={() => undefined}
        composerStack={null}
        onBottomChange={() => {}}
      />,
    );
  };

  it("draws a backtick span of a runtime notice as inline code too", () => {
    const rows = [
      ...THREAD.transcript,
      ...buildNextRows(THREAD.session.id, THREAD.transcript, {
        _tag: "runtime.notice",
        message: "Run `claude --resume` to continue.",
      }),
    ];
    const { container } = render(
      <Transcript
        sessionId={THREAD.session.id}
        faceSeed={THREAD.session.id}
        blocks={buildThreadBlocks(rows, buildSessionAgentState(THREAD.session))}
        pose="working"
        describeAgent={() => "Claude Code · Claude Sonnet 5"}
        attachOpenParagraph={() => undefined}
        composerStack={null}
        onBottomChange={() => {}}
      />,
    );

    const code = container.querySelector(".runtime-notice-note code")!;
    expect(code.textContent).toBe("claude --resume");
    expect([...code.querySelectorAll(".code-word")].map((word) => word.textContent)).toEqual([
      "claude",
      "--resume",
    ]);
  });

  it("draws the command a runtime error ends with as inline code", () => {
    const command =
      "hercule runner install-harness 01a1f00d-0000-7000-8000-000000000001 --harness claude-code/claude-code";
    const { container } = renderWithRuntimeError(
      `Claude Code is not installed on this runner. Install it with: \`${command}\``,
      "HarnessNotInstalled",
    );

    const code = container.querySelector(".error-note code")!;
    expect(code.textContent).toBe(command);
    expect(container.querySelector(".error-note p")?.textContent).not.toContain("`");
  });

  it("keeps the words of a command whole, except a word too long to always fit a line", () => {
    const path = `/home/${"very-long-directory-name-".repeat(7)}file.ts`;
    const { container } = renderWithRuntimeError(`Could not read \`cat ${path}\`.`, "unknown");

    const code = container.querySelector(".error-note code")!;
    expect(code.textContent).toBe(`cat ${path}`);
    expect([...code.querySelectorAll(".code-word")].map((word) => word.textContent)).toEqual([
      "cat",
    ]);
  });
});
