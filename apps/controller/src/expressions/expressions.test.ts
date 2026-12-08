/**
 * The wrapper's two gates: what a stored expression must pass before it is
 * saved, and what one evaluation reports when it runs too long.
 *
 * Every source here is deliberately far over any modest limit. The concrete
 * limit values belong to the implementation, so these tests assert the name of
 * the limit that was exceeded and that the message carries a number, never the
 * number itself.
 */
import { afterEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { Cause, Duration, Effect, Exit, Option } from "effect";
import {
  validateCondition,
  validateExpression,
  validateTemplate,
  evaluateCondition,
  evaluateExpression,
  ExpressionBudget,
  isTemplate,
  parseExpression,
  formatExpressionValue,
  validateTextExpression,
  type ExpressionError,
} from "./index";
import { provideUnlimitedBudget } from "./testing";

/** The message an effect failed with, or a thrown report that it succeeded. */
const readFailureMessage = <A>(effect: Effect.Effect<A, ExpressionError>): string => {
  const exit = Effect.runSyncExit(effect);
  if (Exit.isSuccess(exit))
    throw new Error(`expected a failure, got ${JSON.stringify(exit.value)}`);
  const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
  if (error === undefined) throw new Error(`expected an error, got ${Cause.pretty(exit.cause)}`);
  return error.message;
};

/**
 * What the evaluator itself said about a source, without the sentence the
 * wrapper puts around it. The wrapper says what the caller was doing - saving,
 * compiling, evaluating - and the rest is the complaint about the source.
 */
const readEvaluatorSummary = (message: string): string => message.slice(message.indexOf(": ") + 2);

/** How many numbers a message spells, which is how a named value is found. */
const countNumbers = (message: string): number => (message.match(/\d+/g) ?? []).length;

/**
 * A sum of `leaves` ones, nested in balance so that the node count grows with
 * the leaf count while the depth grows with its logarithm.
 */
const buildBalancedSum = (leaves: number): string => {
  let terms: ReadonlyArray<string> = Array.from({ length: leaves }, () => "1");
  while (terms.length > 1) {
    const joined: Array<string> = [];
    for (let index = 0; index < terms.length; index += 2)
      joined.push(`(${terms[index]} + ${terms[index + 1]})`);
    terms = joined;
  }
  return terms[0]!;
};

const buildListSource = (elements: number): string =>
  `[${Array.from({ length: elements }, (_unused, index) => index).join(", ")}]`;

const buildMapSource = (entries: number): string =>
  `{${Array.from({ length: entries }, (_unused, index) => `"k${index}": ${index}`).join(", ")}}`;

const buildSizeCall = (args: number): string =>
  `size(${Array.from({ length: args }, () => "1").join(", ")})`;

const parenthesize = (levels: number): string => `${"(".repeat(levels)}true${")".repeat(levels)}`;

describe("validateExpression", () => {
  it("accepts valid expressions and refuses syntax errors, structural limits, and unknown functions", () => {
    for (const [label, source] of [
      ["equality over envelope", `event.kind == "github.pr.opened"`],
      ["membership over refs", `"github:pr:o/r#87" in event.refs`],
      ["presence on loose payload", `has(event.payload.subject) && event.payload.x == 1`],
      ["bounded macro", `event.payload.labels.exists(label, label == "ci")`],
    ] as const) {
      expect(Effect.runSync(validateExpression(source, "event")), label).toBeUndefined();
    }

    expect(readFailureMessage(validateExpression("event.kind ==", "event"))).not.toBe("");

    for (const [limit, build] of [
      ["maxAstNodes", () => buildBalancedSum(16384)],
      ["maxDepth", () => parenthesize(200)],
      ["maxListElements", () => buildListSource(10000)],
      ["maxMapEntries", () => buildMapSource(10000)],
      ["maxCallArguments", () => buildSizeCall(200)],
    ] as const) {
      const message = readFailureMessage(validateExpression(build(), "event"));
      expect(message, limit).toContain(limit);
      expect(countNumbers(message), limit).toBeGreaterThanOrEqual(1);
    }

    expect(readFailureMessage(validateExpression(`sendEmail("rogier")`, "event"))).toContain(
      "sendEmail",
    );
  });

  it("enforces event and run scopes, rejects undeclared variables, and accepts mixed numbers and strings", () => {
    expect(Effect.runSync(validateExpression(`event.payload.number > 3`, "event"))).toBeUndefined();
    const eventScopeErr = readFailureMessage(
      validateExpression(`steps.review.output.id == "x"`, "event"),
    );
    expect(eventScopeErr).toContain("steps");
    expect(eventScopeErr).toContain("can read only event");

    expect(
      Effect.runSync(
        validateExpression(`has(inputs.pr) && has(run.taskId) && steps.review.output.ok`, "run"),
      ),
    ).toBeUndefined();
    const runScopeErr = readFailureMessage(
      validateExpression(`event.kind == "task.updated"`, "run"),
    );
    expect(runScopeErr).toContain("can read only inputs, run and steps");
    expect(runScopeErr).toContain("inputs.<name>");

    expect(readFailureMessage(validateExpression(`request.id == 1`, "run"))).toContain("request");

    for (const source of [
      "inputs.count + 1",
      "3 == 3.0",
      "size(inputs.labels) == 1.0",
      "size(inputs.labels) / 2.0",
      "'count: ' + 1",
      "2.5 + ' left'",
      "[1, 2.5]",
      "{'low': 1, 'high': 2.5}",
    ]) {
      expect(Exit.isSuccess(Effect.runSyncExit(validateExpression(source, "run"))), source).toBe(
        true,
      );
    }
    expect(
      Exit.isSuccess(Effect.runSyncExit(validateCondition("1 < 1.5 && 3 == 3.0", "run"))),
    ).toBe(true);
  });
});

describe("validateCondition, validateTemplate, validateTextExpression, and isTemplate", () => {
  it("validates boolean conditions and text expressions", () => {
    for (const [source, scope] of [
      [`event.payload.number > 3`, "event"],
      [`has(event.payload.subject)`, "event"],
      [`event.payload.merged`, "event"],
      [`steps.review.output.approved`, "run"],
    ] as const) {
      expect(Effect.runSync(validateCondition(source, scope)), source).toBeUndefined();
    }

    const text = readFailureMessage(validateCondition(`'yes'`, "run"));
    expect(text).toContain("string");
    expect(text).toContain("true or false");
    expect(readFailureMessage(validateCondition(`size(inputs.labels)`, "run"))).toContain("int");
    expect(readFailureMessage(validateCondition(`steps.x.output.ok`, "event"))).toBe(
      readFailureMessage(validateExpression(`steps.x.output.ok`, "event")),
    );

    expect(Effect.runSync(validateTextExpression(`"yes"`, "event"))).toBeUndefined();
    expect(Effect.runSync(validateTextExpression(`event.payload.answer`, "event"))).toBeUndefined();
    expect(readFailureMessage(validateTextExpression(`event.kind == "x"`, "event"))).toContain(
      "type bool",
    );
  });

  it("validates templates, detects {{, and reports Unicode-aware character positions", () => {
    for (const template of [
      "Review the pull request.",
      "Review {{ inputs.prUrl }}. The last reviewer said {{ steps.review.output.notes }}.",
      "{{inputs.count + 1}}",
      "Write {{ '{{' }} where a template starts.",
    ]) {
      expect(Effect.runSync(validateTemplate(template)), template).toBeUndefined();
    }

    const unclosed = readFailureMessage(
      validateTemplate("Review {{ inputs.prUrl }} and {{ steps.x"),
    );
    expect(unclosed).toContain("character 31");
    expect(unclosed).toContain("}}");

    const syntax = readFailureMessage(validateTemplate("Review {{ inputs.prUrl + }}."));
    expect(syntax).toContain("character 8");
    expect(syntax).toContain("not valid CEL");

    const scoped = readFailureMessage(validateTemplate("{{ inputs.a }} {{ event.payload.title }}"));
    expect(scoped).toContain("character 16");
    expect(scoped).toContain("event");

    // Emoji is two UTF-16 code units, so counting code units would give character 4.
    expect(readFailureMessage(validateTemplate("😀 {{ inputs.a"))).toContain("character 3 ");
    expect(readFailureMessage(validateTemplate("😀 {{ event.id }}"))).toContain("character 3 ");

    expect(isTemplate("{{ inputs.labels }}")).toBe(true);
    expect(isTemplate("Write {{ '{{' }} here.")).toBe(true);
    expect(isTemplate("A plain title with } and { in it")).toBe(false);
  });
});

describe("parseExpression", () => {
  it("parses and reuses compiled programs, and reports syntax and limit errors without validation fix text", () => {
    expect(Exit.isSuccess(Effect.runSyncExit(parseExpression(`event.kind == "x"`)))).toBe(true);

    const parsed = readFailureMessage(parseExpression("event.kind =="));
    const checked = readFailureMessage(validateExpression("event.kind ==", "event"));
    expect(parsed).toMatch(/^that expression is not valid CEL: /);
    expect(checked).toMatch(/^This expression is not valid CEL: /);
    expect(checked).toMatch(/Correct the expression\.$/);
    expect(parsed).not.toContain("Correct");
    expect(parsed).toContain(
      readEvaluatorSummary(readFailureMessage(evaluateExpression("event.kind ==", {}))),
    );

    expect(readFailureMessage(parseExpression(buildListSource(10000)))).toContain(
      "maxListElements",
    );

    const context = { event: { kind: "github.pr.opened", refs: ["github:pr:o/r#87"] } };
    const source = `event.kind == "github.pr.opened" && "github:pr:o/r#87" in event.refs`;
    const program = Effect.runSync(parseExpression(source));
    expect(Effect.runSync(provideUnlimitedBudget(evaluateExpression(program, context)))).toBe(true);
    expect(Effect.runSync(provideUnlimitedBudget(evaluateExpression(program, context)))).toBe(
      Effect.runSync(provideUnlimitedBudget(evaluateExpression(source, context))),
    );
    expect(
      Effect.runSync(
        provideUnlimitedBudget(
          evaluateExpression(program, { event: { kind: "github.pr.closed", refs: [] } }),
        ),
      ),
    ).toBe(false);
  });
});

describe("evaluateExpression budget", () => {
  const context = { event: { payload: { items: [0, 1, 2] } } };
  const source = "event.payload.items[0] == 0";
  const provideZeroBudget = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
    Effect.provideService(effect, ExpressionBudget, Duration.zero);
  const provideBudget = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
    Effect.provideService(effect, ExpressionBudget, Duration.millis(50));

  const readClock = (...times: ReadonlyArray<number>): MockInstance<() => number> => {
    const remaining = [...times];
    return vi.spyOn(performance, "now").mockImplementation(() => remaining.shift() ?? 0);
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reports overruns with budget and elapsed time without retiring the expression", () => {
    const first = readFailureMessage(provideZeroBudget(evaluateExpression(source, context)));
    expect(first.toLowerCase()).toContain("budget");
    expect(countNumbers(first)).toBeGreaterThanOrEqual(2);

    const second = readFailureMessage(provideZeroBudget(evaluateExpression(source, context)));
    expect(second.toLowerCase()).toContain("budget");

    expect(Effect.runSync(provideUnlimitedBudget(evaluateExpression(source, context)))).toBe(true);
  });

  it("retries once when the first clock reading exceeds the budget and fails only if both exceed it", () => {
    const program = Effect.runSync(parseExpression(source));

    readClock(0, 82, 100, 101);
    expect(Effect.runSync(provideBudget(evaluateExpression(program, context)))).toBe(true);
    vi.restoreAllMocks();

    readClock(0, 82, 100, 190);
    const message = readFailureMessage(provideBudget(evaluateExpression(program, context)));
    expect(message).toContain("90 ms");
    expect(message.toLowerCase()).toContain("budget");
    vi.restoreAllMocks();

    const clock = readClock(0, 1);
    expect(Effect.runSync(provideBudget(evaluateExpression(source, context)))).toBe(true);
    expect(clock).toHaveBeenCalledTimes(2);
  });
});

describe("evaluateCondition and formatExpressionValue", () => {
  const context = {
    inputs: { approve: true, target: 3 },
    steps: { review: { output: { verdict: "approved", items: [1, 2] } } },
  };

  it("evaluates boolean conditions, supports has(), and fails on absent paths or non-boolean results", () => {
    expect(
      Effect.runSync(
        provideUnlimitedBudget(
          evaluateCondition('inputs.approve && steps.review.output.verdict == "approved"', context),
        ),
      ),
    ).toBe(true);
    expect(
      Effect.runSync(
        provideUnlimitedBudget(
          evaluateCondition("size(steps.review.output.items) >= inputs.target", context),
        ),
      ),
    ).toBe(false);
    expect(
      Effect.runSync(provideUnlimitedBudget(evaluateCondition("!has(steps.fix)", context))),
    ).toBe(true);
    expect(
      Effect.runSync(provideUnlimitedBudget(evaluateCondition("has(steps.review)", context))),
    ).toBe(true);

    for (const [label, source] of [
      ["absent step", "steps.fix.output.verdict == 'approved'"],
      ["absent field", "steps.review.output.no_such_field == 1"],
      ["string result", "steps.review.output.verdict"],
      ["number result", "inputs.target"],
      ["list result", "steps.review.output.items"],
    ] as const) {
      expect(readFailureMessage(evaluateCondition(source, context)), label).toMatch(/\S/);
    }
  });

  it("formats integers, large BigInts, and undefined safely", () => {
    expect(formatExpressionValue(3n)).toBe("3");
    expect(formatExpressionValue(2n ** 64n)).toBe("a value with no JSON form");
    expect(formatExpressionValue(undefined)).toBe("nothing");
  });
});
