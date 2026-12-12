/**
 * Tests when a turn colours the code blocks of the agent's prose: the last
 * block stays plain while the turn's last message is still being written, so
 * a code block is never coloured before it is finished.
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import type { ThreadTurn } from "@hercule/client-core";
import { preloadHighlighter } from "@hercule/client-core/syntax";
import { Turn } from "./turn";

beforeAll(async () => {
  await preloadHighlighter();
});

afterEach(() => {
  cleanup();
});

/** A turn of the agent's prose alone: a paragraph and a code block. */
const turn: ThreadTurn = {
  turnId: "turn-1",
  userMessages: [],
  items: [],
  assistantText: "Here it is:\n\n```ts\nconst a = 1;\n```",
  hasOpenMessage: true,
  startedAt: "2026-12-03T10:00:00.000Z",
  duration: null,
  waits: [],
  endState: null,
  runtimeNotes: [],
};

/** Renders the turn and returns its code block's `code` element. */
const renderCode = (shown: ThreadTurn, live: boolean): HTMLElement => {
  const { container } = render(
    <Turn turn={shown} spawnLines={null} live={live} stamp={undefined} />,
  );
  return container.querySelector("pre code")!;
};

describe("the code blocks of the agent's prose", () => {
  it("stay plain in the last block while the running turn's message is still being written", () => {
    const code = renderCode(turn, true);

    expect(code.textContent).toBe("const a = 1;");
    expect(code.querySelector("span")).toBeNull();
  });

  it("keep their colours in a finished message while the next message is written", () => {
    const { container } = render(
      <Turn
        turn={{
          ...turn,
          assistantText: `${turn.assistantText}\n\nAnd again:\n\n\`\`\`ts\nconst b = 2;\n`,
        }}
        spawnLines={null}
        live
        stamp={undefined}
      />,
    );

    const [first, last] = [...container.querySelectorAll("pre code")];
    expect(first!.querySelector("span[style]")).not.toBeNull();
    expect(last!.textContent).toBe("const b = 2;");
    expect(last!.querySelector("span")).toBeNull();
  });

  it("are coloured once the message has finished, though the turn still runs", () => {
    const code = renderCode({ ...turn, hasOpenMessage: false }, true);

    expect(code.textContent).toBe("const a = 1;");
    expect(code.querySelector("span[style]")).not.toBeNull();
  });

  it("are coloured once the turn has ended, though it ended before its message finished", () => {
    const code = renderCode({ ...turn, duration: 1_000, endState: "interrupted" }, false);

    expect(code.querySelector("span[style]")).not.toBeNull();
  });
});
