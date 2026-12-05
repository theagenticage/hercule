/**
 * Tests the pi adapter's text generation with a fake pi, so no vendor code
 * runs: how pi is launched, and how each way the call can end is reported.
 * The events pushed to the fake follow the shapes pi 0.85.1 emits.
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Effect, Fiber, Option } from "effect";
import { TestClock } from "effect/testing";
import { RPC_DEADLINE } from "./rpc";
import type { OutputSchema, TextGenerationOutcome, TextGenerationSpec } from "@hercule/protocol";
import { buildTextGenerationContext } from "../testing";
import type { HarnessAdapter } from "../index";
import { makePiAdapter } from "./adapter";
import {
  ACCESS_MODE_VARIABLE,
  MCP_GATEWAY_URL_VARIABLE,
  OUTPUT_SCHEMA_VARIABLE,
  SUBAGENTS_VARIABLE,
  SUBMIT_RESULT_TOOL,
} from "./extension";
import {
  answerShippedModels,
  buildContext,
  buildFakePiSeam,
  buildRefusal,
  cleanupHomes,
  createPiHome,
  listAgentSpawns,
  listSentCommands,
  settle,
  waitUntil,
  type FakePiBehaviour,
  type Spawn,
} from "./testing";

afterAll(cleanupHomes);

const OUTPUT_SCHEMA: OutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["title", "needsRefinement"],
  properties: { title: { type: "string" }, needsRefinement: { type: "boolean" } },
};

const INSTRUCTIONS = "Write a short title for the conversation.";

const SPEC: TextGenerationSpec = {
  model: "glm-5.3-flash",
  instructions: INSTRUCTIONS,
  input: "can you help me fix the flaky login test?",
  outputSchema: OUTPUT_SCHEMA,
};

const ANSWER = { title: "Fixing a flaky login test", needsRefinement: false };

const SUBMIT_CALL = "call-submit-1";

const USAGE = { input: 261, output: 27, cacheRead: 0, cacheWrite: 0, cost: { total: 0.0000263 } };

/**
 * Makes a text generation on `adapter` in a new scratch directory, which the
 * runner makes and removes in production. An error message the adapter fails
 * with becomes a `failed` outcome, as the runner does.
 */
const generate = (
  adapter: HarnessAdapter,
  home: string = createPiHome(),
  runnerEnv: Readonly<Record<string, string>> = {},
): Effect.Effect<TextGenerationOutcome> =>
  Effect.suspend(() => {
    const ctx = buildContext(home);
    return adapter.generateText(
      buildTextGenerationContext({ ...ctx, env: { ...ctx.env, ...runnerEnv } }),
      SPEC,
    );
  }).pipe(
    Effect.catch((message) =>
      Effect.succeed<TextGenerationOutcome>({ outcome: "failed", message }),
    ),
  );

/**
 * Starts a text generation on a fake pi and waits until the adapter has
 * launched pi. `runnerEnv` holds variables added to the runner's own
 * environment, which the adapter passes on to pi.
 */
const startGeneration = async (
  behaviour: FakePiBehaviour = {},
  runnerEnv: Readonly<Record<string, string>> = {},
): Promise<{
  readonly outcome: Promise<TextGenerationOutcome>;
  readonly child: Spawn;
  readonly spawns: ReadonlyArray<Spawn>;
}> => {
  const { seam, spawns } = buildFakePiSeam(behaviour);
  const outcome = Effect.runPromise(generate(makePiAdapter(seam), createPiHome(), runnerEnv));
  await waitUntil("launched a pi", () => spawns.length === 1);
  return { outcome, child: spawns[0]!, spawns };
};

/** Pushes the events of a turn in which the model calls `submit_result` with `args`. */
const answerWith = (child: Spawn, args: Record<string, unknown>): void => {
  child.push({ type: "agent_start" });
  child.push({
    type: "tool_execution_start",
    toolCallId: SUBMIT_CALL,
    toolName: SUBMIT_RESULT_TOOL,
    args,
  });
  child.push({
    type: "tool_execution_end",
    toolCallId: SUBMIT_CALL,
    toolName: SUBMIT_RESULT_TOOL,
    result: { content: [{ type: "text", text: "Recorded." }] },
  });
  child.push({
    type: "turn_end",
    message: { role: "assistant", stopReason: "toolUse", usage: USAGE },
  });
  child.push({ type: "agent_settled" });
};

const readFlagValue = (argv: ReadonlyArray<string>, flag: string): string | undefined =>
  argv[argv.indexOf(flag) + 1];

describe("a text generation on pi", () => {
  it("returns the submitted value and the usage when the value matches the schema", async () => {
    const { outcome, child } = await startGeneration();

    answerWith(child, ANSWER);

    await expect(outcome).resolves.toEqual({
      outcome: "ok",
      value: ANSWER,
      usage: {
        inputTokens: 261,
        outputTokens: 27,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0.0000263,
      },
    });
  });

  it("sends the input as the one prompt", async () => {
    const { outcome, child } = await startGeneration();

    answerWith(child, ANSWER);
    await outcome;

    expect(child.sent.filter((one) => one.type === "prompt").map((one) => one.command)).toEqual([
      expect.objectContaining({ message: SPEC.input }),
    ]);
  });

  it("reports invalid output when the submitted value does not match the schema", async () => {
    const { outcome, child } = await startGeneration();

    answerWith(child, { title: 42, needsRefinement: false });

    const result = await outcome;

    expect(result.outcome).toBe("invalid-output");
    expect(result.outcome === "invalid-output" && result.reason).toContain("title");
  });

  it("reports invalid output, without asking again, when pi settles with no submission", async () => {
    const { outcome, child } = await startGeneration();

    child.push({ type: "agent_start" });
    child.push({
      type: "turn_end",
      message: { role: "assistant", stopReason: "stop", usage: USAGE },
    });
    child.push({ type: "agent_settled" });

    const result = await outcome;

    expect(result.outcome).toBe("invalid-output");
    expect(result.outcome === "invalid-output" && result.reason).toContain(SUBMIT_RESULT_TOOL);
    expect(child.sent.filter((one) => one.type === "prompt")).toHaveLength(1);
  });

  it("stops a model that keeps sending values the schema rejects, and reports invalid output", async () => {
    const { outcome, child } = await startGeneration();

    child.push({ type: "agent_start" });
    for (const callId of ["call-1", "call-2", "call-3"]) {
      child.push({
        type: "tool_execution_start",
        toolCallId: callId,
        toolName: SUBMIT_RESULT_TOOL,
        args: { title: 1 },
      });
      child.push({
        type: "tool_execution_end",
        toolCallId: callId,
        toolName: SUBMIT_RESULT_TOOL,
        isError: true,
        result: { content: [{ type: "text", text: "Validation failed" }] },
      });
    }
    await waitUntil("asked pi to abort", () => child.sent.some((one) => one.type === "abort"));
    child.push({ type: "agent_settled" });

    await expect(outcome).resolves.toMatchObject({ outcome: "invalid-output" });
  });

  it("reports a failure with pi's error when the model call ends in an error", async () => {
    const { outcome, child } = await startGeneration();

    child.push({ type: "agent_start" });
    child.push({
      type: "turn_end",
      message: { role: "assistant", stopReason: "error", errorMessage: "401 invalid api key" },
    });
    child.push({ type: "agent_end", messages: [], willRetry: false });
    child.push({ type: "agent_settled" });

    await expect(outcome).resolves.toEqual({ outcome: "failed", message: "401 invalid api key" });
  });

  it("reports a failure without pi's error output when pi exits before it answers", async () => {
    const { outcome, child } = await startGeneration();

    // The message is stored and shown, and error output can hold a credential.
    child.crash("pi: Z.ai rejected the key zai-secret-123");

    await expect(outcome).resolves.toEqual({
      outcome: "failed",
      message: "pi exited before it answered",
    });
  });

  it("reports a failure with the cause when pi's output cannot be read", async () => {
    const { outcome, child } = await startGeneration();

    // The cause is Hercule's own text, unlike pi's error output, so it can be shown.
    child.failRead("A line is longer than 10 characters, the limit for one line.");

    await expect(outcome).resolves.toEqual({
      outcome: "failed",
      message:
        "reading pi's output failed: A line is longer than 10 characters, the limit for one line.",
    });
    expect(child.kills()).toBeGreaterThan(0);
  });

  it("reports a failure when pi will not start", async () => {
    const { seam } = buildFakePiSeam({ dies: true });

    const outcome = await Effect.runPromise(generate(makePiAdapter(seam)));

    expect(outcome).toEqual({ outcome: "failed", message: "pi exited before it answered" });
  });

  it("reports a failure without waiting for a stderr a descendant of pi holds open", async () => {
    const { seam } = buildFakePiSeam({ dies: true, holdsStderr: true });

    const outcome = await Effect.runPromise(generate(makePiAdapter(seam)));

    expect(outcome).toEqual({ outcome: "failed", message: "pi exited before it answered" });
  });

  it("waits past the deadline of a running pi for pi to take the prompt, then returns the answer", async () => {
    const { seam, spawns } = buildFakePiSeam({ answers: { prompt: () => undefined } });

    const outcome = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const generating = yield* Effect.forkChild(generate(makePiAdapter(seam)));
          yield* Effect.promise(() =>
            waitUntil(
              "sent the prompt",
              () => listSentCommands(spawns[0]?.sent ?? [], "prompt").length === 1,
            ),
          );
          yield* TestClock.adjust(RPC_DEADLINE);
          const child = spawns[0]!;
          child.push({
            type: "response",
            id: listSentCommands(child.sent, "prompt")[0]!["id"],
            success: true,
          });
          answerWith(child, ANSWER);
          return yield* Fiber.join(generating);
        }),
        TestClock.layer(),
      ),
    );

    expect(outcome).toMatchObject({ outcome: "ok", value: ANSWER });
  });

  it("reports a failure when pi refuses the prompt", async () => {
    const { outcome } = await startGeneration({
      answers: { prompt: () => ({ success: false, error: "No API key found for zai" }) },
    });

    await expect(outcome).resolves.toEqual({
      outcome: "failed",
      message: "No API key found for zai",
    });
  });

  it("fails at once, without waiting for the turn, when the model calls another tool", async () => {
    const { outcome, child } = await startGeneration();

    child.push({ type: "agent_start" });
    child.push({
      type: "tool_execution_start",
      toolCallId: "call-bash-1",
      toolName: "bash",
      args: { command: "ls" },
    });

    await expect(outcome).resolves.toEqual({
      outcome: "failed",
      message: `the model tried to use a tool other than ${SUBMIT_RESULT_TOOL}, and a text generation allows only ${SUBMIT_RESULT_TOOL}`,
    });
    expect(child.kills()).toBe(1);
  });

  it("keeps the name of a tool the model chose out of the failure message", async () => {
    const { outcome, child } = await startGeneration();
    const modelChosenName = "PRIVATE_CUSTOMER_KEY_73dbfa";

    // pi reports the start of a call to a tool that does not exist before it
    // finds out that the tool does not exist, so the name is the model's text.
    child.push({
      type: "tool_execution_start",
      toolCallId: "call-made-up-1",
      toolName: modelChosenName,
      args: {},
    });

    const settled = await outcome;
    expect(settled.outcome).toBe("failed");
    expect(JSON.stringify(settled)).not.toContain(modelChosenName);
  });

  it("fails, and does not judge a later answer, when pi asks for an approval", async () => {
    const { outcome, child } = await startGeneration();

    child.push({
      type: "extension_ui_request",
      id: "ui-1",
      method: "confirm",
      title: "Approve write?",
      message: JSON.stringify({ toolCallId: "call-write-1", command: "", path: "/etc/hosts" }),
    });
    // A valid answer after the request must not count.
    answerWith(child, ANSWER);

    await expect(outcome).resolves.toEqual({
      outcome: "failed",
      message: `pi asked for approval, and a text generation allows only ${SUBMIT_RESULT_TOOL} and has nobody to ask`,
    });
    expect(child.kills()).toBe(1);
  });

  it("does not fail the call for pi's notifications, which need no answer", async () => {
    const { outcome, child } = await startGeneration();

    child.push({ type: "extension_ui_request", id: "ui-2", method: "notify", message: "hello" });
    answerWith(child, ANSWER);

    await expect(outcome).resolves.toMatchObject({ outcome: "ok", value: ANSWER });
  });
});

describe("launching pi for a text generation", () => {
  it("keeps no session and has only the submit_result tool", async () => {
    const { outcome, child } = await startGeneration();
    const argv = child.command;

    expect(argv).toContain("--no-session");
    expect(argv).toContain("--no-builtin-tools");
    // `--no-tools` would also remove the extension's `submit_result`.
    expect(argv).not.toContain("--no-tools");
    // The extension always registers `bash`, which `--no-builtin-tools` keeps.
    expect(readFlagValue(argv, "--exclude-tools")).toBe("bash");
    expect(argv).not.toContain("--session-dir");
    expect(readFlagValue(argv, "--model")).toBe("zai/glm-5.3-flash");
    expect(readFlagValue(argv, "--thinking")).toBe("off");

    answerWith(child, ANSWER);
    await outcome;
  });

  it("loads none of pi's MCP, and removes a gateway address the runner inherited", async () => {
    // A runner started from inside a pi session inherits that session's value.
    const { outcome, child } = await startGeneration(
      {},
      { [MCP_GATEWAY_URL_VARIABLE]: "http://127.0.0.1:7421/mcp" },
    );

    expect(child.command).not.toContain("builtin:mcp");
    expect(child.command).not.toContain("builtin:tool-search");
    expect(child.env).not.toHaveProperty(MCP_GATEWAY_URL_VARIABLE);

    answerWith(child, ANSWER);
    await outcome;
  });

  it("gives pi the schema and the approval hook, and none of a session's other settings", async () => {
    const { outcome, child } = await startGeneration();

    expect(child.env[OUTPUT_SCHEMA_VARIABLE]).toBe(JSON.stringify(OUTPUT_SCHEMA));
    // Never full access: a tool pi kept by mistake would then run unasked.
    expect(child.env[ACCESS_MODE_VARIABLE]).toBe("approval-required");
    expect(child.env[SUBAGENTS_VARIABLE]).toBeUndefined();

    answerWith(child, ANSWER);
    await outcome;
  });

  it("passes the instructions as a file path, not as text", async () => {
    const { outcome, child } = await startGeneration();

    const path = readFlagValue(child.command, "--system-prompt")!;
    expect(readFileSync(path, "utf8")).toBe(INSTRUCTIONS);
    expect(child.command).not.toContain(INSTRUCTIONS);

    answerWith(child, ANSWER);
    await outcome;
  });

  it("runs pi in the scratch directory of the call, and keeps pi's files in it", async () => {
    const { outcome, child } = await startGeneration();
    const scratch = child.cwd!;
    // pi's agent directory is the scratch directory too, so the files pi
    // writes there go when the runner removes it.
    expect(child.env["PI_CODING_AGENT_DIR"]).toBe(scratch);
    expect(existsSync(join(scratch, "extension.ts"))).toBe(true);
    expect(readFlagValue(child.command, "--system-prompt")!.startsWith(scratch)).toBe(true);
    expect(readFlagValue(child.command, "-e")!.startsWith(scratch)).toBe(true);

    answerWith(child, ANSWER);
    await outcome;

    expect(child.kills()).toBe(1);
  });

  it("gives pi the model catalog the probe stored in the Harness Home", async () => {
    const { seam, spawns } = buildFakePiSeam();
    const home = createPiHome();
    const catalog = '{"models":["a-model-newer-than-pi"]}';
    writeFileSync(join(home, "models-store.json"), catalog, { mode: 0o600 });
    const outcome = Effect.runPromise(generate(makePiAdapter(seam), home));
    await waitUntil("launched a pi", () => spawns.length === 1);
    const child = spawns[0]!;

    const copy = join(child.cwd!, "models-store.json");
    expect(readFileSync(copy, "utf8")).toBe(catalog);
    expect(statSync(copy).mode & 0o777).toBe(0o600);

    answerWith(child, ANSWER);
    await outcome;
  });

  it("starts pi when the Harness Home holds no stored model catalog", async () => {
    const { outcome, child } = await startGeneration();

    expect(existsSync(join(child.cwd!, "models-store.json"))).toBe(false);

    answerWith(child, ANSWER);
    await expect(outcome).resolves.toMatchObject({ outcome: "ok" });
  });

  it("writes nothing into the Harness Home", async () => {
    const { seam, spawns } = buildFakePiSeam();
    const home = createPiHome();
    const outcome = Effect.runPromise(generate(makePiAdapter(seam), home));
    await waitUntil("launched a pi", () => spawns.length === 1);

    answerWith(spawns[0]!, ANSWER);
    await outcome;

    expect(readdirSync(home)).toEqual([]);
  });

  it("declares the request's catalog models that pi lacks in the scratch directory, never in the Harness Home", async () => {
    const { seam, spawns } = buildFakePiSeam({
      answers: answerShippedModels("openrouter", ["shipped/model"]),
    });
    const home = createPiHome();
    const ctx = {
      ...buildContext(home),
      modelArgument: "openrouter/{model}",
      catalogModels: [
        { slug: "shipped/model", name: "Shipped: Model", imageInput: null },
        { slug: "fake-vendor/fake-model:free", name: "Fake: Model", imageInput: null },
      ],
    };
    const outcome = Effect.runPromise(
      Effect.catch(
        makePiAdapter(seam).generateText(buildTextGenerationContext(ctx), {
          ...SPEC,
          model: "fake-vendor/fake-model:free",
        }),
        (message) => Effect.succeed<TextGenerationOutcome>({ outcome: "failed", message }),
      ),
    );
    await waitUntil("launched a pi", () => listAgentSpawns(spawns).length === 1);
    const child = listAgentSpawns(spawns)[0]!;

    expect(
      JSON.parse(readFileSync(join(child.cwd!, "models.json"), "utf8")) as unknown,
    ).toMatchObject({
      providers: { openrouter: { models: [{ id: "fake-vendor/fake-model:free" }] } },
    });
    expect(readdirSync(home)).toEqual([]);

    answerWith(child, ANSWER);
    await outcome;
  });

  it("lists the shipped models from the store it copied, so a store that changes meanwhile does not reach the call's pi", async () => {
    const home = createPiHome();
    const copied = '{"stored":"when the call began"}';
    writeFileSync(join(home, "models-store.json"), copied);
    const seenStores: Array<string | undefined> = [];
    const { seam, spawns } = buildFakePiSeam({
      answers: answerShippedModels("openrouter", ["shipped/model"]),
      atSpawn: (env) => {
        const path = join(env["PI_CODING_AGENT_DIR"]!, "models-store.json");
        seenStores.push(existsSync(path) ? readFileSync(path, "utf8") : undefined);
        // A refreshed store lands in the home while the call starts.
        writeFileSync(join(home, "models-store.json"), '{"stored":"by a later refresh"}');
      },
    });
    const ctx = {
      ...buildContext(home),
      modelArgument: "openrouter/{model}",
      catalogModels: [{ slug: "fake-vendor/fake-model:free", name: "Fake", imageInput: null }],
    };
    const outcome = Effect.runPromise(
      Effect.catch(
        makePiAdapter(seam).generateText(buildTextGenerationContext(ctx), SPEC),
        (message) => Effect.succeed<TextGenerationOutcome>({ outcome: "failed", message }),
      ),
    );
    await waitUntil("launched a pi", () => listAgentSpawns(spawns).length === 1);

    // The listing of shipped models and the call's own pi saw the same store.
    expect(seenStores).toEqual([copied, copied]);

    answerWith(listAgentSpawns(spawns)[0]!, ANSWER);
    await outcome;
  });

  it("fails the call, and launches no pi, when pi cannot list the models it ships", async () => {
    const { seam, spawns } = buildFakePiSeam({
      answers: { get_available_models: () => buildRefusal("no models") },
    });
    const ctx = {
      ...buildContext(createPiHome()),
      modelArgument: "openrouter/{model}",
      catalogModels: [{ slug: "a/b", name: "A B", imageInput: null }],
    };

    const outcome = await Effect.runPromise(
      Effect.catch(
        makePiAdapter(seam).generateText(buildTextGenerationContext(ctx), SPEC),
        (message) => Effect.succeed<TextGenerationOutcome>({ outcome: "failed", message }),
      ),
    );

    expect(outcome).toMatchObject({
      outcome: "failed",
      message: expect.stringContaining("could not list the models it ships") as unknown,
    });
    expect(listAgentSpawns(spawns)).toEqual([]);
  });

  it("writes no models file when the request carries no catalog models", async () => {
    const { outcome, child } = await startGeneration();

    expect(existsSync(join(child.cwd!, "models.json"))).toBe(false);

    answerWith(child, ANSWER);
    await outcome;
  });

  it("gives pi a copy of the Harness Home's models.json, so a provider's own settings apply", async () => {
    const home = createPiHome();
    const original = JSON.stringify({ providers: { zai: { baseUrl: "http://127.0.0.1:9" } } });
    writeFileSync(join(home, "models.json"), original);
    const { seam, spawns } = buildFakePiSeam();
    const outcome = Effect.runPromise(generate(makePiAdapter(seam), home));
    await waitUntil("launched a pi", () => spawns.length === 1);

    expect(readFileSync(join(spawns[0]!.cwd!, "models.json"), "utf8")).toBe(original);

    answerWith(spawns[0]!, ANSWER);
    await outcome;
    expect(readFileSync(join(home, "models.json"), "utf8")).toBe(original);
  });

  it("fails without prompting when pi picked a similar model instead of the one asked for", async () => {
    const { outcome, child } = await startGeneration({
      answers: {
        get_state: () => ({
          success: true,
          data: { model: { provider: "zai", id: "glm-5.3-flash-pro" } },
        }),
      },
    });

    await expect(outcome).resolves.toMatchObject({
      outcome: "failed",
      message: expect.stringContaining("instead of zai/glm-5.3-flash") as unknown,
    });
    expect(child.sent.map((one) => one.type)).toEqual(["get_state"]);
    expect(child.kills()).toBe(1);
  });

  it("kills pi when the caller gives up", async () => {
    const { seam, spawns } = buildFakePiSeam();
    const adapter = makePiAdapter(seam);
    const call = Effect.runPromise(
      adapter
        .generateText(buildTextGenerationContext(buildContext(createPiHome())), SPEC)
        .pipe(Effect.timeoutOption("50 millis")),
    );
    await waitUntil("launched a pi", () => spawns.length === 1);

    expect(Option.isNone(await call)).toBe(true);
    await settle();

    expect(spawns[0]!.kills()).toBe(1);
  });

  it("returns only after a pi that shuts down slowly has exited", async () => {
    const exit = Promise.withResolvers<void>();
    const { seam, spawns } = buildFakePiSeam({ exitsAfterKill: exit.promise });
    const outcome = Effect.runPromise(generate(makePiAdapter(seam)));
    await waitUntil("launched a pi", () => spawns.length === 1);
    answerWith(spawns[0]!, ANSWER);
    await waitUntil("asked pi to stop", () => spawns[0]!.kills() === 1);

    let returned = false;
    void outcome.then(() => {
      returned = true;
    });
    await settle();
    expect(returned).toBe(false);

    exit.resolve();
    await expect(outcome).resolves.toMatchObject({ outcome: "ok" });
  });
});
