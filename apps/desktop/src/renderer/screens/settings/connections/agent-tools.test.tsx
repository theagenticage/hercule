/**
 * Tests the words and the target of a Connection's "agent tools" note, one
 * for each state its server can be in.
 */
import { describe, expect, it } from "vitest";
import { joinOfferedServers, type OfferedServer } from "@hercule/client-core/mcp-servers";
import {
  OFFERING_CONNECTIONS,
  OFFERING_PLUGINS,
  SENTRY_HOBBY,
  SENTRY_WORK,
  SENTRY_HOBBY_CONNECTION,
  SENTRY_WORK_CONNECTION,
  LINEAR_CONNECTION,
} from "../mcp-servers/mcp-servers.testing";
import { describeAgentTools, mapAgentToolsByConnection } from "./agent-tools";

/** Returns what the fixture Connections offer when the servers are `servers`. */
const buildOffered = (servers: Parameters<typeof joinOfferedServers>[0]["servers"]) =>
  joinOfferedServers({
    servers,
    connections: OFFERING_CONNECTIONS,
    plugins: OFFERING_PLUGINS,
  });

const sentryWorkRow = (
  servers: Parameters<typeof joinOfferedServers>[0]["servers"],
): OfferedServer =>
  buildOffered(servers).find(({ connection }) => connection.id === SENTRY_WORK_CONNECTION.id)!;

describe("describeAgentTools", () => {
  it.each([
    ["no server record", [], "off", null],
    [
      "a disabled server",
      [{ ...SENTRY_WORK, enabled: false, status: "needs-sign-in" as const }],
      "off",
      SENTRY_WORK.id,
    ],
    ["a ready server", [SENTRY_WORK], "on", SENTRY_WORK.id],
    ["a checking server", [{ ...SENTRY_WORK, status: "checking" as const }], "on", SENTRY_WORK.id],
    [
      "a failing server",
      [{ ...SENTRY_WORK, status: "needs-sign-in" as const }],
      "fail",
      SENTRY_WORK.id,
    ],
  ] as const)("maps %s to tone %s and its serverId", (_label, servers, tone, serverId) => {
    expect(describeAgentTools(sentryWorkRow(servers))).toMatchObject({ tone, serverId });
  });
});

describe("mapAgentToolsByConnection", () => {
  it("holds one entry for each Connection that has an offer, by the Connection's id", () => {
    const map = mapAgentToolsByConnection(buildOffered([SENTRY_HOBBY]));

    expect([...map.keys()].toSorted()).toEqual(
      [LINEAR_CONNECTION.id, SENTRY_HOBBY_CONNECTION.id, SENTRY_WORK_CONNECTION.id].toSorted(),
    );
    expect(map.get(SENTRY_HOBBY_CONNECTION.id)?.map((note) => note.serverId)).toEqual([
      SENTRY_HOBBY.id,
    ]);
    expect(map.get(SENTRY_WORK_CONNECTION.id)?.map((note) => note.serverId)).toEqual([null]);
  });

  it("holds one note for each server a Connection's plugins offer", () => {
    const [offered] = buildOffered([SENTRY_WORK]);
    const second = { ...offered!, offer: { ...offered!.offer, contributionId: "sentry/second" } };

    const map = mapAgentToolsByConnection([offered!, { ...second, server: null }]);

    expect(map.get(SENTRY_WORK_CONNECTION.id)?.map((note) => note.text)).toEqual([
      "agent tools on",
      "agent tools off",
    ]);
  });
});
