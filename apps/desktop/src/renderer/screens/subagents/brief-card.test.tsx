/**
 * Tests `BriefCard`: the top line names the parent and the agent type, and
 * the brief stays cut to three lines until the user clicks it.
 */
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { Subagent } from "@hercule/contract";
import { BriefCard } from "./brief-card";

const PARENT: Subagent = {
  sessionId: "ses_1",
  id: "toolu_a",
  description: "Map the webhook tests",
  agentType: "Explore",
  status: "running",
  startedAt: "2026-10-05T09:00:00.000Z",
  toolCalls: 0,
};

const CHILD: Subagent = {
  sessionId: "ses_1",
  id: "toolu_b",
  description: "Read the retry test",
  parentSubagentId: "toolu_a",
  status: "running",
  startedAt: "2026-10-05T09:01:00.000Z",
  toolCalls: 0,
};

describe("BriefCard", () => {
  it("names the main agent and the agent type of a subagent the thread spawned", () => {
    const { container } = render(
      <BriefCard
        subagent={PARENT}
        subagents={[PARENT]}
        brief="Find the flaky test."
        isJumpTarget={false}
      />,
    );
    expect(container.querySelector(".brief-card-source")?.textContent).toBe(
      "Brief from the main agent · Explore agent",
    );
  });

  it("names the parent subagent, and leaves out the agent type when there is none", () => {
    const { container } = render(
      <BriefCard
        subagent={CHILD}
        subagents={[PARENT, CHILD]}
        brief="Read it."
        isJumpTarget={false}
      />,
    );
    expect(container.querySelector(".brief-card-source")?.textContent).toBe(
      "Brief from Map the webhook tests",
    );
  });

  it("cuts the brief to three lines until it is clicked, and again on the next click", async () => {
    render(
      <BriefCard
        subagent={PARENT}
        subagents={[PARENT]}
        brief="Find the flaky test."
        isJumpTarget={false}
      />,
    );
    const text = screen.getByRole("button", { name: "Find the flaky test." });
    expect(text.getAttribute("aria-expanded")).toBe("false");
    expect(text.classList.contains("is-clamped")).toBe(true);

    await userEvent.click(text);
    expect(text.getAttribute("aria-expanded")).toBe("true");
    expect(text.classList.contains("is-clamped")).toBe(false);

    await userEvent.click(text);
    expect(text.classList.contains("is-clamped")).toBe(true);
  });

  it("shows the brief whole when the page opens at it, also when the card is already drawn", () => {
    const { rerender } = render(
      <BriefCard subagent={PARENT} subagents={[PARENT]} brief="Found here." isJumpTarget />,
    );
    expect(screen.getByRole("button").getAttribute("aria-expanded")).toBe("true");

    rerender(
      <BriefCard subagent={PARENT} subagents={[PARENT]} brief="Found here." isJumpTarget={false} />,
    );
    // The page dropped the request after landing: the card stays whole.
    expect(screen.getByRole("button").getAttribute("aria-expanded")).toBe("true");
  });

  it("shows an already drawn brief whole when a jump to it starts", () => {
    const { rerender } = render(
      <BriefCard subagent={PARENT} subagents={[PARENT]} brief="Found here." isJumpTarget={false} />,
    );
    expect(screen.getByRole("button").getAttribute("aria-expanded")).toBe("false");

    rerender(<BriefCard subagent={PARENT} subagents={[PARENT]} brief="Found here." isJumpTarget />);
    expect(screen.getByRole("button").getAttribute("aria-expanded")).toBe("true");
  });

  it("shows the top line alone while the brief is not known", () => {
    render(
      <BriefCard subagent={PARENT} subagents={[PARENT]} brief={undefined} isJumpTarget={false} />,
    );
    expect(screen.queryByRole("button")).toBeNull();
  });
});
