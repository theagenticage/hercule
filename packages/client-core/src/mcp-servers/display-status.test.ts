import { describe, expect, it } from "vitest";
import type { McpServer } from "@hercule/contract";
import { decideDisplayStatus, needsSignIn } from "./display-status";
import { MCP_SERVER_STATUS_FACTS } from "./status";
import { buildServer } from "./testing";

const STATUSES: readonly McpServer["status"][] = [
  "ready",
  "checking",
  "needs-sign-in",
  "unreachable",
  "error",
];

describe("needsSignIn", () => {
  it("agrees with MCP_SERVER_STATUS_FACTS across all status/enabled combinations and is false when disabled", () => {
    for (const status of STATUSES) {
      for (const enabled of [true, false]) {
        const server = buildServer("s-1", "sentry", "c-1", { status, enabled });
        expect(needsSignIn(server), `${status} enabled=${String(enabled)}`).toBe(
          MCP_SERVER_STATUS_FACTS[decideDisplayStatus(server)].needsSignIn,
        );
      }
    }
    expect(
      needsSignIn(buildServer("s-1", "sentry", "c-1", { status: "needs-sign-in", enabled: false })),
    ).toBe(false);
  });
});
