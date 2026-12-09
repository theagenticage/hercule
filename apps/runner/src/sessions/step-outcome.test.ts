/** Tests for building an agent step's outcome from the end of its turn. */
import { describe, expect, it } from "vitest";
import { MAX_MESSAGE_LENGTH, type ExitReason, type StructuredResult } from "@hercule/protocol";
import { buildAgentStepOutcome, type StepTurnEnding } from "./step-outcome";

const base = { eventId: "event-1", sessionId: "session-1", at: "2026-10-04T10:00:00.000Z" };

const buildTurnEnd = (
  state: "completed" | "failed" | "interrupted",
  extra: { readonly error?: string; readonly structuredResult?: StructuredResult } = {},
): StepTurnEnding => ({ ...base, _tag: "turn.completed", turnId: "turn-1", state, ...extra });

const buildExit = (reason: ExitReason, message?: string): StepTurnEnding => ({
  ...base,
  _tag: "session.exited",
  reason,
  ...(message === undefined ? {} : { message }),
});

const WITH_SCHEMA = { hasOutputSchema: true, text: "" };
const WITHOUT_SCHEMA = { hasOutputSchema: false, text: "All tests pass." };

describe("buildAgentStepOutcome", () => {
  it("completes with structured output when a schema is set, or final text otherwise", () => {
    expect(
      buildAgentStepOutcome(
        buildTurnEnd("completed", {
          structuredResult: { outcome: "ok", value: { verdict: "approve" } },
        }),
        WITH_SCHEMA,
      ),
      "with schema",
    ).toEqual({
      status: "completed",
      output: { verdict: "approve" },
    });

    expect(buildAgentStepOutcome(buildTurnEnd("completed"), WITHOUT_SCHEMA), "with text").toEqual({
      status: "completed",
      output: { text: "All tests pass.", exitStatus: "completed" },
    });

    expect(
      buildAgentStepOutcome(buildTurnEnd("completed"), { hasOutputSchema: false, text: "" }),
      "empty text",
    ).toEqual({ status: "completed", output: { text: "", exitStatus: "completed" } });
  });

  it("reports schema_failure, turn failure/interruption, and caps message length", () => {
    expect(
      buildAgentStepOutcome(
        buildTurnEnd("completed", {
          structuredResult: { outcome: "schema-failure", reason: "missing property verdict" },
        }),
        WITH_SCHEMA,
      ),
      "completed schema failure",
    ).toEqual({
      status: "failed",
      code: "schema_failure",
      message:
        "The turn gave no valid result for the step's output schema: missing property verdict",
    });

    expect(
      buildAgentStepOutcome(
        buildTurnEnd("failed", {
          error: "turn failed",
          structuredResult: { outcome: "schema-failure", reason: "schema is unsatisfiable" },
        }),
        WITH_SCHEMA,
      ),
      "failed turn schema failure",
    ).toMatchObject({ status: "failed", code: "schema_failure" });

    expect(
      buildAgentStepOutcome(buildTurnEnd("completed"), WITH_SCHEMA),
      "missing structured result",
    ).toEqual({
      status: "failed",
      code: "schema_failure",
      message: "The step's turn completed without a result for the step's output schema.",
    });

    expect(
      buildAgentStepOutcome(buildTurnEnd("failed", { error: "rate limited" }), WITHOUT_SCHEMA),
      "failed turn",
    ).toEqual({
      status: "failed",
      code: "session_failed",
      message: "The step's turn failed: rate limited",
    });

    expect(buildAgentStepOutcome(buildTurnEnd("interrupted"), WITH_SCHEMA), "interrupted").toEqual({
      status: "failed",
      code: "session_failed",
      message: "The step's turn was interrupted before it finished.",
    });

    const longOutcome = buildAgentStepOutcome(
      buildTurnEnd("failed", { error: "x".repeat(MAX_MESSAGE_LENGTH) }),
      WITHOUT_SCHEMA,
    );
    expect(longOutcome.status === "failed" && longOutcome.message.length, "truncated").toBe(
      MAX_MESSAGE_LENGTH,
    );
  });

  it("maps every session exit reason to session_failed and appends any exit message", () => {
    const cases: ReadonlyArray<readonly [ExitReason, string]> = [
      ["stopped", "it was stopped"],
      ["process_exit", "its harness process exited"],
      ["idle_unload", "it was unloaded for being idle"],
      ["runner_restart", "the runner shut down"],
      ["crash", "it crashed"],
      ["inactivity_timeout", "it reported nothing for longer than its inactivity timeout"],
      ["absolute_timeout", "it ran past its absolute time limit"],
      ["workspace_failed", "its workspace could not be made"],
    ];
    for (const [reason, why] of cases) {
      expect(buildAgentStepOutcome(buildExit(reason), WITH_SCHEMA), reason).toEqual({
        status: "failed",
        code: "session_failed",
        message: `The session ended before the step's turn finished, because ${why}.`,
      });
    }

    expect(
      buildAgentStepOutcome(buildExit("crash", "exit code 137"), WITH_SCHEMA),
      "with message",
    ).toEqual({
      status: "failed",
      code: "session_failed",
      message:
        "The session ended before the step's turn finished, because it crashed: exit code 137",
    });
  });
});
