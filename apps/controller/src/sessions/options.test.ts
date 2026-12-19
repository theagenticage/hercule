/**
 * Unit tests for the model option rules, the timeouts and the continuing spec
 * alone, with no fleet. Which catalog each operation reads, and that a
 * rejected request writes nothing, are tested end to end in
 * `sessions.integration.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { Cause, Effect, Exit, Option } from "effect";
import type { ModelDescriptor, SessionSpec } from "@hercule/protocol";
import {
  buildAutoCompaction,
  buildContinuingSpec,
  buildStepSessionTimeouts,
  buildTimeouts,
  OLDER_RUNNER_AGE_LIMIT_MS,
  validateOptions,
  type ModelOptions,
} from "./options";

const MODELS: ReadonlyArray<ModelDescriptor> = [
  {
    slug: "clever",
    name: "Clever",
    imageInput: { maxBytes: null },
    options: [
      {
        id: "effort",
        label: "Effort",
        kind: "select",
        choices: [
          { value: "low", label: "Low" },
          { value: "high", label: "High" },
        ],
        default: "high",
      },
      { id: "fastMode", label: "Fast mode", kind: "boolean", default: false },
    ],
  },
];

/** Runs `validateOptions`, expects it to fail, and returns the path and message of each issue. */
const readValidationIssues = (
  models: ReadonlyArray<ModelDescriptor>,
  model: string,
  given: ModelOptions,
): ReadonlyArray<{ readonly path: ReadonlyArray<string>; readonly message: string }> => {
  const exit = Effect.runSyncExit(validateOptions(models, model, given));
  if (Exit.isSuccess(exit))
    throw new Error(`expected a validation error, got ${JSON.stringify(exit.value)}`);
  const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
  return error?.error.details.issues ?? [];
};

describe("validateOptions", () => {
  it("validates option names, value types, select choices, unknown models, and multi-issue reporting", () => {
    const invalidCases: ReadonlyArray<readonly [string, string, ModelOptions, string]> = [
      ["an option the model does not offer", "clever", { nope: true }, "options.nope"],
      [
        "a string where a boolean option needs true or false",
        "clever",
        { fastMode: "yes" },
        "options.fastMode",
      ],
      ["a value the select does not offer", "clever", { effort: "extreme" }, "options.effort"],
      ["a model the catalog does not describe", "unknown", { effort: "high" }, "options.effort"],
    ];
    for (const [label, model, given, path] of invalidCases) {
      const issues = readValidationIssues(MODELS, model, given);
      expect(
        issues.map((issue) => issue.path.join(".")),
        label,
      ).toEqual([path]);
    }

    // Blames the runner for a model it reported no descriptor for, and the model otherwise.
    expect(readValidationIssues(MODELS, "unknown", { effort: "high" })[0]?.message).toBe(
      "the runner reported no descriptor for unknown",
    );
    expect(readValidationIssues([], "clever", { effort: "high" })[0]?.message).toBe(
      "the runner reported no descriptor for clever",
    );
    expect(readValidationIssues(MODELS, "clever", { nope: true })[0]?.message).toBe(
      "clever has no option named nope",
    );

    // Reports every invalid option at once, not just the first.
    const multi = readValidationIssues(MODELS, "clever", { effort: "extreme", fastMode: "yes" });
    expect(multi.map((issue) => issue.path.join("."))).toEqual([
      "options.effort",
      "options.fastMode",
    ]);

    // Passes offered values and empty options against an empty catalog.
    const validCases: ReadonlyArray<
      readonly [string, ReadonlyArray<ModelDescriptor>, ModelOptions]
    > = [
      ["values the model offers", MODELS, { effort: "low", fastMode: true }],
      ["no options at all, even against an empty catalog", [], {}],
    ];
    for (const [label, models, given] of validCases) {
      expect(
        Exit.isSuccess(Effect.runSyncExit(validateOptions(models, "clever", given))),
        label,
      ).toBe(true);
    }
  });
});

const MINUTE_MS = 60_000;

/** Controller settings with every timeout set, each to a different value. */
const CONTROLLER = {
  "session.inactivityTimeoutMinutes": 10,
  "session.idleUnloadMinutes": 5,
};

describe("buildStepSessionTimeouts and buildContinuingSpec", () => {
  const CONVERSATION_ID = "0199e0e7-0000-7000-8000-0000000000c1";
  const RUN_ID = "0199e0e7-0000-7000-8000-0000000000a1";
  const buildParent = (timeouts: SessionSpec["timeouts"]): SessionSpec => ({
    providerAccountId: "0199e0e7-0000-7000-8000-0000000000f1",
    workspaceId: null,
    modelSelection: { model: "clever", options: {} },
    accessMode: "full-access",
    timeouts,
  });

  it("computes step timeouts, continuing idle-unload rules, and preserves parent autoCompaction", () => {
    expect(buildStepSessionTimeouts(CONTROLLER), "step session timeouts").toEqual({
      inactivityMs: 10 * MINUTE_MS,
      absoluteMs: OLDER_RUNNER_AGE_LIMIT_MS,
      idleMs: 5_000,
    });

    const idleCases = [
      {
        does: "answers a conversation",
        session: { conversationId: CONVERSATION_ID, runId: null },
        idleMs: 5 * MINUTE_MS,
      },
      {
        does: "runs a workflow run's agent step",
        session: { conversationId: null, runId: RUN_ID },
        idleMs: 5_000,
      },
    ] as const;
    for (const { does, session, idleMs } of idleCases) {
      const spec = buildContinuingSpec(
        buildParent({ inactivityMs: MINUTE_MS, absoluteMs: MINUTE_MS }),
        CONTROLLER,
        { model: "clever", options: {} },
        { nativeSessionId: "native-1", mode: "resume" },
        session,
      );
      expect(spec.timeouts, does).toEqual({
        inactivityMs: 10 * MINUTE_MS,
        absoluteMs: OLDER_RUNNER_AGE_LIMIT_MS,
        idleMs,
      });
    }

    // Keeps the token limit the parent was placed with, not the current setting.
    for (const autoCompaction of [false, { tokenLimit: 300_000 }] as const) {
      const spec = buildContinuingSpec(
        { ...buildParent({ inactivityMs: MINUTE_MS, absoluteMs: MINUTE_MS }), autoCompaction },
        { ...CONTROLLER, "session.autoCompactTokenLimit": 800_000 },
        { model: "clever", options: {} },
        { nativeSessionId: "native-1", mode: "resume" },
        { conversationId: null, runId: null },
      );
      expect(spec.autoCompaction).toEqual(autoCompaction);
    }

    // Gives a session answering neither conversation nor step, a Thread or
    // an Agent's session, the idle unload with a hold, and never a bare
    // `idleMs`, which a runner from before #1661 would apply without a hold.
    const standalone = buildContinuingSpec(
      buildParent({ inactivityMs: MINUTE_MS, absoluteMs: MINUTE_MS, idleMs: MINUTE_MS }),
      CONTROLLER,
      { model: "clever", options: {} },
      { nativeSessionId: "native-1", mode: "fork" },
      { conversationId: null, runId: null },
    );
    expect(standalone.timeouts, "standalone fork").toEqual({
      inactivityMs: 10 * MINUTE_MS,
      absoluteMs: OLDER_RUNNER_AGE_LIMIT_MS,
      idleUnload: { afterMs: 5 * MINUTE_MS, holdLimitMs: 24 * 60 * MINUTE_MS },
    });
  });
});

describe("buildTimeouts", () => {
  it("sends an older runner the eight-hour age limit it always had, which a newer runner ignores", () => {
    // A longer value would let an older runner cut off from its controller
    // keep its sessions working long after the controller ended them.
    expect(buildTimeouts(CONTROLLER).absoluteMs).toBe(8 * 60 * MINUTE_MS);
  });
});

describe("buildAutoCompaction", () => {
  it("sets the controller limit for native harnesses and leaves default otherwise", () => {
    expect(buildAutoCompaction({ "session.autoCompactTokenLimit": 200_000 }, "native")).toEqual({
      autoCompaction: { tokenLimit: 200_000 },
    });

    const defaultCases = [
      ["the setting is unset", {}, "native"],
      ["the setting is null", { "session.autoCompactTokenLimit": null }, "native"],
      [
        "the harness compacts at its own threshold",
        { "session.autoCompactTokenLimit": 200_000 },
        "unsupported",
      ],
    ] as const;
    for (const [label, controller, support] of defaultCases) {
      expect(buildAutoCompaction(controller, support), label).toEqual({});
    }
  });
});
