import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { InboxAskSection, InboxMoreAsks, type AskSectionBody } from "./inbox-ask-section";

const READY: AskSectionBody = {
  state: "ready",
  timezone: "UTC",
  now: new Date("2026-11-12T12:00:00.000Z"),
  blocks: [{ type: "text", markdown: "Please look at the retry loop." }],
  answers: {
    answers: [
      {
        action: { id: "approve", label: "Approve", operation: null, primary: true },
        style: "plain",
        suggested: true,
        workflowId: null,
      },
    ],
    sourceName: "GitHub",
    chosen: undefined,
    reply: null,
    platform: "mac",
    onAnswer: vi.fn(),
    onDone: vi.fn(),
    onOpenReply: vi.fn(),
    onCloseReply: vi.fn(),
    onDraftChange: vi.fn(),
  },
};

describe("InboxAskSection", () => {
  it("toggles aria-expanded and inert, wires onToggle, marks aria-current, and renders body states", async () => {
    const onToggle = vi.fn();
    const { container, rerender } = render(
      <InboxAskSection
        say="Mei asked for your review"
        asker="Mei"
        time="2h"
        isOpen={false}
        isCurrent={false}
        body={READY}
        onToggle={onToggle}
      />,
    );

    const head = screen.getByRole("button", { name: /Mei asked/, expanded: false });
    expect(container.querySelector(".sig-body")?.hasAttribute("inert")).toBe(true);
    await userEvent.click(head);
    expect(onToggle).toHaveBeenCalledOnce();

    rerender(
      <InboxAskSection
        say="Mei asked for your review"
        asker="Mei"
        time="2h"
        isOpen
        isCurrent
        body={READY}
        onToggle={onToggle}
      />,
    );
    expect(head.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector(".sig-body")?.hasAttribute("inert")).toBe(false);
    expect(container.querySelector("section")?.getAttribute("aria-current")).toBe("true");
    expect(screen.getByText("Please look at the retry loop.")).toBeTruthy();

    rerender(
      <InboxAskSection
        say="Mei asked for your review"
        asker="Mei"
        time="2h"
        isOpen
        isCurrent
        body={{ state: "failed", message: "Could not read this ask." }}
        onToggle={onToggle}
      />,
    );
    expect(screen.getByText("Could not read this ask.")).toBeTruthy();
  });

  it("renders InboxMoreAsks count or nothing for zero", () => {
    const { container, rerender } = render(<InboxMoreAsks count={3} />);
    expect(container.textContent).toBe("3 more");
    rerender(<InboxMoreAsks count={0} />);
    expect(container.textContent).toBe("");
  });
});
