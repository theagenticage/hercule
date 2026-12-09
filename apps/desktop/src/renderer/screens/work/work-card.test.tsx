/**
 * Tests the card of the Work board where Initiatives and blockers reach it: a
 * card that waits on another Task goes quiet and says so, a failure or a
 * question outranks that, and a card of an Initiative draws its small flag.
 */
import type { JSX } from "react";
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import type { WorkCard } from "@hercule/contract";
import type { WorkInitiative } from "@hercule/client-core/work";
import { buildCard, buildSummary, FAILURE, QUESTION } from "@hercule/client-core/work/testing";
import { WorkCardView } from "./work-card";

const BLOCKER = { id: "blocker-1", title: "Round loyalty points", stage: "building" } as const;

const INITIATIVE: WorkInitiative = {
  id: "initiative-1",
  name: "Accessible checkout",
  hue: 200,
};

const buildBlockedCard = (overrides: Partial<WorkCard> = {}, count = 1): WorkCard =>
  buildCard("blocked-1", {
    title: "Can coupons stack with loyalty points?",
    blockedBy: [BLOCKER],
    blockedByCount: count,
    ...overrides,
  });

function Card({
  card,
  initiative,
}: {
  readonly card: WorkCard;
  readonly initiative?: WorkInitiative;
}): JSX.Element {
  return (
    <WorkCardView
      card={card}
      laneId="lane-1"
      plugins={[]}
      alsoWords={undefined}
      alsoNames={undefined}
      initiative={initiative}
      isTabStop={false}
      isStill
      canWriteSummaries={false}
      isSelected={false}
      isSelecting={false}
      onPress={vi.fn()}
      onFocus={vi.fn()}
    />
  );
}

const findCardElement = (): HTMLElement => screen.getByRole("button");

describe("WorkCardView", () => {
  it("marks blocked state and accessible label, and lets failure or question outrank blocked", () => {
    const { rerender } = render(<Card card={buildBlockedCard({}, 3)} />);
    const element = findCardElement();
    expect(element.dataset["state"]).toBe("blocked");
    expect(element.dataset["blockedBy"]).toBe("blocker-1");
    expect(element.dataset["now"]).toBe("blocked");
    expect(element.getAttribute("aria-label")).toContain("Waits on Round loyalty points");
    expect(element.textContent).toContain("Waits on Round loyalty points and 2 more.");

    rerender(<Card card={buildBlockedCard({ failure: FAILURE })} />);
    expect(element.dataset["state"]).toBeUndefined();
    expect(element.dataset["blockedBy"]).toBeUndefined();
    expect(element.dataset["now"]).toBe("failed");

    rerender(<Card card={buildBlockedCard({ openQuestion: QUESTION })} />);
    expect(element.dataset["state"]).toBeUndefined();
    expect(element.dataset["blockedBy"]).toBeUndefined();
    expect(element.dataset["now"]).toBe("question");

    rerender(<Card card={buildCard("free-1")} />);
    expect(element.dataset["state"]).toBeUndefined();
    expect(element.dataset["blockedBy"]).toBeUndefined();
  });

  it("renders Landed cards with summary and respects blocked and failed states", () => {
    const { rerender } = render(
      <Card
        card={buildCard("landed-1", {
          title: "Gift card balance on the receipt",
          stage: "landed",
          summary: buildSummary("Balance prints under the total."),
        })}
      />,
    );
    const element = findCardElement();
    expect(element.dataset["state"]).toBeUndefined();
    expect(element.textContent).toContain("Balance prints under the total.");

    rerender(<Card card={buildBlockedCard({ stage: "landed" })} />);
    expect(element.dataset["state"]).toBe("blocked");
    expect(element.dataset["blockedBy"]).toBe("blocker-1");

    rerender(<Card card={buildCard("landed-1", { stage: "landed", failure: FAILURE })} />);
    expect(element.dataset["state"]).toBeUndefined();
    expect(element.dataset["now"]).toBe("failed");
  });

  it("wires the Initiative flag title and accessible label only when an Initiative is provided", () => {
    const { rerender } = render(
      <Card card={buildCard("free-1", { initiativeId: "initiative-1" })} initiative={INITIATIVE} />,
    );
    const element = findCardElement();
    expect(screen.getByTitle("Accessible checkout")).toBeTruthy();
    expect(element.getAttribute("aria-label")).toContain("Initiative Accessible checkout.");

    rerender(<Card card={buildCard("free-1", { initiativeId: "initiative-1" })} />);
    expect(screen.queryByTitle("Accessible checkout")).toBeNull();
    expect(element.getAttribute("aria-label")).not.toContain("Initiative");
  });
});
