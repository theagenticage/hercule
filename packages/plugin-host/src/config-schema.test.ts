import { describe, expect, it } from "vitest";
import { Result, Schema } from "effect";
import { deriveConfigJsonSchema, listChoiceFields } from "./config-schema";

const supported = Schema.Struct({
  token: Schema.String.annotate({ title: "API token", description: "Used for every call" }),
  nickname: Schema.optionalKey(Schema.String.annotate({ description: "Optional nickname" })),
  ratio: Schema.Finite.annotate({ title: "Ratio" }),
  count: Schema.Int,
  enabled: Schema.Boolean,
  mode: Schema.Literals(["a", "b", "c"]).annotate({ title: "Mode" }),
  tags: Schema.Array(Schema.String).annotate({ description: "Tags" }),
});

const Inner = Schema.Struct({ host: Schema.String });
const IdentifiedInner = Schema.Struct({ host: Schema.String }).annotate({ identifier: "Inner" });

const unsupported: ReadonlyArray<readonly [string, Schema.Top, string]> = [
  ["a nested struct", Schema.Struct({ token: Schema.String, server: Inner }), "server"],
  ["an array of structs", Schema.Struct({ servers: Schema.Array(Inner) }), "servers"],
  // Schema.Number emits an anyOf with the Infinity/NaN strings; Schema.Finite
  // is the one authors must use.
  ["Schema.Number", Schema.Struct({ ratio: Schema.Number }), "ratio"],
  // Schema.optional adds a null branch; Schema.optionalKey does not.
  ["Schema.optional", Schema.Struct({ nickname: Schema.optional(Schema.String) }), "nickname"],
  ["an identified inner schema", Schema.Struct({ server: IdentifiedInner }), "server"],
];

describe("deriveConfigJsonSchema", () => {
  it("derives an object schema from a flat supported struct", () => {
    const result = deriveConfigJsonSchema(supported);

    expect(Result.isSuccess(result)).toBe(true);
    if (!Result.isSuccess(result)) return;

    expect(result.success.type).toBe("object");
    expect(result.success.properties).toEqual({
      token: { type: "string", title: "API token", description: "Used for every call" },
      nickname: { type: "string", description: "Optional nickname" },
      ratio: { type: "number", title: "Ratio" },
      // `Schema.Int` is a safe integer, and the derived schema now says so.
      count: { type: "integer", minimum: -9007199254740991, maximum: 9007199254740991 },
      enabled: { type: "boolean" },
      mode: { type: "string", enum: ["a", "b", "c"], title: "Mode" },
      tags: { type: "array", items: { type: "string" }, description: "Tags" },
    });
    // The optional key is the one missing from `required`.
    expect(result.success.required).toEqual(["token", "ratio", "count", "enabled", "mode", "tags"]);
  });

  it("rejects unsupported schema shapes, with the property in the message", () => {
    for (const [label, schema, property] of unsupported) {
      const result = deriveConfigJsonSchema(schema);
      expect(Result.isFailure(result), label).toBe(true);
      if (!Result.isFailure(result)) continue;
      expect(result.failure._tag, label).toBe("UnsupportedConfigSchema");
      expect(result.failure.message, label).toContain(property);
    }
  });

  // Every plugin with nothing to configure uses this shape, and Effect derives
  // it as "anything but null" rather than as an empty object schema.
  it("accepts a struct with no properties", () => {
    const result = deriveConfigJsonSchema(Schema.Struct({}));

    expect(Result.isSuccess(result)).toBe(true);
    if (!Result.isSuccess(result)) return;
    expect(result.success).toEqual({
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    });
  });

  it("accepts an annotated struct with no properties", () => {
    const result = deriveConfigJsonSchema(
      Schema.Struct({}).annotate({ title: "Nothing to configure" }),
    );

    expect(Result.isSuccess(result)).toBe(true);
  });

  it("rejects a union of an object and an array", () => {
    const result = deriveConfigJsonSchema(
      Schema.Union([Schema.Struct({ token: Schema.String }), Schema.Array(Schema.String)]),
    );

    expect(Result.isFailure(result)).toBe(true);
  });

  it("rejects non-string enums of numbers or booleans", () => {
    const cases: ReadonlyArray<readonly [string, Schema.Top]> = [
      ["numbers", Schema.Literals([1, 2])],
      ["booleans", Schema.Literals([true, false])],
    ];
    for (const [label, mode] of cases) {
      const result = deriveConfigJsonSchema(Schema.Struct({ mode }));
      expect(Result.isFailure(result), label).toBe(true);
      if (!Result.isFailure(result)) continue;
      expect(result.failure.message, label).toContain("mode");
    }
  });

  it("rejects a schema that is not an object", () => {
    const result = deriveConfigJsonSchema(Schema.String);

    expect(Result.isFailure(result)).toBe(true);
    if (!Result.isFailure(result)) return;
    expect(result.failure.message).toContain("must be an object with named properties");
  });
});

/**
 * A field marked `choices: true` takes its choices from the external account.
 * The derived JSON Schema keeps the mark, and only a string or a list of
 * strings can carry it, because the picker stores strings.
 */
describe("a config field the plugin marked choices", () => {
  it("derives as its own kind with the choices marker", () => {
    const schema = Schema.Struct({
      team: Schema.optionalKey(Schema.String.annotate({ title: "Team", choices: true })),
      projects: Schema.optionalKey(Schema.Array(Schema.String).annotate({ choices: true })),
      note: Schema.String,
    });
    const result = deriveConfigJsonSchema(schema);

    expect(Result.isSuccess(result)).toBe(true);
    if (!Result.isSuccess(result)) return;
    expect(result.success.properties).toEqual({
      team: { type: "string", title: "Team", "x-choices": true },
      projects: { type: "array", items: { type: "string" }, "x-choices": true },
      note: { type: "string" },
    });
    expect(listChoiceFields(schema)).toEqual(["team", "projects"]);
  });

  it("finds the mark on a refinement of the field", () => {
    const schema = Schema.Struct({
      team: Schema.optionalKey(
        Schema.String.check(Schema.isMinLength(1)).annotate({ choices: true }),
      ),
    });

    expect(listChoiceFields(schema)).toEqual(["team"]);
  });

  it("lists nothing for a struct without the mark", () => {
    expect(listChoiceFields(Schema.Struct({ team: Schema.String }))).toEqual([]);
  });

  it("rejects non-string fields marked choices, naming the property and allowed types", () => {
    const cases: ReadonlyArray<readonly [string, Schema.Top, string]> = [
      ["a number", Schema.Finite.annotate({ choices: true }), "string or a list of strings"],
      ["a boolean", Schema.Boolean.annotate({ choices: true }), "string or a list of strings"],
      [
        "a list of numbers",
        Schema.Array(Schema.Finite).annotate({ choices: true }),
        "list of something other than strings",
      ],
    ];
    for (const [label, marked, expectedMessage] of cases) {
      const result = deriveConfigJsonSchema(Schema.Struct({ team: Schema.optionalKey(marked) }));
      expect(Result.isFailure(result), label).toBe(true);
      if (!Result.isFailure(result)) continue;
      expect(result.failure._tag, label).toBe("UnsupportedConfigSchema");
      expect(result.failure.message, label).toContain("team");
      expect(result.failure.message, label).toContain(expectedMessage);
    }
  });

  it("rejects a required property marked choices, naming the property and the fix", () => {
    const result = deriveConfigJsonSchema(
      Schema.Struct({ team: Schema.String.annotate({ choices: true }) }),
    );

    expect(Result.isFailure(result)).toBe(true);
    if (!Result.isFailure(result)) return;
    expect(result.failure._tag).toBe("UnsupportedConfigSchema");
    expect(result.failure.message).toContain('"team"');
    expect(result.failure.message).toContain("must be optional");
  });
});
