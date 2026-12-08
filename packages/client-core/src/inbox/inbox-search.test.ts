/** Tests how the Inbox search field turns typing into tokens, free text and suggestions. */
import { describe, expect, it } from "vitest";
import {
  EMPTY_INBOX_SEARCH,
  addInboxClause,
  commitInboxSearch,
  describeInboxClause,
  listInboxSuggestions,
  removeInboxClause,
  takeInboxSuggestion,
  typeInboxSearch,
  type InboxField,
  type InboxSearch,
  type InboxSearchContext,
} from "./inbox-search";

const FIELDS: InboxField[] = [
  { key: "team", label: "Team", type: "enum", source: "linear" },
  { key: "team", label: "Team", type: "enum", source: "sentry" },
  { key: "project", label: "Project", type: "text", source: "linear" },
  { key: "events", label: "Events", type: "number", source: "sentry" },
  { key: "waiting", label: "Waiting", type: "age" },
  { key: "asks", label: "Asks", type: "bool" },
  { key: "from", label: "From", type: "person" },
];

const CONTEXT: InboxSearchContext = {
  fields: FIELDS,
  suggestedValues: {
    team: [
      { value: "Payments", count: 3 },
      { value: "Checkout", count: 9 },
      { value: "Checkout revamp", count: 2 },
    ],
    project: [
      { value: "Checkout revamp", count: 4 },
      { value: "Checkout", count: 1 },
    ],
  },
};

function type(input: string, from: InboxSearch = EMPTY_INBOX_SEARCH): InboxSearch {
  return typeInboxSearch(from, input, CONTEXT);
}

describe("inbox-search", () => {
  it("parses typed tokens, multi-word suggestions, free text, booleans, and context ties", () => {
    const plain = type("team:Payments ");
    expect(plain.clauses).toEqual([{ key: "team", op: "is", value: "Payments" }]);
    expect(plain.input).toBe("");

    const tied = typeInboxSearch(EMPTY_INBOX_SEARCH, "team:Payments ", {
      ...CONTEXT,
      tie: { source: "linear", connectionId: "c1" },
    });
    expect(tied.clauses).toEqual([
      { key: "team", op: "is", value: "Payments", source: "linear", connectionId: "c1" },
    ]);

    const mixed = type("login bug team:Payments ");
    expect(mixed.clauses).toHaveLength(1);
    expect(mixed.input).toBe("login bug ");
    expect(mixed.text).toBe("login bug");

    const open = type("team:Check");
    expect(open.clauses).toEqual([]);
    expect(open.open).toEqual({ key: "team", typed: "Check" });

    const spaced = type("project:Checkout ");
    expect(spaced.clauses).toEqual([]);
    expect(spaced.open?.typed).toBe("Checkout ");
    expect(type("project:Checkout revamp ").clauses).toEqual([
      { key: "project", op: "is", value: "Checkout revamp" },
    ]);

    expect(type("team:Payments ").clauses[0]?.value).toBe("Payments");
    expect(type("team:Check ").clauses).toEqual([{ key: "team", op: "is", value: "Checkout" }]);
    expect(type("team:Zebra ").clauses[0]?.value).toBe("Zebra");

    const chained = type("team:Payments from:Ana Smith");
    expect(chained.clauses).toEqual([{ key: "team", op: "is", value: "Payments" }]);
    expect(chained.open).toEqual({ key: "from", typed: "Ana Smith" });

    expect(type("fix wai").text).toBe("fix");
    expect(type("wa").text).toBe("");
    expect(type("w").text).toBe("w");
    expect(type("wxyz").text).toBe("wxyz");

    expect(type("asks:yes ").clauses).toEqual([{ key: "asks", op: "is", value: true }]);
    expect(type("asks:no ").clauses).toEqual([{ key: "asks", op: "is", value: false }]);
    expect(type("asks:y ").clauses).toEqual([{ key: "asks", op: "is", value: true }]);
  });

  it("parses numeric and duration thresholds, rejects invalid ones, and offers threshold hints", () => {
    expect(type("events:>1000 ").clauses).toEqual([{ key: "events", op: "over", value: 1000 }]);
    expect(type("events:<5 ").clauses).toEqual([{ key: "events", op: "under", value: 5 }]);

    const waitClause = (typed: string) => type(`waiting:${typed} `).clauses[0];
    expect(waitClause(">30m")).toEqual({ key: "waiting", op: "over", value: 1800 });
    expect(waitClause(">4h")).toEqual({ key: "waiting", op: "over", value: 14_400 });
    expect(waitClause(">2d")).toEqual({ key: "waiting", op: "over", value: 172_800 });
    expect(waitClause("<1w")).toEqual({ key: "waiting", op: "under", value: 604_800 });

    const invalid = type("events:abc ");
    expect(invalid.clauses).toEqual([]);
    expect(commitInboxSearch(invalid, CONTEXT).input).toBe("events:abc ");
    expect(commitInboxSearch(invalid, CONTEXT).clauses).toEqual([]);

    const events = listInboxSuggestions(type("events:"), CONTEXT).items;
    expect(events.map((i) => i.kind === "value" && i.value)).toEqual([">100", ">1000", ">10000"]);
    expect(events[1]).toMatchObject({ hint: "more than 1,000" });

    const waiting = listInboxSuggestions(type("waiting:"), CONTEXT).items;
    expect(waiting.map((i) => i.kind === "value" && i.value)).toEqual([">4h", ">1d", ">2d", ">1w"]);
    expect(waiting[2]).toMatchObject({ hint: "waiting longer than 2d" });

    expect(
      listInboxSuggestions(type("events:>10"), CONTEXT).items.map(
        (i) => i.kind === "value" && i.value,
      ),
    ).toEqual([">10", ">100", ">1000", ">10000"]);
    const whole = listInboxSuggestions(type("events:>1000"), CONTEXT).items;
    expect(whole[0]).toMatchObject({ value: ">1000" });
    expect(whole).toHaveLength(2);
  });

  it("commits open tokens, thresholds, partial values, and half-typed field names on blur", () => {
    const exact = type("team:Checkout");
    const highlighted = listInboxSuggestions(exact, CONTEXT).items[0];
    expect(
      commitInboxSearch(exact, CONTEXT, { ...highlighted!, value: "Payments" } as never).clauses,
    ).toEqual([{ key: "team", op: "is", value: "Checkout" }]);

    const threshold = commitInboxSearch(type("waiting:>2d"), CONTEXT);
    expect(threshold.clauses).toEqual([{ key: "waiting", op: "over", value: 172_800 }]);
    expect(threshold.input).toBe("");

    const partial = type("team:Pay");
    const menu = listInboxSuggestions(partial, CONTEXT);
    const fromHighlight = commitInboxSearch(partial, CONTEXT, menu.items[menu.highlighted]);
    expect(fromHighlight.clauses).toEqual([{ key: "team", op: "is", value: "Payments" }]);
    expect(fromHighlight.input).toBe("");

    expect(commitInboxSearch(partial, CONTEXT).clauses[0]?.value).toBe("Pay");
    expect(commitInboxSearch(type("fix wai"), CONTEXT).text).toBe("fix wai");
  });

  it("lists and applies field and value suggestions", () => {
    const emptyMenu = listInboxSuggestions(EMPTY_INBOX_SEARCH, CONTEXT);
    expect(emptyMenu.highlighted).toBe(-1);
    expect(emptyMenu.items.map((i) => i.kind)).toEqual(Array(6).fill("field"));
    expect(emptyMenu.items.map((i) => i.kind === "field" && i.key)).toEqual([
      "team",
      "project",
      "events",
      "waiting",
      "asks",
      "from",
    ]);

    const partialMenu = listInboxSuggestions(type("fix te"), CONTEXT);
    expect(partialMenu.highlighted).toBe(0);
    expect(partialMenu.items[0]).toMatchObject({ kind: "text", text: "fix te" });
    expect(partialMenu.items[1]).toMatchObject({ kind: "field", key: "team", label: "team:" });
    expect(partialMenu.items).toHaveLength(2);

    expect(
      listInboxSuggestions(type("team:C"), CONTEXT).items.map(
        (i) => i.kind === "value" && [i.value, i.count],
      ),
    ).toEqual([
      ["Checkout", 9],
      ["Checkout revamp", 2],
    ]);
    expect(
      listInboxSuggestions(type("asks:"), CONTEXT).items.map((i) => i.kind === "value" && i.value),
    ).toEqual(["yes", "no"]);

    const fieldSearch = type("fix te");
    const takenField = takeInboxSuggestion(
      fieldSearch,
      listInboxSuggestions(fieldSearch, CONTEXT).items[1]!,
      CONTEXT,
    );
    expect(takenField.input).toBe("fix team:");
    expect(takenField.open).toEqual({ key: "team", typed: "" });

    const valueSearch = type("fix team:Pay");
    const takenValue = takeInboxSuggestion(
      valueSearch,
      listInboxSuggestions(valueSearch, CONTEXT).items[0]!,
      CONTEXT,
    );
    expect(takenValue.clauses).toEqual([{ key: "team", op: "is", value: "Payments" }]);
    expect(takenValue.input).toBe("fix ");
    expect(takenValue.text).toBe("fix");
  });

  it("adds, removes, and formats search clauses", () => {
    const search = type("team:Payments asks:yes events:>5 ");
    expect(search.clauses).toHaveLength(3);
    expect(removeInboxClause(search, 2).clauses.map((c) => c.key)).toEqual(["team", "asks"]);
    expect(removeInboxClause(search, 0).clauses.map((c) => c.key)).toEqual(["asks", "events"]);
    expect(removeInboxClause(EMPTY_INBOX_SEARCH, -1)).toBe(EMPTY_INBOX_SEARCH);

    const picked = {
      key: "team",
      op: "is",
      value: "Checkout",
      source: "linear",
      connectionId: "c1",
    } as const;
    const added = addInboxClause(type("login "), picked);
    expect(added.clauses).toEqual([picked]);
    expect(added.input).toBe("login ");

    const d = (c: Parameters<typeof describeInboxClause>[0]) => describeInboxClause(c, FIELDS);
    expect(d({ key: "team", op: "is", value: "Checkout" })).toBe("team:Checkout");
    expect(d({ key: "events", op: "over", value: 1000 })).toBe("events:>1000");
    expect(d({ key: "waiting", op: "over", value: 172_800 })).toBe("waiting:>2d");
    expect(d({ key: "waiting", op: "under", value: 5400 })).toBe("waiting:<90m");
    expect(d({ key: "asks", op: "is", value: false })).toBe("asks:no");
  });
});
