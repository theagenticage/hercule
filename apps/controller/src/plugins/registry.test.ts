/**
 * Tests structural invariants of the shipped plugin registry after boot:
 * - every shipped plugin boots active and preserves valid marks;
 * - every MCP server builds its upstream URL on its declared origin;
 * - harness <-> provider cross-references agree in both directions.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { Effect } from "effect";
import type { PluginDetail } from "@hercule/contract";
import { checkPluginMark } from "./mark";
import {
  PluginHost,
  Plugins,
  registry,
  type RegisteredHarness,
  type RegisteredMcpServer,
  type RegisteredProvider,
} from "./index";
import { asUser, buildPluginStack } from "./testing";

const run = <A, E>(body: Effect.Effect<A, E, Plugins | PluginHost>) =>
  Effect.runPromise(body.pipe(Effect.provide(buildPluginStack()), asUser));

let details: ReadonlyArray<PluginDetail>;
let harnesses: ReadonlyArray<RegisteredHarness>;
let providers: ReadonlyArray<RegisteredProvider>;
let mcpServers: ReadonlyArray<RegisteredMcpServer>;

describe("the shipped registry after a boot", () => {
  beforeAll(async () => {
    details = await run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* host.boot(registry);
        harnesses = yield* host.harnesses();
        providers = yield* host.providers();
        mcpServers = yield* host.listMcpServers();
        return yield* Effect.flatMap(Plugins, (plugins) => plugins.query());
      }),
    );
  });

  it("boots every shipped plugin active, validates provider marks, and keeps MCP servers on their declared origin", () => {
    expect(details.map((detail) => detail.id)).toEqual(
      registry.map((plugin) => plugin.manifest.id),
    );
    for (const detail of details) {
      expect(detail.status, detail.id).toEqual({ _tag: "active" });
    }

    for (const provider of providers) {
      const pluginId = provider.id.split("/")[0]!;
      const plugin = registry.find((one) => one.manifest.id === pluginId);
      const checked = checkPluginMark(plugin?.manifest.mark);
      expect(checked.markError, pluginId).toBeUndefined();
      expect(checked.mark?.paths, pluginId).toHaveLength(1);
      expect(details.find((one) => one.id === pluginId)?.mark, pluginId).toEqual(
        plugin?.manifest.mark,
      );
    }

    expect(mcpServers.length).toBeGreaterThan(0);
    for (const server of mcpServers) {
      const { url } = server.buildUpstreamRequest({ credentials: {}, config: {} });
      expect(new URL(url).origin, server.id).toBe(server.origin);
    }
  });

  it("agrees with itself: every provider a harness runs lists that harness, and every harness a provider lists runs it", () => {
    for (const harness of harnesses) {
      for (const support of harness.runs) {
        const provider = providers.find((one) => one.id === support.providerId);
        expect(provider, `${harness.id} runs ${support.providerId}`).toBeDefined();
        for (const { kind } of support.kinds) {
          const declared = provider?.kinds.find((one) => one.id === kind);
          expect(declared?.harnesses, `${support.providerId} kind ${kind}`).toContain(harness.id);
        }
      }
    }
    for (const provider of providers) {
      for (const kind of provider.kinds) {
        for (const harnessId of kind.harnesses) {
          const harness = harnesses.find((one) => one.id === harnessId);
          const kinds = harness?.runs.find((one) => one.providerId === provider.id)?.kinds;
          expect(
            kinds?.map((one) => one.kind),
            `${provider.id} kind ${kind.id}`,
          ).toContain(kind.id);
        }
      }
    }
  });
});
