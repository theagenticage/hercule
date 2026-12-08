/** Tests the words about an External Entity that Work and the Inbox share. */
import { describe, expect, it } from "vitest";
import { formatTargetDate, readEntityPluginId } from "./entity-words";

describe("entity-words", () => {
  it("extracts plugin ids from entity kinds and formats target dates in UTC", () => {
    for (const [kind, pluginId] of [
      ["acme/ticket", "acme"],
      ["quayside/purchase-order", "quayside"],
      ["unqualified", "unqualified"],
    ] as const) {
      expect(readEntityPluginId(kind), kind).toBe(pluginId);
    }

    for (const [at, words] of [
      ["2026-11-14T00:00:00.000Z", "14 Nov"],
      ["2026-03-05T23:59:00.000Z", "5 Mar"],
    ] as const) {
      expect(formatTargetDate(at), at).toBe(words);
    }
  });
});
