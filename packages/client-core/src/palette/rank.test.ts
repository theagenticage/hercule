/** Tests how the command palette finds and orders items for a query. */
import { assert, describe, it } from "vitest";
import { rankPaletteItems, type PaletteItem } from "./index";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 5, 12);

function thread(key: string, title: string, extra: Partial<PaletteItem> = {}): PaletteItem {
  return { key, kind: "thread", title, ...extra };
}

function command(key: string, title: string, extra: Partial<PaletteItem> = {}): PaletteItem {
  return { key, kind: "command", title, ...extra };
}

function project(key: string, title: string): PaletteItem {
  return { key, kind: "project", title };
}

/** Returns the keys of every match of every section, in display order. */
function readKeys(items: ReadonlyArray<PaletteItem>, query: string): ReadonlyArray<string> {
  return rankPaletteItems(items, query, NOW).flatMap((section) =>
    section.matches.map((match) => match.item.key),
  );
}

function readHeadings(items: ReadonlyArray<PaletteItem>, query: string): ReadonlyArray<string> {
  return rankPaletteItems(items, query, NOW).map((section) => section.heading);
}

describe("an empty query", () => {
  const items: ReadonlyArray<PaletteItem> = [
    thread("t-old", "Old one", { openedAt: NOW - 5 * DAY, activityAt: NOW }),
    thread("t-new", "New one", { openedAt: NOW - DAY, activityAt: NOW - 9 * DAY }),
    thread("t-fresh", "Never opened, fresh", { activityAt: NOW - 2 * DAY }),
    thread("t-stale", "Never opened, stale", { activityAt: NOW - 20 * DAY }),
    command("c-plain", "Plain command"),
    command("c-b", "Second suggestion", { suggested: true }),
    command("c-a", "First suggestion", { suggested: true }),
    project("p-1", "A project"),
  ];

  it("lists opened threads by when they were opened, then the rest by activity, then suggested commands in input order", () => {
    assert.deepStrictEqual(readKeys(items, ""), [
      "t-new",
      "t-old",
      "t-fresh",
      "t-stale",
      "c-b",
      "c-a",
    ]);
    assert.deepStrictEqual(readHeadings(items, "  "), ["Recent", "Commands"]);
  });

  it("shows at most six recent threads and leaves out empty sections", () => {
    const many = Array.from({ length: 10 }, (_, index) =>
      thread(`t-${index}`, `Thread ${index}`, { openedAt: NOW - index * 1000 }),
    );
    assert.deepStrictEqual(readKeys(many, ""), ["t-0", "t-1", "t-2", "t-3", "t-4", "t-5"]);
    assert.deepStrictEqual(readHeadings(many, ""), ["Recent"]);
  });
});

describe("a query starting with >", () => {
  const items = [
    thread("t-1", "Inbox thread"),
    command("c-2", "Open settings"),
    command("c-1", "Go to Inbox"),
  ];

  it("matches commands only", () => {
    assert.deepStrictEqual(readKeys(items, ">inbox"), ["c-1"]);
    assert.deepStrictEqual(readKeys(items, "> inbox"), ["c-1"]);
  });

  it("lists every command in input order for > alone", () => {
    assert.deepStrictEqual(readKeys(items, ">"), ["c-2", "c-1"]);
  });
});

describe("matching", () => {
  it("requires every token to match some field", () => {
    const items = [
      thread("t-1", "Palette spec", { role: "review", projectName: "desktop" }),
      thread("t-2", "Palette spec", { role: "review", projectName: "web" }),
      thread("t-3", "Other", { role: "review", projectName: "desktop" }),
    ];
    assert.deepStrictEqual(readKeys(items, "rev desktop palette"), ["t-1"]);
    assert.deepStrictEqual(readKeys(items, "rev desktop"), ["t-1", "t-3"]);
  });

  it("finds a command by its keywords", () => {
    const items = [command("c-1", "Sign out", { keywords: ["logout", "leave"] })];
    assert.deepStrictEqual(readKeys(items, "logout"), ["c-1"]);
  });

  it("ranks a whole word above a prefix above a mid-word match", () => {
    const items = [
      thread("a", "Xrunner cleanup"),
      thread("b", "Runnerless startup"),
      thread("c", "Fix runner"),
    ];
    assert.deepStrictEqual(readKeys(items, "runner"), ["c", "b", "a"]);
  });

  it("matches initials of consecutive words", () => {
    const items = [
      command("c-1", "New thread"),
      command("c-2", "Open settings"),
      thread("t-1", "migration-runner"),
    ];
    assert.deepStrictEqual(readKeys(items, "nt"), ["c-1"]);
    assert.deepStrictEqual(readKeys(items, "mr"), ["t-1"]);
  });

  it("matches letters in order inside a field as a last resort", () => {
    const items = [thread("t-1", "Palette spec")];
    assert.deepStrictEqual(readKeys(items, "plts"), ["t-1"]);
    assert.deepStrictEqual(readKeys(items, "pq"), []);
  });

  it("splits the query at separators the way titles are split", () => {
    const items = [thread("t-1", "Fix sign out on expired tokens")];
    assert.deepStrictEqual(readKeys(items, "sign-out"), ["t-1"]);
    assert.deepStrictEqual(readKeys(items, "sign/out"), ["t-1"]);
  });

  it("treats OAuth as one word", () => {
    const items = [thread("a", "OAuth redirect"), thread("b", "Auth redirect")];
    assert.deepStrictEqual(readKeys(items, "auth"), ["b", "a"]);
  });

  it("gives no section when nothing matches", () => {
    const items = [thread("t-1", "Palette spec"), command("c-1", "Go to Inbox")];
    assert.deepStrictEqual(rankPaletteItems(items, "zzzz", NOW), []);
    assert.deepStrictEqual(rankPaletteItems(items, "-", NOW), []);
  });
});

describe("ordering within a section", () => {
  it("ranks an exact title above a newer partial match", () => {
    const items = [
      thread("partial", "Inbox pagination", { activityAt: NOW }),
      thread("exact", "Inbox", { activityAt: NOW - 200 * DAY }),
    ];
    assert.deepStrictEqual(readKeys(items, "inbox"), ["exact", "partial"]);
  });

  it("ranks a whole phrase in the title above the same words apart", () => {
    const items = [thread("a", "Sign then out"), thread("b", "Please sign out")];
    assert.deepStrictEqual(readKeys(items, "sign out"), ["b", "a"]);
  });

  it("lets recency break ties within a strength", () => {
    const items = [
      thread("a", "Runner notes", { activityAt: NOW - 30 * DAY }),
      thread("b", "Runner notes", { openedAt: NOW - DAY }),
    ];
    assert.deepStrictEqual(readKeys(items, "notes"), ["b", "a"]);
  });

  it("never lets recency lift a weaker match above a stronger one", () => {
    const items = [
      thread("fresh-prefix", "Runnerless startup cleanup", { activityAt: NOW }),
      thread("old-word", "Runner placement regression", { activityAt: NOW - 30 * DAY }),
    ];
    assert.deepStrictEqual(readKeys(items, "runner"), ["old-word", "fresh-prefix"]);

    const classes = [
      thread("fresh-initials", "Release notes today", { activityAt: NOW }),
      thread("old-word", "Rnt", { activityAt: NOW - 400 * DAY }),
    ];
    assert.deepStrictEqual(readKeys(classes, "rnt"), ["old-word", "fresh-initials"]);
  });

  it("puts a thread waiting on the user first when matches are otherwise equal", () => {
    const items = [
      thread("a", "Same title"),
      thread("b", "Same title", { waiting: true }),
      thread("c", "Same title"),
    ];
    assert.deepStrictEqual(readKeys(items, "same"), ["b", "a", "c"]);
  });
});

describe("sections", () => {
  it("orders sections by their best match, with the first row the best match overall", () => {
    const recentThread = thread("t-1", "Inbox pagination crash", { openedAt: NOW - 5000 });
    // Both match the whole word; the recent thread edges out the command.
    const items = [command("c-1", "Go to Inbox"), recentThread];
    assert.deepStrictEqual(readHeadings(items, "inbox"), ["Threads", "Commands"]);
    assert.strictEqual(readKeys(items, "inbox")[0], "t-1");

    // An exact title is a stronger class than any recent partial match.
    const exact = [command("c-2", "Inbox"), recentThread];
    assert.deepStrictEqual(readHeadings(exact, "inbox"), ["Commands", "Threads"]);
    assert.strictEqual(readKeys(exact, "inbox")[0], "c-2");
  });

  it("puts a strong thread section before weaker commands and projects", () => {
    const items = [
      project("p-1", "Xinbox"),
      command("c-1", "Show inbox later"),
      thread("t-1", "inbox"),
    ];
    assert.deepStrictEqual(readHeadings(items, "inbox"), ["Threads", "Commands", "Projects"]);
  });

  it("caps each section", () => {
    const items = [
      ...Array.from({ length: 9 }, (_, index) => command(`c-${index}`, `Go inbox ${index}`)),
      ...Array.from({ length: 20 }, (_, index) => thread(`t-${index}`, `Fix inbox ${index}`)),
      ...Array.from({ length: 9 }, (_, index) => project(`p-${index}`, `Inbox ${index}`)),
      ...Array.from({ length: 12 }, (_, index) => ({
        key: `k-${index}`,
        kind: "task" as const,
        title: `Inbox task ${index}`,
      })),
    ];
    const lengths = Object.fromEntries(
      rankPaletteItems(items, "inbox", NOW).map((section) => [
        section.heading,
        section.matches.length,
      ]),
    );
    assert.deepStrictEqual(lengths, { Commands: 6, Threads: 12, Tasks: 8, Projects: 5 });
  });

  it("keeps the result small over thousands of items", () => {
    const items = Array.from({ length: 2000 }, (_, index) =>
      thread(`t-${index}`, `Synthetic thread number ${index}`, { activityAt: NOW - index * 1000 }),
    );
    const sections = rankPaletteItems(items, "thread 19", NOW);
    assert.deepStrictEqual(readHeadings(items, "thread 19"), ["Threads"]);
    assert.strictEqual(sections[0]?.matches.length, 12);
  });
});

describe("title ranges", () => {
  function readRanges(title: string, query: string): ReadonlyArray<readonly [number, number]> {
    const sections = rankPaletteItems([thread("t", title)], query, NOW);
    return sections[0]?.matches[0]?.titleRanges ?? [];
  }

  it("points at the matched characters, merging touching ranges", () => {
    assert.deepStrictEqual(readRanges("New thread", "new thr"), [
      [0, 3],
      [4, 7],
    ]);
    assert.deepStrictEqual(readRanges("New thread", "nt"), [
      [0, 1],
      [4, 5],
    ]);
    assert.deepStrictEqual(readRanges("Fix runner", "ru nner"), [[4, 10]]);
  });

  it("covers the whole title for an exact match", () => {
    assert.deepStrictEqual(readRanges("Go to Inbox", "go to inbox"), [[0, 11]]);
  });

  it("points into the original title when diacritics fold away", () => {
    assert.deepStrictEqual(readRanges("Café menu", "cafe"), [[0, 4]]);
    // "e" and U+0301 as two characters: the mark belongs to the highlighted letter.
    const decomposed = "Café menu";
    assert.deepStrictEqual(readRanges(decomposed, "cafe"), [[0, 5]]);
    assert.deepStrictEqual(readRanges(decomposed, "menu"), [[6, 10]]);
  });

  it("counts an emoji as the two UTF-16 units it takes", () => {
    assert.deepStrictEqual(readRanges("🚀 Ship to production", "ship"), [[3, 7]]);
    assert.deepStrictEqual(readRanges("Deploy 🚀 fix", "fix"), [[10, 13]]);
  });

  it("marks nothing for a match of scattered letters, which still matches", () => {
    const items = [thread("t", "Rebalance warehouse pallets after the stock count")];
    assert.deepStrictEqual(readKeys(items, "work"), ["t"]);
    assert.deepStrictEqual(
      readRanges("Rebalance warehouse pallets after the stock count", "work"),
      [],
    );
  });

  it("is empty when only another field matched", () => {
    const items = [thread("t", "Palette spec", { role: "review" })];
    const sections = rankPaletteItems(items, "review", NOW);
    assert.deepStrictEqual(sections[0]?.matches[0]?.titleRanges, []);
  });
});
