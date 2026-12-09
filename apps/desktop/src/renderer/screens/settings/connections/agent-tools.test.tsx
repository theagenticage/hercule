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

describe("agent-tools", () => {
  it("maps each server state to its tone and serverId", () => {
    expect(describeAgentTools(sentryWorkRow([]))).toMatchObject({ tone: "off", serverId: null });
    expect(
      describeAgentTools(
        sentryWorkRow([{ ...SENTRY_WORK, enabled: false, status: "needs-sign-in" }]),
      ),
    ).toMatchObject({ tone: "off", serverId: SENTRY_WORK.id });
    expect(describeAgentTools(sentryWorkRow([SENTRY_WORK]))).toMatchObject({
      tone: "on",
      serverId: SENTRY_WORK.id,
    });
    expect(
      describeAgentTools(sentryWorkRow([{ ...SENTRY_WORK, status: "checking" }])),
    ).toMatchObject({ tone: "on", serverId: SENTRY_WORK.id });
    expect(
      describeAgentTools(sentryWorkRow([{ ...SENTRY_WORK, status: "needs-sign-in" }])),
    ).toMatchObject({ tone: "fail", serverId: SENTRY_WORK.id });
  });

  it("groups offered server notes by connectionId including multiple offers per connection", () => {
    const map = mapAgentToolsByConnection(buildOffered([SENTRY_HOBBY]));
    expect([...map.keys()].toSorted()).toEqual(
      [LINEAR_CONNECTION.id, SENTRY_HOBBY_CONNECTION.id, SENTRY_WORK_CONNECTION.id].toSorted(),
    );
    expect(map.get(SENTRY_HOBBY_CONNECTION.id)?.map((note) => note.serverId)).toEqual([
      SENTRY_HOBBY.id,
    ]);
    expect(map.get(SENTRY_WORK_CONNECTION.id)?.map((note) => note.serverId)).toEqual([null]);

    const [offered] = buildOffered([SENTRY_WORK]);
    const second = { ...offered!, offer: { ...offered!.offer, contributionId: "sentry/second" } };
    const multi = mapAgentToolsByConnection([offered!, { ...second, server: null }]);
    expect(multi.get(SENTRY_WORK_CONNECTION.id)?.map((note) => note.text)).toEqual([
      "agent tools on",
      "agent tools off",
    ]);
  });
});
