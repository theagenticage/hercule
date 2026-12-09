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
  it("names the parent source and toggles brief clamping on click, or omits the button when brief is absent", async () => {
    const { container, rerender } = render(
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
    const text = screen.getByRole("button", { name: "Find the flaky test." });
    expect(text.getAttribute("aria-expanded")).toBe("false");
    await userEvent.click(text);
    expect(text.getAttribute("aria-expanded")).toBe("true");
    await userEvent.click(text);
    expect(text.getAttribute("aria-expanded")).toBe("false");

    // Child subagent names parent without agent type; undefined brief hides toggle button.
    rerender(
      <BriefCard
        subagent={CHILD}
        subagents={[PARENT, CHILD]}
        brief={undefined}
        isJumpTarget={false}
      />,
    );
    expect(container.querySelector(".brief-card-source")?.textContent).toBe(
      "Brief from Map the webhook tests",
    );
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("expands the brief when opened or jumped to as a jump target and stays expanded after jump clears", () => {
    const { rerender } = render(
      <BriefCard subagent={PARENT} subagents={[PARENT]} brief="Found here." isJumpTarget={false} />,
    );
    expect(screen.getByRole("button").getAttribute("aria-expanded")).toBe("false");

    rerender(<BriefCard subagent={PARENT} subagents={[PARENT]} brief="Found here." isJumpTarget />);
    expect(screen.getByRole("button").getAttribute("aria-expanded")).toBe("true");

    rerender(
      <BriefCard subagent={PARENT} subagents={[PARENT]} brief="Found here." isJumpTarget={false} />,
    );
    expect(screen.getByRole("button").getAttribute("aria-expanded")).toBe("true");
  });
});
