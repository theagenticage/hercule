import { describe, expect, it } from "vitest";
import { Effect, Schema } from "effect";
import { HOST_API, PLUGIN_CAPABILITIES, PluginManifest } from "./manifest";

const configSchema = Schema.Struct({});

const manifest = {
  id: "fixture",
  displayName: "Fixture Plugin",
  hostApi: HOST_API,
  capabilities: ["harnesses"],
  configSchema,
};

const decode = (input: unknown) =>
  Effect.runSyncExit(Schema.decodeUnknownEffect(PluginManifest)(input))._tag;

/** A copy of `manifest` without `key`, for asserting a field is required. */
const omitKey = (key: string) => {
  const copy: Record<string, unknown> = { ...manifest };
  delete copy[key];
  return copy;
};

describe("the host API version", () => {
  it("is 11", () => {
    expect(HOST_API).toBe(11);
  });
});

describe("the plugin manifest", () => {
  it("decodes identity, host API, capabilities and the config schema", () => {
    const decoded = Effect.runSync(
      Schema.decodeUnknownEffect(PluginManifest)({
        ...manifest,
        capabilities: ["harnesses", "kv"],
      }),
    );

    expect(decoded.id).toBe("fixture");
    expect(decoded.displayName).toBe("Fixture Plugin");
    expect(decoded.hostApi).toBe(HOST_API);
    expect(decoded.capabilities).toEqual(["harnesses", "kv"]);
    // The schema is passed as the same value the plugin wrote, not a copy: the
    // host derives the JSON Schema from this object.
    expect(decoded.configSchema).toBe(configSchema);
  });

  it("rejects a manifest missing any required field", () => {
    for (const key of ["id", "displayName", "hostApi", "capabilities", "configSchema"]) {
      expect(decode(omitKey(key)), key).toBe("Failure");
    }
  });

  it("accepts declared capabilities and rejects unknown ones", () => {
    expect(decode({ ...manifest, capabilities: PLUGIN_CAPABILITIES })).toBe("Success");
    for (const capability of ["storage", "workflowActions", "provider", ""]) {
      expect(decode({ ...manifest, capabilities: [capability] }), capability).toBe("Failure");
      expect(decode({ ...manifest, capabilities: ["harnesses", capability] }), capability).toBe(
        "Failure",
      );
    }
  });

  it("rejects a non-integer hostApi or non-Schema configSchema", () => {
    expect(decode({ ...manifest, hostApi: "1" })).toBe("Failure");
    expect(decode({ ...manifest, configSchema: "not a schema" })).toBe("Failure");
  });

  // The id is the namespace for the plugin's KV keys, its secrets and its
  // contribution ids, and it goes into the associated data that binds a secret
  // to its owner, so anything but a plain slug makes one of those ambiguous.
  it("accepts plain slug ids and rejects invalid ids", () => {
    for (const id of ["claude-code", "pi", "gh2"]) {
      expect(decode({ ...manifest, id }), `accept ${id}`).toBe("Success");
    }
    for (const id of ["", "Claude", "a|b", "a b", "-lead", "trail-", "a--b", "a_b", "a/b"]) {
      expect(decode({ ...manifest, id }), `reject ${JSON.stringify(id)}`).toBe("Failure");
    }
  });
});
