import { describe, expect, it } from "vitest";
import type { PluginDetail } from "@hercule/contract";
import { describeOfferAddress, joinOfferedServers, readMcpServerOffers } from "./offers";
import {
  CONNECTIONS,
  LINEAR_PLUGIN,
  OFFERING_PLUGINS,
  SENTRY_HOBBY,
  SENTRY_PLUGIN,
  buildConnection,
  buildServer,
} from "./testing";

describe("MCP server offers", () => {
  it("reads valid mcp-server plugin offers, ignores malformed definitions, and formats offer addresses", () => {
    expect(readMcpServerOffers([SENTRY_PLUGIN, LINEAR_PLUGIN])).toEqual([
      {
        contributionId: "sentry/sentry",
        pluginId: "sentry",
        displayName: "Sentry",
        description: "The Sentry MCP server.",
        connectionType: "sentry/sentry",
        origin: "https://mcp.sentry.example",
        defaultName: "sentry",
      },
      expect.objectContaining({ contributionId: "linear/linear", defaultName: "linear" }),
    ]);

    const broken: PluginDetail = {
      ...SENTRY_PLUGIN,
      contributions: [
        { extensionPoint: "mcp-server", id: "sentry/broken", definition: { displayName: "x" } },
        { extensionPoint: "mcp-server", id: "sentry/text", definition: "not an object" },
      ],
    };
    expect(readMcpServerOffers([broken])).toEqual([]);

    const originCases: Array<[string, string]> = [
      ["https://mcp.sentry.dev", "mcp.sentry.dev"],
      ["https://mcp.example.com:8443", "mcp.example.com:8443"],
      ["http://localhost:3000", "localhost:3000"],
    ];
    for (const [origin, address] of originCases) {
      expect(describeOfferAddress(origin), origin).toBe(address);
    }
  });

  it("joins offered servers to matching connections while ignoring other contributions, URL servers, and unoffered types", () => {
    const joined = joinOfferedServers({
      servers: [SENTRY_HOBBY],
      connections: CONNECTIONS,
      plugins: OFFERING_PLUGINS,
    });
    expect(
      joined.map(({ offer, connection, server }) => [
        offer.contributionId,
        connection.id,
        server?.id ?? null,
      ]),
    ).toEqual([
      ["sentry/sentry", "c-work", null],
      ["sentry/sentry", "c-hobby", "s-hobby"],
      ["linear/linear", "c-linear", null],
    ]);

    const nonMatching = joinOfferedServers({
      servers: [
        buildServer("s-other", "other", "c-work"),
        buildServer("s-url", "docs", "c-work", {
          source: {
            kind: "url",
            url: "https://docs.example/mcp",
            signIn: "none",
            signInOffered: null,
          },
        }),
      ],
      connections: [buildConnection("c-work", "sentry/sentry", "work")],
      plugins: [SENTRY_PLUGIN],
    });
    expect(nonMatching.map(({ server }) => server)).toEqual([null]);

    expect(
      joinOfferedServers({
        servers: [],
        connections: [buildConnection("c-x", "github/github", "x")],
        plugins: OFFERING_PLUGINS,
      }),
    ).toEqual([]);
  });
});
