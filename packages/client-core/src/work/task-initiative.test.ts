/** Tests which Initiative the pane names, what a pick in its menu does, and the words of the change. */
import { describe, expect, it } from "vitest";
import type { WorkInitiative } from "./lanes";
import {
  decideInitiativePick,
  describeInitiativeGesture,
  findCardInitiative,
  NEW_INITIATIVE_CHOICE_ID,
  NO_INITIATIVE_CHOICE_ID,
} from "./task-initiative";

const CHECKOUT: WorkInitiative = { id: "i1", name: "Accessible checkout", hue: 245 };
const SEARCH: WorkInitiative = { id: "i2", name: "Faster search on phones", hue: 150 };

describe("task-initiative", () => {
  it("resolves a card's open Initiative and decides menu pick outcomes", () => {
    for (const { name, card, found } of [
      { name: "an open one", card: { initiativeId: "i1" }, found: CHECKOUT },
      { name: "none", card: {}, found: undefined },
      {
        name: "a closed one the list leaves out",
        card: { initiativeId: "gone" },
        found: undefined,
      },
      { name: "no card yet", card: undefined, found: undefined },
    ]) {
      expect(findCardInitiative(card, [CHECKOUT, SEARCH]), name).toBe(found);
    }

    const pickCases = [
      {
        name: "another Initiative",
        choice: "i2",
        card: { initiativeId: "i1" },
        pick: { kind: "set", initiativeId: "i2", canPutBack: true },
      },
      {
        name: "an Initiative for a loose card",
        choice: "i1",
        card: {},
        pick: { kind: "set", initiativeId: "i1", canPutBack: true },
      },
      {
        name: "the Initiative the card is on",
        choice: "i1",
        card: { initiativeId: "i1" },
        pick: { kind: "keep" },
      },
      {
        name: "No initiative on an Initiative",
        choice: NO_INITIATIVE_CHOICE_ID,
        card: { initiativeId: "i1" },
        pick: { kind: "set", initiativeId: null, canPutBack: true },
      },
      {
        name: "No initiative on a closed Initiative",
        choice: NO_INITIATIVE_CHOICE_ID,
        card: { initiativeId: "gone" },
        pick: { kind: "set", initiativeId: null, canPutBack: false },
      },
      {
        name: "an Initiative for a card on a closed Initiative",
        choice: "i2",
        card: { initiativeId: "gone" },
        pick: { kind: "set", initiativeId: "i2", canPutBack: false },
      },
      {
        name: "No initiative on a loose card",
        choice: NO_INITIATIVE_CHOICE_ID,
        card: {},
        pick: { kind: "keep" },
      },
      {
        name: "New initiative",
        choice: NEW_INITIATIVE_CHOICE_ID,
        card: { initiativeId: "i1" },
        pick: { kind: "create" },
      },
    ] as const;
    for (const { name, choice, card, pick } of pickCases) {
      expect(decideInitiativePick(choice, card, [CHECKOUT, SEARCH]), name).toEqual(pick);
    }
  });

  it("formats Initiative change gesture wording for open and closed Initiatives", () => {
    expect(describeInitiativeGesture("Restore a basket", "Accessible checkout", false)).toBe(
      "Put Restore a basket on Accessible checkout",
    );
    expect(describeInitiativeGesture("Restore a basket", null, false)).toBe(
      "Took Restore a basket off its initiative",
    );
    expect(describeInitiativeGesture("Restore a basket", null, true)).toBe(
      "Took Restore a basket off its closed initiative",
    );
  });
});
