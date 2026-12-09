import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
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

const renderTranscript = (
  rows: typeof THREAD.transcript,
  {
    pose = "working",
    lead,
    renderSpawnLines,
  }: {
    readonly pose?: Pose;
    readonly lead?: React.ReactNode;
    readonly renderSpawnLines?: React.ComponentProps<typeof Transcript>["renderSpawnLines"];
  } = {},
) =>
  render(
    <Transcript
      sessionId={THREAD.session.id}
      faceSeed={THREAD.session.id}
      blocks={buildThreadBlocks(rows, buildSessionAgentState(THREAD.session))}
      lead={lead}
      pose={pose}
      describeAgent={() => "Claude Code · Claude Sonnet 5"}
      attachOpenParagraph={() => undefined}
      composerStack={null}
      onBottomChange={() => {}}
      {...(renderSpawnLines !== undefined ? { renderSpawnLines } : {})}
    />,
  );

describe("Transcript", () => {
  it("counts a live stretch on the one shared timer, and on none while the window is hidden", () => {
    renderTranscript(ROWS);
    const divider = screen.getByRole("button", { name: /^Working for/ });
    expect(divider.getAttribute("aria-label")).toBe("Working for 12s, ran 1 command");
    expect(vi.getTimerCount()).toBe(1);

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(divider.getAttribute("aria-label")).toBe("Working for 13s, ran 1 command");
    expect(vi.getTimerCount()).toBe(1);

    setVisibility("hidden");
    expect(vi.getTimerCount()).toBe(0);
    vi.setSystemTime(COMMAND_STARTED_AT + 73_000);
    setVisibility("visible");
    expect(divider.getAttribute("aria-label")).toBe("Working for 1m 13s, ran 1 command");
    expect(vi.getTimerCount()).toBe(1);
  });

  it("animates the open message face only while working, and shows a pending status line before any step draws", () => {
    const { container, rerender } = renderTranscript(THREAD.transcript, { pose: "working" });
    const animated = [...container.querySelectorAll(".cr--animated")];
    expect(animated.map((face) => face.closest(".msg")?.textContent)).toEqual([
      expect.stringContaining("Claude Code · Claude Sonnet 5"),
    ]);

    rerender(
      <Transcript
        sessionId={THREAD.session.id}
        faceSeed={THREAD.session.id}
        blocks={buildThreadBlocks(THREAD.transcript, buildSessionAgentState(THREAD.session))}
        pose="waiting"
        describeAgent={() => "Claude Code · Claude Sonnet 5"}
        attachOpenParagraph={() => undefined}
        composerStack={null}
        onBottomChange={() => {}}
      />,
    );
    expect(container.querySelector(".cr--animated")).toBeNull();
    cleanup();

    const rowsBeforeFirstStep = THREAD.transcript.slice(
      0,
      THREAD.transcript.findIndex(
        (row) => "itemId" in row.event && row.event.itemId === "turn-1-rerun",
      ),
    );
    const pending = renderTranscript(rowsBeforeFirstStep, { pose: "working" });
    const status = screen.getByRole("status");
    expect(status.textContent).toMatch(/^Working for \d+sWorking$/);
    expect(pending.container.querySelector(".msg")).toBeNull();
    expect(pending.container.querySelector(".cr")).toBeNull();
  });

  it("renders lead first, places renderSpawnLines under work stretches, and folds carried Review Comments", () => {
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
      ...ROWS,
      ...buildNextRows(THREAD.session.id, ROWS, {
        _tag: "item.started",
        turnId: "turn-1",
        itemId: "turn-1-review",
        kind: "user_message",
        detail: { text, steered: true },
      }),
    ];
    const seen: string[][] = [];
    const { container } = renderTranscript(rows, {
      lead: <p>The brief</p>,
      renderSpawnLines: (items, onScreen) => {
        seen.push(items.map((item) => item.itemId));
        return <p>Spawn lines {onScreen ? "on screen" : "off screen"}</p>;
      },
    });

    const items = [...container.querySelectorAll("[data-index]")];
    expect(items[0]!.getAttribute("data-index")).toBe("0");
    expect(items[0]!.textContent).toBe("The brief");
    expect(items[1]!.getAttribute("data-index")).toBe("1");

    const divider = screen.getAllByRole("button", { name: /^Worked for/ }).at(-1)!;
    const lines = screen.getAllByText(/^Spawn lines/).at(-1)!;
    expect(divider.compareDocumentPosition(lines) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(seen).toContainEqual(["turn-1-fix-test"]);

    const fold = screen.getByRole("button", { name: "Review · 1 comment" });
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByText(words)).toBeTruthy();
  });

  it("renders runtime errors and notices with backtick inline code spans and non-wrapping short words", () => {
    const longPath = `/home/${"very-long-directory-name-".repeat(7)}file.ts`;
    const rows = [
      ...THREAD.transcript,
      ...buildNextRows(
        THREAD.session.id,
        THREAD.transcript,
        {
          _tag: "runtime.error",
          class: "HarnessNotInstalled",
          message: "Could not read `cat " + longPath + "`.",
        },
        {
          _tag: "runtime.notice",
          message: "Run `claude --resume` to continue.",
        },
      ),
    ];
    const { container } = renderTranscript(rows);

    expect(screen.getByRole("img", { name: "Error" })).toBeTruthy();
    expect(screen.getByRole("img", { name: "Notice" })).toBeTruthy();

    const codes = [...container.querySelectorAll("code")];
    const errorCode = codes.find((el) => el.textContent === `cat ${longPath}`)!;
    expect(errorCode).toBeTruthy();
    expect([...errorCode.querySelectorAll(".code-word")].map((w) => w.textContent)).toEqual([
      "cat",
    ]);

    const noticeCode = codes.find((el) => el.textContent === "claude --resume")!;
    expect(noticeCode).toBeTruthy();
    expect([...noticeCode.querySelectorAll(".code-word")].map((w) => w.textContent)).toEqual([
      "claude",
      "--resume",
    ]);
  });
});
