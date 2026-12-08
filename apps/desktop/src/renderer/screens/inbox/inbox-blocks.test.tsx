import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { Block } from "@hercule/contract";
import { InboxBlocks } from "./inbox-blocks";

const NOW = new Date("2026-11-12T12:00:00.000Z");

const draw = (blocks: ReadonlyArray<Block>) =>
  render(<InboxBlocks blocks={blocks} timezone="UTC" now={NOW} />);

describe("InboxBlocks", () => {
  it("renders known block types (fields, trend, code, change, checks) and fallback for unknown types", () => {
    const empty = draw([]);
    expect(empty.container.textContent).toBe("");
    empty.unmount();

    const { container } = draw([
      { type: "gauge" },
      {
        type: "fields",
        title: "Details",
        rows: [{ label: "Author", value: "Mei" }],
      },
      {
        type: "trend",
        caption: "Errors a day",
        points: [
          { at: "2026-10-29T10:00:00.000Z", value: 100 },
          { at: "2026-11-12T10:00:00.000Z", value: 1284 },
        ],
      },
      { type: "code", title: "Log", text: "line one\n  line two", truncated: true },
      { type: "change", from: "fix/retry", to: "main", files: 3, additions: 40, deletions: 2 },
      {
        type: "checks",
        passed: 11,
        omitted: 0,
        rows: [{ name: "build", state: "failed", log: "error: x" }],
      },
    ]);

    expect(screen.getByText("This part can't be shown here.")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Details" })).toBeTruthy();
    expect(screen.getByRole("img", { name: "Errors a day, 1,284 today" })).toBeTruthy();
    expect(screen.getByText("Cut short.")).toBeTruthy();
    expect(screen.getByText("11 passed")).toBeTruthy();
    expect(container.querySelector(".bk-check pre")?.textContent).toBe("error: x");
  });

  it("renders omitted messages marker and keeps markdown lists nested inside the message body", () => {
    const { container } = draw([
      {
        type: "messages",
        omitted: 2,
        messages: [
          {
            author: { name: "Mei" },
            at: "2026-11-12T08:00:00.000Z",
            text: "- `a` one\n- two",
            mentionsYou: true,
          },
          { author: { name: "Tom" }, at: "2026-11-12T09:00:00.000Z", text: "Done." },
        ],
      },
    ]);

    expect(screen.getByText("and 2 more")).toBeTruthy();
    expect(container.querySelectorAll(".bk-msgs > li")).toHaveLength(3);
    expect(container.querySelectorAll(".bk-msg-text li")).toHaveLength(2);
  });
});
