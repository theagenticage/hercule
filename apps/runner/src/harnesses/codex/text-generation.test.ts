/**
 * Tests for the Codex text generation, run against a scripted app-server. No
 * Codex code runs. The notification shapes are copied from a live run of
 * codex 0.154.0 (`items`, `thread/tokenUsage/updated`, `turn/completed`).
 */
import { afterAll, describe, expect, it } from "vitest";
import { Effect, Option } from "effect";
import type { TextGenerationOutcome, TextGenerationSpec } from "@hercule/protocol";
import { makeCodexAdapter } from "./adapter";
import { buildTextGenerationContext } from "../testing";
import {
  buildContext,
  buildScriptedSeam,
  cleanupHomes,
  createCodexHome,
  listSentParams,
  THREAD,
  TURN,
  settle,
  waitUntil,
  type Answers,
  type Spawn,
} from "./testing";

afterAll(cleanupHomes);

const OUTPUT_SCHEMA = {
  type: "object",
  properties: { title: { type: "string" }, needsRefinement: { type: "boolean" } },
  required: ["title", "needsRefinement"],
  additionalProperties: false,
} as const;

const SPEC = {
  model: "gpt-5.6-luna",
  instructions: "Write a short title for the message.",
  input: "Why does the nightly backup fail?",
  outputSchema: OUTPUT_SCHEMA,
} as TextGenerationSpec;

const ANSWER = JSON.stringify({ title: "Backup failures", needsRefinement: false });

const item = (type: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  type,
  id: `${type}-1`,
  ...extra,
});

const started = (type: string): unknown => ({
  method: "item/started",
  params: { item: item(type), threadId: THREAD, turnId: TURN },
});

const completedMessage = (text: string): unknown => ({
  method: "item/completed",
  params: {
    item: item("agentMessage", { text, phase: "final_answer", memoryCitation: null }),
    threadId: THREAD,
    turnId: TURN,
  },
});

const tokenUsage = (
  inputTokens: number,
  cachedInputTokens: number,
  outputTokens: number,
): unknown => {
  const counts = {
    totalTokens: inputTokens + outputTokens,
    inputTokens,
    cachedInputTokens,
    cacheWriteInputTokens: 0,
    outputTokens,
    reasoningOutputTokens: 0,
  };
  return {
    method: "thread/tokenUsage/updated",
    params: {
      threadId: THREAD,
      turnId: TURN,
      tokenUsage: { total: counts, last: counts, modelContextWindow: 258400 },
    },
  };
};

const turnCompleted = (status: string, message?: string): unknown => ({
  method: "turn/completed",
  params: {
    threadId: THREAD,
    turn: {
      id: TURN,
      items: [],
      itemsView: "summary",
      status,
      error: message === undefined ? null : { message },
    },
  },
});

/** What a model that answers once, with the given final message, sends. */
const answering = (text: string, usage = tokenUsage(1742, 100, 31)): ReadonlyArray<unknown> => [
  started("userMessage"),
  started("agentMessage"),
  completedMessage(text),
  usage,
  turnCompleted("completed"),
];

interface Generation {
  readonly outcome: TextGenerationOutcome;
  readonly spawns: Array<Spawn>;
  readonly requests: ReturnType<typeof buildScriptedSeam>["requests"];
  readonly answered: ReturnType<typeof buildScriptedSeam>["answered"];
  /** The scratch directory the call ran in, which the runner made and the adapter never removes. */
  readonly scratch: string;
  /** The directory the thread was started in. */
  readonly threadCwd: () => string | undefined;
}

/** Runs a text generation; an error message the adapter fails with becomes a `failed` outcome, as the runner does. */
const runGeneration = (
  adapter: ReturnType<typeof makeCodexAdapter>,
  ctx: ReturnType<typeof buildTextGenerationContext>,
): Effect.Effect<TextGenerationOutcome> =>
  Effect.catch(adapter.generateText(ctx, SPEC), (message) =>
    Effect.succeed<TextGenerationOutcome>({ outcome: "failed", message }),
  );

/**
 * Runs one text generation on a scripted app-server that sends `frames` as
 * soon as it gets `turn/start`.
 */
const generate = async (
  frames: ReadonlyArray<unknown>,
  options: { readonly answers?: Answers; readonly dies?: boolean } = {},
): Promise<Generation> => {
  let threadCwd: string | undefined;
  const scripted = buildScriptedSeam(
    {
      "thread/start": (params) => {
        threadCwd = (params as { cwd: string }).cwd;
        return { thread: { id: THREAD } };
      },
      "turn/start": () => {
        for (const frame of frames) scripted.spawns[0]!.push(frame);
        return { turn: { id: TURN, items: [], itemsView: "full", status: "inProgress" } };
      },
      ...options.answers,
    },
    { dies: options.dies === true },
  );
  const adapter = makeCodexAdapter(scripted.seam);
  const ctx = buildTextGenerationContext(buildContext(createCodexHome()));
  const outcome = await Effect.runPromise(runGeneration(adapter, ctx));
  return {
    outcome,
    spawns: scripted.spawns,
    requests: scripted.requests,
    answered: scripted.answered,
    scratch: ctx.cwd,
    threadCwd: () => threadCwd,
  };
};

describe("codex generateText", () => {
  it("returns parsed output with adjusted usage, configures a read-only ephemeral thread in scratch cwd, and stops its app-server", async () => {
    const run = await generate(answering(ANSWER));
    expect(run.outcome, "happy path").toEqual({
      outcome: "ok",
      value: { title: "Backup failures", needsRefinement: false },
      usage: { inputTokens: 1642, outputTokens: 31, cacheReadTokens: 100, cacheWriteTokens: 0 },
    });

    const [thread] = listSentParams(run.requests, "thread/start") as Array<Record<string, unknown>>;
    expect(thread, "thread/start params").toMatchObject({
      ephemeral: true,
      approvalPolicy: "never",
      sandbox: "read-only",
      model: "gpt-5.6-luna",
      baseInstructions: SPEC.instructions,
    });
    expect(thread!["config"], "tools disabled").toMatchObject({
      "features.shell_tool": false,
      "features.view_image": false,
      "features.multi_agent": false,
      "features.apps": false,
      "features.plugins": false,
      "features.image_generation": false,
      web_search: "disabled",
    });

    const [turn] = listSentParams(run.requests, "turn/start") as Array<Record<string, unknown>>;
    expect(turn, "turn/start params").toEqual({
      threadId: THREAD,
      input: [{ type: "text", text: SPEC.input, text_elements: [] }],
      effort: "low",
      outputSchema: OUTPUT_SCHEMA,
    });

    const command = run.spawns[0]!.command.join(" ");
    expect(command, "strict-config").toContain("--strict-config");
    for (const setting of [
      "features.plugins=false",
      "features.shell_snapshot=false",
      "features.memories=false",
      "skills.bundled.enabled=false",
    ]) {
      expect(command, setting).toContain(setting);
    }

    expect(run.threadCwd(), "scratch cwd").toBe(run.scratch);
    expect(run.spawns, "single spawn").toHaveLength(1);
    expect(run.spawns[0]!.kills(), "stopped on success").toBe(1);

    const noUsage = await generate([
      started("agentMessage"),
      completedMessage(ANSWER),
      turnCompleted("completed"),
    ]);
    expect(noUsage.outcome, "null usage").toMatchObject({ outcome: "ok", usage: null });

    const withReasoning = await generate([
      started("userMessage"),
      started("reasoning"),
      started("agentMessage"),
      completedMessage(ANSWER),
      turnCompleted("completed"),
    ]);
    expect(withReasoning.outcome.outcome, "reasoning before answer").toBe("ok");
  });

  it("reports invalid-output for non-JSON, schema violations, or missing final agent message", async () => {
    const nonJson = await generate(answering("Sure! Here is a title: Backup failures"));
    expect(nonJson.outcome, "non-JSON").toEqual({
      outcome: "invalid-output",
      reason: "the final agent message is not JSON",
    });

    const badSchema = await generate(
      answering(JSON.stringify({ title: 7, needsRefinement: false })),
    );
    expect(badSchema.outcome.outcome, "schema violation").toBe("invalid-output");
    expect((badSchema.outcome as { reason: string }).reason, "schema violation field").toMatch(
      /title/,
    );

    const noMessage = await generate([started("userMessage"), turnCompleted("completed")]);
    expect(noMessage.outcome, "missing message").toEqual({
      outcome: "invalid-output",
      reason: "the turn ended without a final agent message",
    });
  });

  it("fails on startup error, mid-turn exit, thread/start error, or turn failure, and stops its app-server", async () => {
    // The scripted app-server writes "codex: app-server failed to start" to its
    // error output. The message is stored and shown, and error output can hold
    // a credential, so the message never carries it.
    const dies = await generate([], { dies: true });
    expect(dies.outcome.outcome, "cannot start").toBe("failed");
    expect((dies.outcome as { message: string }).message, "omits stderr").not.toContain("codex:");

    const scripted = buildScriptedSeam();
    const adapter = makeCodexAdapter(scripted.seam);
    const pending = Effect.runPromise(
      runGeneration(adapter, buildTextGenerationContext(buildContext(createCodexHome()))),
    );
    await waitUntil("sent turn/start", () =>
      scripted.requests.some((request) => request.method === "turn/start"),
    );
    scripted.spawns[0]!.crash();
    expect(await pending, "exits mid-turn").toEqual({
      outcome: "failed",
      message: "the codex app-server exited before the turn ended",
    });

    const turnFailed = await generate([
      started("userMessage"),
      turnCompleted("failed", "The 'no-such-model' model is not supported."),
    ]);
    expect(turnFailed.outcome, "turn failed").toEqual({
      outcome: "failed",
      message: "The 'no-such-model' model is not supported.",
    });
    expect(turnFailed.spawns[0]!.kills(), "stopped on failure").toBe(1);

    const threadFailed = await generate([], {
      answers: { "thread/start": () => ({ error: { code: -32600, message: "bad config" } }) },
    });
    expect(threadFailed.outcome.outcome, "thread/start failed").toBe("failed");
    expect((threadFailed.outcome as { message: string }).message, "thread/start message").toContain(
      "bad config",
    );
  });

  it("fails on disallowed tool calls and refuses server requests", async () => {
    // A command item followed by a valid answer: the answer must not count.
    const command = await generate([
      started("userMessage"),
      started("commandExecution"),
      started("agentMessage"),
      completedMessage(ANSWER),
      turnCompleted("completed"),
    ]);
    expect(command.outcome, "commandExecution").toEqual({
      outcome: "failed",
      message:
        "the model tried to use a tool (commandExecution), and a text generation allows none",
    });

    const dynamic = await generate([started("dynamicToolCall"), turnCompleted("completed")]);
    expect(dynamic.outcome.outcome, "dynamicToolCall").toBe("failed");

    const approval = await generate([
      { id: 77, method: "item/commandExecution/requestApproval", params: { command: "ls" } },
      ...answering(ANSWER),
    ]);
    expect(approval.outcome, "server request").toEqual({
      outcome: "failed",
      message:
        "the model asked for item/commandExecution/requestApproval, and a text generation allows no tools and has nobody to ask",
    });
    await waitUntil("answered the server request", () => approval.answered.length > 0);
    expect(approval.answered[0], "server request refusal").toMatchObject({
      id: 77,
      error: { code: -32601 },
    });
  });

  it("waits for a slow app-server exit and stops the app-server when the caller gives up", async () => {
    const exit = Promise.withResolvers<void>();
    const slow = buildScriptedSeam(
      {
        "turn/start": () => {
          for (const frame of answering(ANSWER)) slow.spawns[0]!.push(frame);
          return { turn: { id: TURN, items: [], itemsView: "full", status: "inProgress" } };
        },
      },
      { exitsAfterKill: exit.promise },
    );
    const slowAdapter = makeCodexAdapter(slow.seam);
    const outcome = Effect.runPromise(
      runGeneration(slowAdapter, buildTextGenerationContext(buildContext(createCodexHome()))),
    );
    await waitUntil("asked the app-server to stop", () => slow.spawns[0]?.kills() === 1);

    let returned = false;
    void outcome.then(() => {
      returned = true;
    });
    await settle();
    expect(returned, "waits for exit").toBe(false);

    exit.resolve();
    await expect(outcome).resolves.toMatchObject({ outcome: "ok" });

    const scripted = buildScriptedSeam();
    const adapter = makeCodexAdapter(scripted.seam);
    const call = Effect.runPromise(
      adapter
        .generateText(buildTextGenerationContext(buildContext(createCodexHome())), SPEC)
        .pipe(Effect.timeoutOption("50 millis")),
    );
    await waitUntil("sent turn/start", () =>
      scripted.requests.some((request) => request.method === "turn/start"),
    );

    expect(Option.isNone(await call), "caller timed out").toBe(true);
    await settle();
    expect(scripted.spawns[0]!.kills(), "stopped on caller timeout").toBe(1);
  });
});
