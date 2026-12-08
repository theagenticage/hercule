/** Tests what a cell shows: the row limit, loud cards, failures leading, filters, stacks. */
import { describe, expect, it } from "vitest";
import type { WorkCard, WorkStackCandidate } from "@hercule/contract";
import { arrangeCell, type CellView } from "./arrange-cell";
import { buildCard, FAILURE, listIds, QUESTION } from "./cards.testing";

/** Returns `count` plain cards named c1, c2, ... */
const buildPlain = (count: number): readonly WorkCard[] =>
  Array.from({ length: count }, (_, index) => buildCard(`c${String(index + 1)}`));

const CLOSED: CellView = { opened: false, filtered: false };

describe("arrangeCell", () => {
  it("applies the 4-row cap, opened/filtered overrides, and footer modes", () => {
    for (const count of [0, 3, 4, 5]) {
      const arranged = arrangeCell(buildPlain(count), CLOSED, []);
      expect(arranged.cards, `count=${String(count)}`).toHaveLength(count);
      expect(arranged.foot, `count=${String(count)}`).toBe("none");
      expect(arranged.hiddenCards, `count=${String(count)}`).toEqual([]);
    }

    const six = arrangeCell(buildPlain(6), CLOSED, []);
    expect(listIds(six.cards)).toEqual(["c1", "c2", "c3", "c4"]);
    expect(listIds(six.hiddenCards)).toEqual(["c5", "c6"]);
    expect(six.foot).toBe("more");

    const seventeen = arrangeCell(buildPlain(17), CLOSED, []);
    expect(seventeen.cards).toHaveLength(4);
    expect(seventeen.hiddenCards).toHaveLength(13);
    expect(seventeen.foot).toBe("more");

    const opened = arrangeCell(buildPlain(17), { ...CLOSED, opened: true }, []);
    expect(opened.cards).toHaveLength(17);
    expect(opened.hiddenCards).toEqual([]);
    expect(opened.foot).toBe("fewer");

    expect(arrangeCell(buildPlain(5), { ...CLOSED, opened: true }, []).foot).toBe("none");

    const filtered = arrangeCell(buildPlain(17), { ...CLOSED, filtered: true }, []);
    expect(filtered.cards).toHaveLength(17);
    expect(filtered.foot).toBe("none");
  });

  it("floats failed cards to the top, surfaces loud questions past row 4, and leaves input untouched", () => {
    const withQuestion = [...buildPlain(8)];
    withQuestion[6] = buildCard("asks", { openQuestion: QUESTION });
    const arrangedQ = arrangeCell(withQuestion, CLOSED, []);
    expect(listIds(arrangedQ.cards)).toEqual(["c1", "c2", "c3", "c4", "asks"]);
    expect(arrangedQ.hiddenCards).toHaveLength(3);
    expect(arrangedQ.foot).toBe("more");

    const allLoudTail = arrangeCell(
      [
        ...buildPlain(3),
        buildCard("asks-1", { openQuestion: QUESTION }),
        buildCard("broke", { failure: FAILURE }),
        buildCard("asks-2", { openQuestion: QUESTION }),
      ],
      CLOSED,
      [],
    );
    expect(listIds(allLoudTail.cards)).toEqual(["broke", "c1", "c2", "c3", "asks-1", "asks-2"]);
    expect(allLoudTail.foot).toBe("none");

    expect(
      listIds(
        arrangeCell(
          [
            buildCard("a"),
            buildCard("fail-2", { failure: FAILURE }),
            buildCard("b"),
            buildCard("fail-1", { failure: FAILURE }),
          ],
          CLOSED,
          [],
        ).cards,
      ),
    ).toEqual(["fail-2", "fail-1", "a", "b"]);

    const sixFailed = Array.from({ length: 6 }, (_, index) =>
      buildCard(`f${String(index)}`, { failure: FAILURE }),
    );
    const arrangedFailed = arrangeCell([...sixFailed, ...buildPlain(3)], CLOSED, []);
    expect(arrangedFailed.cards).toHaveLength(6);
    expect(arrangedFailed.hiddenCards).toHaveLength(3);

    const input = [buildCard("a"), buildCard("f", { failure: FAILURE })];
    arrangeCell(input, CLOSED, []);
    expect(listIds(input)).toEqual(["a", "f"]);
  });

  describe("stacks", () => {
    const pair = (lead: string, member: string, noun = "pull request"): WorkStackCandidate => ({
      leadTaskId: lead,
      memberTaskId: member,
      noun,
    });
    const ids = (cards: readonly WorkCard[]) => listIds(cards);

    it("forms stacks from same-cell candidates, counts nouns, and ignores missing or self links", () => {
      const none = arrangeCell(buildPlain(3), CLOSED, []);
      expect(none.stacks.size).toBe(0);
      expect(ids(none.cards)).toEqual(["c1", "c2", "c3"]);

      const grouped = arrangeCell(
        [buildCard("pr-1"), buildCard("ticket"), buildCard("pr-2"), buildCard("other")],
        CLOSED,
        [pair("ticket", "pr-1"), pair("ticket", "pr-2")],
      );
      expect(ids(grouped.cards)).toEqual(["ticket", "other"]);
      expect(ids(grouped.stacks.get("ticket")!.members)).toEqual(["pr-1", "pr-2"]);

      const storedOrder = arrangeCell(
        [buildCard("ticket"), buildCard("pr-2"), buildCard("pr-1")],
        CLOSED,
        [pair("ticket", "pr-1"), pair("ticket", "pr-2")],
      );
      expect(ids(storedOrder.cards)).toEqual(["ticket"]);
      expect(ids(storedOrder.stacks.get("ticket")!.members)).toEqual(["pr-2", "pr-1"]);
      expect(storedOrder.stacks.get("ticket")!.reason).toBe("2 pull requests");

      expect(
        arrangeCell([buildCard("ticket")], CLOSED, [pair("ticket", "pr-elsewhere")]).stacks.size,
      ).toBe(0);
      expect(
        arrangeCell([buildCard("pr-1")], CLOSED, [pair("ticket-elsewhere", "pr-1")]).stacks.size,
      ).toBe(0);
      expect(arrangeCell([buildCard("t")], CLOSED, [pair("t", "t")]).stacks.size).toBe(0);

      const one = arrangeCell([buildCard("t"), buildCard("a")], CLOSED, [
        pair("t", "a", "Pull request"),
      ]);
      expect(one.stacks.get("t")!.reason).toBe("1 pull request");
      const mixed = arrangeCell(
        [buildCard("t"), buildCard("a"), buildCard("b"), buildCard("c")],
        CLOSED,
        [pair("t", "a"), pair("t", "b", "issue"), pair("t", "c")],
      );
      expect(mixed.stacks.get("t")!.reason).toBe("2 pull requests, 1 issue");
    });

    it("resolves competing leads, mutual links, and chains without nesting or duplicating cards", () => {
      const contested = arrangeCell(
        [buildCard("rich-1"), buildCard("rich-2"), buildCard("compact")],
        CLOSED,
        [pair("rich-2", "compact"), pair("rich-1", "compact")],
      );
      expect(ids(contested.cards)).toEqual(["rich-1", "rich-2"]);
      expect(ids(contested.stacks.get("rich-1")!.members)).toEqual(["compact"]);
      expect(contested.stacks.has("rich-2")).toBe(false);

      const mutual = arrangeCell([buildCard("t1"), buildCard("t2")], CLOSED, [
        pair("t2", "t1"),
        pair("t1", "t2"),
      ]);
      expect(ids(mutual.cards)).toEqual(["t1"]);
      expect(ids(mutual.stacks.get("t1")!.members)).toEqual(["t2"]);

      const leadProtected = arrangeCell([buildCard("c"), buildCard("b"), buildCard("a")], CLOSED, [
        pair("a", "b"),
        pair("b", "c"),
      ]);
      expect(ids(leadProtected.cards)).toEqual(["b", "a"]);
      expect(ids(leadProtected.stacks.get("b")!.members)).toEqual(["c"]);

      const noNesting = arrangeCell([buildCard("a"), buildCard("b"), buildCard("c")], CLOSED, [
        pair("a", "b"),
        pair("b", "c"),
      ]);
      expect(ids(noNesting.cards)).toEqual(["a", "c"]);
      expect(ids(noNesting.stacks.get("a")!.members)).toEqual(["b"]);

      const seven = buildPlain(7);
      const everyPair = seven.flatMap((lead) => seven.map((member) => pair(lead.id, member.id)));
      const all = arrangeCell(seven, { ...CLOSED, filtered: true }, everyPair);
      const shown = [...all.cards, ...[...all.stacks.values()].flatMap((s) => s.members)];
      expect(ids(shown).toSorted()).toEqual(ids(seven).toSorted());
    });

    it("handles stack auto-open, failed promotion, row cap counting, and hidden member accounting", () => {
      expect(
        arrangeCell([buildCard("t"), buildCard("a")], CLOSED, [pair("t", "a")]).stacks.get("t")!
          .opensItself,
      ).toBe(false);
      expect(
        arrangeCell([buildCard("t"), buildCard("a", { openQuestion: QUESTION })], CLOSED, [
          pair("t", "a"),
        ]).stacks.get("t")!.opensItself,
      ).toBe(true);
      expect(
        arrangeCell([buildCard("t"), buildCard("a", { failure: FAILURE })], CLOSED, [
          pair("t", "a"),
        ]).stacks.get("t")!.opensItself,
      ).toBe(true);

      const failedStack = arrangeCell(
        [buildCard("calm"), buildCard("t"), buildCard("broke", { failure: FAILURE })],
        CLOSED,
        [pair("t", "broke")],
      );
      expect(ids(failedStack.cards)).toEqual(["t", "calm"]);
      expect(ids(failedStack.stacks.get("t")!.members)).toEqual(["broke"]);

      const fiveRows = arrangeCell(
        [...buildPlain(4), buildCard("t"), buildCard("m1"), buildCard("m2")],
        CLOSED,
        [pair("t", "m1"), pair("t", "m2")],
      );
      expect(ids(fiveRows.cards)).toEqual(["c1", "c2", "c3", "c4", "t"]);
      expect(fiveRows.foot).toBe("none");

      const loudStack = arrangeCell(
        [...buildPlain(5), buildCard("t"), buildCard("asks", { openQuestion: QUESTION })],
        CLOSED,
        [pair("t", "asks")],
      );
      expect(ids(loudStack.cards)).toEqual(["c1", "c2", "c3", "c4", "t"]);
      expect(ids(loudStack.hiddenCards)).toEqual(["c5"]);

      const hiddenStack = arrangeCell(
        [...buildPlain(5), buildCard("t"), buildCard("m1"), buildCard("m2")],
        CLOSED,
        [pair("t", "m1"), pair("t", "m2")],
      );
      expect(ids(hiddenStack.cards)).toEqual(["c1", "c2", "c3", "c4"]);
      expect(ids(hiddenStack.hiddenCards)).toEqual(["c5", "t", "m1", "m2"]);
      expect(hiddenStack.foot).toBe("more");
    });
  });
});
