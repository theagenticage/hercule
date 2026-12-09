import { describe, expect, it } from "vitest";
import {
  buildChoiceOptions,
  buildConfigDraft,
  buildConfigFields,
  buildConfigPayload,
  CONFIG_INTEGER_UNREADABLE,
  CONFIG_NUMBER_UNREADABLE,
  filterChoiceOptions,
  readConfigHeading,
  readConfigIssues,
  showsChoiceFilter,
} from "./config-fields";
import { ApiError } from "./errors";

const buildObjectSchema = (
  properties: Record<string, unknown>,
  required: readonly string[] = [],
): Record<string, unknown> => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

describe("config schema fields and headings", () => {
  it("builds fields in schema order with kinds, required flags, labels, defaults, x-choices, and headings", () => {
    expect(
      buildConfigFields(
        buildObjectSchema({
          endpoint: { type: "string" },
          timeout: { type: "number" },
          retries: { type: "integer" },
          verbose: { type: "boolean" },
          mode: { type: "string", enum: ["fast", "slow"] },
          tags: { type: "array", items: { type: "string" } },
        }),
      ),
    ).toEqual([
      { name: "endpoint", kind: "string", label: "endpoint", required: false },
      { name: "timeout", kind: "number", label: "timeout", required: false },
      { name: "retries", kind: "integer", label: "retries", required: false },
      { name: "verbose", kind: "boolean", label: "verbose", required: false },
      { name: "mode", kind: "enum", label: "mode", required: false, options: ["fast", "slow"] },
      { name: "tags", kind: "stringList", label: "tags", required: false },
    ]);

    expect(
      buildConfigFields(
        buildObjectSchema({ endpoint: { type: "string" }, timeout: { type: "number" } }, [
          "endpoint",
        ]),
      ).map((field) => [field.name, field.required]),
    ).toEqual([
      ["endpoint", true],
      ["timeout", false],
    ]);

    const titled = buildConfigFields(
      buildObjectSchema({
        endpoint: {
          type: "string",
          title: "Endpoint",
          description: "Where the plugin sends its calls.",
        },
        retries: { type: "integer" },
      }),
    );
    expect(titled[0]).toEqual({
      name: "endpoint",
      kind: "string",
      label: "Endpoint",
      description: "Where the plugin sends its calls.",
      required: false,
    });
    expect(titled[1]?.label).toBe("retries");
    expect(titled[1]?.description).toBeUndefined();

    expect(
      buildConfigFields(
        buildObjectSchema({
          endpoint: { type: "string", default: "https://notes.test" },
          timeout: { type: "number", default: 1.5 },
          days: { type: "integer", minimum: 1, maximum: 30, default: 7 },
          retries: { type: "integer" },
        }),
      ).map((field) => [field.name, field.defaultValue]),
    ).toEqual([
      ["endpoint", "https://notes.test"],
      ["timeout", "1.5"],
      ["days", "7"],
      ["retries", undefined],
    ]);

    expect(
      buildConfigFields(
        buildObjectSchema({
          verbose: { type: "boolean", default: true },
          mode: { type: "string", enum: ["fast", "slow"], default: "fast" },
          tags: { type: "array", items: { type: "string" }, default: ["alpha"] },
        }),
      ).every((field) => field.defaultValue === undefined),
    ).toBe(true);

    expect(buildConfigFields(buildObjectSchema({}))).toEqual([]);

    expect(
      buildConfigFields(
        buildObjectSchema({
          team: { type: "string", "x-choices": true },
          projects: { type: "array", items: { type: "string" }, "x-choices": true },
          note: { type: "string" },
        }),
      ).map((field) => [field.name, field.kind, field.loadsChoices]),
    ).toEqual([
      ["team", "string", true],
      ["projects", "stringList", true],
      ["note", "string", undefined],
    ]);

    expect(readConfigHeading({ ...buildObjectSchema({}), title: "Watching" })).toBe("Watching");
    expect(readConfigHeading(buildObjectSchema({}))).toBe("Configuration");
    expect(readConfigHeading({ ...buildObjectSchema({}), title: "" })).toBe("Configuration");
    expect(readConfigHeading(undefined)).toBe("Configuration");
  });
});

describe("config drafts and payloads", () => {
  const fields = buildConfigFields(
    buildObjectSchema({
      endpoint: { type: "string" },
      timeout: { type: "number" },
      retries: { type: "integer" },
      verbose: { type: "boolean" },
      tags: { type: "array", items: { type: "string" } },
    }),
  );

  it("converts stored config to drafts and serializes valid drafts back to typed payloads", () => {
    const draftFields = fields.filter((field) => field.name !== "timeout");
    expect(
      buildConfigDraft(draftFields, {
        endpoint: "https://notes.test",
        retries: 3,
        verbose: true,
        tags: ["alpha"],
      }),
    ).toEqual({
      endpoint: "https://notes.test",
      retries: "3",
      verbose: true,
      tags: ["alpha"],
    });
    expect(buildConfigDraft(draftFields, {})).toEqual({
      endpoint: "",
      retries: "",
      verbose: false,
      tags: [],
    });

    expect(
      buildConfigPayload(
        fields,
        {
          endpoint: "https://notes.test",
          timeout: "1.5",
          retries: "3",
          verbose: true,
          tags: ["alpha", "beta"],
        },
        {},
      ),
    ).toEqual({
      config: {
        endpoint: "https://notes.test",
        timeout: 1.5,
        retries: 3,
        verbose: true,
        tags: ["alpha", "beta"],
      },
    });

    expect(
      buildConfigPayload(
        fields,
        { endpoint: "", timeout: " ", retries: "  ", verbose: false, tags: [] },
        {},
      ),
    ).toEqual({ config: {} });

    expect(
      buildConfigPayload(fields, { verbose: false, tags: [] }, { verbose: true, tags: ["alpha"] }),
    ).toEqual({ config: { verbose: false, tags: [] } });

    const required = buildConfigFields(
      buildObjectSchema({ verbose: { type: "boolean" }, tags: { type: "array" } }, [
        "verbose",
        "tags",
      ]),
    );
    expect(buildConfigPayload(required, { verbose: false, tags: [] }, {})).toEqual({
      config: { verbose: false, tags: [] },
    });

    expect(buildConfigPayload(fields, { timeout: " -2.5 ", retries: " 7 " }, {})).toEqual({
      config: { timeout: -2.5, retries: 7 },
    });
    expect(buildConfigPayload(fields, { retries: "-5" }, {})).toEqual({
      config: { retries: -5 },
    });
    const stored = { retries: -5 };
    expect(buildConfigPayload(fields, buildConfigDraft(fields, stored), stored)).toEqual({
      config: { retries: -5 },
    });
  });

  it("rejects unreadable integer and number inputs", () => {
    for (const typed of ["abc", "1.5", "1e3", "0x10", "--5", "5-"]) {
      expect(
        buildConfigPayload(fields, { endpoint: "https://notes.test", retries: typed }, {}),
        typed,
      ).toEqual({ errors: { retries: CONFIG_INTEGER_UNREADABLE } });
    }
    for (const typed of ["abc", "1e3", "0x10", "1.", "1,5"]) {
      expect(buildConfigPayload(fields, { timeout: typed, retries: "x" }, {}), typed).toEqual({
        errors: { timeout: CONFIG_NUMBER_UNREADABLE, retries: CONFIG_INTEGER_UNREADABLE },
      });
    }
  });
});

describe("readConfigIssues and choice options", () => {
  it("maps validation issues to fields, list entries, prefixed groups, or rest", () => {
    const fields = buildConfigFields(
      buildObjectSchema({ endpoint: { type: "string" }, retries: { type: "integer" } }),
    );

    expect(readConfigIssues(null, fields)).toEqual({ perField: {}, perEntry: {}, rest: false });

    const fieldRefusal = new ApiError("validation", "the config does not match", {
      issues: [
        { path: ["endpoint"], message: "must be an https URL" },
        { path: ["retries"], message: "must be at least 1" },
      ],
    });
    expect(readConfigIssues(fieldRefusal, fields)).toEqual({
      perField: { endpoint: "must be an https URL", retries: "must be at least 1" },
      perEntry: {},
      rest: false,
    });

    for (const error of [
      new ApiError("internal", "the database is locked"),
      new Error("the controller could not be reached"),
      new ApiError("validation", "no", { issues: [{ path: [], message: "no" }] }),
      new ApiError("validation", "no", { issues: [{ path: ["gone"], message: "unknown key" }] }),
    ]) {
      expect(readConfigIssues(error, fields)).toEqual({ perField: {}, perEntry: {}, rest: true });
    }

    const listFields = buildConfigFields(
      buildObjectSchema({ tags: { type: "array", items: { type: "string" } } }),
    );
    const listRefusal = new ApiError("validation", "the config does not match", {
      issues: [
        { path: ["tags", "2"], message: "must not be empty" },
        { path: ["tags", "2"], message: "a second error for the same entry" },
        { path: ["tags"], message: "at most 5 tags" },
      ],
    });
    expect(readConfigIssues(listRefusal, listFields)).toEqual({
      perField: { tags: "at most 5 tags" },
      perEntry: { tags: { 2: "must not be empty" } },
      rest: false,
    });

    expect(
      readConfigIssues(
        new ApiError("validation", "no", {
          issues: [{ path: ["endpoint", "host", "0"], message: "unreadable host" }],
        }),
        fields,
      ),
    ).toEqual({ perField: { endpoint: "unreadable host" }, perEntry: {}, rest: false });

    const grouped = new ApiError("validation", "the credentials were refused", {
      issues: [
        { path: ["credentials", "token"], message: "that token was rejected" },
        { path: ["config", "endpoint"], message: "must be an https URL" },
      ],
    });
    expect(readConfigIssues(grouped, [{ name: "token" }], "credentials")).toEqual({
      perField: { token: "that token was rejected" },
      perEntry: {},
      rest: true,
    });
    expect(readConfigIssues(grouped, fields, "config")).toEqual({
      perField: { endpoint: "must be an https URL" },
      perEntry: {},
      rest: true,
    });
    expect(
      readConfigIssues(
        new ApiError("validation", "refused", {
          issues: [{ path: ["config", "endpoint"], message: "must be an https URL" }],
        }),
        [],
        "config",
      ),
    ).toEqual({ perField: {}, perEntry: {}, rest: true });
  });

  it("builds choice options with missing entries, decides filter visibility, and filters while keeping selected rows", () => {
    const choices = [
      { value: "a1", label: "Backend" },
      { value: "b2", label: "Web" },
    ];
    expect(buildChoiceOptions(choices, "b2")).toEqual([
      { value: "a1", label: "Backend", notFound: false },
      { value: "b2", label: "Web", notFound: false },
    ]);
    expect(buildChoiceOptions(choices, "gone")).toEqual([
      { value: "gone", label: "Not found: gone", notFound: true },
      { value: "a1", label: "Backend", notFound: false },
      { value: "b2", label: "Web", notFound: false },
    ]);
    expect(
      buildChoiceOptions(choices, ["a1", "x", "y", "x"]).map((option) => option.label),
    ).toEqual(["Not found: x", "Not found: y", "Backend", "Web"]);
    expect(buildChoiceOptions(choices, "")).toHaveLength(2);
    expect(buildChoiceOptions(choices, [])).toHaveLength(2);

    const makeOptions = (size: number, selected: string) =>
      buildChoiceOptions(
        Array.from({ length: size }, (_, at) => ({
          value: `v${String(at)}`,
          label: `L${String(at)}`,
        })),
        selected,
      );
    expect(showsChoiceFilter(makeOptions(10, ""))).toBe(false);
    expect(showsChoiceFilter(makeOptions(11, ""))).toBe(true);
    expect(showsChoiceFilter(makeOptions(10, "gone"))).toBe(false);

    const options = buildChoiceOptions(
      [
        { value: "1", label: "Backend" },
        { value: "2", label: "Web app" },
      ],
      "gone",
    );
    expect(filterChoiceOptions(options, "  WEB ", "").map((option) => option.value)).toEqual(["2"]);
    expect(filterChoiceOptions(options, "", "gone")).toEqual(options);
    expect(filterChoiceOptions(options, "zzz", "gone").map((option) => option.value)).toEqual([
      "gone",
    ]);
    expect(
      filterChoiceOptions(options, "web", ["1", "gone"]).map((option) => option.value),
    ).toEqual(["gone", "1", "2"]);
  });
});
