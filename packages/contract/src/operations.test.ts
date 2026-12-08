/**
 * Tests which operations `canCarrySecrets` reports as able to carry a
 * credential or a secret value in their input.
 */
import { describe, expect, it } from "vitest";
import { canCarrySecrets, type OperationId } from "./operations";

describe("canCarrySecrets", () => {
  it("reports operations that carry secrets, credentials, passwords, or MCP tokens, and excludes others", () => {
    const secretCarrying: ReadonlyArray<OperationId> = [
      "secret.set",
      "apiKey.create",
      "runner.update",
      "connection.create",
      "auth.login",
      "setup.complete",
      "mcpServer.create",
      "mcpServer.setToken",
      "mcpServer.finishSignIn",
    ];
    for (const id of secretCarrying) {
      expect(canCarrySecrets(id), id).toBe(true);
    }

    const nonSecret: ReadonlyArray<OperationId> = [
      "mcpServer.update",
      "mcpServer.check",
      "mcpServer.startSignIn",
      "task.delete",
      "session.input",
      "profile.update",
    ];
    for (const id of nonSecret) {
      expect(canCarrySecrets(id), id).toBe(false);
    }
  });
});
