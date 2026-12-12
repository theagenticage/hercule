/**
 * Tests what the Slack plugin adds to the catalog: the capabilities it asks
 * for, its two connection types, the event source and the MCP server.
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
  it("contributes the Slack type with a redirect flow through an app created at setup", async () => {
    const { types } = await collectContributions();
    const forAgents = types.find((type) => type.type === "slack");

    expect(forAgents).toMatchObject({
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
    expect(forAgents?.createOAuthClient).toBeDefined();
  });

  it("tells a user in a workspace with app approval what to do, in the setup checklist", async () => {
    const { types } = await collectContributions();

    const checklist = types
      .find((type) => type.type === "slack")
      ?.setup.find((step) => step.kind === "checklist");

    expect(checklist?.kind === "checklist" && checklist.markdown).toContain(
      "If Slack says an admin must approve the app, ask them right away. If they approve it within 10 minutes, open Slack's page again from here and finish. A slower approval is not supported yet.",
    );
  });

  it("puts the event source on the Slack mentions type, so the Slack type for agents receives nothing", async () => {
    const { eventSources } = await collectContributions();

    expect(slack.manifest.capabilities).toEqual(
      expect.arrayContaining(["event-sources", "events", "entities"]),
    );
    expect(eventSources.map(({ connectionType }) => connectionType)).toEqual(["slack/mentions"]);
  });

  it("raises each signal from, and ends it with, event kinds its source declares", async () => {
    const { eventSources } = await collectContributions();

    for (const source of eventSources) {
      const declared = Object.keys(source.kinds);
      for (const kind of source.signalKinds ?? []) {
        expect(declared).toEqual(expect.arrayContaining([...kind.from]));
        expect(declared).toEqual(
          expect.arrayContaining((kind.ends ?? []).map(({ eventKind }) => eventKind)),
        );
      }
    }
  });
});
