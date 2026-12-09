/**
 * Tests that `buildModelCatalog` turns the settings of a new `agy` session
 * into the catalog the account shows: first with the reply of a real `agy`
 * (a recording), then with made-up settings for the cases the recording does
 * not have.
 */
import type { SessionSettings } from "@hercule/acp";
import { readRecording } from "@hercule/acp/testing";
import { google } from "@hercule/plugin-google";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { buildModelCatalog } from "./model-catalog";

/** Reads the reply to `session/new` of a recording. The reply has the shape of `SessionSettings`. */
const readNewSessionSettings = (): SessionSettings => {
  const reply = readRecording("cancel").find(
    ({ direction, message }) =>
      direction === "in" &&
      typeof message.result === "object" &&
      message.result !== null &&
      "sessionId" in message.result &&
      "configOptions" in message.result,
  );
  return reply?.message.result as SessionSettings;
};

type Settings = Pick<SessionSettings, "configOptions" | "models">;

/** Builds settings from model values and names, the ids and names of `availableModels`, and the current level. */
const makeSettings = (
  models: ReadonlyArray<readonly [value: string, name: string]>,
  available: ReadonlyArray<readonly [modelId: string, name: string]>,
  currentLevel = "high",
  currentModel = models[0]?.[0] ?? "",
): Settings => ({
  configOptions: [
    {
      id: "model",
      name: "Model",
      type: "select",
      currentValue: currentModel,
      options: models.map(([value, name]) => ({ value, name })),
    },
    {
      id: "thought_level",
      name: "Thinking Level",
      type: "select",
      currentValue: currentLevel,
      options: [],
    },
  ],
  models: {
    currentModelId: "",
    availableModels: available.map(([modelId, name]) => ({ modelId, name })),
  },
});

const readEffortChoices = (settings: Settings, slug: string): ReadonlyArray<string> =>
  buildModelCatalog(settings)
    .find((model) => model.slug === slug)
    ?.options.flatMap((option) => option.choices?.map((choice) => choice.value) ?? []) ?? [];

describe("buildModelCatalog", () => {
  it("builds the catalog of a real agy session", () => {
    const effort = (
      choices: ReadonlyArray<readonly [string, string]>,
      defaultLevel: string,
    ): Array<unknown> => [
      {
        id: "effort",
        label: "Effort",
        kind: "select",
        choices: choices.map(([value, label]) => ({ value, label })),
        default: defaultLevel,
      },
    ];

    expect(buildModelCatalog(readNewSessionSettings())).toEqual([
      {
        slug: "gemini-4-hydrogen",
        name: "Gemini 4 Hydrogen",
        isDefault: true,
        maker: "Google",
        imageInput: { maxBytes: null },
        options: effort(
          [
            ["low", "Low"],
            ["medium", "Medium"],
            ["high", "High"],
            ["xhigh", "XHigh"],
          ],
          "high",
        ),
      },
      {
        slug: "gemini-3.8-flash",
        name: "Gemini 3.8 Flash",
        maker: "Google",
        imageInput: { maxBytes: null },
        options: effort(
          [
            ["low", "Low"],
            ["medium", "Medium"],
            ["high", "High"],
          ],
          "high",
        ),
      },
      {
        slug: "claude-sonnet-4-6",
        name: "Claude Sonnet 4.6 (Thinking)",
        maker: "Anthropic",
        imageInput: null,
        options: [],
      },
      {
        slug: "claude-opus-4-6-thinking",
        name: "Claude Opus 4.6 (Thinking)",
        maker: "Anthropic",
        imageInput: null,
        options: [],
      },
      {
        // The id ends in a level, but it is a model's own value, so it is a
        // model with no levels and never a level of another model.
        slug: "gpt-oss-120b-medium",
        name: "GPT-OSS 120B (Medium)",
        maker: "OpenAI",
        imageInput: null,
        options: [],
      },
    ]);
  });

  it("assigns imageInput, makers, defaults, effort sorting/matching/labels, and flattens grouped options", () => {
    const imgSettings = makeSettings(
      [
        ["gemini-4-neon", "Gemini 4 Neon"],
        ["claude-opus-5-5", "Claude Opus 5.5"],
        ["gemini-9-new", "Gemini 9 New"],
        ["gpt-oss-120b-medium", "GPT-OSS 120B (Medium)"],
      ],
      [],
    );
    expect(
      buildModelCatalog(imgSettings).map(({ slug, imageInput }) => [slug, imageInput]),
    ).toEqual([
      ["gemini-4-neon", { maxBytes: null }],
      ["claude-opus-5-5", { maxBytes: null }],
      ["gemini-9-new", null],
      ["gpt-oss-120b-medium", null],
    ]);

    const prefixSettings = makeSettings(
      [
        ["gemini-4", "Gemini 4"],
        ["gemini-4-hydrogen", "Gemini 4 Hydrogen"],
      ],
      [
        ["gemini-4-hydrogen-high", "Gemini 4 Hydrogen (High)"],
        ["gemini-4-low", "Gemini 4 (Low)"],
      ],
    );
    expect(readEffortChoices(prefixSettings, "gemini-4-hydrogen")).toEqual(["high"]);
    expect(readEffortChoices(prefixSettings, "gemini-4")).toEqual(["low"]);

    expect(
      buildModelCatalog(
        makeSettings(
          [["gemini-x", "Gemini X"]],
          [
            ["gemini-x-low", "Gemini X (Low)"],
            ["gemini-x-medium", "Gemini X (Medium)"],
          ],
          "medium",
        ),
      )[0]?.options[0]?.default,
    ).toBe("medium");

    const fallbackDefault = buildModelCatalog(
      makeSettings(
        [["gemini-x", "Gemini X"]],
        [
          ["gemini-x-medium", "Gemini X (Medium)"],
          ["gemini-x-low", "Gemini X (Low)"],
        ],
        "xhigh",
      ),
    )[0]?.options[0];
    expect(fallbackDefault?.default).toBe("medium");
    expect(fallbackDefault?.choices?.map((c) => c.value)).toEqual(["low", "medium"]);

    expect(
      readEffortChoices(
        makeSettings(
          [["gemini-x", "Gemini X"]],
          [
            ["gemini-x-turbo", "Gemini X (Turbo)"],
            ["gemini-x-max", "Gemini X (Max)"],
            ["gemini-x-high", "Gemini X (High)"],
            ["gemini-x-ultra", "Gemini X (Ultra)"],
            ["gemini-x-minimal", "Gemini X (Minimal)"],
            ["gemini-x-xhigh", "Gemini X (XHigh)"],
            ["gemini-x-low", "Gemini X (Low)"],
            ["gemini-x-medium", "Gemini X (Medium)"],
          ],
        ),
        "gemini-x",
      ),
    ).toEqual(["minimal", "low", "medium", "high", "xhigh", "max", "turbo", "ultra"]);

    expect(
      buildModelCatalog(
        makeSettings(
          [["gemini-x", "Gemini X"]],
          [
            ["gemini-x-low", "Gemini X low"],
            ["gemini-x-high", "Gemini X ()"],
          ],
        ),
      )[0]?.options[0]?.choices,
    ).toEqual([
      { value: "low", label: "low" },
      { value: "high", label: "high" },
    ]);

    const [llama] = buildModelCatalog(makeSettings([["llama-70b", "Llama 70B"]], []));
    expect(llama).toBeDefined();
    expect(llama).not.toHaveProperty("maker");

    expect(
      buildModelCatalog(
        makeSettings(
          [
            ["gemini-a", "A"],
            ["gemini-b", "B"],
          ],
          [],
          "high",
          "gemini-b",
        ),
      ).map((m) => m.isDefault),
    ).toEqual([undefined, true]);

    expect(
      buildModelCatalog({
        configOptions: [
          {
            id: "model",
            name: "Model",
            type: "select",
            currentValue: "gemini-b",
            options: [
              { name: "One", options: [{ value: "gemini-a", name: "A" }] },
              {
                name: "Two",
                options: [
                  { value: "gemini-b", name: "B" },
                  { value: "", name: "No value" },
                  { value: "gemini-c", name: "" },
                ],
              },
            ],
          },
        ],
      }).map((m) => m.slug),
    ).toEqual(["gemini-a", "gemini-b"]);

    expect(buildModelCatalog({ configOptions: [] })).toEqual([]);
    expect(buildModelCatalog(makeSettings([], [["gemini-x-low", "Gemini X (Low)"]]))).toEqual([]);
    expect(
      buildModelCatalog({
        configOptions: makeSettings([["gemini-x", "X"]], []).configOptions,
      })[0]?.options,
    ).toEqual([]);
  });

  it("gives the maker that Google's default selection asks for", async () => {
    // The default selection of the Google provider keeps the models of one
    // maker, compared by exact name. If the two spellings drift apart, the
    // selection would be empty.
    const registered: Array<{ readonly defaultSelectionMaker?: string }> = [];
    await Effect.runPromise(
      google.register({
        providers: {
          register: (definition) =>
            Effect.sync(() => {
              registered.push(definition);
            }),
        },
      }),
    );
    const [geminiModel] = buildModelCatalog(readNewSessionSettings());

    expect(geminiModel?.maker).toBe(registered[0]?.defaultSelectionMaker);
  });
});
