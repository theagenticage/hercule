import { describe, expect, it } from "vitest";
import type { McpServer } from "@hercule/contract";
import {
  buildMcpServerViews,
  describeConnectionRowProblem,
  describeReconnect,
  describeRemoveEffect,
  describeServerPageFields,
  describeSignInRow,
  describeSourceChip,
  isCheckDisabled,
} from "./views";
import {
  CONNECTIONS,
  LINEAR,
  OFFERING_PLUGINS,
  SENTRY_HOBBY,
  SENTRY_WORK,
  buildServer,
  buildViews,
} from "./testing";

describe("buildMcpServerViews", () => {
  it("joins servers with connections or URL sources, formats tool counts, and handles missing connections", () => {
    const [work, hobby, linear] = buildViews([SENTRY_WORK, SENTRY_HOBBY, LINEAR]);
    expect(work).toMatchObject({
      pluginId: "sentry",
      account: "work",
      typeName: "Sentry",
      secondLine: "Sentry Connection · 2 tools",
    });
    expect(hobby).toMatchObject({ account: "hobby", typeName: "Sentry" });
    expect(linear).toMatchObject({ pluginId: "linear", account: "acme", typeName: "Linear" });

    const [urlView] = buildViews([
      buildServer("s-url", "docs", "", {
        source: {
          kind: "url",
          url: "https://mcp.docs.example.com/v1",
          signIn: "none",
          signInOffered: null,
        },
      }),
    ]);
    expect(urlView).toMatchObject({
      pluginId: null,
      connection: undefined,
      account: "https://mcp.docs.example.com/v1",
      typeName: "",
      secondLine: "https://mcp.docs.example.com/v1 · 2 tools",
    });

    const [urlChecked, urlUnchecked] = buildViews(
      [
        { tools: [{ name: "a", description: "" }] },
        { tools: [], checkedAt: null, status: "checking" as const },
      ].map((overrides, index) =>
        buildServer(`s-${String(index)}`, "docs", "", {
          source: {
            kind: "url",
            url: "https://docs.example.com:8443/mcp?team=a",
            signIn: "token",
            signInOffered: null,
          },
          ...overrides,
        }),
      ),
    );
    expect(urlChecked?.secondLine).toBe("https://docs.example.com:8443/mcp?team=a · 1 tool");
    expect(urlUnchecked?.secondLine).toBe("https://docs.example.com:8443/mcp?team=a");

    const [one, unchecked] = buildViews([
      buildServer("s-1", "sentry", "c-work", { tools: [{ name: "a", description: "" }] }),
      buildServer("s-2", "sentry", "c-hobby", { tools: [], checkedAt: null, status: "checking" }),
    ]);
    expect(one?.secondLine).toBe("Sentry Connection · 1 tool");
    expect(unchecked?.secondLine).toBe("Sentry Connection");

    const [orphan] = buildMcpServerViews(
      [SENTRY_WORK],
      CONNECTIONS.filter((connection) => connection.id !== "c-work"),
      OFFERING_PLUGINS,
    );
    expect(orphan).toMatchObject({ connection: undefined, account: undefined, typeName: "Sentry" });
  });

  it("maps status words, failing flags, disabled override, check disablement, reconnect, and row problems", () => {
    const views = buildViews(
      (["ready", "checking", "needs-sign-in", "unreachable", "error"] as const).map((status) =>
        buildServer(`s-${status}`, "sentry", "c-work", {
          status,
          statusDetail: `detail ${status}`,
        }),
      ),
    );
    expect(
      views.map((view) => [view.displayStatus, view.statusWord, view.failing, view.statusDetail]),
    ).toEqual([
      ["ready", "ready", false, null],
      ["checking", "checking", false, null],
      ["needs-sign-in", "needs sign-in", true, "detail needs-sign-in"],
      ["unreachable", "unreachable", true, "detail unreachable"],
      ["error", "error", true, "detail error"],
    ]);

    const [offView] = buildViews([
      buildServer("s-off", "sentry", "c-work", { enabled: false, status: "needs-sign-in" }),
    ]);
    expect(offView).toMatchObject({
      displayStatus: "off",
      statusWord: "off",
      failing: false,
      statusDetail: null,
    });

    const [workView] = buildViews([SENTRY_WORK]);
    expect(describeReconnect(workView!)).toEqual({
      connectionId: "c-work",
      label: "Reconnect Sentry · work",
    });
    expect(
      describeReconnect(buildMcpServerViews([SENTRY_WORK], [], OFFERING_PLUGINS)[0]!),
    ).toBeNull();

    const checkCases = [
      ["checking", true],
      ["off", true],
      ["ready", false],
      ["needs-sign-in", false],
      ["unreachable", false],
      ["error", false],
    ] as const;
    for (const [displayStatus, disabled] of checkCases) {
      const status = displayStatus === "off" ? "ready" : displayStatus;
      const [view] = buildViews([{ ...SENTRY_WORK, status, enabled: displayStatus !== "off" }]);
      expect(isCheckDisabled(view!), displayStatus).toBe(disabled);
    }

    expect(
      describeConnectionRowProblem(
        buildViews([
          { ...SENTRY_WORK, status: "needs-sign-in", statusDetail: "revoked 09:12" },
        ])[0]!,
      ),
    ).toBe("needs sign-in");
    expect(
      describeConnectionRowProblem(buildViews([{ ...SENTRY_WORK, status: "unreachable" }])[0]!),
    ).toBeNull();
  });
});

const URL_SERVER = (overrides: Partial<McpServer> = {}) =>
  buildServer("s-docs", "docs", "", {
    source: {
      kind: "url",
      url: "https://docs.example.com/mcp",
      signIn: "token",
      signInOffered: "token",
    },
    ...overrides,
  });

describe("server page descriptions", () => {
  it("describes source chips, address/account fields, and removal effects for URL and plugin servers", () => {
    const [url, plugin] = buildViews([URL_SERVER(), SENTRY_WORK]);

    expect(describeSourceChip(url!)).toBe("Added by URL");
    expect(describeSourceChip(plugin!)).toBe("From the Sentry plugin");
    expect(describeSourceChip(plugin!, "Sentry for teams")).toBe(
      "From the Sentry for teams plugin",
    );

    expect(describeServerPageFields(url!, OFFERING_PLUGINS)).toEqual({
      address: "https://docs.example.com/mcp",
      account: null,
    });
    expect(describeServerPageFields(plugin!, OFFERING_PLUGINS)).toEqual({
      address: "mcp.sentry.example",
      account: "work",
    });
    expect(describeServerPageFields({ ...plugin!, account: undefined }, [])).toEqual({
      address: null,
      account: null,
    });

    expect(describeRemoveEffect(url!)).toBe(
      "Deletes the server and its sign-in. Projects that name it stop naming it.",
    );
    expect(describeRemoveEffect(plugin!)).toBe(
      "Deletes the server. Projects that name it stop naming it. The Connection Sentry · work stays.",
    );
  });

  it("shows a Sign-in row with Replace token… or Sign in again… only while the server holds a sign-in and works", () => {
    const row = (server: McpServer) => describeSignInRow(buildViews([server])[0]!);

    expect(row(URL_SERVER())).toEqual({
      value: "A token",
      action: { kind: "replace-token", label: "Replace token…" },
    });
    expect(row(URL_SERVER({ status: "unreachable" }))?.action).not.toBeNull();
    expect(row(URL_SERVER({ status: "needs-sign-in" }))).toEqual({
      value: "A token",
      action: null,
    });
    expect(
      row(
        URL_SERVER({
          source: {
            kind: "url",
            url: "https://a.example/mcp",
            signIn: "none",
            signInOffered: null,
          },
        }),
      ),
    ).toEqual({ value: "None needed", action: null });
    expect(
      row(
        URL_SERVER({
          status: "needs-sign-in",
          source: {
            kind: "url",
            url: "https://a.example/mcp",
            signIn: "none",
            signInOffered: "oauth",
          },
        }),
      ),
    ).toEqual({ value: "Not signed in", action: null });
    expect(
      row(
        URL_SERVER({
          source: {
            kind: "url",
            url: "https://a.example/mcp",
            signIn: "oauth",
            signInOffered: "oauth",
          },
        }),
      ),
    ).toEqual({ value: "OAuth", action: { kind: "sign-in-again", label: "Sign in again…" } });
    expect(
      row(
        URL_SERVER({
          status: "needs-sign-in",
          source: {
            kind: "url",
            url: "https://a.example/mcp",
            signIn: "oauth",
            signInOffered: "oauth",
          },
        }),
      ),
    ).toEqual({ value: "OAuth", action: null });
    expect(row(SENTRY_WORK)).toBeNull();
  });
});
