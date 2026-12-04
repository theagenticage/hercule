/**
 * Tests `WorkDivider`, the divider of a work stretch, for a stretch of
 * reasoning alone and a mixed one. The rows below a mixed stretch are tested
 * in work-rows.test.tsx.
 */
import { describe, expect, it } from "vitest";
import { useState, type JSX } from "react";
import { render, screen, within } from "@testing-library/react";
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
  it("names a stretch of reasoning alone by how long it thought, and opens it straight to the thinking", async () => {
    render(<DividerWithOpenKeys block={THOUGHT} />);

    const divider = screen.getByRole("button", { name: "Thought for 4s" });
    expect(divider.textContent).toBe("Thought for 4s ›");

    await userEvent.click(divider);
    expect(divider.getAttribute("aria-expanded")).toBe("true");
    // No "Thought" row stands between the divider and the text.
    expect(document.querySelector(".work-rows")).toBeNull();
    const box = document.querySelector<HTMLElement>(".work-thought .work-output-text.is-markdown")!;
    expect(within(box).getByText("Plan").tagName).toBe("STRONG");
    expect(
      within(box)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["run the tests", "fix it"]);
    // Each item is Markdown of its own, so the first one's open fence ends with it.
    expect(within(box).getByText("commit").tagName).toBe("STRONG");

    await userEvent.click(divider);
    expect(document.querySelector(".work-thought")).toBeNull();
  });

  it("opens a mixed stretch to its rows, where the Thought row opens on its own", async () => {
    render(<DividerWithOpenKeys block={MIXED} />);

    await userEvent.click(screen.getByRole("button", { name: "Worked for 12s, ran 1 command" }));
    expect(document.querySelector(".work-thought")).toBeNull();
    expect(document.querySelector(".is-markdown")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Thought" }));
    const box = document.querySelector<HTMLElement>(".work-rows .is-markdown")!;
    expect(within(box).getByText("payment.ts").tagName).toBe("CODE");
  });
});
