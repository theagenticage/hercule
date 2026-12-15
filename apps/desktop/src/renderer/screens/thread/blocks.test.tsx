/**
 * Tests `WorkDivider`, the divider of a work stretch, for a stretch of
 * reasoning alone and a mixed one. The rows below a mixed stretch are tested
 * in work-rows.test.tsx.
 */
import { describe, expect, it } from "vitest";
import { useState, type JSX } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { WorkBlock } from "@hercule/client-core";
import { WorkDivider } from "./blocks";

/** Returns a completed item of `kind` that started at 09:04, with `fields` laid over it. */
type WorkItem = WorkBlock["items"][number];

const buildItem = (kind: WorkItem["kind"], fields: Partial<WorkItem>): WorkItem => ({
  itemId: `${kind}-1`,
  kind,
  verb: kind,
  target: "",
  targetIsCode: false,
  result: "completed",
  paths: [],
  startedAt: "2026-10-10T09:04:00.000Z",
  toolName: "",
  isPageFetch: false,
  todoSteps: [],
  fallbackLabel: "",
  resultContent: undefined,
  reasoningText: "",
  ...fields,
});

const THINKING = "**Plan**\n\nRead `payment.ts`, then:\n\n- run the tests\n- fix it";

/** A second thought that a fence left open in the first must not swallow. */
const LATER = "Then **commit**.";

/** A stretch of reasoning alone that took four seconds. */
const THOUGHT: WorkBlock = {
  kind: "work",
  key: "work:r1",
  turnId: "t1",
  items: [
    buildItem("reasoning", { itemId: "r1", reasoningText: `${THINKING}\n\n\`\`\`ts` }),
    buildItem("reasoning", { itemId: "r2", reasoningText: LATER }),
  ],
  reasoningOnly: true,
  startedAt: "2026-10-10T09:04:00.000Z",
  endedAt: "2026-10-10T09:04:04.000Z",
  waits: [],
};

/** A stretch with reasoning and a command, that took twelve seconds. */
const MIXED: WorkBlock = {
  ...THOUGHT,
  items: [
    buildItem("reasoning", { reasoningText: THINKING }),
    buildItem("command_execution", { target: "bun test", targetIsCode: true }),
  ],
  reasoningOnly: false,
  endedAt: "2026-10-10T09:04:12.000Z",
};

/** Renders the divider of `block` with its open keys kept in state, as the transcript keeps them. */
function DividerWithOpenKeys({ block }: { readonly block: WorkBlock }): JSX.Element {
  const [openKeys, setOpenKeys] = useState<ReadonlySet<string>>(() => new Set());
  return (
    <WorkDivider
      block={block}
      onScreen={false}
      openKeys={openKeys}
      onToggle={(key) => {
        setOpenKeys((keys) => {
          const next = new Set(keys);
          if (!next.delete(key)) next.add(key);
          return next;
        });
      }}
      timezone="UTC"
      today={Date.parse("2026-10-10T00:00:00Z")}
    />
  );
}

describe("WorkDivider", () => {
  it("opens reasoning-only stretches directly to isolated Markdown items, and mixed stretches to rows", async () => {
    const { rerender } = render(<DividerWithOpenKeys block={THOUGHT} />);

    const thoughtDivider = screen.getByRole("button", { name: "Thought for 4s" });
    await userEvent.click(thoughtDivider);
    expect(thoughtDivider.getAttribute("aria-expanded")).toBe("true");
    // No intermediate Thought row between divider and markdown.
    expect(screen.queryByRole("button", { name: "Thought" })).toBeNull();
    expect(screen.getByText("Plan").tagName).toBe("STRONG");
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "run the tests",
      "fix it",
    ]);
    // Each item is rendered as independent Markdown so an unclosed fence does not swallow the next.
    expect(screen.getByText("commit").tagName).toBe("STRONG");

    await userEvent.click(thoughtDivider);
    expect(screen.queryByText("Plan")).toBeNull();

    // Mixed stretch opens to rows first, where Thought opens on its own.
    rerender(<DividerWithOpenKeys block={MIXED} />);
    await userEvent.click(screen.getByRole("button", { name: "Worked for 12s, ran 1 command" }));
    expect(screen.queryByText("payment.ts")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Thought" }));
    expect(screen.getByText("payment.ts").tagName).toBe("CODE");
  });
});
