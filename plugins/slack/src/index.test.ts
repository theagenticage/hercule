/**
 * Tests what the Slack plugin adds to the catalog: the capabilities it asks
 * for, and the connection type, event source and MCP server it registers.
 */
import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import type {
  ConnectionTypeContribution,
  EventSourceContribution,
  McpServerContribution,
  RegistrationHost,
} from "@hercule/plugin-host";
import { slack } from "./index";

/** Runs `register` and returns everything the plugin contributed. */
const collectContributions = async () => {
  const types: Array<ConnectionTypeContribution> = [];
  const mcpServers: Array<McpServerContribution> = [];
  const eventSources: Array<EventSourceContribution> = [];
  const host: RegistrationHost = {
    connections: {
      registerType: (contribution) => Effect.sync(() => void types.push(contribution)),
    },
    eventSources: {
      register: (contribution) => Effect.sync(() => void eventSources.push(contribution)),
    },
    workflowActions: { register: () => Effect.die("the plugin registers no workflow actions") },
    mcpServers: {
      register: (contribution) => Effect.sync(() => void mcpServers.push(contribution)),
    },
  };
  await Effect.runPromise(slack.register(host));
  return { types, mcpServers, eventSources };
};

describe("what the slack plugin registers", () => {
  it("contributes one type with a redirect flow through an app created at setup", async () => {
    const { types } = await collectContributions();

    expect(types).toHaveLength(1);
    expect(types[0]).toMatchObject({
      type: "slack",
      displayName: "Slack",
      setup: [expect.objectContaining({ kind: "checklist" }), { kind: "oauth" }],
      oauth: {
        authorizationUrl: "https://slack.com/oauth/v2_user/authorize",
        tokenUrl: "https://slack.com/api/oauth.v2.user.access",
        resource: "https://mcp.slack.com",
        transientErrors: [
          "internal_error",
          "service_unavailable",
          "fatal_error",
          "request_timeout",
          "ratelimited",
        ],
        publicClient: {
          createdAtSetup: {
            fields: [{ name: "configurationToken", secret: true }],
          },
          redirectUris: [
            "http://127.0.0.1/oauth/callback",
            "http://localhost/oauth/callback",
            "http://127.0.0.1/callback",
          ],
        },
      },
    });
    expect(types[0]?.createOAuthClient).toBeDefined();
  });

  it("tells a user in a workspace with app approval what to do, in the setup checklist", async () => {
    const { types } = await collectContributions();

    const checklist = types[0]?.setup.find((step) => step.kind === "checklist");

    expect(checklist?.kind === "checklist" && checklist.markdown).toContain(
      "If Slack says an admin must approve the app, ask them right away. If they approve it within 10 minutes, open Slack's page again from here and finish. A slower approval is not supported yet.",
    );
  });

  it("contributes an event source on the slack type that polls one feed, and asks for what it needs", async () => {
    const { eventSources } = await collectContributions();

    expect(slack.manifest.capabilities).toEqual(
      expect.arrayContaining(["event-sources", "events", "entities"]),
    );
    expect(eventSources).toHaveLength(1);
    expect(eventSources[0]).toMatchObject({
      id: "slack",
      connectionType: "slack/slack",
      feeds: { messages: { defaultIntervalSeconds: 120, minIntervalSeconds: 60 } },
    });
    expect(Object.keys(eventSources[0]!.kinds)).toEqual([
      "slack.mentioned",
      "slack.direct-message",
      "slack.replied",
    ]);
    expect(eventSources[0]!.entityKinds?.map((kind) => kind.word)).toEqual([
      "thread",
      "conversation",
    ]);
    expect(eventSources[0]!.signalKinds?.map((kind) => kind.word)).toEqual([
      "mention",
      "direct-message",
    ]);
  });
});
