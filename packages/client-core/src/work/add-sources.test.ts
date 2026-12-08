/**
 * Tests which plugins are sources of the Add sheet, which places narrow a
 * search, and what counts as a pasted link.
 */
import { describe, expect, it } from "vitest";
import type { EntityPlace } from "@hercule/contract";
import { buildPlace } from "./cards.testing";
import { isPastedLink, listAddSources, listScopeOptions, type SourcePlugin } from "./add-sources";

const KIND = {
  word: "relay/issue",
  noun: "Issue",
  card: "compact",
  pace: "fast",
  patience: 24,
} as unknown as SourcePlugin["entityKinds"][number];

const buildPlugin = (id: string, overrides: Partial<SourcePlugin> = {}): SourcePlugin => ({
  id,
  displayName: id,
  enabled: true,
  status: { _tag: "active" },
  entityKinds: [KIND],
  ...overrides,
});

describe("add-sources", () => {
  it("lists active enabled plugins with entity kinds sorted by name and omits inactive or empty ones", () => {
    expect(
      listAddSources([
        buildPlugin("relay", { displayName: "Relay" }),
        buildPlugin("acme", { displayName: "Acme" }),
      ]),
    ).toEqual([
      { id: "acme", name: "Acme" },
      { id: "relay", name: "Relay" },
    ]);

    for (const [label, overrides] of [
      ["a plugin with no entity kinds", { entityKinds: [] }],
      ["a disabled plugin", { enabled: false }],
      ["a plugin that is not running", { status: { _tag: "inactive" } }],
    ] as const) {
      expect(listAddSources([buildPlugin("relay", overrides)]), label).toEqual([]);
    }
  });

  it("lists readable groupable scope options for a source sorted by title", () => {
    const issue: EntityPlace = {
      ref: "relay:issue:1",
      kind: "relay/issue",
      noun: "Issue",
      title: "An issue",
      restricted: false,
    };
    const places = [
      buildPlace("relay:team:web", "Web", { kind: "relay/team", noun: "Team" }),
      buildPlace("relay:project:basket", "Basket rebuild", {
        kind: "relay/project",
        noun: "Project",
      }),
      buildPlace("acme:project:returns", "Returns"),
      issue,
    ];

    expect(listScopeOptions(places, "relay").map((option) => option.label)).toEqual([
      "Basket rebuild (project)",
      "Web (team)",
    ]);
    expect(
      listScopeOptions(
        [buildPlace("relay:team:secret", "Secret", { kind: "relay/team", restricted: true })],
        "relay",
      ),
    ).toEqual([]);
  });

  it("detects pasted http(s) links and rejects plain text or whitespace-containing strings", () => {
    for (const [text, expected] of [
      ["https://github.example/acme/storefront-web/issues/7", true],
      ["  http://linear.example/issue/WEB-301  ", true],
      ["WEB-301", false],
      ["https://github.example/a b", false],
      ["see https://github.example/a", false],
      ["", false],
    ] as const) {
      expect(isPastedLink(text), JSON.stringify(text)).toBe(expected);
    }
  });
});
