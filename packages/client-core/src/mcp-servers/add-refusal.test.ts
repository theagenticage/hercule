import { describe, expect, it } from "vitest";
import type { Connection, PluginDetail } from "@hercule/contract";
import { describeExistsRefusal, describePluginOriginRefusal } from "./add-refusal";
import {
  CONNECTIONS,
  OFFERING_PLUGINS,
  SENTRY_HOBBY_CONNECTION,
  SENTRY_WORK_CONNECTION,
} from "./testing";

describe("describeExistsRefusal", () => {
  it("describes found, reading/unknown, and gone server states", () => {
    expect(describeExistsRefusal("s-docs", { kind: "found", name: "docs" })).toEqual({
      sentence: [
        { text: "You added this server before, as ", code: false },
        { text: "docs", code: true },
        { text: ". One address is one server.", code: false },
      ],
      action: { kind: "open-server", mcpServerId: "s-docs", label: "Open docs" },
    });

    for (const kind of ["reading", "unknown"] as const) {
      expect(describeExistsRefusal("s-docs", { kind }), kind).toEqual({
        sentence: [
          { text: "You added this server before. One address is one server.", code: false },
        ],
        action: { kind: "open-server", mcpServerId: "s-docs", label: "Open server" },
      });
    }

    expect(describeExistsRefusal("s-docs", { kind: "gone" })).toEqual({
      sentence: [
        {
          text: "You added this server before, but it was removed since. Check the server again to add it.",
          code: false,
        },
      ],
      action: null,
    });
  });
});

describe("describePluginOriginRefusal", () => {
  const MESSAGE = "This address is the Sentry plugin's server.";
  const OFFERS =
    "The Sentry plugin already offers this server. It is reached with a Sentry Connection, with no second sign-in, so it is not added by hand.";
  const refusal = (connectionId: string | null) => ({
    contributionId: "sentry/sentry",
    connectionId,
  });
  const describe_ = (
    overrides: {
      plugins?: readonly PluginDetail[] | undefined;
      connections?: readonly Connection[] | undefined;
      connectionId?: string | null;
    } = {},
  ) =>
    describePluginOriginRefusal({
      refusal: refusal("connectionId" in overrides ? overrides.connectionId! : "c-work"),
      message: MESSAGE,
      plugins: "plugins" in overrides ? overrides.plugins : OFFERING_PLUGINS,
      connections: "connections" in overrides ? overrides.connections : CONNECTIONS,
    });
  const withSentry = (patch: Partial<PluginDetail>): PluginDetail[] => [
    { ...OFFERING_PLUGINS[0]!, ...patch },
    OFFERING_PLUGINS[1]!,
  ];

  it("points at the matching connected Connection, falls back to another healthy one, or sends to Connections", () => {
    expect(describe_()).toEqual({
      sentence: [{ text: OFFERS, code: false }],
      action: {
        kind: "open-offer-row",
        contributionId: "sentry/sentry",
        connectionId: "c-work",
        label: "Show Sentry · work",
      },
    });
    expect(
      describe_({
        connections: [
          { ...SENTRY_WORK_CONNECTION, status: "needs-reauth" as const },
          SENTRY_HOBBY_CONNECTION,
        ],
      }),
    ).toMatchObject({ action: { kind: "open-offer-row", connectionId: "c-hobby" } });
    expect(describe_({ connectionId: null })).toMatchObject({
      action: { kind: "open-offer-row", connectionId: "c-work" },
    });

    expect(
      describe_({
        connections: [
          { ...SENTRY_WORK_CONNECTION, status: "disabled" as const },
          { ...SENTRY_HOBBY_CONNECTION, status: "error" as const },
        ],
      }),
    ).toEqual({
      sentence: [
        {
          text: `${OFFERS} The Sentry Connection work needs attention first. Fix it in Settings > Connections, then switch its server on.`,
          code: false,
        },
      ],
      action: { kind: "open-connections", label: "Open Connections" },
    });

    expect(describe_({ connections: [], connectionId: null })).toEqual({
      sentence: [
        {
          text: `${OFFERS} Connect Sentry first in Settings > Connections, then switch its server on.`,
          code: false,
        },
      ],
      action: { kind: "open-connections", label: "Open Connections" },
    });
  });

  it("handles disabled/errored plugins (with and without Plugins settings page) and falls back to controller message when data is missing", () => {
    expect(describe_({ plugins: withSentry({ enabled: false }) })).toEqual({
      sentence: [
        {
          text: `${OFFERS} Switch the Sentry plugin on in Settings > Plugins to use it.`,
          code: false,
        },
      ],
      action: { kind: "open-plugins", label: "Open Plugins" },
    });

    expect(
      describe_({ plugins: withSentry({ status: { _tag: "errored", message: "boom" } }) }),
    ).toEqual({
      sentence: [
        {
          text: `${OFFERS} The Sentry plugin is switched on but did not start. See Settings > Plugins.`,
          code: false,
        },
      ],
      action: { kind: "open-plugins", label: "Open Plugins" },
    });

    const describedWebApp = (patch: Partial<PluginDetail>) =>
      describePluginOriginRefusal({
        refusal: refusal("c-work"),
        message: MESSAGE,
        plugins: withSentry(patch),
        connections: CONNECTIONS,
        pluginsSettings: "web-app",
      });
    expect(describedWebApp({ enabled: false })).toEqual({
      sentence: [
        {
          text: `${OFFERS} Switch the Sentry plugin on in Settings > Plugins in the web app to use it.`,
          code: false,
        },
      ],
      action: null,
    });
    expect(describedWebApp({ status: { _tag: "errored", message: "boom" } })).toMatchObject({
      sentence: [
        { text: expect.stringContaining("See Settings > Plugins in the web app.") as string },
      ],
      action: null,
    });

    const fallbackCases: Array<
      [
        string,
        {
          plugins?: readonly PluginDetail[] | undefined;
          connections?: readonly Connection[] | undefined;
        },
      ]
    > = [
      ["the plugins are not read", { plugins: undefined }],
      ["the Connections are not read", { connections: undefined }],
      ["the plugin is gone", { plugins: [OFFERING_PLUGINS[1]!] }],
      ["the plugin no longer offers the server", { plugins: withSentry({ contributions: [] }) }],
    ];
    for (const [label, overrides] of fallbackCases) {
      expect(describe_(overrides), label).toEqual({
        sentence: [{ text: MESSAGE, code: false }],
        action: null,
      });
    }
  });
});
