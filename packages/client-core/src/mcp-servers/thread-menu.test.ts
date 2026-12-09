import { describe, expect, it } from "vitest";
import type { McpServer } from "@hercule/contract";
import { buildServerPicker, buildThreadServerMenu, orderMenuNames } from "./thread-menu";
import { LINEAR, SENTRY_HOBBY, SENTRY_WORK, buildServer, buildViews } from "./testing";

const buildMenu = (
  views: ReturnType<typeof buildViews>,
  mcpServerIds: string[],
  order = orderMenuNames(views, mcpServerIds),
  rememberedAccounts: Record<string, string> = {},
) => buildThreadServerMenu({ views, mcpServerIds, order, rememberedAccounts });

/** Returns `count` ready servers named `tool01`, `tool02`, ... */
const buildManyServers = (count: number) =>
  Array.from({ length: count }, (_, index) => {
    const name = `tool${String(index + 1).padStart(2, "0")}`;
    return buildServer(`s-${name}`, name, "c-linear");
  });

describe("orderMenuNames and buildThreadServerMenu", () => {
  const VIEWS = buildViews([LINEAR, SENTRY_WORK, SENTRY_HOBBY]);

  it("orders thread names first, excludes switched-off-only names unless owned, and deduplicates multi-account names", () => {
    const views = buildViews([
      buildServer("s-a", "alpha", "c-linear"),
      buildServer("s-b", "bravo", "c-linear"),
      buildServer("s-c", "charlie", "c-linear"),
    ]);
    expect(orderMenuNames(views, ["s-c"])).toEqual(["charlie", "alpha", "bravo"]);

    const withOff = buildViews([
      buildServer("s-a", "alpha", "c-linear", { enabled: false }),
      buildServer("s-b", "bravo", "c-linear", { enabled: false }),
      LINEAR,
    ]);
    expect(orderMenuNames(withOff, [])).toEqual(["linear"]);
    expect(orderMenuNames(withOff, ["s-b"])).toEqual(["bravo", "linear"]);
    expect(orderMenuNames(buildViews([SENTRY_WORK, SENTRY_HOBBY]), [])).toEqual(["sentry"]);
  });

  it("builds rows with account grouping, remembered accounts, sign-in notes, URL sign-in, and disabled filtering", () => {
    const { rows } = buildMenu(VIEWS, ["s-work"]);
    expect(rows.map((row) => row.name)).toEqual(["sentry", "linear"]);
    expect(rows[0]).toMatchObject({ on: true, note: null, signIn: null });
    expect(rows[0]?.shown.server.id).toBe("s-work");
    expect(rows[0]?.accounts.map((view) => view.server.id)).toEqual(["s-hobby", "s-work"]);

    const sentry = (remembered: Record<string, string>) =>
      buildMenu(VIEWS, [], undefined, remembered).rows.find((row) => row.name === "sentry");
    expect(sentry({})).toMatchObject({ on: false });
    expect(sentry({})?.shown.server.id).toBe("s-hobby");
    expect(sentry({ sentry: "s-work" })?.shown.server.id).toBe("s-work");

    const needsSignIn = buildViews([
      buildServer("s-work", "sentry", "c-work", { status: "needs-sign-in" }),
    ]);
    expect(buildMenu(needsSignIn, ["s-work"]).rows[0]).toMatchObject({
      on: true,
      note: "on, joins once you sign in",
      signIn: { kind: "reconnect", connectionId: "c-work", label: "Reconnect Sentry · work" },
    });
    expect(buildMenu(needsSignIn, []).rows[0]).toMatchObject({ on: false, note: "needs sign-in" });

    const withDisabled = buildViews([
      LINEAR,
      buildServer("s-work", "sentry", "c-work", { enabled: false }),
    ]);
    expect(buildMenu(withDisabled, [], ["sentry", "linear"]).rows.map((row) => row.name)).toEqual([
      "linear",
    ]);
    expect(
      buildMenu(withDisabled, ["s-work"], ["sentry", "linear"]).rows.map((row) => row.name),
    ).toEqual(["sentry", "linear"]);

    const urlToken = buildViews([
      buildUrlServer("s-docs", "https://docs.example.com/mcp", { status: "needs-sign-in" }),
    ]);
    expect(buildMenu(urlToken, ["s-docs"]).rows[0]).toMatchObject({
      on: true,
      note: "on, joins once you sign in",
      signIn: { kind: "sign-in", mcpServerId: "s-docs", label: "Sign in…" },
    });

    const urlOauth = buildViews([
      buildUrlServer("s-docs", "https://docs.example.com/mcp", {
        status: "needs-sign-in",
        source: {
          kind: "url",
          url: "https://docs.example.com/mcp",
          signIn: "none",
          signInOffered: "oauth",
        },
      }),
    ]);
    expect(buildMenu(urlOauth, []).rows[0]?.signIn).toEqual({
      kind: "sign-in",
      mcpServerId: "s-docs",
      label: "Sign in…",
    });
  });

  it("caps menu at 8 rows (or owned count when >8), keeps live order on toggles, appends gained names, and drops deleted ones", () => {
    const tenPlusOff = buildViews([
      ...buildManyServers(9),
      buildServer("s-off", "zulu", "c-linear", { enabled: false }),
    ]);
    const capped = buildMenu(tenPlusOff, []);
    expect(capped.rows).toHaveLength(8);
    expect(capped.moreCount).toBe(2);

    const tenServers = buildManyServers(10);
    const tenViews = buildViews(tenServers);
    const nineIds = tenServers.slice(0, 9).map((server) => server.id);
    const nineOwned = buildMenu(tenViews, nineIds);
    expect(nineOwned.rows).toHaveLength(9);
    expect(nineOwned.moreCount).toBe(1);

    const nineOrder = orderMenuNames(tenViews, nineIds);
    const afterOff = buildMenu(
      tenViews,
      nineIds.filter((id) => id !== "s-tool03"),
      nineOrder,
    );
    expect(afterOff.rows.map((row) => row.name)).toEqual(
      nineOrder.filter((name) => name !== "tool03").slice(0, 8),
    );

    const gainedViews = buildViews([LINEAR, SENTRY_WORK, buildServer("s-new", "zulu", "c-linear")]);
    const gained = buildMenu(gainedViews, ["s-new"], ["sentry", "linear"]);
    expect(gained.rows.map((row) => row.name)).toEqual(["sentry", "linear", "zulu"]);
    expect(gained.rows.at(-1)?.on).toBe(true);

    const emptyOrder = orderMenuNames(tenViews, []);
    const fromPicker = buildMenu(tenViews, ["s-tool10"], emptyOrder);
    expect(fromPicker.rows.map((row) => row.name)).toContain("tool10");
    expect(fromPicker.rows).toHaveLength(8);
    expect(fromPicker.moreCount).toBe(2);

    const nineWithNew = buildViews([
      ...buildManyServers(8),
      buildServer("s-new", "zulu", "c-linear"),
    ]);
    const newOwned = buildMenu(
      nineWithNew,
      ["s-new"],
      orderMenuNames(nineWithNew, []).filter((name) => name !== "zulu"),
    );
    expect(newOwned.rows).toHaveLength(8);
    expect(newOwned.rows.map((row) => row.name)).toContain("zulu");

    const orderBeforeDelete = orderMenuNames(buildViews([LINEAR, SENTRY_WORK]), []);
    expect(
      buildMenu(buildViews([LINEAR]), [], orderBeforeDelete).rows.map((row) => row.name),
    ).toEqual(["linear"]);
  });
});

/** A server added by URL, named `docs`, at `url`. */
const buildUrlServer = (id: string, url: string, overrides: Partial<McpServer> = {}) =>
  buildServer(id, "docs", "", {
    source: { kind: "url", url, signIn: "token", signInOffered: "token" },
    ...overrides,
  });

describe("buildServerPicker", () => {
  const VIEWS = buildViews([
    LINEAR,
    SENTRY_WORK,
    SENTRY_HOBBY,
    buildServer("s-off", "alpha", "c-linear", { enabled: false }),
  ]);
  const build = (overrides: Partial<Parameters<typeof buildServerPicker>[0]> = {}) =>
    buildServerPicker({
      views: VIEWS,
      mcpServerIds: [],
      order: [],
      rememberedAccounts: {},
      filter: "",
      ...overrides,
    });

  it("orders rows, formats secondLine for connections and URL servers, and maps status words", () => {
    expect(build({ order: ["sentry"] }).rows.map((row) => row.name)).toEqual([
      "sentry",
      "linear",
      "alpha",
    ]);
    expect(build().rows.map((row) => [row.name, row.secondLine, row.statusWord])).toEqual([
      ["linear", "Linear Connection", null],
      ["sentry", "Sentry Connection · 2 accounts", null],
      ["alpha", "Linear Connection", "off"],
    ]);

    const twoUrls = buildViews([
      buildUrlServer("s-a", "https://mcp.example.com/team-a"),
      buildUrlServer("s-b", "https://mcp.example.com/team-b"),
    ]);
    const urlPicker = build({ views: twoUrls, rememberedAccounts: { docs: "s-b" } });
    expect(urlPicker.rows).toHaveLength(1);
    expect(urlPicker.rows[0]?.secondLine).toBe("https://mcp.example.com/team-b · 2 accounts");
    expect(urlPicker.rows[0]?.accounts.map((view) => view.account)).toEqual([
      "https://mcp.example.com/team-a",
      "https://mcp.example.com/team-b",
    ]);
    expect(build({ views: twoUrls, filter: "team-b" }).rows).toHaveLength(1);

    const loneAndConn = buildViews([
      buildUrlServer("s-docs", "https://docs.example.com/mcp"),
      buildServer("s-work", "sentry", "c-work"),
    ]);
    expect(build({ views: loneAndConn }).rows.map((row) => [row.name, row.secondLine])).toEqual([
      ["docs", "https://docs.example.com/mcp"],
      ["sentry", "Sentry Connection"],
    ]);

    const mixed = buildViews([
      buildServer("s-work", "docs", "c-work"),
      buildUrlServer("s-docs", "https://docs.example.com/mcp"),
    ]);
    expect(build({ views: mixed, mcpServerIds: ["s-docs"] }).rows[0]?.secondLine).toBe(
      "https://docs.example.com/mcp · 2 accounts",
    );
    expect(build({ views: mixed, mcpServerIds: ["s-work"] }).rows[0]?.secondLine).toBe(
      "Sentry Connection · 2 accounts",
    );

    const statusCases = [
      ["ready", null],
      ["checking", null],
      ["needs-sign-in", "needs sign-in"],
      ["unreachable", "unreachable"],
      ["error", "error"],
    ] as const;
    for (const [status, word] of statusCases) {
      expect(
        build({ views: buildViews([buildServer("s-one", "linear", "c-linear", { status })]) })
          .rows[0]?.statusWord,
        status,
      ).toBe(word);
    }
  });

  it("tracks chosen counts, remembered accounts, case-insensitive filtering, and showsFilter threshold", () => {
    const picker = build({ mcpServerIds: ["s-hobby", "s-linear"] });
    expect(picker.chosenCount).toBe(2);
    expect(picker.rows.find((row) => row.name === "sentry")).toMatchObject({ chosen: true });
    expect(picker.rows.find((row) => row.name === "sentry")?.shown.server.id).toBe("s-hobby");

    expect(
      build({ rememberedAccounts: { sentry: "s-work" } }).rows.find((row) => row.name === "sentry")
        ?.shown.server.id,
    ).toBe("s-work");

    const filtered = build({ mcpServerIds: ["s-linear"], filter: " WORK " });
    expect(filtered.rows.map((row) => row.name)).toEqual(["sentry"]);
    expect(filtered.chosenCount).toBe(1);
    expect(build({ filter: "lin" }).rows.map((row) => row.name)).toEqual(["linear"]);

    expect(build().showsFilter).toBe(false);
    expect(build({ views: buildViews(buildManyServers(8)) }).showsFilter).toBe(false);
    expect(build({ views: buildViews(buildManyServers(9)) }).showsFilter).toBe(true);
  });
});
