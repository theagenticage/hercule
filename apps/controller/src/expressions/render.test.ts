/**
 * How a run renders the templates in a step's params: a template that is one
 * expression keeps the expression's type, any other template becomes text,
 * and every string in the params is rendered, at any depth.
 */
import { describe, expect, it } from "vitest";
import { Cause, Effect, Exit, Option } from "effect";
import {
  evaluateExpression,
  evaluateMapping,
  renderInputTemplate,
  renderTemplate,
  renderTemplates,
} from "./index";
import { provideUnlimitedBudget } from "./testing";

const CONTEXT = {
  inputs: { count: 3, price: 2.5, first: 0, title: "Fix login", labels: ["bug"], urgent: true },
  steps: { create: { output: { id: "t_1", items: [1, 2] } } },
};

const render = (template: string): unknown =>
  Effect.runSync(provideUnlimitedBudget(renderTemplate(template, CONTEXT)));

/** Returns the message a render failed with. */
const readFailure = (effect: Effect.Effect<unknown, { readonly message: string }>): string => {
  const exit = Effect.runSyncExit(provideUnlimitedBudget(effect));
  if (Exit.isSuccess(exit))
    throw new Error(`expected a failure, got ${JSON.stringify(exit.value)}`);
  return Option.getOrThrow(Cause.findErrorOption(exit.cause)).message;
};

describe("renderTemplate and renderTemplates", () => {
  it("preserves JSON types for single expressions, converts BigInts, interpolates text, and renders nested params", () => {
    expect(render("{{ inputs.count }}")).toBe(3);
    expect(render("{{ inputs.urgent }}")).toBe(true);
    expect(render("{{ inputs.labels }}")).toEqual(["bug"]);
    expect(render("{{ steps.create.output.id }}")).toBe("t_1");

    expect(render("{{ size(steps.create.output.items) }}")).toBe(2);
    expect(render("{{ [1, 2] }}")).toEqual([1, 2]);
    expect(render("{{ {'a': 1} }}")).toEqual({ a: 1 });

    expect(render("Fix {{ inputs.count }} bugs")).toBe("Fix 3 bugs");
    expect(render("{{ inputs.title }}: {{ inputs.labels }}")).toBe('Fix login: ["bug"]');
    expect(render(" {{ inputs.count }}")).toBe(" 3");
    expect(render("{{ size(steps.create.output.items) }} items")).toBe("2 items");
    expect(render("{{ '{{' }} not a template")).toBe("{{ not a template");

    expect(
      Effect.runSync(
        provideUnlimitedBudget(
          renderTemplates(
            {
              title: "{{ inputs.title }}",
              priority: "high",
              count: 7,
              provenance: [{ ref: "run {{ inputs.count }}", note: null }],
            },
            CONTEXT,
          ),
        ),
      ),
    ).toEqual({
      title: "Fix login",
      priority: "high",
      count: 7,
      provenance: [{ ref: "run 3", note: null }],
    });
  });

  it("reports missing references, non-JSON values, division by zero, and nested failing paths", () => {
    expect(readFailure(renderTemplate("{{ steps.missing.output.id }}", CONTEXT))).toMatch(
      /character 1/,
    );
    expect(readFailure(renderTemplate("{{ b'abc' }}", CONTEXT))).toMatch(
      /cannot be written as JSON/,
    );
    expect(readFailure(renderTemplate("{{ 9223372036854775807 }}", CONTEXT))).toMatch(
      /cannot be written as JSON/,
    );
    expect(readFailure(renderTemplate("{{ inputs.price / 0.0 }}", CONTEXT))).toMatch(
      /infinity or the NaN/,
    );
    expect(readFailure(renderTemplate("{{ inputs.price % 0.0 }}", CONTEXT))).toMatch(
      /infinity or the NaN/,
    );
    expect(
      readFailure(renderTemplates({ provenance: [{ ref: "{{ steps.gone.output }}" }] }, CONTEXT)),
    ).toMatch(/provenance\.0\.ref/);
  });
});

describe("renderInputTemplate", () => {
  const context = {
    inputs: {
      body: "Ship it. $webshop:release now, then $review.",
      name: "release",
      note: "see `$review` and $20",
      payload: { summary: "run $review please" },
      count: 3,
    },
    steps: {},
  };
  const renderInput = (template: string): string =>
    Effect.runSync(provideUnlimitedBudget(renderInputTemplate(template, context)));

  it("escapes Skill References in inserted values (strings, JSON, split boundaries) while keeping the template's own and code spans", () => {
    expect(renderInput("$review CI said: {{ inputs.body }}")).toBe(
      "$review CI said: Ship it. \\$webshop:release now, then \\$review.",
    );
    expect(renderInput("{{ inputs.body }}")).toBe(
      "Ship it. \\$webshop:release now, then \\$review.",
    );
    expect(renderInput("x\n{{ inputs.payload.summary }}")).toBe("x\nrun \\$review please");
    expect(renderInput("{{ inputs.name }} $review")).toBe("release $review");
    expect(renderInput("Payload: {{ inputs.payload }}")).toBe(
      'Payload: {"summary":"run \\$review please"}',
    );
    expect(renderInput("{{ inputs.count }}")).toBe("3");
    expect(renderInput("$webshop:{{ inputs.name }} now")).toBe("\\$webshop:release now");
    expect(renderInput("$re{{ inputs.name }}")).toBe("\\$rerelease");
    expect(renderInput("$review {{ inputs.name }}")).toBe("$review release");
    expect(renderInput("$review: {{ inputs.name }}")).toBe("$review: release");
    expect(renderInput("{{ inputs.note }}")).toBe("see `$review` and $20");
  });
});

describe("numbers in a template, whatever their CEL type", () => {
  it("mixes whole numbers, decimals, strings, indexing, and collections", () => {
    expect(render("{{ inputs.count + 1 }}")).toBe(4);
    expect(render("{{ 1 + inputs.count }}")).toBe(4);
    expect(render("{{ inputs.count - 1 }}")).toBe(2);
    expect(render("{{ inputs.price * 2 }}")).toBe(5);
    expect(render("{{ inputs.count / 2 }}")).toBe(1.5);
    expect(render("{{ inputs.count % 2 }}")).toBe(1);
    expect(render("{{ size(inputs.labels) + 0.5 }}")).toBe(1.5);

    expect(JSON.stringify(render("{{ inputs.price * 2 }}"))).toBe("5");
    expect(render("{{ inputs.price * 2 }} items")).toBe("5 items");

    expect(Effect.runSync(provideUnlimitedBudget(evaluateExpression("1 + 2", CONTEXT)))).toBe(3n);
    expect(render("{{ 7 / 2 }}")).toBe(3);
    expect(render("{{ 7 / 2.0 }}")).toBe(3.5);

    expect(render("{{ inputs.count == 3 }}")).toBe(true);
    expect(render("{{ inputs.count < 10 }}")).toBe(true);
    expect(render("{{ inputs.count + 1 > 3 }}")).toBe(true);
    expect(render("{{ 3 == 3.0 }}")).toBe(true);
    expect(render("{{ 3.0 != 3 }}")).toBe(false);
    expect(render("{{ size(inputs.labels) == 1.0 }}")).toBe(true);

    expect(render("{{ 'count: ' + inputs.count }}")).toBe("count: 3");
    expect(render("{{ inputs.count + ' left' }}")).toBe("3 left");
    expect(render("{{ 'price ' + inputs.price }}")).toBe("price 2.5");
    expect(render("{{ 'step ' + 1 }}")).toBe("step 1");
    expect(render("{{ 'step ' + 2.0 }}")).toBe("step 2");

    expect(render("{{ inputs.labels[inputs.first] }}")).toBe("bug");
    expect(render("{{ [1, inputs.price] }}")).toEqual([1, 2.5]);
    expect(render("{{ {'low': 1, 'high': 2.5} }}")).toEqual({ low: 1, high: 2.5 });
  });
});

describe("evaluateMapping, unresolved references, and run context", () => {
  const EVENT_CONTEXT = {
    event: { kind: "pr.opened", payload: { number: 42, labels: ["bug"], title: "Fix login" } },
  };

  const readError = (source: string) => {
    const exit = Effect.runSyncExit(provideUnlimitedBudget(evaluateExpression(source, CONTEXT)));
    if (Exit.isSuccess(exit)) throw new Error(`expected a failure, got ${String(exit.value)}`);
    return Option.getOrThrow(Cause.findErrorOption(exit.cause));
  };

  it("maps inputs and names failing input, output, or non-JSON values", () => {
    const inputs = Effect.runSync(
      provideUnlimitedBudget(
        evaluateMapping(
          {
            prNumber: "event.payload.number",
            labels: "event.payload.labels",
            title: "event.payload.title + '!'",
          },
          EVENT_CONTEXT,
          "input",
        ),
      ),
    );
    expect(inputs).toEqual({ prNumber: 42, labels: ["bug"], title: "Fix login!" });
    expect(
      readFailure(evaluateMapping({ author: "event.payload.author" }, EVENT_CONTEXT, "input")),
    ).toMatch(/^The expression for the input author: /);
    expect(
      readFailure(evaluateMapping({ author: "event.payload.author" }, EVENT_CONTEXT, "output")),
    ).toMatch(/^The expression for the output author: /);
    expect(readFailure(evaluateMapping({ blob: "b'abc'" }, EVENT_CONTEXT, "input"))).toMatch(
      /^The expression for the input blob returns a value that cannot be written as JSON/,
    );
  });

  it("flags unresolved references only on missing keys and handles run.taskId presence and absence", () => {
    expect(readError("steps.missing.output.id").isUnresolvedReference).toBe(true);
    expect(readError("1 / 0").isUnresolvedReference).toBeUndefined();

    const context = { run: { id: "run-1", taskId: "task-1" } };
    expect(
      Effect.runSync(provideUnlimitedBudget(renderTemplate("{{ run.taskId }}", context))),
    ).toBe("task-1");
    expect(
      Effect.runSync(provideUnlimitedBudget(renderTemplate("run {{ run.id }}", context))),
    ).toBe("run run-1");

    expect(readFailure(renderTemplate("{{ run.taskId }}", { run: { id: "run-1" } }))).toContain(
      "run.taskId is not set: this run works on no Task",
    );
    expect(
      readFailure(renderTemplate("{{ inputs.taskId }}", { run: { id: "run-1" }, inputs: {} })),
    ).not.toContain("works on no Task");
  });
});
