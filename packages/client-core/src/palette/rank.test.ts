/** Tests how the command palette finds and orders items for a query. */
import { assert, describe, it } from "vitest";
import { rankPaletteItems, type PaletteItem } from "./index";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 5, 12);

const thread = (key: string, title: string, extra: Partial<PaletteItem> = {}): PaletteItem => ({
  key,
  kind: "thread",
  title,
  ...extra,
});
const command = (key: string, title: string, extra: Partial<PaletteItem> = {}): PaletteItem => ({
  key,
  kind: "command",
  title,
  ...extra,
});
const project = (key: string, title: string): PaletteItem => ({ key, kind: "project", title });

const readKeys = (items: ReadonlyArray<PaletteItem>, query: string): ReadonlyArray<string> =>
  rankPaletteItems(items, query, NOW).flatMap((section) =>
    section.matches.map((match) => match.item.key),
  );

const readHeadings = (items: ReadonlyArray<PaletteItem>, query: string): ReadonlyArray<string> =>
  rankPaletteItems(items, query, NOW).map((section) => section.heading);

const readRanges = (title: string, query: string): ReadonlyArray<readonly [number, number]> =>
  rankPaletteItems([thread("t", title)], query, NOW)[0]?.matches[0]?.titleRanges ?? [];

describe("rankPaletteItems", () => {
  it("handles empty queries and > command-only queries with recency and caps", () => {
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
    assert.deepStrictEqual(readKeys(items, ""), [
      "t-new",
      "t-old",
      "t-fresh",
      "t-stale",
      "c-b",
      "c-a",
    ]);
    assert.deepStrictEqual(readHeadings(items, "  "), ["Recent", "Commands"]);

    const many = Array.from({ length: 10 }, (_, index) =>
      thread(`t-${index}`, `Thread ${index}`, { openedAt: NOW - index * 1000 }),
    );
    assert.deepStrictEqual(readKeys(many, ""), ["t-0", "t-1", "t-2", "t-3", "t-4", "t-5"]);
    assert.deepStrictEqual(readHeadings(many, ""), ["Recent"]);

    const cmdItems = [
      thread("t-1", "Inbox thread"),
      command("c-2", "Open settings"),
      command("c-1", "Go to Inbox"),
    ];
    assert.deepStrictEqual(readKeys(cmdItems, ">inbox"), ["c-1"]);
    assert.deepStrictEqual(readKeys(cmdItems, "> inbox"), ["c-1"]);
    assert.deepStrictEqual(readKeys(cmdItems, ">"), ["c-2", "c-1"]);
  });

  it("matches tokens across fields, keywords, word boundaries, initials, subsequences, and separators", () => {
    const multi = [
      thread("t-1", "Palette spec", { role: "review", projectName: "desktop" }),
      thread("t-2", "Palette spec", { role: "review", projectName: "web" }),
      thread("t-3", "Other", { role: "review", projectName: "desktop" }),
    ];
    assert.deepStrictEqual(readKeys(multi, "rev desktop palette"), ["t-1"]);
    assert.deepStrictEqual(readKeys(multi, "rev desktop"), ["t-1", "t-3"]);

    assert.deepStrictEqual(
      readKeys([command("c-1", "Sign out", { keywords: ["logout", "leave"] })], "logout"),
      ["c-1"],
    );

    assert.deepStrictEqual(
      readKeys(
        [
          thread("a", "Xrunner cleanup"),
          thread("b", "Runnerless startup"),
          thread("c", "Fix runner"),
        ],
        "runner",
      ),
      ["c", "b", "a"],
    );

    const initials = [
      command("c-1", "New thread"),
      command("c-2", "Open settings"),
      thread("t-1", "migration-runner"),
    ];
    assert.deepStrictEqual(readKeys(initials, "nt"), ["c-1"]);
    assert.deepStrictEqual(readKeys(initials, "mr"), ["t-1"]);

    assert.deepStrictEqual(readKeys([thread("t-1", "Palette spec")], "plts"), ["t-1"]);
    assert.deepStrictEqual(readKeys([thread("t-1", "Palette spec")], "pq"), []);

    const sep = [thread("t-1", "Fix sign out on expired tokens")];
    assert.deepStrictEqual(readKeys(sep, "sign-out"), ["t-1"]);
    assert.deepStrictEqual(readKeys(sep, "sign/out"), ["t-1"]);

    assert.deepStrictEqual(
      readKeys([thread("a", "OAuth redirect"), thread("b", "Auth redirect")], "auth"),
      ["b", "a"],
    );

    const unmatched = [thread("t-1", "Palette spec"), command("c-1", "Go to Inbox")];
    assert.deepStrictEqual(rankPaletteItems(unmatched, "zzzz", NOW), []);
    assert.deepStrictEqual(rankPaletteItems(unmatched, "-", NOW), []);
  });

  it("orders matches by strength, phrase, waiting state, and recency without letting recency override strength", () => {
    assert.deepStrictEqual(
      readKeys(
        [
          thread("partial", "Inbox pagination", { activityAt: NOW }),
          thread("exact", "Inbox", { activityAt: NOW - 200 * DAY }),
        ],
        "inbox",
      ),
      ["exact", "partial"],
    );
    assert.deepStrictEqual(
      readKeys([thread("a", "Sign then out"), thread("b", "Please sign out")], "sign out"),
      ["b", "a"],
    );
    assert.deepStrictEqual(
      readKeys(
        [
          thread("a", "Runner notes", { activityAt: NOW - 30 * DAY }),
          thread("b", "Runner notes", { openedAt: NOW - DAY }),
        ],
        "notes",
      ),
      ["b", "a"],
    );
    assert.deepStrictEqual(
      readKeys(
        [
          thread("fresh-prefix", "Runnerless startup cleanup", { activityAt: NOW }),
          thread("old-word", "Runner placement regression", { activityAt: NOW - 30 * DAY }),
        ],
        "runner",
      ),
      ["old-word", "fresh-prefix"],
    );
    assert.deepStrictEqual(
      readKeys(
        [
          thread("fresh-initials", "Release notes today", { activityAt: NOW }),
          thread("old-word", "Rnt", { activityAt: NOW - 400 * DAY }),
        ],
        "rnt",
      ),
      ["old-word", "fresh-initials"],
    );
    assert.deepStrictEqual(
      readKeys(
        [
          thread("a", "Same title"),
          thread("b", "Same title", { waiting: true }),
          thread("c", "Same title"),
        ],
        "same",
      ),
      ["b", "a", "c"],
    );
  });

  it("orders and caps sections by their strongest match", () => {
    const recentThread = thread("t-1", "Inbox pagination crash", { openedAt: NOW - 5000 });
    const items = [command("c-1", "Go to Inbox"), recentThread];
    assert.deepStrictEqual(readHeadings(items, "inbox"), ["Threads", "Commands"]);
    assert.strictEqual(readKeys(items, "inbox")[0], "t-1");

    const exact = [command("c-2", "Inbox"), recentThread];
    assert.deepStrictEqual(readHeadings(exact, "inbox"), ["Commands", "Threads"]);
    assert.strictEqual(readKeys(exact, "inbox")[0], "c-2");

    assert.deepStrictEqual(
      readHeadings(
        [project("p-1", "Xinbox"), command("c-1", "Show inbox later"), thread("t-1", "inbox")],
        "inbox",
      ),
      ["Threads", "Commands", "Projects"],
    );

    const many = [
      ...Array.from({ length: 9 }, (_, index) => command(`c-${index}`, `Go inbox ${index}`)),
      ...Array.from({ length: 20 }, (_, index) => thread(`t-${index}`, `Fix inbox ${index}`)),
      ...Array.from({ length: 9 }, (_, index) => project(`p-${index}`, `Inbox ${index}`)),
    ];
    const lengths = Object.fromEntries(
      rankPaletteItems(many, "inbox", NOW).map((section) => [
        section.heading,
        section.matches.length,
      ]),
    );
    assert.deepStrictEqual(lengths, { Commands: 6, Threads: 12, Projects: 5 });
  });

  it("computes merged titleRanges across diacritics, combining marks, emojis, scattered letters, and non-title fields", () => {
    assert.deepStrictEqual(readRanges("New thread", "new thr"), [
      [0, 3],
      [4, 7],
    ]);
    assert.deepStrictEqual(readRanges("New thread", "nt"), [
      [0, 1],
      [4, 5],
    ]);
    assert.deepStrictEqual(readRanges("Fix runner", "ru nner"), [[4, 10]]);
    assert.deepStrictEqual(readRanges("Go to Inbox", "go to inbox"), [[0, 11]]);

    assert.deepStrictEqual(readRanges("Café menu", "cafe"), [[0, 4]]);
    const decomposed = "Café menu";
    assert.deepStrictEqual(readRanges(decomposed, "cafe"), [[0, 5]]);
    assert.deepStrictEqual(readRanges(decomposed, "menu"), [[6, 10]]);

    assert.deepStrictEqual(readRanges("🚀 Ship to production", "ship"), [[3, 7]]);
    assert.deepStrictEqual(readRanges("Deploy 🚀 fix", "fix"), [[10, 13]]);

    const scattered = "Rebalance warehouse pallets after the stock count";
    assert.deepStrictEqual(readKeys([thread("t", scattered)], "work"), ["t"]);
    assert.deepStrictEqual(readRanges(scattered, "work"), []);

    const otherField = rankPaletteItems(
      [thread("t", "Palette spec", { role: "review" })],
      "review",
      NOW,
    );
    assert.deepStrictEqual(otherField[0]?.matches[0]?.titleRanges, []);
  });
});
