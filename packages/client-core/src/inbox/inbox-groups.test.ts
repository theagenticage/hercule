import { describe, expect, it } from "vitest";
import {
  buildEntries,
  buildMoreKey,
  findEntryKey,
  findFoldChoice,
  gatherGroupRows,
  keepUnchangedEntries,
  parseMoreKey,
  reconcileGroups,
  removeMembers,
  settleKey,
  writeFoldChoice,
  type HeldGroup,
  type IncomingGroup,
} from "./inbox-groups";

const member = (ref: string, matches = true) => ({ id: `id-${ref}`, ref, matches });
const held = (key: HeldGroup["key"], ...refs: string[]): HeldGroup => ({
  key,
  labelRef: refs[0]!,
  label: refs[0]!,
  members: refs.map((ref) => member(ref)),
  size: refs.length,
});
const incoming = (...refs: string[]): IncomingGroup => ({
  labelRef: refs[0]!,
  label: refs[0]!,
  members: refs.map((ref) => member(ref)),
  size: refs.length,
});
const rows = (...refs: string[]) => refs.map((ref) => ({ ref }));
const NO_FOLDS = new Map();
/** The choice of an opened group, written to each of `refs`. */
const openFolds = (refs: string[]) =>
  new Map(refs.map((ref) => [ref, { isOpen: true, isExpanded: false, seq: 1 }]));
const entriesOf = (refs: string[], groups: HeldGroup[], extra = {}) =>
  buildEntries({
    rows: rows(...refs),
    groups,
    folds: NO_FOLDS,
    isSearch: false,
    selection: new Set<string>(),
    notOnList: new Set<string>(),
    ...extra,
  });

describe("inbox-groups", () => {
  it("reconciles overlapping, uncovered, new, and dissolved groups and removes members", () => {
    const base = { covered: new Set<string>(), nextNumber: 3 } as const;
    const previous = [held("group:1", "a", "b"), held("group:2", "c", "d", "e")];
    const covered = new Set(["a", "b", "c", "d", "e"]);

    expect(
      reconcileGroups({
        ...base,
        previous,
        incoming: [incoming("a", "b", "c", "d", "e")],
        covered,
      }).groups.map((group) => group.key),
    ).toEqual(["group:2"]);
    expect(
      reconcileGroups({
        ...base,
        previous,
        incoming: [incoming("a", "b", "c", "d")],
        covered,
      }).groups.map((group) => group.key),
    ).toEqual(["group:1"]);

    expect(
      reconcileGroups({
        ...base,
        previous: [held("group:1", "a", "b", "c")],
        incoming: [],
        covered: new Set(["a"]),
      }).groups.map((group) => [group.key, group.size]),
    ).toEqual([["group:1", 2]]);
    expect(
      reconcileGroups({
        ...base,
        previous: [held("group:1", "a", "b")],
        incoming: [],
        covered: new Set(["a"]),
      }).groups,
    ).toEqual([]);

    const fresh = reconcileGroups({
      ...base,
      previous: [held("group:1", "a", "b")],
      incoming: [incoming("x", "y"), incoming("z")],
    });
    expect(fresh.groups.map((group) => group.key)).toEqual(["group:3", "group:1"]);
    expect(fresh.nextNumber).toBe(4);

    const groups = [held("group:1", "a", "b", "c"), held("group:2", "d", "e")];
    expect(removeMembers(groups, new Set(["a", "d"]))).toEqual([
      { ...groups[0], members: [member("b"), member("c")], size: 2 },
    ]);
  });

  it("builds group entries, member numbering, more-line counts/keys, and selection ticks", () => {
    expect(
      gatherGroupRows(rows("a", "b", "c"), [held("group:1", "a", "c")]).map((row) => row.ref),
    ).toEqual(["a", "c", "b"]);

    const cutEntries = entriesOf(["a", "b"], [held("group:1", "a", "x")]);
    expect(cutEntries.map((e) => e.kind)).toEqual(["head", "thing"]);
    expect(cutEntries[0]).toMatchObject({ kind: "head", group: { unloadedCount: 1, size: 2 } });

    const numbered = entriesOf(["a", "b"], [{ ...held("group:1", "x", "a", "b"), size: 9 }], {
      folds: openFolds(["x", "a", "b"]),
    });
    expect(numbered.map((e) => e.kind === "member" && [e.position, e.of])).toEqual([
      false,
      [2, 9],
      [3, 9],
    ]);

    const refs = Array.from({ length: 8 }, (_, n) => `m${n}`);
    const withMore = entriesOf(refs, [{ ...held("group:1", ...refs), size: 12 }], {
      folds: openFolds(refs),
    });
    expect(withMore.at(-1)).toMatchObject({
      kind: "more",
      key: "group:1:more",
      hiddenCount: 3,
      unloadedCount: 4,
    });

    expect(buildMoreKey("group:3")).toBe("group:3:more");
    expect(parseMoreKey("group:3:more")).toBe("group:3");
    expect(parseMoreKey("group:3")).toBeNull();
    expect(parseMoreKey("github:pr:1")).toBeNull();

    const tickGroup = [
      { ...held("group:1", "a", "b"), members: [member("a"), member("b", false)] },
    ];
    const tick = (selected: string[]) => {
      const head = entriesOf(["a", "b"], tickGroup, { selection: new Set(selected) })[0];
      return head?.kind === "head" ? head.group.tick : undefined;
    };
    expect(tick([])).toBe("none");
    expect(tick(["b"])).toBe("some");
    expect(tick(["a"])).toBe("all");
  });

  it("preserves unchanged entry object identity across updates", () => {
    const build = (list: { readonly ref: string }[], groups: HeldGroup[]) =>
      buildEntries({
        rows: list,
        groups,
        folds: NO_FOLDS,
        isSearch: false,
        selection: new Set(),
        notOnList: new Set(),
      });

    const [a, b, c] = rows("a", "b", "c");
    const groups = [held("group:1", "b", "c")];
    const before = build([a!, b!, c!], groups);
    const after = keepUnchangedEntries(before, build([{ ref: "new" }, a!, b!, c!], groups));
    expect(after.map((entry) => entry.key)).toEqual(["new", "a", "group:1"]);
    expect(after.slice(1)).toEqual(before);
    expect(after[1]).toBe(before[0]);
    expect(after[2]).toBe(before[1]);

    const plainBefore = build([a!, b!], []);
    const changed = keepUnchangedEntries(plainBefore, build([a!, { ref: "b" }], []));
    expect(changed[0]).toBe(plainBefore[0]);
    expect(changed[1]).not.toBe(plainBefore[1]);
    expect(keepUnchangedEntries(plainBefore, build([a!, b!], []))).toBe(plainBefore);
  });

  it("finds and settles entry keys across closed, dissolved, and merged groups, and tracks fold choices", () => {
    const groups = [held("group:1", "a", "b")];
    const entries = entriesOf(["a", "b", "c"], groups);
    expect(findEntryKey(entries, "b")).toBe("group:1");
    expect(findEntryKey(entries, "c")).toBe("c");
    expect(findEntryKey(entries, "zzz")).toBeNull();

    const next = entriesOf(["c"], []);
    expect(settleKey(["group:1", "c"], next, "group:1", groups)).toBe("c");
    expect(settleKey(["c", "d"], next, "d", [])).toBe("c");
    expect(settleKey([], next, "zzz", [])).toBe("c");
    expect(settleKey([], [], "zzz", [])).toBeNull();
    expect(settleKey(["group:1", "c"], entriesOf(["a", "b", "c"], []), "group:1", groups)).toBe(
      "a",
    );

    const merged = entriesOf(["x", "a", "b", "c"], [held("group:2", "x", "a", "b")]);
    expect(settleKey(["group:1", "c"], merged, "group:1", groups)).toBe("group:2");
    expect(settleKey(["group:1:more", "c"], merged, "group:1:more", groups)).toBe("group:2");

    const choice = (isOpen: boolean, seq: number) => ({ isOpen, isExpanded: false, seq });
    const group = held("group:1", "a", "b", "c");
    expect(findFoldChoice(group, new Map())).toBeUndefined();
    expect(
      findFoldChoice(
        group,
        new Map([
          ["a", choice(true, 1)],
          ["c", choice(false, 4)],
          ["zzz", choice(true, 9)],
        ]),
      ),
    ).toEqual(choice(false, 4));
    expect([
      ...writeFoldChoice(
        new Map([["zzz", choice(false, 1)]]),
        held("group:1", "a", "b"),
        choice(true, 2),
      ),
    ]).toEqual([
      ["zzz", choice(false, 1)],
      ["a", choice(true, 2)],
      ["b", choice(true, 2)],
    ]);
  });
});
