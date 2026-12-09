/** Tests which moves of the Inbox are refused, what the rest send, and what the undo line says about them. */
import {
  EntityTakeOnTogetherInput,
  InboxMove,
  MAX_INBOX_MOVED_THINGS,
  MAX_TASK_TITLE_LENGTH,
  type InboxGroupMember,
  type InboxThing,
} from "@hercule/contract";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { NO_OFFERS, type CardOffers } from "./card-hand-off";
import {
  buildActiveTask,
  buildInboxAsk,
  buildInboxThing,
  buildWorkflowOffer,
} from "./cards.testing";
import { buildEntries, type InboxGroupView } from "./inbox-groups";
import {
  buildHandedThing,
  describeInboxLinkFailure,
  describeInboxUnlinkFailure,
  didTakeOnTogetherChange,
  describeInboxLink,
  describeInboxTakeOnTogether,
  describeInboxTakeOnTogetherUndone,
  TAKE_ON_UNDONE,
  describeInboxUnlink,
  type InboxMoveTarget,
  describeInboxDismissalFailure,
  describeInboxHandOff,
  describeInboxTakeOn,
  describeInboxThreadStart,
  describeInboxThreadStartFailure,
  planInboxDrop,
  planInboxMove,
} from "./inbox-moves";

type Row = InboxThing & { readonly offers: CardOffers };

const offered = (thing: InboxThing, offers: CardOffers = NO_OFFERS): Row => ({ ...thing, offers });
const oneOffer = { available: [buildWorkflowOffer("Review PR", [])], unavailable: [] };
const thing = offered(buildInboxThing("1", { title: "Cache delivery slot lookups" }));
const onTaskThing = offered(buildInboxThing("2", { task: buildActiveTask("t-1") }));
const online = { isOffline: false } as const;

const reasonOf = (plan: { readonly kind: string; readonly reason?: string }): string =>
  plan.kind === "refuse" ? (plan.reason ?? "") : "";

const one = (row: Row, groupMemberRefs: string[] = []): InboxMoveTarget<Row> => ({
  kind: "thing",
  row,
  groupMemberRefs,
});
const selection = (...rows: Row[]): InboxMoveTarget<Row> => ({
  kind: "selection",
  rows,
  lineKey: rows.length === 1 ? rows[0]!.ref : null,
});
const memberOf = (n: number, matches = true): InboxGroupMember => ({
  id: `id-${n}`,
  ref: `acme:ticket:${n}`,
  matches,
});
/** An id the contract accepts (a UUIDv7), for the tests that validate a plan against its schema. */
const uuidOf = (n: number): string => `01900000-0000-7000-8000-${String(n).padStart(12, "0")}`;
/** A group of `count` members that all answer the query, the first of which the visit holds. */
const groupOf = (
  count: number,
  overrides: Partial<InboxGroupView<Row>> = {},
  isFresh = false,
): InboxMoveTarget<Row> => {
  const members = Array.from({ length: count }, (_, n) => memberOf(n));
  return {
    kind: "group",
    group: {
      key: "group:1",
      labelRef: "acme:ticket:1",
      label: "Checkout is slow",
      members,
      size: count,
      rows: [thing],
      unloadedCount: count - 1,
      isOpen: false,
      placedBy: thing,
      matchRefs: [thing.ref],
      tick: "none",
      ...overrides,
    },
    isFresh,
  };
};

describe("planInboxMove", () => {
  it("plans startThread for single items, selections, and groups, and refuses unread, offline, on-task, or oversized targets", () => {
    const start = (target: InboxMoveTarget<Row>, isOffline = false) =>
      planInboxMove({ move: "startThread", target, ...online, isOffline });
    const other = offered(buildInboxThing("3", { title: "Slow page" }));
    const heldGroup = (rows: Row[]): InboxMoveTarget<Row> => {
      const target = groupOf(rows.length);
      if (target.kind !== "group") throw new Error("not a group");
      const members = rows.map(({ id, ref }) => ({ id, ref, matches: true }));
      return {
        ...target,
        group: { ...target.group, members, rows, unloadedCount: 0, placedBy: rows[0]! },
      };
    };

    expect(start(one(thing))).toEqual({
      kind: "startThread",
      things: [thing],
      title: "Cache delivery slot lookups",
    });
    expect(start(selection(thing, other))).toEqual({
      kind: "startThread",
      things: [thing, other],
      title: "Cache delivery slot lookups",
    });
    expect(start(heldGroup([thing, other]))).toEqual({
      kind: "startThread",
      things: [thing, other],
      title: "Checkout is slow",
    });

    const long = offered(buildInboxThing("6", { title: "x".repeat(MAX_TASK_TITLE_LENGTH + 20) }));
    expect(start(one(long))).toMatchObject({ title: "x".repeat(MAX_TASK_TITLE_LENGTH) });
    expect(start(heldGroup([thing]))).toMatchObject({
      things: [thing],
      title: "Cache delivery slot lookups",
    });

    expect(reasonOf(start(groupOf(3)))).toBe(
      "This group has things the list has not read yet. Open the group, then press N.",
    );
    expect(reasonOf(start(one(thing), true))).toContain("You are offline");

    const onTask = offered(
      buildInboxThing("5", { title: "Slow page", task: buildActiveTask("t-9") }),
    );
    const reviewed = offered(
      buildInboxThing("6", {
        title: "Slow page",
        task: buildActiveTask("t-6"),
        liveWorkflows: [{ workflowId: "w", name: "Review PR" }],
      }),
    );
    for (const target of [onTask, reviewed, onTaskThing]) {
      expect(reasonOf(start(one(target)))).toBe(
        "This is on a Task already. G views it, and you can start a thread there.",
      );
    }
    expect(reasonOf(start(selection(thing, onTask)))).toBe(
      "“Slow page” is in the selection, and it is on a Task already. Take it out of the selection, then press N again.",
    );
    expect(reasonOf(start(heldGroup([thing, onTask])))).toBe(
      "“Slow page” is in this group, and it is on a Task already. Open the group, select the others, then press N.",
    );
    expect(reasonOf(start(selection(thing, reviewed, onTaskThing)))).toBe(
      "“Slow page” is in the selection, and it is on a Task already. Take it out of the selection, then press N again.",
    );

    const many = Array.from({ length: 51 }, (_, n) => offered(buildInboxThing(String(n + 10))));
    expect(reasonOf(start(selection(...many)))).toBe(
      "A thread starts from up to 50 things, and 51 are selected. Select fewer, then press N again.",
    );
    expect(reasonOf(start(groupOf(51)))).toBe(
      "This group has 51 things, and a thread starts from up to 50. Open the group, select some of its things, then press N.",
    );
  });

  it("plans dismiss for single items, selections, and groups, enforcing fresh-focus and max-batch guards", () => {
    expect(planInboxMove({ move: "dismiss", target: one(thing), ...online })).toEqual({
      kind: "dismiss",
      ids: [thing.id],
      refs: [thing.ref],
      words: { text: "Dismissed", title: "Cache delivery slot lookups" },
      named: [thing],
    });
    expect(
      planInboxMove({ move: "dismiss", target: selection(thing, onTaskThing), ...online }),
    ).toMatchObject({
      kind: "dismiss",
      ids: [thing.id, onTaskThing.id],
      words: { text: "Dismissed 2 things", title: null },
    });

    const many = Array.from({ length: MAX_INBOX_MOVED_THINGS + 1 }, (_, n) =>
      offered(buildInboxThing(String(n))),
    );
    expect(
      reasonOf(planInboxMove({ move: "dismiss", target: selection(...many), ...online })),
    ).toBe(
      "Dismiss takes up to 1,000 things at once, and 1,001 are selected. Select fewer, then press E again.",
    );

    expect(planInboxMove({ move: "dismiss", target: groupOf(3), ...online })).toEqual({
      kind: "dismiss",
      ids: ["id-0", "id-1", "id-2"],
      refs: ["acme:ticket:0", "acme:ticket:1", "acme:ticket:2"],
      words: { text: "Dismissed the group “Checkout is slow”: 3 things", title: null },
      named: [{ title: "Checkout is slow" }],
    });

    const mixedMembers = [
      memberOf(0),
      memberOf(1),
      memberOf(2),
      memberOf(3, false),
      memberOf(4, false),
    ];
    const mixedPlan = planInboxMove({
      move: "dismiss",
      target: groupOf(5, { members: mixedMembers }),
      ...online,
    });
    expect(mixedPlan.kind === "dismiss" && mixedPlan.words.text).toBe(
      "Dismissed the group “Checkout is slow”: 5 things, 2 of them not in this list",
    );

    expect(
      reasonOf(
        planInboxMove({
          move: "dismiss",
          target: groupOf(MAX_INBOX_MOVED_THINGS, { size: 1_400 }),
          ...online,
        }),
      ),
    ).toBe(
      "This group has 1,400 things, and Dismiss takes up to 1,000 at once. Open the group, select some of its things, then press E.",
    );
    expect(
      reasonOf(planInboxMove({ move: "dismiss", target: groupOf(3, {}, true), ...online })),
    ).toBe("The group “Checkout is slow” is under the keys now. E again dismisses all 3.");

    const singleGroup = planInboxMove({
      move: "dismiss",
      target: groupOf(1, { members: [{ ...memberOf(1), id: uuidOf(1) }], size: 1 }),
      ...online,
    });
    if (singleGroup.kind !== "dismiss") throw new Error(singleGroup.kind);
    expect(singleGroup.ids).toEqual([uuidOf(1)]);
    Schema.decodeUnknownSync(InboxMove)({ ids: singleGroup.ids });

    for (const [move, verb] of [
      ["dismiss", "Dismiss"],
      ["takeOn", "Take on"],
    ] as const) {
      expect(
        reasonOf(planInboxMove({ move, target: groupOf(MAX_INBOX_MOVED_THINGS + 1), ...online })),
        move,
      ).toBe(
        `This group has 1,001 things to move, and ${verb} takes up to 1,000 at once. Open the group, select some of its things, then press ${move === "dismiss" ? "E" : "T"}.`,
      );
    }
  });

  it("plans takeOn for single items, selections, and groups, validating schema bounds and on-task refusals", () => {
    expect(planInboxMove({ move: "takeOn", target: groupOf(3), ...online })).toEqual({
      kind: "takeOnTogether",
      ids: ["id-1", "id-0", "id-2"],
      refs: ["acme:ticket:1", "acme:ticket:0", "acme:ticket:2"],
      title: "Checkout is slow",
    });

    const longGroup = planInboxMove({
      move: "takeOn",
      target: groupOf(2, { label: "x".repeat(600) }),
      ...online,
    });
    expect(longGroup.kind === "takeOnTogether" && longGroup.title).toHaveLength(
      MAX_TASK_TITLE_LENGTH,
    );
    expect(
      reasonOf(
        planInboxMove({
          move: "takeOn",
          target: groupOf(MAX_INBOX_MOVED_THINGS, { size: 1_001 }),
          ...online,
        }),
      ),
    ).toContain("Take on takes up to 1,000 at once");

    expect(
      planInboxMove({
        move: "takeOn",
        target: groupOf(1, { members: [memberOf(1)], size: 1, unloadedCount: 0 }),
        ...online,
      }),
    ).toEqual({ kind: "takeOn", thing });
    expect(
      reasonOf(
        planInboxMove({
          move: "takeOn",
          target: groupOf(1, { members: [memberOf(7)], size: 1, unloadedCount: 1 }),
          ...online,
        }),
      ),
    ).toContain("nothing on the list to take on");

    const maxMembers = Array.from({ length: MAX_INBOX_MOVED_THINGS }, (_, n) => ({
      ...memberOf(n),
      id: uuidOf(n),
    }));
    const maxPlan = planInboxMove({
      move: "takeOn",
      target: groupOf(MAX_INBOX_MOVED_THINGS, { members: maxMembers }),
      ...online,
    });
    if (maxPlan.kind !== "takeOnTogether") throw new Error(maxPlan.kind);
    Schema.decodeUnknownSync(EntityTakeOnTogetherInput)({
      ids: maxPlan.ids,
      title: maxPlan.title,
    });

    expect(
      planInboxMove({ move: "takeOn", target: selection(thing, onTaskThing), ...online }),
    ).toEqual({
      kind: "takeOnTogether",
      ids: [thing.id, onTaskThing.id],
      refs: [thing.ref, onTaskThing.ref],
      title: "Cache delivery slot lookups",
    });
    expect(planInboxMove({ move: "takeOn", target: one(thing), ...online })).toEqual({
      kind: "takeOn",
      thing,
    });
    expect(planInboxMove({ move: "takeOn", target: selection(thing), ...online })).toEqual({
      kind: "takeOn",
      thing,
    });

    const handed = offered(
      buildInboxThing("3", {
        task: buildActiveTask("t-2"),
        liveWorkflows: [{ workflowId: "w", name: "Review PR" }],
      }),
    );
    for (const target of [one(onTaskThing), selection(onTaskThing), one(handed)]) {
      expect(reasonOf(planInboxMove({ move: "takeOn", target, ...online }))).toBe(
        "This is on a Task already. G views it.",
      );
    }
  });

  it("plans handOff, viewTask, link, and offline guards", () => {
    expect(
      reasonOf(
        planInboxMove({
          move: "handOff",
          target: selection(offered(thing, oneOffer), offered(onTaskThing, oneOffer)),
          ...online,
        }),
      ),
    ).toBe(
      "Hand-off takes one thing at a time. Press Esc to clear the selection, then H on the thing you want.",
    );
    expect(reasonOf(planInboxMove({ move: "handOff", target: groupOf(3), ...online }))).toBe(
      "Hand-off takes one thing at a time. Open the group and pick one.",
    );

    const handable = offered(onTaskThing, oneOffer);
    expect(planInboxMove({ move: "handOff", target: one(handable), ...online })).toEqual({
      kind: "handOff",
      thing: handable,
    });
    expect(reasonOf(planInboxMove({ move: "handOff", target: one(thing), ...online }))).toBe(
      "No workflow can take this ticket yet.",
    );

    expect(reasonOf(planInboxMove({ move: "viewTask", target: one(thing), ...online }))).toBe(
      "This is on no Task yet. T takes it on.",
    );
    expect(planInboxMove({ move: "viewTask", target: one(onTaskThing), ...online })).toEqual({
      kind: "viewTask",
      taskId: "t-1",
    });
    expect(reasonOf(planInboxMove({ move: "viewTask", target: groupOf(3), ...online }))).toBe(
      "View task takes one thing at a time.",
    );

    const third = offered(buildInboxThing("3"));
    expect(
      planInboxMove({ move: "link", target: selection(thing, onTaskThing, third), ...online }),
    ).toEqual({
      kind: "link",
      fromRef: thing.ref,
      toRefs: [onTaskThing.ref, third.ref],
      named: [thing, onTaskThing, third],
    });
    expect(
      planInboxMove({ move: "link", target: one(thing, [thing.ref, onTaskThing.ref]), ...online }),
    ).toEqual({
      kind: "pickLink",
      from: { ref: thing.ref, identifier: thing.identifier, title: thing.title },
      fromLabel: thing.identifier,
      excludedRefs: [thing.ref, onTaskThing.ref],
      anchorKey: thing.ref,
    });
    const bare = offered(buildInboxThing("5", { identifier: "", title: "No identifier here" }));
    expect(planInboxMove({ move: "link", target: one(bare), ...online })).toMatchObject({
      fromLabel: "No identifier here",
    });
    expect(
      planInboxMove({
        move: "link",
        target: { kind: "selection", rows: [thing], lineKey: "group:4" },
        ...online,
      }),
    ).toMatchObject({ kind: "pickLink", anchorKey: "group:4", excludedRefs: [] });
    expect(
      reasonOf(
        planInboxMove({
          move: "link",
          target: { kind: "selection", rows: [thing], lineKey: null },
          ...online,
        }),
      ),
    ).toBe("Can't open Link to... here: that thing's line is not on the list.");
    expect(planInboxMove({ move: "link", target: groupOf(2), ...online })).toEqual({
      kind: "pickLink",
      from: { ref: "acme:ticket:1", identifier: "", title: "Checkout is slow" },
      fromLabel: "Checkout is slow",
      excludedRefs: ["acme:ticket:0", "acme:ticket:1"],
      anchorKey: "group:1",
    });
    expect(reasonOf(planInboxMove({ move: "link", target: selection(), ...online }))).toBe(
      "There is nothing selected to link. Select two or more with X, then press L.",
    );

    const offlineHandable = offered(thing, oneOffer);
    for (const move of ["dismiss", "takeOn", "handOff", "link"] as const) {
      expect(
        reasonOf(planInboxMove({ move, target: one(offlineHandable), isOffline: true })),
        move,
      ).toContain("You are offline");
    }
    expect(
      planInboxMove({ move: "viewTask", target: one(onTaskThing), isOffline: true }).kind,
    ).toBe("viewTask");
  });
});

describe("planInboxDrop", () => {
  it("plans cross-group links, refuses same-group drops, and returns null for missing lines", () => {
    const [a, b, c] = ["a", "b", "c"].map((n) =>
      buildInboxThing(n, { ref: `acme:ticket:${n}`, identifier: `T-${n}` }),
    );
    const entries = buildEntries({
      rows: [a!, b!, c!],
      groups: [
        {
          key: "group:1",
          labelRef: a!.ref,
          label: "Group A",
          members: [a!, b!].map((row) => ({ id: row.id, ref: row.ref, matches: true })),
          size: 2,
        },
      ],
      folds: new Map(
        [a!, b!].map((row) => [row.ref, { isOpen: true, isExpanded: false, seq: 1 }] as const),
      ),
      isSearch: false,
      selection: new Set(),
      notOnList: new Set(),
    });
    const endOf = (row: InboxThing) => ({
      ref: row.ref,
      identifier: row.identifier,
      title: row.title,
    });

    expect(planInboxDrop(entries, c!.ref, "group:1")).toEqual({
      kind: "link",
      from: { ref: a!.ref, identifier: "", title: "Group A" },
      to: endOf(c!),
    });
    expect(planInboxDrop(entries, b!.ref, c!.ref)).toEqual({
      kind: "link",
      from: endOf(c!),
      to: endOf(b!),
    });
    expect(planInboxDrop(entries, b!.ref, "group:1")).toEqual({
      kind: "refuse",
      reason: "These are in one group already.",
    });
    expect(planInboxDrop(entries, b!.ref, a!.ref)).toMatchObject({ kind: "refuse" });
    expect(planInboxDrop(entries, "acme:ticket:gone", c!.ref)).toBeNull();
  });
});

describe("inbox move undo and failure descriptions", () => {
  it("formats thread-start, hand-off, take-on, link, unlink, and failure lines", () => {
    expect(describeInboxThreadStart("Fix the cart")).toEqual({
      text: "Started a thread on",
      title: "Fix the cart",
    });
    expect(
      describeInboxThreadStartFailure(
        "Fix the cart",
        "it changed while the Task was made. Try again",
      ),
    ).toBe(
      "“Fix the cart” was not started as a thread: it changed while the Task was made. Try again.",
    );
    expect(
      describeInboxThreadStartFailure(
        "Fix the cart",
        "it is already on the Task “X”. Leave it out",
      ),
    ).toBe(
      "“Fix the cart” was not started as a thread: it is already on the Task “X”. Leave it out.",
    );

    expect(describeInboxHandOff(thing, "Review PR")).toEqual({
      text: "Handed to Review PR",
      title: "Cache delivery slot lookups",
    });
    expect(describeInboxTakeOn(thing, true).text).toBe("Took on, a Task on Work");
    expect(describeInboxTakeOn(thing, false).text).toContain("no new one was made");
    expect(describeInboxDismissalFailure([thing, onTaskThing], "the controller is busy")).toBe(
      "2 things were not dismissed, so they are back: the controller is busy. Try again.",
    );

    const shop = buildInboxThing("1", { identifier: "SHOP-150" });
    const pr = buildInboxThing("2", { identifier: "#6251" });
    const bare = buildInboxThing("3", { identifier: "", title: "No identifier here" });

    expect(describeInboxLink([shop, pr], true)).toEqual({
      text: "Linked",
      title: "SHOP-150 and #6251",
    });
    expect(describeInboxLink([shop, bare], true).title).toBe("SHOP-150 and “No identifier here”");
    expect(describeInboxLink([shop, pr, bare], true).text).toBe("Linked 3 things");
    expect(describeInboxLink([shop, pr], false).text).toBe("These are linked already.");

    expect(describeInboxUnlink(shop, pr, { removed: true })).toEqual({
      text: "Unlinked",
      title: "SHOP-150 and #6251",
    });
    expect(describeInboxUnlink(shop, pr, { removed: true, remaining: "source" }).text).toBe(
      "Unlinked, but the source still links them",
    );
    expect(describeInboxUnlink(shop, pr, { removed: false }).text).toBe(
      "You had not linked these, so nothing changed",
    );

    expect(describeInboxTakeOnTogetherUndone(true)).toBe(TAKE_ON_UNDONE);
    expect(describeInboxTakeOnTogetherUndone(false)).toBe("Taken back off the Task.");
    expect(
      describeInboxTakeOnTogether("Checkout is slow", { created: true, added: 2, taken: 2 }),
    ).toEqual({ text: "Took on, a Task on Work", title: "Checkout is slow" });
    expect(
      describeInboxTakeOnTogether("Checkout is slow", { created: false, added: 1, taken: 2 }).text,
    ).toBe("Added to its Task on Work");

    const nothing = { created: false, added: 0, taken: 0 };
    expect(didTakeOnTogetherChange(nothing)).toBe(false);
    expect(describeInboxTakeOnTogether("Checkout is slow", nothing).text).toBe(
      "Already on its Task on Work, so nothing changed",
    );
    expect(didTakeOnTogetherChange({ ...nothing, taken: 1 })).toBe(true);

    expect(describeInboxLinkFailure("the controller is busy")).toBe(
      "The link did not save: the controller is busy. Try again.",
    );
    expect(describeInboxUnlinkFailure("the controller is busy")).toBe(
      "The link was not removed: the controller is busy. Try again.",
    );
  });
});

describe("buildHandedThing", () => {
  it("strips answered asks, recomputes waitingSince and askCount, and attaches the workflow", () => {
    const asking = buildInboxThing("4", {
      asks: [buildInboxAsk("a1")],
      askCount: 1,
      askKinds: ["acme/review-requested"],
      waitingSince: "2026-11-01T09:00:00.000Z",
    });

    const cleared = buildHandedThing(
      asking,
      buildWorkflowOffer("Review PR", ["acme/review-requested"]),
    );
    expect(cleared.asks).toEqual([]);
    expect(cleared.askCount).toBe(0);
    expect(cleared.waitingSince).toBeUndefined();
    expect(cleared.liveWorkflows.map((workflow) => workflow.name)).toEqual(["Review PR"]);

    const kept = buildHandedThing(asking, buildWorkflowOffer("Repair the build", ["acme/failed"]));
    expect(kept.asks).toHaveLength(1);
    expect(kept.waitingSince).toBe(asking.waitingSince);
    expect(kept.liveWorkflows.map((workflow) => workflow.name)).toEqual(["Repair the build"]);

    const partial = buildHandedThing(
      buildInboxThing("5", {
        asks: [
          buildInboxAsk("a1", "Mei", {
            kind: "acme/failed",
            createdAt: "2026-11-03T09:00:00.000Z",
          }),
          buildInboxAsk("a2", "Mei", {
            kind: "acme/review-requested",
            createdAt: "2026-11-02T09:00:00.000Z",
          }),
        ],
        askCount: 2,
        askKinds: ["acme/failed", "acme/review-requested"],
        waitingSince: "2026-11-02T09:00:00.000Z",
      }),
      buildWorkflowOffer("Review PR", ["acme/review-requested"]),
    );
    expect(partial.askCount).toBe(1);
    expect(partial.waitingSince).toBe("2026-11-03T09:00:00.000Z");

    const overflow = buildHandedThing(
      buildInboxThing("6", {
        asks: [buildInboxAsk("a1", "Mei", { kind: "acme/review-requested" })],
        askCount: 4,
        askKinds: ["acme/failed", "acme/review-requested"],
        waitingSince: "2026-11-01T09:00:00.000Z",
      }),
      buildWorkflowOffer("Review PR", ["acme/review-requested"]),
    );
    expect(overflow.askCount).toBe(3);
    expect(overflow.waitingSince).toBe("2026-11-01T09:00:00.000Z");
  });
});
