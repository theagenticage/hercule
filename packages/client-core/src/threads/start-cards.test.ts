/**
 * Tests the start cards: what each card says about its task, and what a click
 * adds to the Message Draft.
 */
import { describe, expect, it } from "vitest";
import type { Task } from "@hercule/contract";
import { appendToMessage, buildStartCards } from "./start-cards";

const AT = "2026-09-30T10:00:00.000Z";

const buildTask = (overrides: Partial<Task>): Task => ({
  id: "task-1",
  title: "Cart total rounding on discounts",
  description: "",
  status: "open",
  stage: "planned",
  priority: "normal",
  labels: [],
  leadSessionId: null,
  provenance: [],
  createdAt: AT,
  updatedAt: AT,
  statusChangedAt: AT,
  stageChangedAt: AT,
  ...overrides,
});

describe("start-cards", () => {
  it("builds start cards with priority wording, GitHub source detection, and task/GitHub messages", () => {
    const priorities = [
      ["urgent", "Urgent"],
      ["high", "High"],
      ["normal", "Normal"],
      ["low", "Low"],
    ] as const;
    for (const [priority, word] of priorities) {
      const [card] = buildStartCards([buildTask({ priority })]);
      expect(card?.priorityText, priority).toBe(word);
    }

    const entry = { at: AT, actor: "user" } as const;
    const [github, sentry, bare] = buildStartCards([
      buildTask({
        id: "a",
        provenance: [
          { ...entry, eventId: 7 },
          { ...entry, ref: "github:issue:acme/webshop#12" },
        ],
      }),
      buildTask({ id: "b", provenance: [{ ...entry, ref: "sentry:issue:4411" }] }),
      buildTask({ id: "c", provenance: [{ ...entry, eventId: 8 }] }),
    ]);
    expect(github?.source).toBe("github");
    expect(sentry?.source).toBeNull();
    expect(bare?.source).toBeNull();

    const [issue, pull] = buildStartCards([
      buildTask({ id: "a", provenance: [{ ...entry, ref: "github:issue:acme/webshop#12" }] }),
      buildTask({ id: "b", provenance: [{ ...entry, ref: "github:pr:acme/webshop#87" }] }),
    ]);
    expect(issue?.message).toBe("Pick up ticket https://github.com/acme/webshop/issues/12");
    expect(pull?.message).toBe("Pick up pull request https://github.com/acme/webshop/pull/87");

    const fallback = buildStartCards([
      buildTask({ id: "a", description: "EU cards fail." }),
      buildTask({ id: "b", provenance: [{ ...entry, ref: "github:repo:acme/webshop" }] }),
      buildTask({ id: "c", provenance: [{ ...entry, ref: "sentry:issue:4411" }] }),
    ]);
    expect(fallback.map((card) => card.message)).toEqual([
      "Start working on task a: Cart total rounding on discounts",
      "Start working on task b: Cart total rounding on discounts",
      "Start working on task c: Cart total rounding on discounts",
    ]);
  });

  it("appends start card text to empty, blank, or non-empty message drafts", () => {
    expect(appendToMessage("", "Fix checkout")).toBe("Fix checkout");
    expect(appendToMessage(" \n", "Fix checkout")).toBe("Fix checkout");
    expect(appendToMessage("Look at this first.\n", "Fix checkout")).toBe(
      "Look at this first.\n\nFix checkout",
    );
  });
});
