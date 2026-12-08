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
  it("sends the input prompt, ignores notify UI requests, and returns the submitted value and usage", async () => {
    const { outcome, child } = await startGeneration();

    child.push({ type: "extension_ui_request", id: "ui-2", method: "notify", message: "hello" });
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
    expect(child.sent.filter((one) => one.type === "prompt").map((one) => one.command)).toEqual([
      expect.objectContaining({ message: SPEC.input }),
    ]);
  });

  it("reports invalid-output for schema mismatch, missing submission, and repeated rejected submissions", async () => {
    const badSchema = await startGeneration();
    answerWith(badSchema.child, { title: 42, needsRefinement: false });
    const badResult = await badSchema.outcome;
    expect(badResult.outcome, "schema mismatch").toBe("invalid-output");
    expect(badResult.outcome === "invalid-output" && badResult.reason, "schema mismatch").toContain(
      "title",
    );

    const noSubmit = await startGeneration();
    noSubmit.child.push({ type: "agent_start" });
    noSubmit.child.push({
      type: "turn_end",
      message: { role: "assistant", stopReason: "stop", usage: USAGE },
    });
    noSubmit.child.push({ type: "agent_settled" });
    const noSubmitResult = await noSubmit.outcome;
    expect(noSubmitResult.outcome, "no submission").toBe("invalid-output");
    expect(
      noSubmitResult.outcome === "invalid-output" && noSubmitResult.reason,
      "no submission",
    ).toContain(SUBMIT_RESULT_TOOL);
    expect(
      noSubmit.child.sent.filter((one) => one.type === "prompt"),
      "no submission",
    ).toHaveLength(1);

    const repeated = await startGeneration();
    repeated.child.push({ type: "agent_start" });
    for (const callId of ["call-1", "call-2", "call-3"]) {
      repeated.child.push({
        type: "tool_execution_start",
        toolCallId: callId,
        toolName: SUBMIT_RESULT_TOOL,
        args: { title: 1 },
      });
      repeated.child.push({
        type: "tool_execution_end",
        toolCallId: callId,
        toolName: SUBMIT_RESULT_TOOL,
        isError: true,
        result: { content: [{ type: "text", text: "Validation failed" }] },
      });
    }
    await waitUntil("asked pi to abort", () =>
      repeated.child.sent.some((one) => one.type === "abort"),
    );
    repeated.child.push({ type: "agent_settled" });
    await expect(repeated.outcome).resolves.toMatchObject({ outcome: "invalid-output" });
  });

  it("reports failures for model error, crash (without stderr leak), read error, startup failure, held stderr, and prompt refusal", async () => {
    const modelErr = await startGeneration();
    modelErr.child.push({ type: "agent_start" });
    modelErr.child.push({
      type: "turn_end",
      message: { role: "assistant", stopReason: "error", errorMessage: "401 invalid api key" },
    });
    modelErr.child.push({ type: "agent_end", messages: [], willRetry: false });
    modelErr.child.push({ type: "agent_settled" });
    await expect(modelErr.outcome).resolves.toEqual({
      outcome: "failed",
      message: "401 invalid api key",
    });

    const crashed = await startGeneration();
    crashed.child.crash("pi: Z.ai rejected the key zai-secret-123");
    await expect(crashed.outcome).resolves.toEqual({
      outcome: "failed",
      message: "pi exited before it answered",
    });

    const readFailed = await startGeneration();
    readFailed.child.failRead("A line is longer than 10 characters, the limit for one line.");
    await expect(readFailed.outcome).resolves.toEqual({
      outcome: "failed",
      message:
        "reading pi's output failed: A line is longer than 10 characters, the limit for one line.",
    });
    expect(readFailed.child.kills()).toBeGreaterThan(0);

    const wontStart = await Effect.runPromise(
      generate(makePiAdapter(buildFakePiSeam({ dies: true }).seam)),
    );
    expect(wontStart, "wontStart").toEqual({
      outcome: "failed",
      message: "pi exited before it answered",
    });

    const heldStderr = await Effect.runPromise(
      generate(makePiAdapter(buildFakePiSeam({ dies: true, holdsStderr: true }).seam)),
    );
    expect(heldStderr, "heldStderr").toEqual({
      outcome: "failed",
      message: "pi exited before it answered",
    });

    const refused = await startGeneration({
      answers: { prompt: () => ({ success: false, error: "No API key found for zai" }) },
    });
    await expect(refused.outcome).resolves.toEqual({
      outcome: "failed",
      message: "No API key found for zai",
    });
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

  it("fails immediately and kills pi on forbidden tools (without echoing tool name) or approval requests", async () => {
    const otherTool = await startGeneration();
    otherTool.child.push({ type: "agent_start" });
    otherTool.child.push({
      type: "tool_execution_start",
      toolCallId: "call-bash-1",
      toolName: "bash",
      args: { command: "ls" },
    });
    await expect(otherTool.outcome).resolves.toEqual({
      outcome: "failed",
      message: `the model tried to use a tool other than ${SUBMIT_RESULT_TOOL}, and a text generation allows only ${SUBMIT_RESULT_TOOL}`,
    });
    expect(otherTool.child.kills()).toBe(1);

    const modelChosenName = "PRIVATE_CUSTOMER_KEY_73dbfa";
    const secretTool = await startGeneration();
    secretTool.child.push({
      type: "tool_execution_start",
      toolCallId: "call-made-up-1",
      toolName: modelChosenName,
      args: {},
    });
    const settled = await secretTool.outcome;
    expect(settled.outcome).toBe("failed");
    expect(JSON.stringify(settled)).not.toContain(modelChosenName);

    const approval = await startGeneration();
    approval.child.push({
      type: "extension_ui_request",
      id: "ui-1",
      method: "confirm",
      title: "Approve write?",
      message: JSON.stringify({ toolCallId: "call-write-1", command: "", path: "/etc/hosts" }),
    });
    // A valid answer after the request must not count.
    answerWith(approval.child, ANSWER);
    await expect(approval.outcome).resolves.toEqual({
      outcome: "failed",
      message: `pi asked for approval, and a text generation allows only ${SUBMIT_RESULT_TOOL} and has nobody to ask`,
    });
    expect(approval.child.kills()).toBe(1);
  });
});

describe("launching pi for a text generation", () => {
  it("launches pi in an isolated scratch dir with submit_result only, instructions file, schema/approval env, and leaves Harness Home untouched", async () => {
    const { seam, spawns } = buildFakePiSeam();
    const home = createPiHome();
    const outcome = Effect.runPromise(generate(makePiAdapter(seam), home));
    await waitUntil("launched a pi", () => spawns.length === 1);
    const child = spawns[0]!;
    const argv = child.command;
    const scratch = child.cwd!;

    expect(argv).toContain("--no-session");
    expect(argv).toContain("--no-builtin-tools");
    expect(argv).not.toContain("--no-tools");
    expect(readFlagValue(argv, "--exclude-tools")).toBe("bash");
    expect(argv).not.toContain("--session-dir");
    expect(readFlagValue(argv, "--model")).toBe("zai/glm-5.3-flash");
    expect(readFlagValue(argv, "--thinking")).toBe("off");

    expect(child.env[OUTPUT_SCHEMA_VARIABLE]).toBe(JSON.stringify(OUTPUT_SCHEMA));
    expect(child.env[ACCESS_MODE_VARIABLE]).toBe("approval-required");
    expect(child.env[SUBAGENTS_VARIABLE]).toBeUndefined();

    const promptPath = readFlagValue(argv, "--system-prompt")!;
    expect(readFileSync(promptPath, "utf8")).toBe(INSTRUCTIONS);
    expect(argv).not.toContain(INSTRUCTIONS);

    expect(child.env["PI_CODING_AGENT_DIR"]).toBe(scratch);
    expect(existsSync(join(scratch, "extension.ts"))).toBe(true);
    expect(promptPath.startsWith(scratch)).toBe(true);
    expect(readFlagValue(argv, "-e")!.startsWith(scratch)).toBe(true);
    expect(existsSync(join(scratch, "models-store.json"))).toBe(false);
    expect(existsSync(join(scratch, "models.json"))).toBe(false);

    answerWith(child, ANSWER);
    await expect(outcome).resolves.toMatchObject({ outcome: "ok" });
    expect(child.kills()).toBe(1);
    expect(readdirSync(home)).toEqual([]);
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

  it("copies models-store.json (0600) and models.json from Harness Home into scratch without modifying Home", async () => {
    const home = createPiHome();
    const catalog = '{"models":["a-model-newer-than-pi"]}';
    const originalModels = JSON.stringify({
      providers: { zai: { baseUrl: "http://127.0.0.1:9" } },
    });
    writeFileSync(join(home, "models-store.json"), catalog, { mode: 0o600 });
    writeFileSync(join(home, "models.json"), originalModels);
    const { seam, spawns } = buildFakePiSeam();
    const outcome = Effect.runPromise(generate(makePiAdapter(seam), home));
    await waitUntil("launched a pi", () => spawns.length === 1);
    const child = spawns[0]!;

    const storeCopy = join(child.cwd!, "models-store.json");
    expect(readFileSync(storeCopy, "utf8")).toBe(catalog);
    expect(statSync(storeCopy).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(child.cwd!, "models.json"), "utf8")).toBe(originalModels);

    answerWith(child, ANSWER);
    await outcome;
    expect(readFileSync(join(home, "models.json"), "utf8")).toBe(originalModels);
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
