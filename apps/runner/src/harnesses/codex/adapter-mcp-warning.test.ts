import { Effect, Logger } from "effect";
import { afterAll, describe, expect, it, onTestFinished } from "vitest";
import { makeCodexAdapter } from "./adapter";
import { createFixtureWatch } from "./fixture-watch.testing";
import {
  buildContext,
  buildScriptedSeam,
  cleanupHomes,
  createCodexHome,
  CWD,
  filterByTag,
  GATEWAY_ENTRY,
  SESSION,
  SPEC,
  THREAD,
} from "./testing";

afterAll(cleanupHomes);

const FEATURE = "mcp_tool_list_changed";

describe("the Codex warning about MCP tool list updates", () => {
  it.each([true, false])(
    "routes only the adapter's own warning to the log (gateway enabled: %s)",
    async (gateway) => {
      const home = createCodexHome();
      const { seam, spawns } = buildScriptedSeam();
      const adapter = makeCodexAdapter(seam);
      const watch = createFixtureWatch();
      watch.record(adapter.events);
      const logged: string[] = [];
      const collecting = Logger.make<unknown, void>(({ logLevel, message }) => {
        if (logLevel === "Warn") logged.push(String(message));
      });
      await Effect.runPromise(
        Effect.provide(
          adapter.startSession(SESSION, SPEC, {
            ...buildContext(home, CWD),
            mcpServers: gateway ? [GATEWAY_ENTRY] : [],
          }),
          Logger.layer([collecting]),
        ),
      );
      onTestFinished(() => Effect.runPromise(adapter.stopSession(SESSION, "stopped")));

      const push = (method: string, message: string) =>
        spawns[0]!.push({ method, params: { threadId: THREAD, message } });
      // Codex combines all enabled features under development in a single warning.
      const buildFeatureWarning = (features: string) =>
        `Under-development features enabled: ${features}. Under-development features are incomplete and may behave unpredictably. To suppress this warning, set \`suppress_unstable_features_warning = true\` in ${home}/codex/config.toml.`;
      const exact = buildFeatureWarning(FEATURE);
      const others = [
        buildFeatureWarning(`${FEATURE}, runtime_metrics`),
        buildFeatureWarning("runtime_metrics"),
        `Under-development features enabled: ${FEATURE}. Failed to refresh tools.`,
      ];
      for (const message of [exact, exact, ...others]) push("warning", message);
      push("guardianWarning", exact);
      push("warning", "Disk is full");
      const warnings = () =>
        filterByTag(watch.seen, "runtime.warning").map((event) => event.message);
      await watch.waitUntil("the warning after the feature notices", () =>
        warnings().includes("Disk is full"),
      );
      expect(warnings()).toEqual([
        ...(gateway ? [] : [exact, exact]),
        ...others,
        exact,
        "Disk is full",
      ]);
      expect(logged.filter((line) => line.includes(FEATURE))).toHaveLength(gateway ? 1 : 0);
    },
  );
});
