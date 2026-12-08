/**
 * Tests how the gateway names a session's tools (spec 21 section 3.4): a name
 * is a pure function of the tool, a valid original name stays as it is, every
 * changed name ends in a hash, and the whole name fits behind `mcp__tools__`.
 */
import { describe, expect, it } from "vitest";
import { buildToolName, buildToolNames, findOriginalToolName } from "./tool-names";

/** What is left of 64 characters after the harness's `mcp__tools__`. */
const MAX_NAME_LENGTH = 52;

/** A changed name ends in `_` and six hex characters. */
const CHANGED_ENDING = /_[0-9a-f]{6}$/;

/** Two original names that share a cut prefix and the first 24 bits of their hashes. Found by search. */
const CLASHING_ONE = `${"a".repeat(80)}.1780`;
const CLASHING_OTHER = `${"a".repeat(80)}.3667`;

const buildGatewayToolName = (tool: string, serverName = "sentry"): string =>
  buildToolName({ serverName, tool });

describe("buildToolName", () => {
  it("preserves valid names, hashes punctuation/reserved-endings/long names within 52 chars, and matches pinned hashes", () => {
    // Plain names preserved with mixed case
    expect(buildGatewayToolName("search_issues")).toBe("sentry__search_issues");
    expect(buildGatewayToolName("GetIssue2")).toBe("sentry__GetIssue2");
    expect(buildGatewayToolName("SearchPages")).toBe("sentry__SearchPages");
    expect(buildGatewayToolName("Get_Issue_2")).toBe("sentry__Get_Issue_2");

    // Punctuation, whitespace, empty, hyphens -> underscores + 6-hex SHA-256 of original
    expect(buildGatewayToolName("Search.Pages")).toBe("sentry__Search_Pages_873eaa");
    expect(buildGatewayToolName("Search.Pages", "linear")).toBe("linear__Search_Pages_873eaa");
    expect(buildGatewayToolName("get-issue.details")).toBe("sentry__get_issue_details_437857");
    expect(buildGatewayToolName("h\u00e9llo w\u00f6rld")).toBe("sentry__h_llo_w_rld_a1003f");
    expect(buildGatewayToolName("search-pages")).toBe("sentry__search_pages_f33805");
    expect(buildGatewayToolName("notion-search", "notion")).toBe("notion__notion_search_042031");
    expect(buildGatewayToolName("a b")).toMatch(/^sentry__a_b_[0-9a-f]{6}$/);
    expect(buildGatewayToolName("")).toMatch(CHANGED_ENDING);
    expect(buildGatewayToolName("a.b")).toMatch(CHANGED_ENDING);
    expect(buildGatewayToolName("a.b")).not.toBe(buildGatewayToolName("a b"));
    expect(buildGatewayToolName("search-pages")).not.toBe(buildGatewayToolName("search_pages"));
    for (const tool of ["a-b", "-", "x-y_z", "a.b-c"]) {
      expect(buildGatewayToolName(tool)).not.toContain("-");
    }

    // Reserved _<6 lowercase hex> ending is hashed; uppercase hex is not reserved
    expect(buildGatewayToolName("list_abc123")).toBe("sentry__list_abc123_502c38");
    expect(buildGatewayToolName("list.")).not.toBe(buildGatewayToolName("list_abc123"));
    expect(buildGatewayToolName("list_ABCDEF")).toBe("sentry__list_ABCDEF");

    // Length boundary (52 chars) and truncation with hash
    const room = MAX_NAME_LENGTH - "sentry__".length;
    expect(buildGatewayToolName("a".repeat(room))).toBe(`sentry__${"a".repeat(room)}`);
    expect(buildGatewayToolName("a".repeat(room + 1))).toMatch(CHANGED_ENDING);
    expect(buildGatewayToolName("a".repeat(room + 1)).length).toBeLessThanOrEqual(MAX_NAME_LENGTH);

    const long = "a".repeat(80);
    expect(buildGatewayToolName(`${long}_one`)).toBe(`sentry__${"a".repeat(37)}_e673ba`);
    const pair = [buildGatewayToolName(`${long}_one`), buildGatewayToolName(`${long}_two`)];
    expect(new Set(pair).size).toBe(2);
    for (const name of pair) {
      expect(name.length).toBe(MAX_NAME_LENGTH);
      expect(name).toMatch(/^sentry__a+_[0-9a-f]{6}$/);
    }

    const maxServer = buildGatewayToolName("x".repeat(500), "a".repeat(16));
    expect(maxServer.length).toBeLessThanOrEqual(MAX_NAME_LENGTH);
    expect(maxServer).toMatch(CHANGED_ENDING);
  });
});

describe("buildToolNames", () => {
  it("keeps names independent of siblings, sorts by server/tool, deduplicates repeats, and excludes hash clashes", () => {
    const alone = buildToolNames([{ serverName: "notion", tools: ["search_pages"] }]);
    const crowded = buildToolNames([
      { serverName: "notion", tools: ["search-pages", "search.pages", "search_pages"] },
      { serverName: "linear", tools: ["search_pages"] },
    ]);
    const find = (names: typeof alone, serverName: string, tool: string) =>
      names.named.find((one) => one.serverName === serverName && one.tool === tool)?.name;
    expect(find(alone, "notion", "search_pages")).toBe("notion__search_pages");
    expect(find(crowded, "notion", "search_pages")).toBe("notion__search_pages");
    expect(find(crowded, "notion", "search-pages")).toMatch(/^notion__search_pages_[0-9a-f]{6}$/);
    expect(find(crowded, "notion", "search.pages")).toMatch(/^notion__search_pages_[0-9a-f]{6}$/);
    expect(crowded.leftOut).toEqual([]);

    const ordered = buildToolNames([
      { serverName: "sentry", tools: ["b", "a"] },
      { serverName: "linear", tools: ["z"] },
    ]);
    expect(ordered.named.map((one) => `${one.serverName}/${one.tool}`)).toEqual([
      "linear/z",
      "sentry/a",
      "sentry/b",
    ]);

    const clashing = buildToolNames([
      { serverName: "sentry", tools: ["echo", CLASHING_ONE, CLASHING_OTHER] },
    ]);
    expect(buildGatewayToolName(CLASHING_ONE)).toBe(buildGatewayToolName(CLASHING_OTHER));
    expect(clashing.named.map((one) => one.tool)).toEqual(["echo"]);
    expect(clashing.leftOut).toEqual([
      { serverName: "sentry", tool: CLASHING_ONE },
      { serverName: "sentry", tool: CLASHING_OTHER },
    ]);

    const dedup = buildToolNames([{ serverName: "sentry", tools: ["whoami", "whoami", "echo"] }]);
    expect(dedup.named.map((one) => one.name)).toEqual(["sentry__echo", "sentry__whoami"]);
    expect(dedup.leftOut).toEqual([]);
  });

  it("excludes malformed Unicode names from listing and lookup while accepting surrogate pairs", () => {
    const malformed = "a\uD800b";
    const { named, leftOut } = buildToolNames([
      { serverName: "notion", tools: [malformed, "smile\u{1F600}", "search"] },
    ]);
    expect(named.map((one) => one.tool)).toEqual(["search", "smile\u{1F600}"]);
    expect(leftOut).toEqual([{ serverName: "notion", tool: malformed }]);

    const name = buildToolName({ serverName: "notion", tool: malformed });
    expect(findOriginalToolName("notion", [malformed], name)).toBeUndefined();
    expect(findOriginalToolName("notion", [malformed, "search"], "notion__search")).toBe("search");
  });
});

describe("findOriginalToolName", () => {
  it("resolves listed and duplicated tools, and returns undefined for unlisted or clashing tools", () => {
    const listed = ["search_pages", "search-pages", "search.pages"];
    for (const tool of listed) {
      expect(findOriginalToolName("notion", listed, buildGatewayToolName(tool, "notion"))).toBe(
        tool,
      );
    }
    expect(
      findOriginalToolName(
        "notion",
        ["search-pages"],
        buildGatewayToolName("search_pages", "notion"),
      ),
    ).toBeUndefined();
    expect(
      findOriginalToolName(
        "sentry",
        [CLASHING_ONE, CLASHING_OTHER],
        buildGatewayToolName(CLASHING_ONE),
      ),
    ).toBeUndefined();
    expect(findOriginalToolName("notion", ["twin", "twin"], "notion__twin")).toBe("twin");
  });
});
