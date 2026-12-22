/**
 * Tests the Claude Code adapter's probe, sessions and text generation, with the vendor SDK
 * stubbed. The fixtures were captured from the real CLI, version 2.1.263; they
 * are not invented.
 */
import { unrecordedFolders } from "../recorded-folders.testing";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { Duration, Effect, Fiber, Logger, Option, Stream } from "effect";
import { TestClock } from "effect/testing";
import type {
  Options,
  PermissionResult,
  PermissionUpdate,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { CLAUDE_CODE_VERSION } from "@hercule/home/version";
import {
  AdapterFailed,
  AnswerNotDelivered,
  HarnessNotInstalled,
  InputNotDelivered,
  MAX_MESSAGE_LENGTH,
  ModelChangeRefused,
  SessionAlreadyRunning,
  SessionNotRunning,
  SteerRefused,
  type ApprovalDecision,
  type OpenRequest,
  type OutputSchema,
  type ProbeResult,
  type HarnessEvent,
  type QuestionAnswers,
  type SessionSpec,
  type TextGenerationOutcome,
  type TextGenerationSpec,
} from "@hercule/protocol";
import {
  CONTROL_DEADLINE,
  buildClaudePromptParts,
  claudeCode,
  makeClaudeCodeAdapter,
  type ClaudeSeam,
} from "./claude-code";
import { PROBE_DEADLINE } from "./probe";
import { resolveSkillReferences, type LoadedSkills } from "../skills";
import type {
  AdapterTurnInput,
  EditMarks,
  HarnessAdapter,
  SessionStartContext,
  ProbeOptions,
  SessionUsageReport,
} from "./index";
import type { ClaudeUsageAnswer } from "./claude-code-usage";
import * as testing from "./testing";
import {
  buildAgentCall,
  buildSubagentText,
  buildTaskNotification,
  buildTaskStarted,
} from "./claude-code.testing";

/** The hercule-as-a-tool files, which the runner prepares once at startup. */
const HERCULE_TOOL = {
  orientation: "",
  skill: "# hercule\n\nCall `hercule --help`.\n",
  claudePluginDir: "/var/hercule/runner/storage/claude-plugin",
};

const CONTEXT: SessionStartContext = {
  cwd: null,
  attachmentsDir: null,
  mcpServers: [],
  editMarks: null,
  home: "/var/hercule/runner/providers/0199e0e7-0000-7000-8000-00000000000a",
  binary: "/usr/local/bin/claude",
  env: { PATH: "/usr/local/bin:/usr/bin" },
  modelArgument: "{model}",
  credentialVariables: [],
  herculeTool: HERCULE_TOOL,
  recordedFolders: unrecordedFolders,
  attachmentUploader: testing.NO_CONTROLLER_UPLOADER,
};

afterAll(testing.cleanupHomes);

const AUTHENTICATED = {
  email: "rogier@example.com",
  organization: "Rogier's Org",
  subscriptionType: "Claude Max",
  apiProvider: "firstParty",
};

const UNAUTHENTICATED = { tokenSource: "none", apiProvider: "firstParty" };

/** Three of the six models the CLI listed, one for each combination of options. */
const MODELS = [
  {
    value: "default",
    displayName: "Default (recommended)",
    description: "Opus 4.8 for up to 50% of usage limits, then Sonnet 4.6",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high"],
    supportsAdaptiveThinking: true,
    supportsFastMode: true,
  },
  {
    value: "claude-sonnet-4-6",
    displayName: "Sonnet 4.6",
    description: "Everyday coding",
    supportsEffort: false,
    supportsFastMode: false,
  },
  {
    value: "claude-haiku-4-5",
    displayName: "Haiku 4.5",
    description: "Fastest",
    supportsFastMode: true,
  },
];

const PRINTED = "9.9.9 (Claude Code)";

interface Call {
  readonly params: { readonly options: Record<string, unknown> };
}

const buildStubSeam = (answers: {
  readonly accountInfo?: () => Promise<unknown>;
  readonly supportedModels?: () => Promise<ReadonlyArray<unknown>>;
  readonly readUsage?: () => Promise<ClaudeUsageAnswer>;
}): {
  readonly seam: ClaudeSeam;
  readonly calls: Array<Call>;
  readonly closed: () => number;
  /** How many times the usage read was called. */
  readonly usageReads: () => number;
} => {
  const calls: Array<Call> = [];
  let closes = 0;
  let usageReads = 0;
  const seam: ClaudeSeam = {
    query: (params) => {
      calls.push({ params });
      return {
        accountInfo: answers.accountInfo ?? (() => Promise.resolve(AUTHENTICATED)),
        supportedModels: answers.supportedModels ?? (() => Promise.resolve(MODELS)),
        readUsage: () => {
          usageReads += 1;
          return (answers.readUsage ?? (() => Promise.reject(new Error("no usage here"))))();
        },
        close: () => {
          closes += 1;
        },
      };
    },
    stream: () => {
      throw new Error("probing must not start a session");
    },
    run: (command) =>
      Effect.succeed(
        command[1] === "--version"
          ? { code: 0, stdout: PRINTED, stderr: "" }
          : { code: 0, stdout: "", stderr: "" },
      ),
  };
  return { seam, calls, closed: () => closes, usageReads: () => usageReads };
};

const probeWith = (
  answers: Parameters<typeof buildStubSeam>[0] = {},
  options: ProbeOptions = { readUsage: false },
): {
  readonly result: Promise<ProbeResult>;
  readonly calls: Array<Call>;
  readonly closed: () => number;
  readonly usageReads: () => number;
} => {
  const { seam, calls, closed, usageReads } = buildStubSeam(answers);
  return {
    result: Effect.runPromise(makeClaudeCodeAdapter(seam).probe(CONTEXT, options)),
    calls,
    closed,
    usageReads,
  };
};

const findModelOption = (
  models: ProbeResult["models"],
  slug: string,
  id: string,
): Record<string, unknown> | undefined =>
  models.find((model) => model.slug === slug)?.options.find((option) => option.id === id);

describe("probing Claude Code", () => {
  it("reports account, version, model options, and legacy models (deduplicating CLI-listed legacy slugs)", async () => {
    const probed = await probeWith({}).result;
    expect(probed.auth).toMatchObject({
      status: "ok",
      identity: "rogier@example.com",
      planLabel: "Claude Max",
      backend: "firstParty",
    });
    expect(probed.harnessVersion).toBe("9.9.9");

    expect(probed.models.slice(0, 3).map((model) => model.slug)).toEqual([
      "default",
      "claude-sonnet-4-6",
      "claude-haiku-4-5",
    ]);
    expect(probed.models[0]).toMatchObject({ slug: "default", name: "Default (recommended)" });
    expect(probed.models[0]?.isDefault).toBe(true);
    expect(probed.models[1]?.isDefault ?? false).toBe(false);
    expect(findModelOption(probed.models, "default", "effort")).toMatchObject({
      kind: "select",
      choices: [{ value: "low" }, { value: "medium" }, { value: "high" }] as ReadonlyArray<unknown>,
      default: "medium",
    });
    expect(findModelOption(probed.models, "default", "fastMode")).toMatchObject({
      kind: "boolean",
      default: false,
    });
    expect(probed.models[1]?.options).toEqual([]);
    expect(probed.models[2]?.options.map((option) => option.id)).toEqual(["fastMode"]);
    expect(JSON.stringify(probed.models)).not.toContain("thinking");

    const legacy = probed.models.filter((model) => model.isLegacy === true);
    expect(legacy.map((model) => model.slug)).toEqual(["claude-opus-4-8", "claude-fable-5"]);
    expect(legacy.map((model) => model.name)).toEqual(["Opus 4.8", "Fable 5"]);
    expect(probed.models.slice(0, 3).every((model) => model.isLegacy !== true)).toBe(true);
    expect(probed.models).toHaveLength(MODELS.length + legacy.length);

    // Keeps listed model and drops legacy entry when CLI still lists a legacy slug.
    const withLegacyListed = await probeWith({
      supportedModels: () =>
        Promise.resolve([
          ...MODELS,
          {
            value: "claude-fable-5",
            displayName: "Fable 5 (probed)",
            description: "Back on the list",
            supportsEffort: false,
            supportsFastMode: false,
          },
        ]),
    }).result;
    const fable = withLegacyListed.models.filter((model) => model.slug === "claude-fable-5");
    expect(fable).toHaveLength(1);
    expect(fable[0]?.name).toBe("Fable 5 (probed)");
    expect(fable[0]?.isLegacy ?? false).toBe(false);
  });

  it("lists each exact model once, with the CLI's own names for it as aliases", async () => {
    const row = (value: string, displayName: string, resolvedModel: string) => ({
      value,
      displayName,
      description: "",
      resolvedModel,
    });
    const probed = await probeWith({
      supportedModels: () =>
        Promise.resolve([
          row("default", "Default (recommended)", "claude-opus-5-6"),
          row("opus", "Opus 5.6", "claude-opus-5-6"),
          row("sonnet", "Sonnet 5.6", "claude-sonnet-5-6"),
          row("claude-opus-5-5", "Opus 5.5", "claude-opus-5-5"),
        ]),
    }).result;

    expect(
      probed.models
        .filter((model) => model.isLegacy !== true)
        .map(({ slug, name, aliases, isDefault }) => ({ slug, name, aliases, isDefault })),
    ).toEqual([
      {
        slug: "claude-opus-5-6",
        name: "Opus 5.6",
        aliases: ["default", "opus"],
        isDefault: true,
      },
      {
        slug: "claude-sonnet-5-6",
        name: "Sonnet 5.6",
        aliases: ["sonnet"],
        isDefault: undefined,
      },
      { slug: "claude-opus-5-5", name: "Opus 5.5", aliases: undefined, isDefault: undefined },
    ]);
  });

  it("classifies unauthenticated and environment-credential account states", async () => {
    const unauth = await probeWith({ accountInfo: () => Promise.resolve(UNAUTHENTICATED) }).result;
    expect(unauth.auth.status, "unauthenticated").toBe("unauthenticated");
    expect(unauth.auth.identity).toBeUndefined();
    expect(unauth.auth.message).toBeUndefined();
    expect(unauth.harnessVersion).toBe("9.9.9");

    const oauth = await probeWith({
      accountInfo: () =>
        Promise.resolve({ tokenSource: "CLAUDE_CODE_OAUTH_TOKEN", apiProvider: "firstParty" }),
    }).result;
    expect(oauth.auth.status, "OAuth token").toBe("ok");
    expect(oauth.auth.identity).toBeUndefined();
    expect(oauth.auth.backend).toBe("firstParty");

    const neither = await probeWith({
      accountInfo: () => Promise.resolve({ tokenSource: "none", apiKeySource: "none" }),
    }).result;
    expect(neither.auth.status, "no token and no API key").toBe("unauthenticated");

    const bedrock = await probeWith({
      accountInfo: () => Promise.resolve({ apiProvider: "bedrock" }),
    }).result;
    expect(bedrock.auth.status, "third-party backend").toBe("ok");
    expect(bedrock.auth.backend).toBe("bedrock");

    const apiKey = await probeWith({
      accountInfo: () =>
        Promise.resolve({
          tokenSource: "none",
          apiKeySource: "ANTHROPIC_API_KEY",
          apiProvider: "firstParty",
        }),
    }).result;
    expect(apiKey.auth.status, "API key").toBe("ok");
    expect(apiKey.auth.identity).toBeUndefined();
  });

  it("reads account usage only when requested, degrades cleanly on unavailable/failed reads, and respects deadlines", async () => {
    const USAGE: ClaudeUsageAnswer = {
      rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: 25, resets_at: "2026-10-31T12:00:00.000Z" },
        seven_day: { utilization: 100, resets_at: "2026-11-02T00:00:00.000Z" },
      },
    };

    const asked = probeWith({ readUsage: () => Promise.resolve(USAGE) }, { readUsage: true });
    const askedProbed = await asked.result;
    expect(asked.usageReads()).toBe(1);
    expect(askedProbed.usage).toMatchObject([
      { kind: "window", window: "five-hour", usedPercent: 25, hit: false },
      { kind: "window", window: "weekly", usedPercent: 100, hit: true },
    ]);
    expect(askedProbed.auth.status).toBe("ok");

    const notAsked = probeWith({ readUsage: () => Promise.resolve(USAGE) });
    expect((await notAsked.result).usage).toBeNull();
    expect(notAsked.usageReads()).toBe(0);

    const unavailable = await probeWith(
      { readUsage: () => Promise.resolve({ rate_limits_available: false, rate_limits: null }) },
      { readUsage: true },
    ).result;
    expect(unavailable.usage).toBeNull();

    const failed = probeWith(
      { readUsage: () => Promise.reject(new Error("usage endpoint is down")) },
      { readUsage: true },
    );
    const failedProbed = await failed.result;
    expect(failedProbed.usage).toBeNull();
    expect(failedProbed.auth).toMatchObject({ status: "ok", identity: "rogier@example.com" });
    expect(failedProbed.models.length).toBeGreaterThan(0);
    expect(failed.closed()).toBe(1);

    // 5s usage deadline keeps auth and models.
    const { seam: hangUsageSeam } = buildStubSeam({
      readUsage: () => new Promise<never>(() => undefined),
    });
    const timedOutUsage = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const running = yield* Effect.forkChild(
            makeClaudeCodeAdapter(hangUsageSeam).probe(CONTEXT, { readUsage: true }),
          );
          yield* TestClock.adjust(Duration.zero);
          yield* TestClock.adjust(CONTROL_DEADLINE);
          return yield* Fiber.join(running);
        }),
        TestClock.layer(),
      ),
    );
    expect(timedOutUsage.usage).toBeNull();
    expect(timedOutUsage.auth.status).toBe("ok");

    // Usage read gets only the remaining probe time after a slow models read.
    let releaseModels: (models: ReadonlyArray<unknown>) => void = () => undefined;
    const slowModels = new Promise<ReadonlyArray<unknown>>((resolve) => {
      releaseModels = resolve;
    });
    const { seam: slowModelsSeam } = buildStubSeam({
      supportedModels: () => slowModels,
      readUsage: () => new Promise<never>(() => undefined),
    });
    const remainingBudget = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const running = yield* Effect.forkChild(
            makeClaudeCodeAdapter(slowModelsSeam).probe(CONTEXT, { readUsage: true }),
          );
          yield* TestClock.adjust(Duration.seconds(12));
          releaseModels(MODELS);
          yield* TestClock.adjust(Duration.zero);
          yield* TestClock.adjust(Duration.seconds(2));
          return yield* Fiber.join(running);
        }),
        TestClock.layer(),
      ),
    );
    expect(remainingBudget.usage).toBeNull();
    expect(remainingBudget.auth).toMatchObject({ status: "ok", identity: "rogier@example.com" });
    expect(remainingBudget.models.length).toBeGreaterThan(0);
  });

  it("reports SDK errors and enforces the fifteen-second probe deadline", async () => {
    const failed = await probeWith({
      accountInfo: () => Promise.reject(new Error("spawn /usr/local/bin/claude ENOENT")),
    }).result;
    expect(failed.auth.status).toBe("error");
    expect(failed.auth.message).toContain("ENOENT");
    expect(failed.auth.identity).toBeUndefined();
    expect(failed.models).toEqual([]);

    expect(Duration.toSeconds(PROBE_DEADLINE)).toBe(15);
    const { seam } = buildStubSeam({ accountInfo: () => new Promise<never>(() => undefined) });
    const timedOut = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const running = yield* Effect.forkChild(
            makeClaudeCodeAdapter(seam).probe(CONTEXT, { readUsage: false }),
          );
          yield* TestClock.adjust(Duration.zero);
          yield* TestClock.adjust(PROBE_DEADLINE);
          return yield* Fiber.join(running);
        }),
        TestClock.layer(),
      ),
    );
    expect(timedOut.auth.status).toBe("error");
    expect(timedOut.auth.message ?? "").not.toBe("");
  });

  it("runs probe queries with no prompt/settings/session, isolated config dir env, and closes on both success and failure", async () => {
    const answered = probeWith({});
    await answered.result;
    expect(answered.calls).toHaveLength(1);
    expect(answered.closed()).toBe(1);

    const params = answered.calls[0]!.params;
    expect("prompt" in params).toBe(false);
    expect(params.options).toMatchObject({
      pathToClaudeCodeExecutable: CONTEXT.binary,
      settingSources: [],
      strictMcpConfig: true,
      persistSession: false,
    });
    const env = params.options["env"] as Record<string, string>;
    expect(env["CLAUDE_CONFIG_DIR"]).toBe(CONTEXT.home);
    expect(env["DISABLE_AUTOUPDATER"]).toBe("1");
    expect(Object.keys(env)).not.toContain("HOME");
    expect(env["PATH"]).toBe(CONTEXT.env["PATH"]);

    const threw = probeWith({ accountInfo: () => Promise.reject(new Error("gone")) });
    await threw.result;
    expect(threw.closed()).toBe(1);
  });
});

describe("the runner's own sign-in variables", () => {
  const AMBIENT = {
    PATH: "/usr/local/bin:/usr/bin",
    ANTHROPIC_AUTH_TOKEN: "token-of-the-runner",
    ANTHROPIC_BASE_URL: "https://proxy.example.com",
    CLAUDE_CODE_USE_BEDROCK: "1",
    CLAUDE_CODE_USE_VERTEX: "1",
  };
  const AMBIENT_NAMES = Object.keys(AMBIENT).filter((name) => name !== "PATH");

  it("never reach the harness in a probe, a session or a sign-in", async () => {
    const context = { ...CONTEXT, env: AMBIENT };

    const stub = buildStubSeam({});
    await Effect.runPromise(makeClaudeCodeAdapter(stub.seam).probe(context, { readUsage: false }));
    const probeEnv = stub.calls[0]!.params.options["env"] as Record<string, string>;

    const run = createDriving();
    await Effect.runPromise(run.adapter.startSession(SESSION, SPEC, { ...WORKING, env: AMBIENT }));
    const sessionEnv = run.options[0]?.env ?? {};

    const signIn = claudeCode.login!.build(context, "/usr/local/bin/claude", "sign-in");

    for (const env of [probeEnv, sessionEnv, signIn.env]) {
      for (const name of AMBIENT_NAMES) expect(Object.keys(env)).not.toContain(name);
      expect(env["PATH"]).toBe(AMBIENT.PATH);
    }
  });
});

describe("the pinned CLI version", () => {
  it("matches the version the installed SDK was built against", () => {
    const manifest = JSON.parse(
      readFileSync(
        fileURLToPath(
          new URL(
            "../../node_modules/@anthropic-ai/claude-agent-sdk/package.json",
            import.meta.url,
          ),
        ),
        "utf8",
      ),
    ) as { readonly claudeCodeVersion: string };

    // The version is fixed at build time rather than read at runtime, because a
    // compiled binary has no package.json on disk to read.
    expect(CLAUDE_CODE_VERSION).toBe(manifest.claudeCodeVersion);
  });
});

const SESSION = "0199e0e7-0000-7000-8000-0000000000ff";
const SPEC: SessionSpec = {
  providerAccountId: "0199e0e7-0000-7000-8000-00000000000a",
  workspaceId: null,
  modelSelection: { model: "claude-haiku-4-5", options: { effort: "high", fastMode: false } },
  accessMode: "auto-accept-edits",
  timeouts: { inactivityMs: 1_800_000, absoluteMs: 28_800_000 },
};

const WORKING: SessionStartContext = { ...CONTEXT, cwd: "/var/hercule/runner/scratch/one" };

/**
 * The context of a Thread that sees User Material. For Claude the paths are
 * empty: the runner links the material into the Harness Home instead, and
 * the field being present is what marks the session.
 */
const THREAD: SessionStartContext = { ...WORKING, userMaterial: testing.NO_USER_MATERIAL };

/** A fake harness for a session. The test sends it messages one at a time. */
interface Driving {
  readonly adapter: HarnessAdapter;
  readonly options: Array<Options>;
  readonly sent: Array<SDKUserMessage>;
  readonly seen: Array<HarnessEvent>;
  /** What the adapter reported about the account's usage, in order. */
  readonly usageReports: Array<SessionUsageReport>;
  readonly say: (message: unknown) => void;
  readonly end: () => void;
  readonly die: (reason: Error) => void;
  readonly models: Array<string>;
  readonly closed: () => number;
  readonly interrupted: () => number;
  /** The agent ids `stopTask` was called with, in order. */
  readonly stoppedTasks: Array<string>;
  /** When true, `setModel` rejects the model. */
  refusesModel: boolean;
  /** When true, `stopTask` rejects, as it does for a subagent the harness no longer runs. */
  refusesStopTask: boolean;
  /** When true, `setModel` waits for `releaseModel`, so a stop can happen in the meantime. */
  holdsModel: boolean;
  readonly releaseModel: () => void;
}

const createDriving = (): Driving => {
  const options: Array<Options> = [];
  const sent: Array<SDKUserMessage> = [];
  const seen: Array<HarnessEvent> = [];
  const usageReports: Array<SessionUsageReport> = [];
  const queued: Array<unknown> = [];
  const waiting: Array<(result: IteratorResult<unknown>) => void> = [];
  const failing: Array<(reason: Error) => void> = [];
  const done: IteratorResult<unknown> = { done: true, value: undefined };
  const models: Array<string> = [];
  let ended = false;
  let closes = 0;
  let interrupts = 0;
  let releaseModel: (() => void) | undefined;
  const stoppedTasks: Array<string> = [];

  const adapter = makeClaudeCodeAdapter({
    query: () => {
      throw new Error("a session must not probe");
    },
    stream: (params) => {
      options.push(params.options);
      // A real harness reads the adapter's input, and reading it is the only
      // way for the test to see the turns the adapter sent.
      void (async () => {
        for await (const message of params.input) sent.push(message);
      })();
      return {
        [Symbol.asyncIterator]: () => ({
          next: () => {
            if (queued.length > 0) {
              return Promise.resolve({
                done: false,
                value: queued.shift(),
              } as IteratorResult<never>);
            }
            if (ended) return Promise.resolve(done as IteratorResult<never>);
            return new Promise<IteratorResult<never>>((resolve, reject) => {
              waiting.push(resolve as (result: IteratorResult<unknown>) => void);
              failing.push(reject);
            });
          },
        }),
        interrupt: () => {
          interrupts += 1;
          return Promise.resolve();
        },
        setModel: (model) => {
          if (harness.refusesModel) return Promise.reject(new Error(`no such model: ${model}`));
          models.push(model);
          if (!harness.holdsModel) return Promise.resolve();
          return new Promise<void>((resolve) => {
            releaseModel = resolve;
          });
        },
        stopTask: (taskId) => {
          stoppedTasks.push(taskId);
          if (harness.refusesStopTask) return Promise.reject(new Error(`no task ${taskId}`));
          return Promise.resolve();
        },
        close: () => {
          closes += 1;
          ended = true;
          for (const wake of waiting.splice(0)) wake(done);
        },
      };
    },
    run: () => Effect.succeed({ code: 0, stdout: "", stderr: "" }),
  });

  Effect.runFork(
    Stream.runForEach(adapter.events, (event) => Effect.sync(() => void seen.push(event))),
  );

  Effect.runFork(
    Stream.runForEach(adapter.usageReports, (report) =>
      Effect.sync(() => void usageReports.push(report)),
    ),
  );

  const harness: Driving = {
    adapter,
    options,
    sent,
    seen,
    usageReports,
    models,
    refusesModel: false,
    refusesStopTask: false,
    holdsModel: false,
    releaseModel: () => releaseModel?.(),
    say: (message) => {
      const wake = waiting.shift();
      if (wake === undefined) queued.push(message);
      else wake({ done: false, value: message });
    },
    end: () => {
      ended = true;
      for (const wake of waiting.splice(0)) wake(done);
    },
    die: (reason) => {
      waiting.splice(0);
      for (const fail of failing.splice(0)) fail(reason);
    },
    closed: () => closes,
    interrupted: () => interrupts,
    stoppedTasks,
  };
  return harness;
};

const RESULT = {
  type: "result",
  subtype: "success",
  is_error: false,
  num_turns: 1,
  result: "ready",
  total_cost_usd: 0.01,
  usage: { input_tokens: 10, output_tokens: 3 },
  modelUsage: {
    "claude-haiku-4-5": {
      inputTokens: 10,
      outputTokens: 3,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      webSearchRequests: 0,
      costUSD: 0.01,
      contextWindow: 200000,
      maxOutputTokens: 32000,
    },
  },
  terminal_reason: "completed",
};

const { waitUntil } = testing;

/** Waits until the session has ended, whatever ended it. */
const awaitSessionEnd = (seen: ReadonlyArray<HarnessEvent>): Promise<void> =>
  waitUntil("ended the session", () => seen.some((event) => event._tag === "session.exited"));

const listEventTags = (seen: ReadonlyArray<HarnessEvent>): ReadonlyArray<string> =>
  seen.map((event) => event._tag);

/** Returns the item events of one kind, in the order they were published. */
const filterItems = (
  seen: ReadonlyArray<HarnessEvent>,
  kind: string,
): ReadonlyArray<Extract<HarnessEvent, { _tag: "item.started" | "item.completed" }>> =>
  seen.filter(
    (event): event is Extract<HarnessEvent, { _tag: "item.started" | "item.completed" }> =>
      (event._tag === "item.started" || event._tag === "item.completed") && event.kind === kind,
  );

const listOpenedTurns = (seen: ReadonlyArray<HarnessEvent>): ReadonlyArray<string> =>
  seen.flatMap((event) => (event._tag === "turn.started" ? [event.turnId] : []));

describe("a Claude Code session", () => {
  it("creates the native session id itself, returns the binding and emits session.started", async () => {
    const run = createDriving();
    const binding = await Effect.runPromise(run.adapter.startSession(SESSION, SPEC, WORKING));

    expect(binding.sessionId).toBe(SESSION);
    expect(binding.providerAccountId).toBe(SPEC.providerAccountId);
    // Hercule creates the native session id instead of waiting for it: in
    // streaming-input mode the CLI sends nothing until the first turn.
    expect(binding.nativeSessionId).not.toBe(SESSION);
    expect(run.options[0]?.sessionId).toBe(binding.nativeSessionId);
    await waitUntil("said it started", () => run.seen.length === 1);
    expect(listEventTags(run.seen)).toEqual(["session.started"]);
    // This event is the only way the controller learns the native id: the
    // report of this runner's sessions is sent only once, at hello.
    expect(run.seen[0]?.harnessRefs).toEqual({ nativeSessionId: binding.nativeSessionId });
    expect(await Effect.runPromise(run.adapter.listSessions)).toEqual([binding]);
  });

  describe("the usage a rate_limit_event reports", () => {
    const buildRateLimit = (info: Readonly<Record<string, unknown>>) => ({
      type: "rate_limit_event",
      session_id: "native",
      rate_limit_info: info,
    });

    it("reports mapped windows alongside rejection warnings, ignores unmapped/missing utilizations, and survives missing info", async () => {
      const run = createDriving();
      await Effect.runPromise(run.adapter.startSession(SESSION, SPEC, WORKING));
      run.say(buildRateLimit({ status: "allowed", rateLimitType: "five_hour", utilization: 0.4 }));
      run.say(
        buildRateLimit({
          status: "rejected",
          rateLimitType: "seven_day",
          utilization: 1.2,
          resetsAt: 1_793_448_000,
        }),
      );
      await waitUntil("reported both", () => run.usageReports.length === 2);
      expect(run.usageReports[0]).toMatchObject({
        sessionId: SESSION,
        readings: [{ kind: "window", window: "five-hour", usedPercent: 40, hit: false }],
      });
      expect(run.usageReports[1]).toMatchObject({
        sessionId: SESSION,
        readings: [
          { window: "weekly", usedPercent: 100, hit: true, resetsAt: "2026-10-31T12:00:00.000Z" },
        ],
      });
      await waitUntil("warned", () =>
        run.seen.some(
          (event) => event._tag === "runtime.warning" && event.message.startsWith("Usage limit"),
        ),
      );

      // Unmapped window, missing utilization, and missing rate_limit_info do not report or end the session.
      const filtering = createDriving();
      await Effect.runPromise(filtering.adapter.startSession(SESSION, SPEC, WORKING));
      filtering.say(buildRateLimit({ status: "allowed", rateLimitType: "five_hour" }));
      filtering.say(
        buildRateLimit({ status: "allowed", rateLimitType: "seven_day_opus", utilization: 0.5 }),
      );
      filtering.say({ type: "rate_limit_event", session_id: "native" });
      filtering.say(
        buildRateLimit({ status: "allowed", rateLimitType: "five_hour", utilization: 0.1 }),
      );
      await waitUntil("reported the valid one", () => filtering.usageReports.length === 1);
      expect(filtering.usageReports[0]?.readings).toMatchObject([
        { window: "five-hour", usedPercent: 10 },
      ]);
      expect(filtering.seen.some((event) => event._tag === "session.exited")).toBe(false);
    });
  });

  describe("the log lines for a message nobody decided how to show", () => {
    /** Starts a session whose log lines at the warning level are collected in `warnings`. */
    const startLogging = async () => {
      const run = createDriving();
      const warnings: Array<string> = [];
      const collecting = Logger.make<unknown, void>(({ logLevel, message }) => {
        if (logLevel === "Warn") warnings.push(String(message));
      });
      await Effect.runPromise(
        Effect.provide(
          run.adapter.startSession(SESSION, SPEC, WORKING),
          Logger.layer([collecting]),
        ),
      );
      return { run, warnings };
    };

    it("writes one line per label to the log of the process that started the session, and never the message", async () => {
      const { run, warnings } = await startLogging();

      const unknown = { type: "system", subtype: "foo_bar", secret: "do-not-log-this" };
      run.say(unknown);
      run.say(unknown);
      await waitUntil("showed both messages", () => filterItems(run.seen, "unknown").length === 4);

      expect(warnings).toEqual([
        "Claude sent a message type this runner has no decision for: claude: system/foo_bar",
      ]);
    });
  });

  it("configures cwd, settingSources, env, and MCP servers for workspace-less, workspace, and User Material sessions", async () => {
    // Workspace-less session: scratch cwd, no setting sources, no MCP servers, hercule plugin only.
    const plain = createDriving();
    await Effect.runPromise(plain.adapter.startSession(SESSION, SPEC, WORKING));
    const [plainOpts] = plain.options;
    expect(plainOpts?.cwd).toBe(WORKING.cwd);
    expect(plainOpts?.settingSources).toEqual([]);
    expect(plainOpts?.strictMcpConfig).toBe(true);
    expect(plainOpts?.includePartialMessages).toBe(true);
    expect(plainOpts?.model).toBe(SPEC.modelSelection.model);
    expect(plainOpts?.effort).toBe("high");
    expect(plainOpts?.permissionMode).toBe("acceptEdits");
    expect(plainOpts?.env?.["CLAUDE_CONFIG_DIR"]).toBe(WORKING.home);
    expect(plainOpts?.env?.["CLAUDE_CODE_DISABLE_AUTO_MEMORY"]).toBe("1");
    expect(Object.keys(plainOpts?.env ?? {})).not.toContain("HOME");
    expect(plainOpts?.mcpServers).toBeUndefined();
    expect(plainOpts?.plugins).toEqual([{ type: "local", path: HERCULE_TOOL.claudePluginDir }]);
    expect(plainOpts?.allowedTools).toBeUndefined();

    // Resolved MCP servers with token env expansion and discovery cache disabled.
    const withMcp = createDriving();
    const gateway = { name: "tools", url: "https://controller.example:4938/mcp" };
    await Effect.runPromise(
      withMcp.adapter.startSession(SESSION, SPEC, {
        ...WORKING,
        env: { ...WORKING.env, HERCULE_TOKEN: "a-session-token" },
        mcpServers: [gateway],
      }),
    );
    const [mcpOpts] = withMcp.options;
    expect(mcpOpts?.mcpServers).toEqual({
      tools: {
        type: "http",
        url: gateway.url,
        headers: { Authorization: "Bearer ${HERCULE_TOKEN}" },
      },
    });
    expect(mcpOpts?.env?.["HERCULE_TOKEN"]).toBe("a-session-token");
    expect(mcpOpts?.env?.["MCP_DISCOVERY_CACHE"]).toBe("0");
    expect(mcpOpts?.strictMcpConfig).toBe(true);
    expect(mcpOpts?.allowedTools).toBeUndefined();

    // Workspace session without User Material: project setting source only.
    const withWorkspace = createDriving();
    const wsSpec: SessionSpec = { ...SPEC, workspaceId: "0199e0e7-0000-7000-8000-00000000000b" };
    await Effect.runPromise(
      withWorkspace.adapter.startSession(SESSION, wsSpec, { ...CONTEXT, cwd: "/home/me/repo" }),
    );
    const [wsOpts] = withWorkspace.options;
    expect(wsOpts?.cwd).toBe("/home/me/repo");
    expect(wsOpts?.settingSources).toEqual(["project"]);
    expect(wsOpts?.env?.["CLAUDE_CONFIG_DIR"]).toBe(CONTEXT.home);
    expect(wsOpts?.env?.["CLAUDE_CODE_DISABLE_AUTO_MEMORY"]).toBe("1");
    expect(wsOpts?.strictMcpConfig).toBe(true);

    // Thread with User Material (workspace-less -> ["user"], with workspace -> ["user", "project"]).
    const threadNoWs = createDriving();
    await Effect.runPromise(threadNoWs.adapter.startSession(SESSION, SPEC, THREAD));
    expect(threadNoWs.options[0]?.cwd).toBe(THREAD.cwd);
    expect(threadNoWs.options[0]?.settingSources).toEqual(["user"]);
    expect(threadNoWs.options[0]?.env?.["CLAUDE_CONFIG_DIR"]).toBe(THREAD.home);
    expect(threadNoWs.options[0]?.strictMcpConfig).toBe(true);
    expect(threadNoWs.options[0]?.env?.["CLAUDE_CODE_DISABLE_AUTO_MEMORY"]).toBe("1");
    expect(threadNoWs.options[0]?.plugins).toEqual([
      { type: "local", path: HERCULE_TOOL.claudePluginDir },
    ]);

    const threadWs = createDriving();
    await Effect.runPromise(
      threadWs.adapter.startSession(SESSION, wsSpec, { ...THREAD, cwd: "/home/me/repo" }),
    );
    expect(threadWs.options[0]?.cwd).toBe("/home/me/repo");
    expect(threadWs.options[0]?.settingSources).toEqual(["user", "project"]);
    expect(threadWs.options[0]?.strictMcpConfig).toBe(true);
    expect(threadWs.options[0]?.env?.["CLAUDE_CODE_DISABLE_AUTO_MEMORY"]).toBe("1");
  });

  it("loads library and repository skills folders as local plugins with read allowlist", async () => {
    const sessionSkillsFolder = "/runner/session-skills/0199e0e7";

    // Library skills folder loaded as plugin with Read allowlist.
    const libRun = createDriving();
    await Effect.runPromise(
      libRun.adapter.startSession(SESSION, SPEC, {
        ...WORKING,
        librarySkillsFolder: sessionSkillsFolder,
        sessionSkillsFolder,
      }),
    );
    expect(libRun.options[0]?.plugins).toEqual([
      { type: "local", path: HERCULE_TOOL.claudePluginDir },
      { type: "local", path: sessionSkillsFolder },
    ]);
    expect(libRun.options[0]?.allowedTools).toEqual(["Read(//runner/session-skills/0199e0e7/**)"]);

    // Repository skills only: repository folder is the plugin, session folder still readable.
    const repoOnlyRun = createDriving();
    const repoOnlyFolders = [`${sessionSkillsFolder}/repositories/web`];
    await Effect.runPromise(
      repoOnlyRun.adapter.startSession(SESSION, SPEC, {
        ...WORKING,
        sessionSkillsFolder,
        repositorySkillsFolders: repoOnlyFolders,
      }),
    );
    expect(repoOnlyRun.options[0]?.plugins).toEqual([
      { type: "local", path: HERCULE_TOOL.claudePluginDir },
      { type: "local", path: repoOnlyFolders[0] },
    ]);
    expect(repoOnlyRun.options[0]?.allowedTools).toEqual([
      "Read(//runner/session-skills/0199e0e7/**)",
    ]);

    // Both library and multiple repository skills folders in order.
    const bothRun = createDriving();
    const repoFolders = ["/runner/repo-skills/0199e0e7/a", "/runner/repo-skills/0199e0e7/b"];
    await Effect.runPromise(
      bothRun.adapter.startSession(SESSION, SPEC, {
        ...WORKING,
        librarySkillsFolder: sessionSkillsFolder,
        repositorySkillsFolders: repoFolders,
      }),
    );
    expect(bothRun.options[0]?.plugins).toEqual([
      { type: "local", path: HERCULE_TOOL.claudePluginDir },
      { type: "local", path: sessionSkillsFolder },
      { type: "local", path: repoFolders[0] },
      { type: "local", path: repoFolders[1] },
    ]);
  });

  /** The workspace spec the native-skill tests use: a session whose project source is loaded. */
  const WORKSPACE_SPEC: SessionSpec = {
    ...SPEC,
    workspaceId: "0199e0e7-0000-7000-8000-00000000000b",
  };

  /** Makes `<directory>/.claude/skills/<name>` for each name. */
  const layOutNativeSkills = (directory: string, names: ReadonlyArray<string>): void => {
    for (const name of names) {
      mkdirSync(join(directory, ".claude", "skills", name), { recursive: true });
    }
  };

  /** The settings file a session start writes, as far as these tests read it. */
  interface StoredSettings {
    readonly crossSessionInbound: string;
    readonly skillOverrides: Record<string, string>;
  }

  const startAndReadSettings = async (spec: SessionSpec, ctx: SessionStartContext) => {
    const run = createDriving();
    await Effect.runPromise(run.adapter.startSession(SESSION, spec, ctx));
    const [options] = run.options;
    const settings = options?.settings;
    return {
      options,
      settings,
      stored: (typeof settings === "string"
        ? JSON.parse(readFileSync(settings, "utf8"))
        : settings) as StoredSettings,
    };
  };

  it("writes native skill overrides for cwd, checkouts, and symlinks, and stays inline when none apply", async () => {
    const root = mkdtempSync(join(tmpdir(), "hercule-claude-native-skills-"));
    try {
      // Cwd skills turned off in settings file, stray files ignored.
      const cwd = join(root, "cwd");
      const sessionSkillsFolder = join(root, "session-skills");
      layOutNativeSkills(cwd, ["release", "My_Skill"]);
      writeFileSync(join(cwd, ".claude", "skills", ".DS_Store"), "");
      const single = await startAndReadSettings(WORKSPACE_SPEC, {
        ...WORKING,
        cwd,
        sessionSkillsFolder,
      });
      expect(single.settings).toBe(join(sessionSkillsFolder, "claude-settings.json"));
      expect(single.stored).toEqual({
        disableAgentView: true,
        disableRemoteControl: true,
        crossSessionInbound: "refuse",
        skillOverrides: { release: "off", My_Skill: "off" },
      });
      expect(single.options?.settingSources).toEqual(["project"]);

      // Multi-checkout workspace deduplicates shared skill names.
      const ws = join(root, "workspace");
      const web = join(ws, "web");
      const api = join(ws, "api");
      layOutNativeSkills(web, ["from-web", "shared"]);
      layOutNativeSkills(api, ["from-api", "shared"]);
      layOutNativeSkills(ws, ["from-root"]);
      const multi = await startAndReadSettings(WORKSPACE_SPEC, {
        ...WORKING,
        cwd: ws,
        checkoutPaths: [web, api],
        sessionSkillsFolder: join(root, "session-skills-multi"),
      });
      expect(multi.stored.skillOverrides).toEqual({
        "from-root": "off",
        "from-web": "off",
        shared: "off",
        "from-api": "off",
      });

      // Symlinked .claude/skills folder turned off by linked folder names.
      const outside = join(root, "elsewhere", "skills");
      mkdirSync(join(outside, "private-skill"), { recursive: true });
      const linkedCheckout = join(root, "linked-ws", "web");
      mkdirSync(join(linkedCheckout, ".claude"), { recursive: true });
      symlinkSync(outside, join(linkedCheckout, ".claude", "skills"));
      const linked = await startAndReadSettings(WORKSPACE_SPEC, {
        ...WORKING,
        cwd: join(root, "linked-ws"),
        checkoutPaths: [linkedCheckout],
        sessionSkillsFolder: join(root, "session-skills-linked"),
      });
      expect(linked.stored.skillOverrides).toEqual({ "private-skill": "off" });

      // Inline when there is no skill to turn off (folder not created).
      const emptyFolder = join(root, "session-skills-empty");
      const inline = await startAndReadSettings(WORKSPACE_SPEC, {
        ...WORKING,
        cwd: join(root, "no-skills-cwd"),
        sessionSkillsFolder: emptyFolder,
      });
      expect(inline.settings).toEqual({
        disableAgentView: true,
        disableRemoteControl: true,
        crossSessionInbound: "refuse",
      });
      expect(existsSync(emptyFolder)).toBe(false);

      // No project source loaded -> no native skills turned off.
      const noProject = await startAndReadSettings(SPEC, { ...WORKING, cwd });
      expect(noProject.settings).toEqual({
        disableAgentView: true,
        disableRemoteControl: true,
        crossSessionInbound: "refuse",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("handles large native skill counts in a settings file and refuses starts past the 10000-entry limit", async () => {
    const root = mkdtempSync(join(tmpdir(), "hercule-claude-native-skills-"));
    try {
      const cwd = join(root, "cwd");
      const names = Array.from(
        { length: 5000 },
        (_, at) => `skill-${String(at).padStart(5, "0")}-${"x".repeat(50)}`,
      );
      layOutNativeSkills(cwd, names);
      const { settings, stored } = await startAndReadSettings(WORKSPACE_SPEC, {
        ...WORKING,
        cwd,
        sessionSkillsFolder: join(root, "session-skills"),
      });
      expect(typeof settings).toBe("string");
      expect(Object.keys(stored.skillOverrides).sort()).toEqual([...names].sort());
      expect(stored.crossSessionInbound).toBe("refuse");

      const tooManySkills = join(root, "too-many", ".claude", "skills");
      mkdirSync(tooManySkills, { recursive: true });
      for (let at = 0; at <= 10_000; at += 1) {
        writeFileSync(join(tooManySkills, `file-${String(at)}`), "");
      }
      const run = createDriving();
      const reason = await Effect.runPromise(
        Effect.flip(
          run.adapter.startSession(SESSION, WORKSPACE_SPEC, {
            ...WORKING,
            cwd: join(root, "too-many"),
            sessionSkillsFolder: join(root, "session-skills-too-many"),
          }),
        ),
      );
      expect(reason).toBeInstanceOf(AdapterFailed);
      expect(reason.message).toBe(
        "The runner could not turn off the skills Claude Code would load natively from `.claude/skills`: the workspace's `.claude/skills` folders hold more than 10000 entries in all, plain files included. Keep them to 10000 entries or fewer. The Thread did not start.",
      );
      expect(run.options).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("maps every accessMode to Claude's permissionMode and always provides canUseTool", async () => {
    const MODES: ReadonlyArray<readonly [SessionSpec["accessMode"], string, boolean | undefined]> =
      [
        ["approval-required", "default", undefined],
        ["auto-accept-edits", "acceptEdits", undefined],
        ["auto", "auto", undefined],
        ["full-access", "bypassPermissions", true],
      ];
    for (const [accessMode, permissionMode, dangerous] of MODES) {
      const run = createDriving();
      await Effect.runPromise(run.adapter.startSession(SESSION, { ...SPEC, accessMode }, WORKING));
      expect(run.options[0]?.permissionMode, accessMode).toBe(permissionMode);
      expect(run.options[0]?.allowDangerouslySkipPermissions, accessMode).toBe(dangerous);
      expect(typeof run.options[0]?.canUseTool, accessMode).toBe("function");
    }
  });

  it("opens a turn on an idle session, and reports the delivery as opened", async () => {
    const run = createDriving();
    await Effect.runPromise(run.adapter.startSession(SESSION, SPEC, WORKING));

    const sent = await Effect.runPromise(run.adapter.sendInput(SESSION, { text: "hello" }));

    // The adapter reports the delivery itself; the controller does not infer
    // it from the order the events arrive in (ADR 0007).
    expect(sent.delivery).toBe("opened");
    await waitUntil(
      "published the user's own message",
      () => filterItems(run.seen, "user_message").length === 2,
    );
    // The returned turn id is the id of the turn that was opened.
    expect(listOpenedTurns(run.seen)).toEqual([sent.turnId]);
    const [started, completed] = filterItems(run.seen, "user_message");
    expect(started?._tag).toBe("item.started");
    expect(completed?._tag).toBe("item.completed");
    // No `steered` key at all: an input that opened a turn did not steer one,
    // and `steered: false` would be a third state that the event taxonomy does not define.
    expect(started?.detail).toEqual({ text: "hello" });
    expect(completed?.detail).toEqual({ text: "hello" });
    expect(started?.turnId).toBe(sent.turnId);
    expect(run.sent.map((message) => message.message.content)).toEqual(["hello"]);
  });

  it("sends attached images as base64 blocks after the text, and lets the harness read their directory", async () => {
    const run = createDriving();
    const image = testing.writeTestImage();
    const attachmentsDir = dirname(image.path);
    await Effect.runPromise(
      run.adapter.startSession(SESSION, SPEC, { ...WORKING, attachmentsDir }),
    );

    await Effect.runPromise(
      run.adapter.sendInput(SESSION, { text: "what is this?", attachments: [image] }),
    );

    // Without the directory, a session that asks before reading outside its
    // workspace would ask the user before it reads its own image.
    expect(run.options[0]?.additionalDirectories).toEqual([attachmentsDir]);
    await waitUntil("sent the turn", () => run.sent.length === 1);
    expect(run.sent[0]?.message.content).toEqual([
      {
        type: "text",
        text: `what is this?\n\n[Attached image "screenshot.png" is saved at: ${image.path}]`,
      },
      {
        type: "image",
        source: {
          type: "base64",
          media_type: "image/png",
          data: testing.PNG_BYTES.toString("base64"),
        },
      },
    ]);
    // The transcript keeps the user's own text and lists the image by its
    // reference: never its path on this machine or its checksum.
    await waitUntil(
      "published the user's own message",
      () => filterItems(run.seen, "user_message").length === 2,
    );
    expect(filterItems(run.seen, "user_message")[1]?.detail).toEqual({
      text: "what is this?",
      attachments: [
        { id: image.id, name: image.name, mimeType: image.mimeType, sizeBytes: image.sizeBytes },
      ],
    });
  });

  it("tells the agent which session sent a message, and reports the sender and the Queued Input beside the original text", async () => {
    const run = createDriving();
    const sender = "0199e0e7-0000-7000-8000-0000000000e1";
    const inputId = "0199e0e7-0000-7000-8000-0000000000e2";
    await Effect.runPromise(run.adapter.startSession(SESSION, SPEC, WORKING));

    await Effect.runPromise(
      run.adapter.sendInput(SESSION, { text: "rebase on main", senderSessionId: sender, inputId }),
    );

    await waitUntil("sent the turn", () => run.sent.length === 1);
    expect(run.sent[0]?.message.content).toBe(
      `[Message from session ${sender}, another agent. To reply: hercule session input ${sender}]\n\nrebase on main`,
    );
    await waitUntil(
      "published the user's own message",
      () => filterItems(run.seen, "user_message").length === 2,
    );
    expect(filterItems(run.seen, "user_message")[1]?.detail).toEqual({
      text: "rebase on main",
      senderSessionId: sender,
      inputId,
    });
  });

  it("steers input on a busy session into the turn already running", async () => {
    const run = createDriving();
    await Effect.runPromise(run.adapter.startSession(SESSION, SPEC, WORKING));

    const first = await Effect.runPromise(run.adapter.sendInput(SESSION, { text: "hello" }));
    const second = await Effect.runPromise(run.adapter.sendInput(SESSION, { text: "and this" }));

    expect(second).toEqual({ turnId: first.turnId, delivery: "steered" });
    await waitUntil(
      "published both user messages",
      () => filterItems(run.seen, "user_message").length === 4 && run.sent.length === 2,
    );
    // Only one turn was opened: the steered input joined the running turn.
    expect(listOpenedTurns(run.seen)).toEqual([first.turnId]);
    const [, , started, completed] = filterItems(run.seen, "user_message");
    expect(started?.detail).toEqual({ text: "and this", steered: true });
    expect(completed?.detail).toEqual({ text: "and this", steered: true });
    expect(run.sent.map((message) => message.message.content)).toEqual(["hello", "and this"]);
  });

  it("refuses an input with a skill while a turn is open, before it changes anything", async () => {
    const run = createDriving();
    await Effect.runPromise(run.adapter.startSession(SESSION, SPEC, WORKING));
    await Effect.runPromise(run.adapter.sendInput(SESSION, { text: "hello" }));
    await waitUntil("sent the first turn", () => run.sent.length === 1);
    const seenBefore = run.seen.length;

    const refusal = await Effect.runPromise(
      Effect.flip(run.adapter.sendInput(SESSION, buildSkillInput("please $review this"))),
    );

    expect(refusal).toBeInstanceOf(SteerRefused);
    expect(refusal).toMatchObject({
      message:
        "Not steered: Claude Code can't start a skill in the middle of a turn. The input stays queued and runs when this turn ends.",
    });
    // Nothing reached the harness and nothing was published.
    expect(run.sent).toHaveLength(1);
    expect(run.seen).toHaveLength(seenBefore);
  });

  it("steers an input without a skill while a turn is open", async () => {
    const run = createDriving();
    await Effect.runPromise(run.adapter.startSession(SESSION, SPEC, WORKING));
    await Effect.runPromise(run.adapter.sendInput(SESSION, { text: "hello" }));

    const sent = await Effect.runPromise(
      run.adapter.sendInput(SESSION, buildSkillInput("a price of $20 and $nothing")),
    );

    expect(sent.delivery).toBe("steered");
  });

  it("opens a turn for an input with a skill when the session is idle", async () => {
    const run = createDriving();
    await Effect.runPromise(run.adapter.startSession(SESSION, SPEC, WORKING));

    const sent = await Effect.runPromise(
      run.adapter.sendInput(SESSION, buildSkillInput("$review the diff")),
    );

    expect(sent.delivery).toBe("opened");
    await waitUntil("sent the turn", () => run.sent.length === 1);
    expect(run.sent[0]?.message.content).toBe("/skills:review the diff");
  });

  it("sends the images before the skill command, which stays the last block", async () => {
    const run = createDriving();
    const image = testing.writeTestImage();
    await Effect.runPromise(
      run.adapter.startSession(SESSION, SPEC, {
        ...WORKING,
        attachmentsDir: dirname(image.path),
      }),
    );

    await Effect.runPromise(
      run.adapter.sendInput(SESSION, {
        ...buildSkillInput("look at this, $review it"),
        attachments: [image],
      }),
    );

    await waitUntil("sent the turn", () => run.sent.length === 1);
    expect(run.sent[0]?.message.content).toEqual([
      {
        type: "text",
        text: `look at this, /skills:review it\n\n[Attached image "screenshot.png" is saved at: ${image.path}]`,
      },
      {
        type: "image",
        source: {
          type: "base64",
          media_type: "image/png",
          data: testing.PNG_BYTES.toString("base64"),
        },
      },
      { type: "text", text: "/skills:review" },
    ]);
  });

  it("does not report the user's message twice when the harness repeats the input back", async () => {
    const run = createDriving();
    const binding = await Effect.runPromise(run.adapter.startSession(SESSION, SPEC, WORKING));

    await Effect.runPromise(run.adapter.sendInput(SESSION, { text: "hello" }));
    await waitUntil(
      "published the user's own message",
      () => filterItems(run.seen, "user_message").length === 2,
    );

    // The CLI sends back a copy of the input it was given.
    run.say({
      type: "user",
      session_id: binding.nativeSessionId,
      parent_tool_use_id: null,
      message: { role: "user", content: "hello" },
    });
    // Waiting for the result proves the repeated input was processed, because it
    // arrives after it.
    run.say(RESULT);
    await waitUntil("closed the turn", () =>
      run.seen.some((event) => event._tag === "turn.completed"),
    );

    expect(filterItems(run.seen, "user_message")).toHaveLength(2);
  });

  it("opens a second turn after the result closed the first", async () => {
    const run = createDriving();
    await Effect.runPromise(run.adapter.startSession(SESSION, SPEC, WORKING));

    await Effect.runPromise(run.adapter.sendInput(SESSION, { text: "hello" }));
    run.say(RESULT);
    await waitUntil("closed the first turn", () =>
      run.seen.some((event) => event._tag === "turn.completed"),
    );

    const again = await Effect.runPromise(run.adapter.sendInput(SESSION, { text: "again" }));
    await waitUntil("opened the second turn", () => listOpenedTurns(run.seen).length === 2);
    expect(again.delivery).toBe("opened");
    expect(
      listEventTags(run.seen).filter((tag) => tag.startsWith("turn.") || tag === "session.started"),
    ).toEqual(["session.started", "turn.started", "turn.completed", "turn.started"]);
    expect(listOpenedTurns(run.seen)[1]).toBe(again.turnId);
  });

  it("interrupts the running turn, and sends nothing to the harness when no turn is running", async () => {
    const run = createDriving();
    await Effect.runPromise(run.adapter.startSession(SESSION, SPEC, WORKING));

    // Idle: nothing is sent to the harness, because a control request waits
    // for a reply and the connection handles a session's frames one at a time.
    await Effect.runPromise(run.adapter.interrupt(SESSION));
    expect(run.interrupted()).toBe(0);

    await Effect.runPromise(run.adapter.sendInput(SESSION, { text: "hello" }));
    await Effect.runPromise(run.adapter.interrupt(SESSION));
    expect(run.interrupted()).toBe(1);

    await Effect.runPromise(run.adapter.interrupt("0199e0e7-0000-7000-8000-0000000000aa"));
    expect(run.interrupted()).toBe(1);
  });

  it("leaves the session's own turn running on an interrupt that names a subagent", async () => {
    const run = createDriving();
    await Effect.runPromise(run.adapter.startSession(SESSION, SPEC, WORKING));
    await Effect.runPromise(run.adapter.sendInput(SESSION, { text: "hello" }));

    // The user asked to stop one subagent, not the session's own turn. The
    // harness runs no such subagent, so there is nothing to stop, and the
    // user is told so.
    await Effect.runPromise(run.adapter.interrupt(SESSION, "agent-1"));
    expect(run.interrupted()).toBe(0);
    expect(run.stoppedTasks).toEqual([]);
    const warning = run.seen.find((event) => event._tag === "runtime.warning");
    expect(warning?._tag === "runtime.warning" ? warning.message : undefined).toBe(
      "subagent agent-1 is not known to this process, so nothing was stopped",
    );

    await Effect.runPromise(run.adapter.interrupt(SESSION));
    expect(run.interrupted()).toBe(1);
  });

  it("interrupts while the session's own agent is idle and only a subagent works", async () => {
    const run = createDriving();
    await Effect.runPromise(run.adapter.startSession(SESSION, SPEC, WORKING));
    await openSubagentTurn(run, "agent-b");

    await Effect.runPromise(run.adapter.interrupt(SESSION));

    // The harness's own interrupt stops every subagent.
    expect(run.interrupted()).toBe(1);
    expect(run.stoppedTasks).toEqual([]);
  });

  it("asks the harness for every subagent's text, and keeps interrupt stopping background subagents", async () => {
    const run = createDriving();
    await Effect.runPromise(run.adapter.startSession(SESSION, SPEC, WORKING));

    expect(run.options[0]?.forwardSubagentText).toBe(true);
    // Unset, an interrupt also stops every background subagent, which Stop
    // relies on.
    expect(run.options[0]?.perTaskStopAffordance).toBeUndefined();
  });

  it("asks the harness for a summary of the agent's thinking, without turning thinking on", async () => {
    const run = createDriving();
    await Effect.runPromise(run.adapter.startSession(SESSION, SPEC, WORKING));

    expect(run.options[0]?.extraArgs).toEqual({ "thinking-display": "summarized" });
    // The typed option would turn thinking on over the user's own setting.
    expect(run.options[0]?.thinking).toBeUndefined();
  });

  it("resumes the given native session under its existing id", async () => {
    const run = createDriving();
    const carried = {
      nativeSessionId: "0199e0e7-0000-7000-8000-0000000000ab",
      mode: "resume",
    } as const;
    const binding = await Effect.runPromise(
      run.adapter.startSession(SESSION, { ...SPEC, continue: carried }, WORKING),
    );

    // A resume continues that native session, so no new id is needed.
    expect(binding.nativeSessionId).toBe(carried.nativeSessionId);
    expect(run.options[0]?.resume).toBe(carried.nativeSessionId);
    expect(run.options[0]?.forkSession).toBeUndefined();
    expect(run.options[0]?.sessionId).toBeUndefined();
    // The resume's own options leave the thinking summary in place.
    expect(run.options[0]?.extraArgs).toEqual({ "thinking-display": "summarized" });
  });

  it("forks the given native session under a new id", async () => {
    const run = createDriving();
    const carried = {
      nativeSessionId: "0199e0e7-0000-7000-8000-0000000000ab",
      mode: "fork",
    } as const;
    const binding = await Effect.runPromise(
      run.adapter.startSession(SESSION, { ...SPEC, continue: carried }, WORKING),
    );

    expect(binding.nativeSessionId).not.toBe(carried.nativeSessionId);
    expect(run.options[0]?.resume).toBe(carried.nativeSessionId);
    expect(run.options[0]?.forkSession).toBe(true);
    // The adapter creates the fork's id for the same reason as for a new
    // session: the CLI sends nothing until the first turn, so the binding
    // cannot wait for the CLI's id.
    expect(run.options[0]?.sessionId).toBe(binding.nativeSessionId);
  });

  it("fails the input when the session was stopped while the model was changing", async () => {
    const run = createDriving();
    await Effect.runPromise(run.adapter.startSession(SESSION, SPEC, WORKING));
    run.holdsModel = true;

    const sending = Effect.runPromise(
      Effect.flip(
        run.adapter.sendInput(SESSION, {
          text: "hello",
          modelSelection: { model: "claude-opus-4-8", options: {} },
        }),
      ),
    );
    await waitUntil("asked the harness for the model", () => run.models.length === 1);
    await Effect.runPromise(run.adapter.stopSession(SESSION, "stopped"));
    run.releaseModel();

    // The session is gone. Reporting the input as delivered would make the
    // user believe a message was sent when it was not.
    expect(await sending).toMatchObject({ _tag: "SessionNotRunning" });
    expect(run.sent).toEqual([]);
  });

  it.each([false, true])(
    "refuses delayed input after Stop while the model is changing, with a working subagent: %s",
    async (subagentWorking) => {
      const run = createDriving();
      await Effect.runPromise(run.adapter.startSession(SESSION, SPEC, WORKING));
      if (subagentWorking) await openSubagentTurn(run, "agent-b");
      run.holdsModel = true;
      const sending = Effect.runPromise(
        Effect.flip(
          run.adapter.sendInput(SESSION, {
            text: "do not resurrect this input",
            modelSelection: { model: "claude-opus-4-8", options: {} },
          }),
        ),
      );
      await waitUntil("asked the harness for the model", () => run.models.length === 1);
      await Effect.runPromise(run.adapter.interrupt(SESSION));
      run.releaseModel();
      const refusal = await sending;
      expect(refusal).toBeInstanceOf(InputNotDelivered);
      expect(refusal.message).toContain("stopped");
      expect(run.sent).toEqual([]);
      expect(run.interrupted()).toBe(subagentWorking ? 1 : 0);
      expect(
        run.seen.filter((event) => event._tag === "turn.started" && event.subagentId === undefined),
      ).toEqual([]);
      run.holdsModel = false;
      await Effect.runPromise(run.adapter.sendInput(SESSION, { text: "new input" }));
      await waitUntil("received the new input", () => run.sent.length === 1);
      expect(run.sent[0]!.message.content).toEqual("new input");
    },
  );

  it("keeps pending root input when Stop names a subagent", async () => {
    const run = createDriving();
    await Effect.runPromise(run.adapter.startSession(SESSION, SPEC, WORKING));
    await openSubagentTurn(run, "agent-b");
    run.holdsModel = true;
    const sending = Effect.runPromise(
      run.adapter.sendInput(SESSION, {
        text: "continue the root's work",
        modelSelection: { model: "claude-opus-4-8", options: {} },
      }),
    );
    await waitUntil("asked the harness for the model", () => run.models.length === 1);

    await Effect.runPromise(run.adapter.interrupt(SESSION, "agent-b"));
    run.releaseModel();

    expect(await sending).toMatchObject({ delivery: "opened" });
    await waitUntil("received the root input", () => run.sent.length === 1);
    expect(run.sent[0]!.message.content).toEqual("continue the root's work");
    expect(run.interrupted()).toBe(0);
    expect(run.stoppedTasks).toEqual(["agent-b"]);
  });

  it("exits as stopped when stopped, and removes the session", async () => {
    const run = createDriving();
    await Effect.runPromise(run.adapter.startSession(SESSION, SPEC, WORKING));

    await Effect.runPromise(run.adapter.stopSession(SESSION, "stopped"));
    await awaitSessionEnd(run.seen);

    expect(run.closed()).toBe(1);
    const exited = run.seen.at(-1);
    expect(exited?._tag === "session.exited" ? exited.reason : undefined).toBe("stopped");
    expect(await Effect.runPromise(run.adapter.listSessions)).toEqual([]);
  });

  it("keeps the first reason when a second stop asks for a different one", async () => {
    const run = createDriving();
    await Effect.runPromise(run.adapter.startSession(SESSION, SPEC, WORKING));

    await Effect.runPromise(run.adapter.stopSession(SESSION, "inactivity_timeout"));
    await Effect.runPromise(run.adapter.stopSession(SESSION, "stopped"));
    await awaitSessionEnd(run.seen);

    expect(run.closed()).toBe(1);
    const exited = run.seen.at(-1);
    expect(exited?._tag === "session.exited" ? exited.reason : undefined).toBe(
      "inactivity_timeout",
    );
  });

  it("exits as a process exit when the harness stops on its own", async () => {
    const run = createDriving();
    await Effect.runPromise(run.adapter.startSession(SESSION, SPEC, WORKING));

    run.end();
    await awaitSessionEnd(run.seen);

    const exited = run.seen.at(-1);
    expect(exited?._tag === "session.exited" ? exited.reason : undefined).toBe("process_exit");
  });

  it("reports a crash and its error message when the harness's stream throws", async () => {
    const run = createDriving();
    await Effect.runPromise(run.adapter.startSession(SESSION, SPEC, WORKING));

    run.die(new Error("the harness went away"));
    await awaitSessionEnd(run.seen);

    const failure = run.seen.find((event) => event._tag === "runtime.error");
    expect(failure?._tag === "runtime.error" ? failure.message : undefined).toBe(
      "the harness went away",
    );
    const exited = run.seen.at(-1);
    expect(exited?._tag === "session.exited" ? exited.reason : undefined).toBe("crash");
  });

  it("does not report an ordinary stop as a runtime error", async () => {
    const run = createDriving();
    await Effect.runPromise(run.adapter.startSession(SESSION, SPEC, WORKING));

    await Effect.runPromise(run.adapter.stopSession(SESSION, "stopped"));
    run.die(new Error("Query closed before response received"));
    await awaitSessionEnd(run.seen);

    expect(listEventTags(run.seen)).toEqual(["session.started", "session.exited"]);
  });

  it("fails input for a session it is not hosting", async () => {
    const run = createDriving();
    const said = await Effect.runPromise(
      Effect.flip(run.adapter.sendInput(SESSION, { text: "hello" })),
    );
    expect(said).toBeInstanceOf(SessionNotRunning);
    expect(said.message).toContain("not running");
  });

  it("fails input as soon as a stop was requested, instead of dropping it", async () => {
    const run = createDriving();
    await Effect.runPromise(run.adapter.startSession(SESSION, SPEC, WORKING));

    await Effect.runPromise(run.adapter.stopSession(SESSION, "stopped"));
    const said = await Effect.runPromise(
      Effect.flip(run.adapter.sendInput(SESSION, { text: "hello" })),
    );

    expect(said).toBeInstanceOf(SessionNotRunning);
  });

  it("fails to start a second harness under a session id it already hosts", async () => {
    const run = createDriving();
    await Effect.runPromise(run.adapter.startSession(SESSION, SPEC, WORKING));

    const said = await Effect.runPromise(
      Effect.flip(run.adapter.startSession(SESSION, SPEC, WORKING)),
    );

    expect(said).toBeInstanceOf(SessionAlreadyRunning);
    expect(said.message).toContain("already running");
    // The session that was already running is untouched: one harness, one stream.
    expect(run.options.length).toBe(1);
    expect(run.closed()).toBe(0);
  });

  it("fails to start when the harness is not installed on this machine", async () => {
    const run = createDriving();
    const said = await Effect.runPromise(
      Effect.flip(run.adapter.startSession(SESSION, SPEC, { ...WORKING, binary: undefined })),
    );
    expect(said).toBeInstanceOf(HarnessNotInstalled);
    expect(said.message).toContain("not installed");
  });

  it("fails to start with AdapterFailed when launching the harness throws anything else", async () => {
    const adapter = makeClaudeCodeAdapter({
      query: () => {
        throw new Error("a session must not probe");
      },
      stream: () => {
        throw new Error("the options were refused");
      },
      run: () => Effect.succeed({ code: 0, stdout: "", stderr: "" }),
    });
    const said = await Effect.runPromise(Effect.flip(adapter.startSession(SESSION, SPEC, WORKING)));
    expect(said).toBeInstanceOf(AdapterFailed);
    expect(said.message).toContain("the options were refused");
  });

  it("fails the input with AdapterFailed, naming the image, when a cached image cannot be read", async () => {
    const run = createDriving();
    await Effect.runPromise(run.adapter.startSession(SESSION, SPEC, WORKING));
    const image = testing.writeTestImage();
    const said = await Effect.runPromise(
      Effect.flip(
        run.adapter.sendInput(SESSION, {
          text: "what is this?",
          attachments: [{ ...image, name: "gone.png", path: `${image.path}.missing` }],
        }),
      ),
    );
    expect(said).toBeInstanceOf(AdapterFailed);
    expect(said.message).toContain("gone.png");
    expect(run.sent).toEqual([]);
  });
});

/**
 * `sendInput` calls `setModel` only when an input that opens a turn asks for a
 * different model from the one last applied to the harness. That starts as the
 * session spec's model from `startSession`.
 */
describe("changing the model", () => {
  it("calls setModel before pushing opening input when model changes, skips when unchanged, and steers during a running turn", async () => {
    // Calls setModel before pushing input when model differs from initial.
    const run = createDriving();
    await Effect.runPromise(run.adapter.startSession(SESSION, SPEC, WORKING));
    run.holdsModel = true;
    const sending = Effect.runPromise(
      run.adapter.sendInput(SESSION, {
        text: "hello",
        modelSelection: { model: "claude-opus-4-8", options: {} },
      }),
    );
    await waitUntil("asked the harness for the model", () => run.models.length === 1);
    expect(run.sent).toEqual([]);
    run.releaseModel();
    const first = await sending;
    expect(first.delivery).toBe("opened");
    expect(run.sent.map((message) => message.message.content)).toEqual(["hello"]);

    // Steers during a running turn without calling setModel.
    const steered = await Effect.runPromise(
      run.adapter.sendInput(SESSION, {
        text: "and this",
        modelSelection: { model: "claude-haiku-4-5", options: {} },
      }),
    );
    expect(run.models).toEqual(["claude-opus-4-8"]);
    expect(steered).toEqual({ turnId: first.turnId, delivery: "steered" });

    // After turn closes, asking for the same model again does not call setModel.
    run.say(RESULT);
    await waitUntil("closed the first turn", () =>
      run.seen.some((event) => event._tag === "turn.completed"),
    );
    const second = await Effect.runPromise(
      run.adapter.sendInput(SESSION, {
        text: "again",
        modelSelection: { model: "claude-opus-4-8", options: {} },
      }),
    );
    expect(run.models).toEqual(["claude-opus-4-8"]);
    expect(second.delivery).toBe("opened");

    // Asking for the initial spec model on the first input does not call setModel.
    const sameInitial = createDriving();
    await Effect.runPromise(sameInitial.adapter.startSession(SESSION, SPEC, WORKING));
    const initialRes = await Effect.runPromise(
      sameInitial.adapter.sendInput(SESSION, {
        text: "hello",
        modelSelection: { model: SPEC.modelSelection.model, options: {} },
      }),
    );
    expect(sameInitial.models).toEqual([]);
    expect(initialRes.delivery).toBe("opened");
  });

  it("fails input on setModel rejection (without sending, retrying on next call) and on control deadline timeout", async () => {
    const run = createDriving();
    await Effect.runPromise(run.adapter.startSession(SESSION, SPEC, WORKING));
    run.refusesModel = true;

    const refused = await Effect.runPromise(
      Effect.flip(
        run.adapter.sendInput(SESSION, {
          text: "hello",
          modelSelection: { model: "claude-opus-4-8", options: {} },
        }),
      ),
    );
    expect(refused).toBeInstanceOf(ModelChangeRefused);
    expect(refused.message).toContain("claude-opus-4-8");
    expect(refused.message).toContain("input was not sent");
    expect(run.sent).toEqual([]);
    expect(listEventTags(run.seen)).toEqual(["session.started"]);

    run.refusesModel = false;
    const retried = await Effect.runPromise(
      run.adapter.sendInput(SESSION, {
        text: "hello",
        modelSelection: { model: "claude-opus-4-8", options: {} },
      }),
    );
    expect(run.models).toEqual(["claude-opus-4-8"]);
    expect(retried.delivery).toBe("opened");

    // Timeout reports HarnessProtocolError without sending input.
    const hanging = createDriving();
    await Effect.runPromise(hanging.adapter.startSession(SESSION, SPEC, WORKING));
    hanging.holdsModel = true;
    const timedOut = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const sending = yield* Effect.forkChild(
            Effect.flip(
              hanging.adapter.sendInput(SESSION, {
                text: "hello",
                modelSelection: { model: "claude-opus-4-8", options: {} },
              }),
            ),
          );
          while (hanging.models.length === 0) yield* Effect.yieldNow;
          yield* TestClock.adjust(CONTROL_DEADLINE);
          return yield* Fiber.join(sending);
        }),
        TestClock.layer(),
      ),
    );
    expect(timedOut._tag).toBe("HarnessProtocolError");
    expect(timedOut.message).toContain("did not answer");
    expect(hanging.sent).toEqual([]);
  });
});

/**
 * Tests for the park. The harness asks for approval through
 * `options.canUseTool`, so a test does what the CLI does: it calls the
 * callback the adapter passed, and checks the events the session emits.
 */
const TOOL_USE = "toolu_0199e0e70000700080000000000001";

/** The rules the CLI suggests saving for "allow always", in the SDK's format. */
const SUGGESTIONS: ReadonlyArray<PermissionUpdate> = [
  {
    type: "addRules",
    rules: [{ toolName: "Bash", ruleContent: "ls:*" }],
    behavior: "allow",
    destination: "session",
  },
];

/** A tool call the harness asked about, and how the request ended. */
interface Park {
  /** Returns what the callback resolved to, or `undefined` while the park is open. */
  readonly settled: () => PermissionResult | null | undefined;
  /** Withdraws the request the way the CLI does, by aborting the signal. */
  readonly abort: () => void;
}

const parkToolCall = (
  run: Driving,
  toolName: string,
  input: Record<string, unknown>,
  extra: {
    readonly suggestions?: ReadonlyArray<PermissionUpdate>;
    readonly toolUseID?: string;
    /** The subagent that asks. Absent when the session's own agent asks. */
    readonly agentID?: string;
  } = {},
): Park => {
  const callback = run.options[0]?.canUseTool;
  expect(typeof callback, "the adapter supplied no canUseTool to park on").toBe("function");
  const aborting = new AbortController();
  let settled: PermissionResult | null | undefined;
  void callback?.(toolName, input, {
    signal: aborting.signal,
    toolUseID: extra.toolUseID ?? TOOL_USE,
    requestId: "cr-1",
    ...(extra.agentID === undefined ? {} : { agentID: extra.agentID }),
    ...(extra.suggestions === undefined ? {} : { suggestions: [...extra.suggestions] }),
  }).then((answer) => {
    settled = answer;
  });
  return { settled: () => settled, abort: () => aborting.abort() };
};

/** Sends the user's decision on a request to the adapter. */
const respond = (run: Driving, requestId: string, decision: ApprovalDecision): Promise<void> =>
  Effect.runPromise(run.adapter.respondToApprovalRequest(SESSION, requestId, decision));

const listOpenedRequests = (seen: ReadonlyArray<HarnessEvent>): ReadonlyArray<OpenRequest> =>
  seen.flatMap((event) => (event._tag === "request.opened" ? [event.request] : []));

/**
 * Returns who asked each request that opened, or each that resolved, as `tag`
 * picks: the subagent id, or `undefined` for the session's own agent.
 */
const listRequestAskers = (
  seen: ReadonlyArray<HarnessEvent>,
  tag: "request.opened" | "request.resolved",
): ReadonlyArray<{ readonly requestId: string; readonly subagentId: string | undefined }> =>
  seen.flatMap((event) => {
    if (event._tag !== tag) return [];
    const requestId = event._tag === "request.opened" ? event.request.requestId : event.requestId;
    return event._tag === "request.opened" || event._tag === "request.resolved"
      ? [{ requestId, subagentId: event.subagentId }]
      : [];
  });

/** Returns how each request was resolved: its decision or its answers. */
const listResolutions = (seen: ReadonlyArray<HarnessEvent>): ReadonlyArray<unknown> =>
  seen.flatMap((event): ReadonlyArray<unknown> =>
    event._tag !== "request.resolved"
      ? []
      : "decision" in event
        ? [{ requestId: event.requestId, decision: event.decision }]
        : [{ requestId: event.requestId, answers: event.answers }],
  );

/** Returns the rules an allow saved, or an empty list for any other result. */
const readPersisted = (settled: PermissionResult | null | undefined): ReadonlyArray<unknown> =>
  settled !== null && settled !== undefined && settled.behavior === "allow"
    ? (settled.updatedPermissions ?? [])
    : [];

/**
 * Returns a deny's message and whether it ended the turn. Any other result
 * returns an empty message with `interrupt: true`, so an assertion on either
 * field fails for it.
 */
const readDenial = (
  settled: PermissionResult | null | undefined,
): { readonly message: string; readonly interrupt: boolean } =>
  settled !== null && settled !== undefined && settled.behavior === "deny"
    ? { message: settled.message, interrupt: settled.interrupt ?? false }
    : { message: "", interrupt: true };

/**
 * Starts a session in `accessMode` with a turn open, ready for a tool call to
 * be asked about.
 */
const startSessionWithTurn = async (accessMode: SessionSpec["accessMode"]): Promise<Driving> => {
  const run = createDriving();
  await Effect.runPromise(run.adapter.startSession(SESSION, { ...SPEC, accessMode }, WORKING));
  await Effect.runPromise(run.adapter.sendInput(SESSION, { text: "list the files" }));
  return run;
};

/** Starts a session in `approval-required` with a turn open. */
const startApprovalSession = (): Promise<Driving> => startSessionWithTurn("approval-required");

/** Parks on one tool call and returns the park and the request the adapter emitted. */
const parkAndAwaitRequest = async (
  run: Driving,
  toolName: string,
  input: Record<string, unknown>,
  extra: Parameters<typeof parkToolCall>[3] = {},
): Promise<{ readonly park: Park; readonly request: OpenRequest }> => {
  const before = listOpenedRequests(run.seen).length;
  const park = parkToolCall(run, toolName, input, extra);
  await waitUntil("opened the request", () => listOpenedRequests(run.seen).length === before + 1);
  return { park, request: listOpenedRequests(run.seen)[before]! };
};

/**
 * A test subagent's agent call, the `Agent` tool_use that started it, is its
 * id with a prefix. The frames it sends come from `claude-code.testing.ts`.
 */
const buildAgentCallId = (subagentId: string): string => `toolu_agent_${subagentId}`;

/** Builds the `Agent` call with which one subagent starts another. */
const buildChildAgentCall = (parentId: string, subagentId: string) =>
  buildAgentCall(buildAgentCallId(parentId), buildAgentCallId(subagentId));

/** Builds the `task_started` that links a subagent to its agent call. */
const buildSubagentStarted = (subagentId: string) =>
  buildTaskStarted(subagentId, buildAgentCallId(subagentId));

/** Builds a subagent's assistant message, which opens its turn when none is open. */
const buildSubagentWords = (subagentId: string) =>
  buildSubagentText(buildAgentCallId(subagentId), `msg-text-${subagentId}`, "looking");

/** Builds the `task_notification` that reports a subagent finished. */
const buildSubagentFinished = (subagentId: string) =>
  buildTaskNotification(subagentId, buildAgentCallId(subagentId));

/** Returns where the first event with this tag and this subagent is in `seen`, or -1. */
const findSubagentEvent = (
  seen: ReadonlyArray<HarnessEvent>,
  tag: HarnessEvent["_tag"],
  subagentId: string,
): number =>
  seen.findIndex(
    (event) => event._tag === tag && "subagentId" in event && event.subagentId === subagentId,
  );

/**
 * Sends the frames that start a subagent, started by `parentId` when given,
 * and open its turn, then waits for that turn to open.
 */
const openSubagentTurn = async (run: Driving, subagentId: string, parentId?: string) => {
  if (parentId !== undefined) run.say(buildChildAgentCall(parentId, subagentId));
  run.say(buildSubagentStarted(subagentId));
  run.say(buildSubagentWords(subagentId));
  await waitUntil(
    `opened the turn of ${subagentId}`,
    () => findSubagentEvent(run.seen, "turn.started", subagentId) !== -1,
  );
};

/**
 * Sends one more frame of a subagent no task_started has linked than the
 * adapter holds, so it drops them all, then waits for the warning that
 * counts them.
 */
const dropHeldFrames = async (run: Driving, subagentId: string) => {
  for (let frame = 0; frame <= 1000; frame += 1) run.say(buildSubagentWords(subagentId));
  await waitUntil("dropped the held frames", () =>
    run.seen.some(
      (event) => event._tag === "runtime.warning" && event.message.startsWith("dropped 1001"),
    ),
  );
};

/**
 * Calls the `SendMessage` hook the adapter gave the SDK, the way the CLI calls
 * it before the tool runs, and returns the hook's answer.
 */
const callSendMessageHook = async (
  run: Driving,
  to: string,
  senderId?: string,
): Promise<unknown> => {
  const matchers = run.options[0]?.hooks?.PreToolUse ?? [];
  const hook = matchers.find((matcher) => matcher.matcher === "SendMessage")?.hooks[0];
  expect(hook, "the adapter supplied no SendMessage hook").toBeDefined();
  return hook!(
    {
      hook_event_name: "PreToolUse",
      tool_name: "SendMessage",
      tool_input: { to, message: "ping" },
      tool_use_id: "toolu_send",
      ...(senderId === undefined ? {} : { agent_id: senderId }),
      session_id: "native",
      transcript_path: "",
      cwd: "",
    },
    "toolu_send",
    { signal: new AbortController().signal },
  );
};

describe("marking the start of commands and edits", () => {
  const findGate = (run: Driving) =>
    (run.options[0]?.hooks?.PreToolUse ?? []).find((matcher) =>
      matcher.matcher?.split("|").includes("Bash"),
    );

  it("installs the write-tool gate only when editMarks is provided and reports Bash process start and end", async () => {
    const noWatch = createDriving();
    await Effect.runPromise(noWatch.adapter.startSession(SESSION, SPEC, WORKING));
    expect(findGate(noWatch)).toBeUndefined();

    const calls: Array<string> = [];
    const editMarks: EditMarks = {
      sessionMarksDir: "/var/hercule/runner/edit-marks/sessions/one",
      recordToolStart: () => {},
      recordProcessStart: (itemId) => void calls.push(`start:${itemId}`),
      recordProcessEnd: (itemId) => void calls.push(`end:${itemId}`),
      recordRequestOnRunningItem: () => {},
    };
    const watched = createDriving();
    await Effect.runPromise(
      watched.adapter.startSession(
        SESSION,
        { ...SPEC, accessMode: "full-access" },
        { ...WORKING, editMarks },
      ),
    );
    expect(findGate(watched)?.matcher?.split("|")).toEqual(
      expect.arrayContaining(["Bash", "Edit", "Write"]),
    );
    expect(findGate(watched)?.matcher?.split("|")).not.toContain("Read");

    await Effect.runPromise(watched.adapter.sendInput(SESSION, { text: "start the server" }));
    watched.say(buildTaskStarted("bshell", "toolu_server", "local_bash"));
    watched.say(buildTaskNotification("bshell", "toolu_server"));
    await waitUntil("reported the shell's end", () => calls.length === 2);
    expect(calls).toEqual(["start:toolu_server", "end:toolu_server"]);
  });
});

describe("messaging another Claude session", () => {
  it("disables cross-session messaging in settings/disallowedTools and gates SendMessage to own subagents only", async () => {
    const fullAccess = createDriving();
    await Effect.runPromise(
      fullAccess.adapter.startSession(SESSION, { ...SPEC, accessMode: "full-access" }, THREAD),
    );
    const [options] = fullAccess.options;
    expect(options?.settings).toEqual({
      disableAgentView: true,
      disableRemoteControl: true,
      crossSessionInbound: "refuse",
    });
    expect(options?.disallowedTools).toContain("SendFile");
    expect(options?.disallowedTools).not.toContain("ListAgents");
    expect(options?.disallowedTools).not.toContain("Agent");
    expect(options?.disallowedTools).not.toContain("SendMessage");

    const run = await startApprovalSession();
    // Refuses external session id and names Hercule CLI commands.
    const external = await callSendMessageHook(run, "t3-194af77b-53");
    expect(external).toMatchObject({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" },
    });
    expect(JSON.stringify(external)).toContain("hercule session spawn");

    // Refuses main from own agent, allows main from a subagent even before start frame is read.
    expect(await callSendMessageHook(run, "main")).toMatchObject({
      hookSpecificOutput: { permissionDecision: "deny" },
    });
    expect(await callSendMessageHook(run, "main", "agent-b")).toEqual({});

    // Allows own subagent once started.
    await openSubagentTurn(run, "agent-b");
    expect(await callSendMessageHook(run, "agent-b")).toEqual({});
  });
});

describe("a tool call that needs approval", () => {
  it("parks the call and emits a request for the tool call's item", async () => {
    const run = await startApprovalSession();

    const { park, request } = await parkAndAwaitRequest(
      run,
      "Bash",
      { command: "ls -la" },
      { suggestions: SUGGESTIONS },
    );

    // Nothing has been decided yet, so the harness is still waiting.
    expect(park.settled()).toBeUndefined();
    expect(request.kind).toBe("command_approval");
    expect(request).toMatchObject({ decisions: ["allow", "allow_always", "deny", "cancel"] });
    expect(request.detail).toEqual({ command: "ls -la" });
    // The tool-use id, so a client can show the request on the item it is about.
    expect(request.itemId).toBe(TOOL_USE);
    expect(request.requestId).not.toBe("");
    expect(listResolutions(run.seen)).toEqual([]);
  });

  it("does not offer allow always when the harness suggested no rules to save", async () => {
    const run = await startApprovalSession();

    // The harness suggests no rules for a request it does not allow to be
    // saved. A button that had to invent a rule could allow more than the
    // user meant.
    const { request } = await parkAndAwaitRequest(run, "Bash", { command: "ls -la" });

    expect(request).toMatchObject({ decisions: ["allow", "deny", "cancel"] });
  });

  it("lets the call run on an allow, and emits request.resolved", async () => {
    const run = await startApprovalSession();
    const { park, request } = await parkAndAwaitRequest(run, "Bash", { command: "ls -la" });

    await respond(run, request.requestId, "allow");

    await waitUntil("resolved the park", () => park.settled() !== undefined);
    expect(park.settled()).toMatchObject({ behavior: "allow" });
    expect(listResolutions(run.seen)).toEqual([
      { requestId: request.requestId, decision: "allow" },
    ]);
  });

  it("saves an allow-always rule to the session, never to the user's settings files", async () => {
    const run = await startApprovalSession();
    const { park, request } = await parkAndAwaitRequest(
      run,
      "Bash",
      { command: "ls -la" },
      {
        suggestions: [
          {
            type: "addRules",
            rules: [{ toolName: "Bash", ruleContent: "ls:*" }],
            behavior: "allow",
            destination: "userSettings",
          },
        ],
      },
    );

    await respond(run, request.requestId, "allow_always");

    await waitUntil("resolved the park", () => park.settled() !== undefined);
    expect(readPersisted(park.settled())).toEqual([
      {
        type: "addRules",
        rules: [{ toolName: "Bash", ruleContent: "ls:*" }],
        behavior: "allow",
        destination: "session",
      },
    ]);
  });

  it("saves the harness's suggested rule on allow always", async () => {
    const run = await startApprovalSession();
    const { park, request } = await parkAndAwaitRequest(
      run,
      "Bash",
      { command: "ls -la" },
      {
        suggestions: SUGGESTIONS,
      },
    );

    await respond(run, request.requestId, "allow_always");

    await waitUntil("resolved the park", () => park.settled() !== undefined);
    const settled = park.settled();
    expect(settled).toMatchObject({ behavior: "allow", decisionClassification: "user_permanent" });
    // A rule is saved, so the harness does not ask about the same command again.
    expect(readPersisted(settled).length).toBeGreaterThan(0);
    expect(listResolutions(run.seen)).toEqual([
      { requestId: request.requestId, decision: "allow_always" },
    ]);
  });

  it("blocks the call on a deny, with a message and the turn left running", async () => {
    const run = await startApprovalSession();
    const { park, request } = await parkAndAwaitRequest(run, "Bash", { command: "rm -rf /" });

    await respond(run, request.requestId, "deny");

    await waitUntil("resolved the park", () => park.settled() !== undefined);
    const settled = park.settled();
    expect(settled).toMatchObject({ behavior: "deny" });
    // The SDK requires a message, and the harness passes it to the model.
    expect(readDenial(settled).message).not.toBe("");
    expect(readDenial(settled).interrupt).toBe(false);
    expect(listResolutions(run.seen)).toEqual([{ requestId: request.requestId, decision: "deny" }]);
  });

  it("blocks the call and ends the turn on a cancel", async () => {
    const run = await startApprovalSession();
    const { park, request } = await parkAndAwaitRequest(run, "Bash", { command: "rm -rf /" });

    await respond(run, request.requestId, "cancel");

    await waitUntil("resolved the park", () => park.settled() !== undefined);
    expect(park.settled()).toMatchObject({ behavior: "deny", interrupt: true });
    expect(listResolutions(run.seen)).toEqual([
      { requestId: request.requestId, decision: "cancel" },
    ]);
  });

  /**
   * The CLI withdraws a pending request after the turn is interrupted, by
   * aborting the signal it passed to the callback.
   */
  it("answers a withdrawn request with a deny, and reports it as cancelled", async () => {
    const run = await startApprovalSession();
    const { park, request } = await parkAndAwaitRequest(run, "Bash", { command: "ls -la" });

    park.abort();

    await waitUntil("resolved the park", () => park.settled() !== undefined);
    expect(park.settled()).toMatchObject({ behavior: "deny" });
    expect(listResolutions(run.seen)).toEqual([
      { requestId: request.requestId, decision: "cancel" },
    ]);
  });

  it("ignores an answer to an unknown request or to one that has already ended", async () => {
    const run = await startApprovalSession();
    const { request } = await parkAndAwaitRequest(run, "Bash", { command: "ls -la" });

    await respond(run, "r-nobody-asked", "allow");
    expect(listResolutions(run.seen)).toEqual([]);

    await respond(run, request.requestId, "deny");
    await waitUntil("resolved the park", () => listResolutions(run.seen).length === 1);
    // A second answer finds nothing to resolve, and must not report a second
    // outcome for a park that has already ended.
    await respond(run, request.requestId, "allow");
    expect(listResolutions(run.seen)).toEqual([{ requestId: request.requestId, decision: "deny" }]);
  });

  it("ignores a decision the request did not offer", async () => {
    const run = await startApprovalSession();
    const { park, request } = await parkAndAwaitRequest(run, "AskUserQuestion", {
      questions: [{ question: "Which one?", header: "One", options: [], multiSelect: false }],
    });

    // An allow carries no answer to the question, so it must not reach the
    // harness, however it got this far. A question is answered with answers.
    await respond(run, request.requestId, "allow");

    expect(park.settled()).toBeUndefined();
    expect(listResolutions(run.seen)).toEqual([]);
  });

  it("parks a second request beside the first, and resolves each only by its own answer", async () => {
    const run = await startApprovalSession();
    const { park: first, request: firstRequest } = await parkAndAwaitRequest(run, "Bash", {
      command: "ls -la",
    });

    const { park: second, request: secondRequest } = await parkAndAwaitRequest(
      run,
      "Read",
      { file_path: "/work/one.ts" },
      { toolUseID: "toolu_two" },
    );

    // Both are shown at once, and neither is answered for the user.
    expect(secondRequest.requestId).not.toBe(firstRequest.requestId);
    expect(first.settled()).toBeUndefined();
    expect(second.settled()).toBeUndefined();

    await respond(run, secondRequest.requestId, "deny");
    await waitUntil("resolved the second park", () => second.settled() !== undefined);
    expect(first.settled()).toBeUndefined();
  });

  it("parks the session's own agent and a subagent at once, answered in reverse order", async () => {
    const run = await startApprovalSession();
    await openSubagentTurn(run, "agent-b");
    const { park: own, request: ownRequest } = await parkAndAwaitRequest(run, "Bash", {
      command: "touch one.txt",
    });
    const { park: subagent, request: subagentRequest } = await parkAndAwaitRequest(
      run,
      "Bash",
      { command: "touch two.txt" },
      { toolUseID: "toolu_two", agentID: "agent-b" },
    );

    // Only the subagent's request carries a subagent id: the clients show
    // each request on the agent that asked it.
    expect(listRequestAskers(run.seen, "request.opened")).toEqual([
      { requestId: ownRequest.requestId, subagentId: undefined },
      { requestId: subagentRequest.requestId, subagentId: "agent-b" },
    ]);
    expect(
      run.seen.some((event) => event._tag === "request.opened" && !("subagentId" in event)),
    ).toBe(true);

    await respond(run, subagentRequest.requestId, "allow");
    await waitUntil("resolved the subagent's park", () => subagent.settled() !== undefined);
    expect(subagent.settled()).toMatchObject({ behavior: "allow" });
    expect(own.settled()).toBeUndefined();

    await respond(run, ownRequest.requestId, "deny");
    await waitUntil(
      "resolved the park of the session's own agent",
      () => own.settled() !== undefined,
    );
    expect(own.settled()).toMatchObject({ behavior: "deny" });

    expect(listResolutions(run.seen)).toEqual([
      { requestId: subagentRequest.requestId, decision: "allow" },
      { requestId: ownRequest.requestId, decision: "deny" },
    ]);
    expect(listRequestAskers(run.seen, "request.resolved")).toEqual([
      { requestId: subagentRequest.requestId, subagentId: "agent-b" },
      { requestId: ownRequest.requestId, subagentId: undefined },
    ]);
  });

  it("opens no turn of the session's own agent when a subagent asks", async () => {
    const run = createDriving();
    await Effect.runPromise(
      run.adapter.startSession(SESSION, { ...SPEC, accessMode: "approval-required" }, WORKING),
    );
    await openSubagentTurn(run, "agent-b");

    await parkAndAwaitRequest(run, "Bash", { command: "ls -la" }, { agentID: "agent-b" });

    // A background subagent can ask while the session's own agent is idle,
    // and the session must stay idle.
    expect(
      run.seen.filter((event) => event._tag === "turn.started" && event.subagentId === undefined),
    ).toEqual([]);
  });

  it("ends a subagent's cancelled request with the same interrupting deny as the session's own", async () => {
    const run = await startApprovalSession();
    await openSubagentTurn(run, "agent-b");
    const { park, request } = await parkAndAwaitRequest(
      run,
      "Bash",
      { command: "rm -rf /" },
      { agentID: "agent-b" },
    );

    await respond(run, request.requestId, "cancel");

    await waitUntil("resolved the park", () => park.settled() !== undefined);
    expect(park.settled()).toMatchObject({ behavior: "deny", interrupt: true });
  });

  it("truncates a long command to the protocol's limit, ending it with an ellipsis", async () => {
    const run = await startApprovalSession();

    const { request } = await parkAndAwaitRequest(run, "Bash", {
      command: `echo ${"x".repeat(9_000)}`,
    });

    const command = request.kind === "command_approval" ? request.detail.command : "";
    expect(command).toHaveLength(MAX_MESSAGE_LENGTH);
    expect(command.endsWith("\u2026")).toBe(true);
  });

  it("opens a turn for the park when the harness asks before a turn is open", async () => {
    const run = createDriving();
    await Effect.runPromise(
      run.adapter.startSession(SESSION, { ...SPEC, accessMode: "approval-required" }, WORKING),
    );

    const { request } = await parkAndAwaitRequest(run, "Bash", { command: "ls -la" });

    // The SDK can call the callback before the assistant message that starts
    // the turn has been read from its stream. So the park opens its turn,
    // instead of reporting a request that no turn is waiting on.
    expect(listEventTags(run.seen)).toEqual(["session.started", "turn.started", "request.opened"]);
    expect(request.itemId).toBe(TOOL_USE);
  });

  it("creates an item id when the harness gives no tool-use id", async () => {
    const run = await startApprovalSession();

    const { request } = await parkAndAwaitRequest(
      run,
      "Bash",
      { command: "ls -la" },
      { toolUseID: "" },
    );

    // The protocol rejects an empty id, so the event would be lost while the
    // park stays open.
    expect(request.itemId).not.toBe("");
  });
});

describe("the request kind for each tool", () => {
  // A file change's last column is the change its card shows, as the tool's input states it.
  const KINDS: ReadonlyArray<
    readonly [string, Record<string, unknown>, OpenRequest["kind"], ReadonlyArray<string>, unknown?]
  > = [
    ["Bash", { command: "ls -la" }, "command_approval", []],
    [
      "Edit",
      { file_path: "/work/one.ts", old_string: "a", new_string: "b" },
      "file_change_approval",
      ["/work/one.ts"],
      [{ path: "/work/one.ts", oldText: "a", newText: "b" }],
    ],
    // An edit of every match says so, as one replacement stands for all of them.
    [
      "Edit",
      { file_path: "/work/every.ts", old_string: "a", new_string: "b", replace_all: true },
      "file_change_approval",
      ["/work/every.ts"],
      [{ path: "/work/every.ts", oldText: "a", newText: "b", replaceAll: true }],
    ],
    [
      "MultiEdit",
      {
        file_path: "/work/multi.ts",
        edits: [
          { old_string: "a", new_string: "b" },
          { old_string: "c", new_string: "" },
        ],
      },
      "file_change_approval",
      ["/work/multi.ts"],
      [
        { path: "/work/multi.ts", oldText: "a", newText: "b" },
        { path: "/work/multi.ts", oldText: "c", newText: "" },
      ],
    ],
    // A write states the new content only.
    [
      "Write",
      { file_path: "/work/two.ts", content: "hello" },
      "file_change_approval",
      ["/work/two.ts"],
      [{ path: "/work/two.ts", newText: "hello" }],
    ],
    // A notebook edit states no text the card can show.
    [
      "NotebookEdit",
      { notebook_path: "/work/three.ipynb" },
      "file_change_approval",
      ["/work/three.ipynb"],
      undefined,
    ],
    ["Read", { file_path: "/work/five.ts" }, "file_read_approval", ["/work/five.ts"]],
    ["Glob", { pattern: "**/*.ts", path: "/work" }, "file_read_approval", ["/work"]],
    ["Grep", { pattern: "todo", path: "/work" }, "file_read_approval", ["/work"]],
    ["LS", { path: "/work" }, "file_read_approval", ["/work"]],
    ["WebFetch", { url: "https://example.com" }, "tool_approval", []],
    // The card names a gateway tool as the model sees it, hash included.
    ["mcp__tools__notion__search_pages_f33805", {}, "tool_approval", []],
    ["mcp__tools__notion__search_pages_52ac82", {}, "tool_approval", []],
  ];

  it("maps each tool call to its approval kind, paths, and file changes", async () => {
    for (const [toolName, input, kind, paths, changes] of KINDS) {
      const label = `${toolName} ${JSON.stringify(input)}`;
      const run = await startApprovalSession();
      const { request } = await parkAndAwaitRequest(run, toolName, input);

      expect(request.kind, label).toBe(kind);
      if (request.kind === "tool_approval") expect(request.detail.toolName, label).toBe(toolName);
      if (request.kind === "file_change_approval" || request.kind === "file_read_approval") {
        expect(request.detail.paths, label).toEqual(paths);
      }
      if (request.kind === "file_change_approval") {
        expect(request.detail.changes, label).toEqual(changes);
      }
    }
  });

  it("normalizes AskUserQuestion (filtering malformed questions/options, falling back when empty) and links ExitPlanMode to its plan item", async () => {
    // Structured question request with no decisions.
    const qRun = await startApprovalSession();
    const { request: qReq } = await parkAndAwaitRequest(qRun, "AskUserQuestion", {
      questions: [
        {
          question: "Which database should this use?",
          header: "Database",
          options: [
            { label: "SQLite", description: "the one Hercule ships" },
            { label: "Postgres", description: "somebody else's server" },
          ],
          multiSelect: false,
        },
      ],
    });
    expect(qReq.kind).toBe("question");
    expect(qReq).not.toHaveProperty("decisions");
    expect(qReq.kind === "question" ? qReq.detail.questions : []).toEqual([
      {
        question: "Which database should this use?",
        header: "Database",
        options: [
          { label: "SQLite", description: "the one Hercule ships" },
          { label: "Postgres", description: "somebody else's server" },
        ],
        multiSelect: false,
      },
    ]);

    // Drops malformed questions and options without a label, strips preview.
    const filterRun = await startApprovalSession();
    const { request: filterReq } = await parkAndAwaitRequest(filterRun, "AskUserQuestion", {
      questions: [
        { question: "Which one?", options: [], multiSelect: false },
        {
          question: "Which features?",
          header: "Features",
          options: [
            { label: "Rules", description: "persisted rules", preview: "dropped" },
            { label: "", description: "no label to show" },
            "not an option",
          ],
          multiSelect: true,
        },
      ],
    });
    expect(filterReq.kind === "question" ? filterReq.detail.questions : []).toEqual([
      {
        question: "Which features?",
        header: "Features",
        options: [{ label: "Rules", description: "persisted rules" }],
        multiSelect: true,
      },
    ]);

    // Falls back to tool_approval when no valid question remains.
    const fallbackRun = await startApprovalSession();
    const { request: fallbackReq } = await parkAndAwaitRequest(fallbackRun, "AskUserQuestion", {
      questions: "nonsense",
    });
    expect(fallbackReq.kind).toBe("tool_approval");
    expect(fallbackReq.kind === "tool_approval" ? fallbackReq.detail.toolName : "").toBe(
      "AskUserQuestion",
    );
    expect(fallbackReq).toMatchObject({ decisions: ["deny", "cancel"] });

    // ExitPlanMode asks about the plan item the tool call already opened.
    const planRun = await startApprovalSession();
    const plan = { plan: "1. read it\n2. write it" };
    planRun.say({
      type: "assistant",
      message: {
        id: "msg-plan",
        content: [{ type: "tool_use", id: TOOL_USE, name: "ExitPlanMode", input: plan }],
      },
    });
    await waitUntil("published the plan", () => filterItems(planRun.seen, "plan").length > 0);
    const { request: planReq } = await parkAndAwaitRequest(planRun, "ExitPlanMode", plan);
    expect(filterItems(planRun.seen, "plan")).toHaveLength(1);
    const started = filterItems(planRun.seen, "plan")[0]!;
    expect(JSON.stringify(started.detail)).toContain("read it");
    expect(planReq.kind).toBe("tool_approval");
    expect(planReq.itemId).toBe(started.itemId);
  });
});

/**
 * Tests for answering a question. The harness asks through `canUseTool` with
 * the `AskUserQuestion` tool, and the user's answers come back keyed by each
 * question's header. The SDK wants them keyed by each question's full text,
 * with the labels of a multi-select answer joined by ", ".
 */
const STORAGE_QUESTION = {
  question: "Which storage should drafts use?",
  header: "Storage",
  options: [
    { label: "localStorage", description: "simple, synchronous" },
    { label: "IndexedDB", description: "larger, asynchronous" },
  ],
  multiSelect: false,
};

const FEATURES_QUESTION = {
  question: "Which features should ship first?",
  header: "Features",
  options: [
    { label: "Sync", description: "across devices" },
    { label: "Search", description: "full text" },
    { label: "Export", description: "to Markdown" },
  ],
  multiSelect: true,
};

/** Sends the user's answers to a request to the adapter. */
const respondWithAnswers = (
  run: Driving,
  requestId: string,
  answers: QuestionAnswers,
): Promise<void> =>
  Effect.runPromise(
    run.adapter.respondToQuestion(SESSION, requestId, answers, SPEC.modelSelection),
  );

/** Sends answers the adapter must refuse, and returns its failure. Rejects when the adapter accepts them. */
const refuseAnswers = (
  run: Driving,
  requestId: string,
  answers: QuestionAnswers,
): Promise<AnswerNotDelivered> =>
  Effect.runPromise(
    Effect.flip(run.adapter.respondToQuestion(SESSION, requestId, answers, SPEC.modelSelection)),
  );

/** Returns the input an allow handed back to the harness, or `undefined` for any other result. */
const readUpdatedInput = (settled: PermissionResult | null | undefined): unknown =>
  settled !== null && settled !== undefined && settled.behavior === "allow"
    ? settled.updatedInput
    : undefined;

/** Returns the questions of a `question` request, or an empty list for any other kind. */
const readQuestions = (request: OpenRequest): ReadonlyArray<unknown> =>
  request.kind === "question" ? request.detail.questions : [];

describe("answering a question the harness asks", () => {
  it("delivers answers keyed by full question text, joins multi-select with commas, deduplicates option labels, and disambiguates duplicate headers", async () => {
    // Standard single + multi-select answers.
    const run = await startApprovalSession();
    const input = { questions: [STORAGE_QUESTION, FEATURES_QUESTION] };
    const { park, request } = await parkAndAwaitRequest(run, "AskUserQuestion", input);
    const answers: QuestionAnswers = { Storage: "localStorage", Features: ["Sync", "Search"] };
    await respondWithAnswers(run, request.requestId, answers);
    await waitUntil("resolved the park", () => park.settled() !== undefined);
    expect(park.settled()).toMatchObject({ behavior: "allow" });
    expect(readUpdatedInput(park.settled())).toEqual({
      ...input,
      answers: {
        "Which storage should drafts use?": "localStorage",
        "Which features should ship first?": "Sync, Search",
      },
    });
    expect(listResolutions(run.seen)).toEqual([{ requestId: request.requestId, answers }]);

    // Truncated question text still keyed by full text.
    const longRun = await startApprovalSession();
    const long = `Which storage should drafts use? ${"x".repeat(MAX_MESSAGE_LENGTH + 100)}`;
    const longInput = { questions: [{ ...STORAGE_QUESTION, question: long }] };
    const { park: longPark, request: longReq } = await parkAndAwaitRequest(
      longRun,
      "AskUserQuestion",
      longInput,
    );
    const shown = readQuestions(longReq)[0] as { readonly question: string };
    expect(shown.question).toHaveLength(MAX_MESSAGE_LENGTH);
    expect(shown.question.endsWith("…")).toBe(true);
    await respondWithAnswers(longRun, longReq.requestId, { Storage: "IndexedDB" });
    await waitUntil("resolved long park", () => longPark.settled() !== undefined);
    expect(readUpdatedInput(longPark.settled())).toEqual({
      ...longInput,
      answers: { [long]: "IndexedDB" },
    });

    // Drops duplicate option labels.
    const dupOptRun = await startApprovalSession();
    const { request: dupOptReq } = await parkAndAwaitRequest(dupOptRun, "AskUserQuestion", {
      questions: [
        {
          ...STORAGE_QUESTION,
          options: [
            ...STORAGE_QUESTION.options,
            { label: STORAGE_QUESTION.options[0]!.label, description: "the same label again" },
          ],
        },
      ],
    });
    expect(readQuestions(dupOptReq)).toEqual([STORAGE_QUESTION]);

    // Numbers duplicate headers and maps answers back to each question text.
    const dupHdrRun = await startApprovalSession();
    const dupHdrInput = {
      questions: [STORAGE_QUESTION, { ...FEATURES_QUESTION, header: "Storage" }],
    };
    const { park: dupHdrPark, request: dupHdrReq } = await parkAndAwaitRequest(
      dupHdrRun,
      "AskUserQuestion",
      dupHdrInput,
    );
    expect(readQuestions(dupHdrReq)).toEqual([
      STORAGE_QUESTION,
      { ...FEATURES_QUESTION, header: "Storage (2)" },
    ]);
    await respondWithAnswers(dupHdrRun, dupHdrReq.requestId, {
      Storage: "IndexedDB",
      "Storage (2)": ["Export"],
    });
    await waitUntil("resolved dup header park", () => dupHdrPark.settled() !== undefined);
    expect(readUpdatedInput(dupHdrPark.settled())).toEqual({
      ...dupHdrInput,
      answers: {
        "Which storage should drafts use?": "IndexedDB",
        "Which features should ship first?": "Export",
      },
    });
  });

  it("refuses mismatched/unknown/duplicate answers, ignores approval decisions, and cancels on interrupt", async () => {
    // Refuses answers to an approval request.
    const approvalRun = await startApprovalSession();
    const { park: approvalPark, request: approvalReq } = await parkAndAwaitRequest(
      approvalRun,
      "Bash",
      { command: "ls -la" },
    );
    expect(
      await refuseAnswers(approvalRun, approvalReq.requestId, { Storage: "localStorage" }),
    ).toBeInstanceOf(AnswerNotDelivered);
    expect(approvalPark.settled()).toBeUndefined();
    expect(listResolutions(approvalRun.seen)).toEqual([]);

    // Refuses unknown request id and second answer after resolution.
    const qRun = await startApprovalSession();
    const { park: qPark, request: qReq } = await parkAndAwaitRequest(qRun, "AskUserQuestion", {
      questions: [STORAGE_QUESTION],
    });
    expect(await refuseAnswers(qRun, "r-nobody-asked", { Storage: "localStorage" })).toBeInstanceOf(
      AnswerNotDelivered,
    );
    expect(qPark.settled()).toBeUndefined();
    expect(listResolutions(qRun.seen)).toEqual([]);

    // Ignores deny/cancel decisions on a question.
    for (const decision of ["deny", "cancel"] as const) {
      await respond(qRun, qReq.requestId, decision);
      expect(qPark.settled(), decision).toBeUndefined();
      expect(listResolutions(qRun.seen), decision).toEqual([]);
    }

    // Answering once succeeds, second answer fails with "no longer open".
    await respondWithAnswers(qRun, qReq.requestId, { Storage: "localStorage" });
    await waitUntil("resolved question park", () => qPark.settled() !== undefined);
    const secondFailure = await refuseAnswers(qRun, qReq.requestId, { Storage: "IndexedDB" });
    expect(secondFailure).toBeInstanceOf(AnswerNotDelivered);
    expect(secondFailure.message).toContain("no longer open");

    // Interrupt blocks the call, ends the turn, and reports cancelled.
    const intRun = await startApprovalSession();
    const { park: intPark, request: intReq } = await parkAndAwaitRequest(
      intRun,
      "AskUserQuestion",
      { questions: [STORAGE_QUESTION] },
    );
    await Effect.runPromise(intRun.adapter.interrupt(SESSION));
    await waitUntil("resolved interrupted park", () => intPark.settled() !== undefined);
    expect(intPark.settled()).toMatchObject({ behavior: "deny" });
    expect(intRun.interrupted()).toBe(1);
    expect(listResolutions(intRun.seen)).toEqual([
      { requestId: intReq.requestId, decision: "cancel" },
    ]);
  });
});

/**
 * In `full-access` the harness still calls `canUseTool` for a question, and
 * for a tool call that always needs the user's approval (for example one an
 * `ask` rule of the settings covers). The question is asked like in any mode;
 * the tool call must not become an approval.
 */
describe("the harness asking in full-access", () => {
  it("refuses tool calls immediately without opening a request, while still opening and answering questions", async () => {
    const toolRun = await startSessionWithTurn("full-access");
    const toolPark = parkToolCall(toolRun, "Bash", { command: "echo hi" });
    await waitUntil("refused the call", () => toolPark.settled() !== undefined);
    const denial = readDenial(toolPark.settled());
    expect(denial.message).toContain("full access");
    expect(denial.interrupt).toBe(false);
    expect(listOpenedRequests(toolRun.seen)).toEqual([]);

    const qRun = await startSessionWithTurn("full-access");
    const input = { questions: [STORAGE_QUESTION] };
    const { park: qPark, request: qReq } = await parkAndAwaitRequest(
      qRun,
      "AskUserQuestion",
      input,
    );
    expect(qReq.kind).toBe("question");
    await respondWithAnswers(qRun, qReq.requestId, { Storage: "IndexedDB" });
    await waitUntil("resolved full-access question", () => qPark.settled() !== undefined);
    expect(readUpdatedInput(qPark.settled())).toEqual({
      ...input,
      answers: { "Which storage should drafts use?": "IndexedDB" },
    });
  });
});

describe("a park that is still open when the turn or the session ends", () => {
  it("is cancelled on an interrupt, and the cancellation is reported before the turn completes", async () => {
    const run = await startApprovalSession();
    const { park, request } = await parkAndAwaitRequest(run, "Bash", { command: "ls -la" });

    await Effect.runPromise(run.adapter.interrupt(SESSION));
    // The CLI responds to an interrupt by ending the turn as aborted.
    run.say({ ...RESULT, terminal_reason: "aborted_by_user" });
    await waitUntil("closed the turn", () =>
      run.seen.some((event) => event._tag === "turn.completed"),
    );

    expect(run.interrupted()).toBe(1);
    expect(park.settled()).toMatchObject({ behavior: "deny" });
    expect(listResolutions(run.seen)).toEqual([
      { requestId: request.requestId, decision: "cancel" },
    ]);
    // In this order: if the turn completed while the request was still open,
    // the card would stay on screen for a turn that has ended.
    const closing = listEventTags(run.seen).filter(
      (tag) => tag === "request.resolved" || tag === "turn.completed",
    );
    expect(closing).toEqual(["request.resolved", "turn.completed"]);
    const completed = run.seen.find((event) => event._tag === "turn.completed");
    expect(completed?._tag === "turn.completed" ? completed.state : undefined).toBe("interrupted");
  });

  it("withdraws every open park on an interrupt, the subagents' too", async () => {
    const run = await startApprovalSession();
    await openSubagentTurn(run, "agent-b");
    const { park: own, request: ownRequest } = await parkAndAwaitRequest(run, "Bash", {
      command: "ls -la",
    });
    const { park: subagent, request: subagentRequest } = await parkAndAwaitRequest(
      run,
      "Bash",
      { command: "ls -la" },
      { toolUseID: "toolu_two", agentID: "agent-b" },
    );

    await Effect.runPromise(run.adapter.interrupt(SESSION));

    await waitUntil(
      "resolved both parks",
      () => own.settled() !== undefined && subagent.settled() !== undefined,
    );
    expect(own.settled()).toMatchObject({ behavior: "deny" });
    expect(subagent.settled()).toMatchObject({ behavior: "deny" });
    expect(listResolutions(run.seen)).toEqual([
      { requestId: ownRequest.requestId, decision: "cancel" },
      { requestId: subagentRequest.requestId, decision: "cancel" },
    ]);
    expect(run.interrupted()).toBe(1);
  });

  it("emits no request events on an interrupt when there is no park", async () => {
    const run = await startApprovalSession();

    await Effect.runPromise(run.adapter.interrupt(SESSION));

    expect(run.interrupted()).toBe(1);
    expect(listResolutions(run.seen)).toEqual([]);
    expect(listOpenedRequests(run.seen)).toEqual([]);
  });

  it("is withdrawn when the session is stopped, and the exit still reports the stop reason", async () => {
    const run = await startApprovalSession();
    const { park, request } = await parkAndAwaitRequest(run, "Bash", { command: "ls -la" });

    await Effect.runPromise(run.adapter.stopSession(SESSION, "inactivity_timeout"));
    await awaitSessionEnd(run.seen);

    // A park left open is a promise the harness would wait on for ever.
    await waitUntil("resolved the park", () => park.settled() !== undefined);
    expect(park.settled()).toMatchObject({ behavior: "deny" });
    // A stop ends the turn, so the events are the same as for an interrupt.
    expect(listResolutions(run.seen)).toEqual([
      { requestId: request.requestId, decision: "cancel" },
    ]);
    const exited = run.seen.at(-1);
    expect(exited?._tag === "session.exited" ? exited.reason : undefined).toBe(
      "inactivity_timeout",
    );
  });

  it("is withdrawn once, before the exit, when the harness's stream ends on its own", async () => {
    const run = await startApprovalSession();
    const { park, request } = await parkAndAwaitRequest(run, "Bash", { command: "ls -la" });

    // Nobody stopped the session: the harness's stream simply ended while the
    // request was still open.
    run.end();
    await awaitSessionEnd(run.seen);

    await waitUntil("resolved the park", () => park.settled() !== undefined);
    // The harness gets a plain deny, because there is no turn left to
    // interrupt, and the request is reported as cancelled, not denied.
    expect(park.settled()).toMatchObject({ behavior: "deny" });
    expect(readDenial(park.settled()).interrupt).toBe(false);
    expect(listResolutions(run.seen)).toEqual([
      { requestId: request.requestId, decision: "cancel" },
    ]);
    // Every exit passes through one place, so the park is ended once, before
    // the exit. A request still open on a session that is gone would leave a
    // card nobody can answer.
    const closing = listEventTags(run.seen).filter(
      (tag) => tag === "request.resolved" || tag === "session.exited",
    );
    expect(closing).toEqual(["request.resolved", "session.exited"]);
  });
});

/**
 * The fields an Agent adds to a session spec: its own instructions, disallowed
 * tool families, and a schema every turn's output must match.
 */
const OUTPUT_SCHEMA: OutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "confidence"],
  properties: {
    verdict: { type: "string", enum: ["accept", "dismiss"] },
    confidence: { type: "number" },
  },
};

const SYSTEM_PROMPT = "You assess tasks and answer with a verdict.";

const STRUCTURED: SessionSpec = {
  ...SPEC,
  systemPrompt: SYSTEM_PROMPT,
  disallowedTools: ["edit", "shell", "web-fetch"],
  outputSchema: OUTPUT_SCHEMA,
};

const ANSWER = { verdict: "accept", confidence: 0.9 };

/** Runs one turn that `result` closes, and returns its `turn.completed` event. */
const runTurnToCompletion = async (
  spec: SessionSpec,
  result: unknown,
): Promise<Extract<HarnessEvent, { _tag: "turn.completed" }>> => {
  const run = createDriving();
  await Effect.runPromise(run.adapter.startSession(SESSION, spec, WORKING));
  await Effect.runPromise(run.adapter.sendInput(SESSION, { text: "Assess this task." }));
  run.say(result);
  await waitUntil("closed the turn", () =>
    run.seen.some((event) => event._tag === "turn.completed"),
  );
  const completed = run.seen.find(
    (event): event is Extract<HarnessEvent, { _tag: "turn.completed" }> =>
      event._tag === "turn.completed",
  );
  expect(completed, "no turn was completed").toBeDefined();
  return completed!;
};

describe("a subagent's requests", () => {
  it("reports a request a subagent asks before its turn opens only once the turn has opened", async () => {
    const run = await startApprovalSession();
    const park = parkToolCall(run, "Bash", { command: "ls" }, { agentID: "agent-b" });

    await openSubagentTurn(run, "agent-b");
    await waitUntil("opened the request", () => listOpenedRequests(run.seen).length === 1);

    // A request belongs to an open turn, so it never comes before the turn.
    expect(findSubagentEvent(run.seen, "turn.started", "agent-b")).toBeLessThan(
      findSubagentEvent(run.seen, "request.opened", "agent-b"),
    );
    expect(park.settled()).toBeUndefined();
  });

  it("denies a request withdrawn before its turn opened, and never reports it", async () => {
    const run = await startApprovalSession();
    const park = parkToolCall(run, "Bash", { command: "ls" }, { agentID: "agent-b" });

    park.abort();
    await waitUntil("answered the harness", () => park.settled() !== undefined);
    await openSubagentTurn(run, "agent-b");
    // The text item comes after the deferred events would have been released.
    await waitUntil("reported the subagent's text", () =>
      run.seen.some(
        (event) =>
          event._tag === "item.completed" &&
          event.kind === "assistant_message" &&
          event.subagentId === "agent-b",
      ),
    );

    expect(park.settled()).toMatchObject({ behavior: "deny" });
    // The user never saw it open, so it is not reported closed either.
    expect(listOpenedRequests(run.seen)).toEqual([]);
    expect(listResolutions(run.seen)).toEqual([]);
  });

  it("cancels a subagent's requests before reporting its turn completed, and keeps the others", async () => {
    const run = await startApprovalSession();
    await openSubagentTurn(run, "agent-b");
    const { park: own } = await parkAndAwaitRequest(run, "Bash", { command: "ls" });
    const { park, request } = await parkAndAwaitRequest(
      run,
      "Bash",
      { command: "ls" },
      { toolUseID: "toolu_two", agentID: "agent-b" },
    );

    run.say(buildSubagentFinished("agent-b"));
    await waitUntil(
      "completed the subagent's turn",
      () => findSubagentEvent(run.seen, "turn.completed", "agent-b") !== -1,
    );

    expect(park.settled()).toMatchObject({ behavior: "deny" });
    expect(listResolutions(run.seen)).toEqual([
      { requestId: request.requestId, decision: "cancel" },
    ]);
    // In this order, or a card would stay on screen for a turn that is over.
    expect(findSubagentEvent(run.seen, "request.resolved", "agent-b")).toBeLessThan(
      findSubagentEvent(run.seen, "turn.completed", "agent-b"),
    );
    expect(own.settled()).toBeUndefined();
  });

  // The harness can send a subagent's frames before the task_started that
  // links them. Another subagent's task_started in between must not drop
  // them, or the subagent's turn never opens and its request waits for ever.
  it("reports a request of a subagent whose frames waited past another subagent's task_started", async () => {
    const run = await startApprovalSession();
    run.say(buildSubagentWords("agent-b"));
    await openSubagentTurn(run, "agent-a");
    const park = parkToolCall(run, "Bash", { command: "ls" }, { agentID: "agent-b" });

    run.say(buildSubagentStarted("agent-b"));

    await waitUntil("opened the request", () => listOpenedRequests(run.seen).length === 1);
    expect(listRequestAskers(run.seen, "request.opened")).toEqual([
      { requestId: listOpenedRequests(run.seen)[0]!.requestId, subagentId: "agent-b" },
    ]);
    expect(findSubagentEvent(run.seen, "turn.started", "agent-b")).toBeLessThan(
      findSubagentEvent(run.seen, "request.opened", "agent-b"),
    );
    expect(run.seen.some((event) => event._tag === "runtime.warning")).toBe(false);
    expect(park.settled()).toBeUndefined();
  });

  it("denies a request whose subagent was still unknown when the held frames were dropped, and never reports it", async () => {
    const run = await startApprovalSession();
    const park = parkToolCall(run, "Bash", { command: "ls" }, { agentID: "agent-z" });

    await dropHeldFrames(run, "agent-z");

    await waitUntil("answered the harness", () => park.settled() !== undefined);
    expect(park.settled()).toMatchObject({ behavior: "deny" });
    expect(listOpenedRequests(run.seen)).toEqual([]);
    expect(listResolutions(run.seen)).toEqual([]);
  });

  // The frames that would have opened the subagent's turn were dropped, so
  // its request would wait for ever for a turn to be shown in. Denied, the
  // subagent goes on, and its next frame opens its turn.
  it("denies at once a request from a subagent whose frames were dropped, with no Request", async () => {
    const run = await startApprovalSession();
    await dropHeldFrames(run, "agent-b");
    run.say(buildSubagentStarted("agent-b"));
    await waitUntil(
      "introduced agent-b",
      () => findSubagentEvent(run.seen, "subagent.started", "agent-b") !== -1,
    );

    const park = parkToolCall(run, "Bash", { command: "ls" }, { agentID: "agent-b" });

    await waitUntil("answered the harness", () => park.settled() !== undefined);
    expect(park.settled()).toMatchObject({ behavior: "deny" });
    expect(listOpenedRequests(run.seen)).toEqual([]);
    expect(listResolutions(run.seen)).toEqual([]);
  });

  it("withdraws a waiting request once a task_started links its subagent to dropped frames", async () => {
    const run = await startApprovalSession();
    await dropHeldFrames(run, "agent-b");
    const park = parkToolCall(run, "Bash", { command: "ls" }, { agentID: "agent-b" });

    run.say(buildSubagentStarted("agent-b"));

    await waitUntil("answered the harness", () => park.settled() !== undefined);
    expect(park.settled()).toMatchObject({ behavior: "deny" });
    expect(listOpenedRequests(run.seen)).toEqual([]);
    expect(listResolutions(run.seen)).toEqual([]);
  });

  it("reports a subagent's requests again once its turn opens after its frames were dropped", async () => {
    const run = await startApprovalSession();
    await dropHeldFrames(run, "agent-b");
    run.say(buildSubagentStarted("agent-b"));
    run.say(buildSubagentWords("agent-b"));
    await waitUntil(
      "opened agent-b's turn",
      () => findSubagentEvent(run.seen, "turn.started", "agent-b") !== -1,
    );

    const { park, request } = await parkAndAwaitRequest(
      run,
      "Bash",
      { command: "ls" },
      { agentID: "agent-b" },
    );

    expect(listRequestAskers(run.seen, "request.opened")).toEqual([
      { requestId: request.requestId, subagentId: "agent-b" },
    ]);
    expect(park.settled()).toBeUndefined();
  });
});

describe("stopping a subagent", () => {
  it("stops it and every working subagent below it, and leaves the rest running", async () => {
    const run = await startApprovalSession();
    await openSubagentTurn(run, "agent-a");
    await openSubagentTurn(run, "agent-b", "agent-a");
    await openSubagentTurn(run, "agent-c", "agent-b");
    await openSubagentTurn(run, "agent-x");
    // A child whose turn is about to open, from a task_started alone.
    run.say(buildChildAgentCall("agent-a", "agent-d"));
    run.say(buildSubagentStarted("agent-d"));
    await waitUntil(
      "introduced agent-d",
      () => findSubagentEvent(run.seen, "subagent.started", "agent-d") !== -1,
    );
    const { park: below, request } = await parkAndAwaitRequest(
      run,
      "Bash",
      { command: "ls" },
      { toolUseID: "toolu_c", agentID: "agent-c" },
    );
    const { park: beside } = await parkAndAwaitRequest(
      run,
      "Bash",
      { command: "ls" },
      { toolUseID: "toolu_x", agentID: "agent-x" },
    );

    await Effect.runPromise(run.adapter.interrupt(SESSION, "agent-a"));

    expect([...run.stoppedTasks].sort()).toEqual(["agent-a", "agent-b", "agent-c", "agent-d"]);
    expect(run.interrupted()).toBe(0);
    await waitUntil("withdrew the park below", () => below.settled() !== undefined);
    expect(listResolutions(run.seen)).toEqual([
      { requestId: request.requestId, decision: "cancel" },
    ]);
    expect(beside.settled()).toBeUndefined();
  });

  it("stops an idle subagent below once it works again, and a subagent it starts later", async () => {
    const run = createDriving();
    await Effect.runPromise(run.adapter.startSession(SESSION, SPEC, WORKING));
    await openSubagentTurn(run, "agent-a");
    await openSubagentTurn(run, "agent-b", "agent-a");
    run.say(buildSubagentFinished("agent-b"));
    await waitUntil(
      "completed agent-b's turn",
      () => findSubagentEvent(run.seen, "turn.completed", "agent-b") !== -1,
    );

    await Effect.runPromise(run.adapter.interrupt(SESSION, "agent-a"));
    expect(run.stoppedTasks).toEqual(["agent-a"]);

    // agent-b wakes by itself and starts a child after the stop.
    run.say(buildChildAgentCall("agent-b", "agent-e"));
    run.say(buildSubagentStarted("agent-e"));
    await waitUntil("stopped the late child", () => run.stoppedTasks.includes("agent-e"));
    expect(run.stoppedTasks).toEqual(["agent-a", "agent-b", "agent-e"]);
  });

  it("stops a late child of a subagent the stop reached while it worked", async () => {
    const run = createDriving();
    await Effect.runPromise(run.adapter.startSession(SESSION, SPEC, WORKING));
    await openSubagentTurn(run, "agent-a");

    await Effect.runPromise(run.adapter.interrupt(SESSION, "agent-a"));
    // The harness had already sent the call before it read the stop.
    run.say(buildChildAgentCall("agent-a", "agent-b"));
    run.say(buildSubagentStarted("agent-b"));

    await waitUntil("stopped the late child", () => run.stoppedTasks.includes("agent-b"));
    expect(run.stoppedTasks).toEqual(["agent-a", "agent-b"]);
  });

  it("withdraws a late child's request that waits for its turn, and never reports it", async () => {
    const run = await startApprovalSession();
    await openSubagentTurn(run, "agent-a");
    await Effect.runPromise(run.adapter.interrupt(SESSION, "agent-a"));
    // The child asks before the pump has read the frames that start it.
    const park = parkToolCall(run, "Bash", { command: "ls" }, { agentID: "agent-b" });
    run.say(buildChildAgentCall("agent-a", "agent-b"));
    run.say(buildSubagentStarted("agent-b"));
    run.say(buildSubagentWords("agent-b"));

    await waitUntil("stopped the late child", () => run.stoppedTasks.includes("agent-b"));
    await waitUntil("answered the harness", () => park.settled() !== undefined);
    expect(park.settled()).toMatchObject({ behavior: "deny" });
    await waitUntil(
      "opened agent-b's turn",
      () => findSubagentEvent(run.seen, "turn.started", "agent-b") !== -1,
    );
    expect(listOpenedRequests(run.seen)).toEqual([]);
    expect(listResolutions(run.seen)).toEqual([]);
  });

  it("stops a subagent again when it finished before its stop landed and then works again", async () => {
    const run = createDriving();
    await Effect.runPromise(run.adapter.startSession(SESSION, SPEC, WORKING));
    await openSubagentTurn(run, "agent-a");

    await Effect.runPromise(run.adapter.interrupt(SESSION, "agent-a"));
    // The harness reports the task completed, not stopped: it finished on its
    // own before stopTask reached it, so stopTask stopped nothing.
    run.say(buildSubagentFinished("agent-a"));
    run.say(buildSubagentWords("agent-a"));

    await waitUntil("stopped agent-a again", () => run.stoppedTasks.length === 2);
    expect(run.stoppedTasks).toEqual(["agent-a", "agent-a"]);
  });

  it("denies at once a request from a subagent the harness reported stopped", async () => {
    const run = await startApprovalSession();
    await openSubagentTurn(run, "agent-b");
    run.say(buildTaskNotification("agent-b", buildAgentCallId("agent-b"), "stopped"));
    await waitUntil(
      "completed agent-b's turn",
      () => findSubagentEvent(run.seen, "turn.completed", "agent-b") !== -1,
    );

    const park = parkToolCall(run, "Bash", { command: "ls" }, { agentID: "agent-b" });

    await waitUntil("answered the harness", () => park.settled() !== undefined);
    expect(park.settled()).toMatchObject({ behavior: "deny" });
    expect(listOpenedRequests(run.seen)).toEqual([]);
    expect(listResolutions(run.seen)).toEqual([]);
  });

  it("does nothing more for a stop the harness refuses after the session stopped", async () => {
    const run = createDriving();
    await Effect.runPromise(run.adapter.startSession(SESSION, SPEC, WORKING));
    await openSubagentTurn(run, "agent-a");
    run.refusesStopTask = true;

    const stopping = Effect.runPromise(run.adapter.interrupt(SESSION, "agent-a"));
    await Effect.runPromise(run.adapter.stopSession(SESSION, "stopped"));
    await stopping;

    expect(run.stoppedTasks).toEqual(["agent-a"]);
    expect(run.seen.some((event) => event._tag === "runtime.warning")).toBe(false);
  });

  it("reports a stop the harness refused as a warning on the subagent, and still succeeds", async () => {
    const run = createDriving();
    await Effect.runPromise(run.adapter.startSession(SESSION, SPEC, WORKING));
    await openSubagentTurn(run, "agent-a");
    run.refusesStopTask = true;

    await Effect.runPromise(run.adapter.interrupt(SESSION, "agent-a"));

    await waitUntil(
      "warned about the stop",
      () => findSubagentEvent(run.seen, "runtime.warning", "agent-a") !== -1,
    );
    const warning = run.seen[findSubagentEvent(run.seen, "runtime.warning", "agent-a")];
    expect(warning?._tag === "runtime.warning" ? warning.message : "").toContain("no task agent-a");
  });

  it("sends stopTask again on a second interrupt after the harness refused the first", async () => {
    const run = createDriving();
    await Effect.runPromise(run.adapter.startSession(SESSION, SPEC, WORKING));
    await openSubagentTurn(run, "agent-a");
    run.refusesStopTask = true;
    await Effect.runPromise(run.adapter.interrupt(SESSION, "agent-a"));
    run.refusesStopTask = false;

    await Effect.runPromise(run.adapter.interrupt(SESSION, "agent-a"));

    expect(run.stoppedTasks).toEqual(["agent-a", "agent-a"]);
  });

  // Only the user's own Stop sends a refused stop again. Resending it at each
  // message would ask the harness, and fail, for as long as the subagent runs.
  it("does not send again a stop the harness refused when the subagent woke", async () => {
    const run = createDriving();
    await Effect.runPromise(run.adapter.startSession(SESSION, SPEC, WORKING));
    await openSubagentTurn(run, "agent-a");
    await openSubagentTurn(run, "agent-b", "agent-a");
    run.say(buildSubagentFinished("agent-b"));
    await waitUntil(
      "completed agent-b's turn",
      () => findSubagentEvent(run.seen, "turn.completed", "agent-b") !== -1,
    );
    await Effect.runPromise(run.adapter.interrupt(SESSION, "agent-a"));
    run.refusesStopTask = true;

    run.say(buildSubagentWords("agent-b"));
    await waitUntil(
      "warned about agent-b's stop",
      () => findSubagentEvent(run.seen, "runtime.warning", "agent-b") !== -1,
    );
    run.say(buildSubagentText(buildAgentCallId("agent-b"), "msg-more-agent-b", "still here"));
    await waitUntil("reported agent-b's next words", () =>
      run.seen.some((event) => event._tag === "content.delta" && event.delta === "still here"),
    );

    expect(run.stoppedTasks).toEqual(["agent-a", "agent-b"]);
  });

  it("stops a resumed subagent's resumed children, from the tree the controller sent", async () => {
    const run = createDriving();
    const carried = {
      nativeSessionId: "0199e0e7-0000-7000-8000-0000000000ab",
      mode: "resume",
      subagents: [
        { subagentId: "agent-a", itemId: buildAgentCallId("agent-a") },
        {
          subagentId: "agent-b",
          itemId: buildAgentCallId("agent-b"),
          parentSubagentId: "agent-a",
        },
      ],
    } as const;
    await Effect.runPromise(
      run.adapter.startSession(SESSION, { ...SPEC, continue: carried }, WORKING),
    );
    // Only the child works in this process. Its frames carry its agent call,
    // which the seeded tree links to it, so no task_started is needed.
    run.say(buildSubagentWords("agent-b"));
    await waitUntil(
      "opened agent-b's turn",
      () => findSubagentEvent(run.seen, "turn.started", "agent-b") !== -1,
    );

    await Effect.runPromise(run.adapter.interrupt(SESSION, "agent-a"));

    expect(run.stoppedTasks).toEqual(["agent-b"]);
  });
});

describe("a session the controller started for an Agent", () => {
  it("composes systemPrompt preset append order, disallowedTools, and outputFormat for Agent vs Thread sessions", async () => {
    // Agent instructions appended to preset, disallowed tools expanded, outputFormat set, compaction default untouched.
    const basic = createDriving();
    await Effect.runPromise(basic.adapter.startSession(SESSION, STRUCTURED, WORKING));
    expect(basic.options[0]?.systemPrompt).toEqual({
      type: "preset",
      preset: "claude_code",
      append: SYSTEM_PROMPT,
    });
    expect(basic.options[0]?.disallowedTools).toEqual([
      "Edit",
      "NotebookEdit",
      "Bash",
      "WebFetch",
      "SendFile",
    ]);
    expect(basic.options[0]?.outputFormat).toEqual({
      type: "json_schema",
      schema: OUTPUT_SCHEMA,
    });
    const defaultEnvKeys = Object.keys(basic.options[0]?.env ?? {});
    expect(defaultEnvKeys).not.toContain("DISABLE_AUTO_COMPACT");
    expect(defaultEnvKeys).not.toContain("DISABLE_COMPACT");
    expect(defaultEnvKeys).not.toContain("CLAUDE_CODE_AUTO_COMPACT_WINDOW");

    // Coordination and memory appended after instructions.
    const withCoord = createDriving();
    const coordination = "Other agent sessions may work on the same repositories as you.";
    const memory = "## Memory (core)\nThe user is Rogier.\n\n## Memory topics\n- projects";
    await Effect.runPromise(
      withCoord.adapter.startSession(SESSION, { ...STRUCTURED, coordination, memory }, WORKING),
    );
    expect(withCoord.options[0]?.systemPrompt).toEqual({
      type: "preset",
      preset: "claude_code",
      append: `${SYSTEM_PROMPT}\n\n${coordination}\n\n${memory}`,
    });

    // Orientation prepended before instructions and memory.
    const withOrient = createDriving();
    const orientation = "This session runs inside Hercule.";
    const shortMemory = "## Memory (core)\nThe user is Rogier.";
    const oriented = { ...WORKING, herculeTool: { ...HERCULE_TOOL, orientation } };
    await Effect.runPromise(
      withOrient.adapter.startSession(SESSION, { ...STRUCTURED, memory: shortMemory }, oriented),
    );
    expect(withOrient.options[0]?.systemPrompt).toEqual({
      type: "preset",
      preset: "claude_code",
      append: `${orientation}\n\n${SYSTEM_PROMPT}\n\n${shortMemory}`,
    });

    // Thread sets neither systemPrompt nor outputFormat, and only disallows SendFile.
    const thread = createDriving();
    await Effect.runPromise(thread.adapter.startSession(SESSION, SPEC, WORKING));
    expect(thread.options[0], "the session was never started").toBeDefined();
    const threadKeys = Object.keys(thread.options[0]!);
    expect(threadKeys).not.toContain("systemPrompt");
    expect(threadKeys).not.toContain("outputFormat");
    expect(thread.options[0]?.disallowedTools).toEqual(["SendFile"]);
  });

  it("configures automatic compaction env vars when disabled or given a token limit", async () => {
    const disabled = createDriving();
    await Effect.runPromise(
      disabled.adapter.startSession(SESSION, { ...STRUCTURED, autoCompaction: false }, WORKING),
    );
    const disabledEnv = disabled.options[0]?.env ?? {};
    expect(disabledEnv["DISABLE_AUTO_COMPACT"]).toBe("1");
    expect(Object.keys(disabledEnv)).not.toContain("DISABLE_COMPACT");
    expect(Object.keys(disabledEnv)).not.toContain("CLAUDE_CODE_AUTO_COMPACT_WINDOW");

    const limited = createDriving();
    await Effect.runPromise(
      limited.adapter.startSession(
        SESSION,
        { ...STRUCTURED, autoCompaction: { tokenLimit: 250_000 } },
        WORKING,
      ),
    );
    const limitedEnv = limited.options[0]?.env ?? {};
    expect(limitedEnv["CLAUDE_CODE_AUTO_COMPACT_WINDOW"]).toBe("250000");
    expect(Object.keys(limitedEnv)).not.toContain("DISABLE_AUTO_COMPACT");
  });
});

describe("the structured result of a turn with an output schema", () => {
  it("reports ok when output matches schema and schema-failure when invalid, missing, or out of retries", async () => {
    const ok = await runTurnToCompletion(STRUCTURED, { ...RESULT, structured_output: ANSWER });
    expect(ok.state, "valid output").toBe("completed");
    expect(ok.structuredResult, "valid output").toEqual({ outcome: "ok", value: ANSWER });

    const mismatch = await runTurnToCompletion(STRUCTURED, {
      ...RESULT,
      structured_output: { verdict: "maybe", confidence: 0.9 },
    });
    expect(mismatch.structuredResult, "schema mismatch").toEqual({
      outcome: "schema-failure",
      reason: expect.stringContaining("verdict") as string,
    });

    const retries = await runTurnToCompletion(STRUCTURED, {
      ...RESULT,
      subtype: "error_max_structured_output_retries",
      is_error: true,
      errors: [],
    });
    expect(retries.state, "max retries").toBe("failed");
    expect(retries.structuredResult, "max retries").toEqual({
      outcome: "schema-failure",
      reason: expect.stringContaining("error_max_structured_output_retries") as string,
    });

    const missing = await runTurnToCompletion(STRUCTURED, RESULT);
    expect(missing.state, "missing structured_output").toBe("completed");
    expect(missing.structuredResult, "missing structured_output").toEqual({
      outcome: "schema-failure",
      reason: expect.stringMatching(/\S/) as string,
    });
  });

  it("omits structuredResult on non-schema failures, interrupted turns, and sessions without a schema", async () => {
    const apiFailed = await runTurnToCompletion(STRUCTURED, {
      ...RESULT,
      is_error: true,
      errors: ["the API refused the request"],
    });
    expect(apiFailed.state, "API failure").toBe("failed");
    expect("structuredResult" in apiFailed, "API failure").toBe(false);

    const interrupted = await runTurnToCompletion(STRUCTURED, {
      ...RESULT,
      terminal_reason: "aborted_tools",
    });
    expect(interrupted.state, "interrupted").toBe("interrupted");
    expect("structuredResult" in interrupted, "interrupted").toBe(false);

    const interruptedRetries = await runTurnToCompletion(STRUCTURED, {
      ...RESULT,
      subtype: "error_max_structured_output_retries",
      is_error: true,
      errors: [],
      terminal_reason: "aborted_tools",
    });
    expect(interruptedRetries.state, "interrupted after retries").toBe("interrupted");
    expect("structuredResult" in interruptedRetries, "interrupted after retries").toBe(false);

    const noSchema = await runTurnToCompletion(SPEC, { ...RESULT, structured_output: ANSWER });
    expect("structuredResult" in noSchema, "no schema").toBe(false);
  });
});

/**
 * Messages of a real foreground shell command the user stopped halfway, in the
 * order the CLI sent them. Captured from a live CLI (2.1.283) through
 * `query().interrupt()`, with ids shortened. The CLI announces the command as a
 * task, then after the interrupt reports the task as stopped, rejects the tool
 * call, and ends the turn with `aborted_tools`.
 */
const STOPPED_COMMAND = "toolu_018PeXXcwHTRzcjmrhPb1L3s";
const STOPPED_TURN: ReadonlyArray<unknown> = [
  {
    type: "assistant",
    message: {
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: STOPPED_COMMAND,
          name: "Bash",
          input: {
            command: "for i in $(seq 1 30); do echo $i; sleep 1; done",
            description: "Count from 1 to 30, one per second",
          },
        },
      ],
    },
    parent_tool_use_id: null,
    session_id: SESSION,
  },
  {
    type: "system",
    subtype: "task_started",
    task_id: "b0hua8a7p",
    tool_use_id: STOPPED_COMMAND,
    description: "Count from 1 to 30, one per second",
    is_backgrounded: false,
    task_type: "local_bash",
    uuid: "0199e0e7-0000-7000-8000-000000000101",
    session_id: SESSION,
  },
  {
    type: "system",
    subtype: "task_notification",
    task_id: "b0hua8a7p",
    tool_use_id: STOPPED_COMMAND,
    status: "stopped",
    output_file: "",
    summary: "Count from 1 to 30, one per second",
    uuid: "0199e0e7-0000-7000-8000-000000000102",
    session_id: SESSION,
  },
  {
    type: "user",
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: STOPPED_COMMAND,
          is_error: true,
          content:
            "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.",
        },
      ],
    },
    parent_tool_use_id: null,
    session_id: SESSION,
  },
  {
    type: "user",
    message: {
      role: "user",
      content: [{ type: "text", text: "[Request interrupted by user for tool use]" }],
    },
    parent_tool_use_id: null,
    session_id: SESSION,
  },
  {
    ...RESULT,
    subtype: "error_during_execution",
    is_error: true,
    stop_reason: "tool_use",
    errors: ["[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use"],
    terminal_reason: "aborted_tools",
  },
];

/**
 * Messages of a real background shell command that finished after the turn
 * that started it had ended, captured from the same live CLI. The CLI reports
 * the task's end, then the model answers it in a turn of its own.
 */
const FINISHED_TASK: ReadonlyArray<unknown> = [
  {
    type: "system",
    subtype: "background_tasks_changed",
    uuid: "0199e0e7-0000-7000-8000-000000000201",
    session_id: SESSION,
  },
  {
    type: "system",
    subtype: "task_updated",
    task_id: "bf2g0pk9r",
    patch: { status: "completed", end_time: 1790000000000 },
    uuid: "0199e0e7-0000-7000-8000-000000000202",
    session_id: SESSION,
  },
  {
    type: "system",
    subtype: "task_notification",
    task_id: "bf2g0pk9r",
    status: "completed",
    output_file: "/tmp/claude/tasks/bf2g0pk9r.output",
    summary: 'Background command "Count 1 to 20 with one-second pauses" completed (exit code 0)',
    uuid: "0199e0e7-0000-7000-8000-000000000203",
    session_id: SESSION,
  },
];

const FOLLOW_UP = "The background count has finished.";

const FINISHED_TASK_ANSWER: ReadonlyArray<unknown> = [
  {
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text: FOLLOW_UP }] },
    parent_tool_use_id: null,
    session_id: SESSION,
  },
  RESULT,
];

describe("a turn the user interrupts", () => {
  it("ends as interrupted, with the stopped command failed and no item for the task messages", async () => {
    const run = createDriving();
    await Effect.runPromise(run.adapter.startSession(SESSION, SPEC, WORKING));
    await Effect.runPromise(run.adapter.sendInput(SESSION, { text: "count to 30" }));
    await Effect.runPromise(run.adapter.interrupt(SESSION));
    for (const message of STOPPED_TURN) run.say(message);
    await waitUntil("closed the turn", () =>
      run.seen.some((event) => event._tag === "turn.completed"),
    );

    const completed = run.seen.find((event) => event._tag === "turn.completed");
    expect(completed).toMatchObject({ state: "interrupted" });
    expect(
      filterItems(run.seen, "command_execution").map((event) =>
        event._tag === "item.completed" ? event.status : "started",
      ),
    ).toEqual(["started", "failed"]);
    expect(filterItems(run.seen, "unknown")).toEqual([]);
    expect(listOpenedTurns(run.seen)).toHaveLength(1);
  });
});

describe("a session's background work", () => {
  /** The CLI's whole set of background tasks after a change, which replaces the set before it. */
  const buildBackgroundTasks = (tasks: ReadonlyArray<unknown>) => ({
    type: "system",
    subtype: "background_tasks_changed",
    tasks,
    uuid: crypto.randomUUID(),
    session_id: SESSION,
  });

  it("is reported while the CLI lists a background task, and reported ended, with when, once the list is empty", async () => {
    const run = createDriving();
    const readWork = () => Effect.runSync(run.adapter.backgroundWork!(SESSION));
    await Effect.runPromise(run.adapter.startSession(SESSION, SPEC, WORKING));
    await Effect.runPromise(run.adapter.sendInput(SESSION, { text: "start the dev server" }));
    expect(readWork()).toEqual({ running: false, endedAt: undefined });

    run.say(
      buildBackgroundTasks([{ task_id: "b1", task_type: "local_bash", description: "pnpm dev" }]),
    );
    run.say(RESULT);
    await waitUntil("closed the turn", () =>
      run.seen.some((event) => event._tag === "turn.completed"),
    );
    expect(readWork()).toEqual({ running: true, endedAt: undefined });

    const before = Date.now();
    run.say(buildBackgroundTasks([]));
    await waitUntil("read the empty list", () => !readWork().running);
    const { endedAt } = readWork();
    expect(endedAt).toBeGreaterThanOrEqual(before);
    expect(endedAt).toBeLessThanOrEqual(Date.now());
  });
});

describe("a background task that finishes between turns", () => {
  it("opens no turn for the task messages, and the model's answer is one turn with its text", async () => {
    const run = createDriving();
    await Effect.runPromise(run.adapter.startSession(SESSION, SPEC, WORKING));
    await Effect.runPromise(run.adapter.sendInput(SESSION, { text: "count in the background" }));
    run.say(RESULT);
    await waitUntil("closed the first turn", () =>
      run.seen.some((event) => event._tag === "turn.completed"),
    );

    for (const message of FINISHED_TASK) run.say(message);
    for (const message of FINISHED_TASK_ANSWER) run.say(message);
    await waitUntil(
      "closed the answer's turn",
      () => run.seen.filter((event) => event._tag === "turn.completed").length === 2,
    );

    // Two turns: the user's, and the one the model's answer opened. The task
    // messages in between open none.
    expect(listOpenedTurns(run.seen)).toHaveLength(2);
    expect(filterItems(run.seen, "unknown")).toEqual([]);
    const answerTurn = listOpenedTurns(run.seen)[1];
    const text = run.seen.flatMap((event) =>
      event._tag === "content.delta" && event.turnId === answerTurn ? [event.delta] : [],
    );
    expect(text.join("")).toBe(FOLLOW_UP);
  });
});

describe("an image a tool returns", () => {
  it("reaches the item's content and raw payload as a reference, never as bytes", async () => {
    const run = createDriving();
    const data = testing.PNG_BYTES.toString("base64");
    const uploaded: Array<{ readonly sessionId: string; readonly bytes: Uint8Array }> = [];
    const stored = {
      id: "0199e0e7-0000-7000-8000-0000000000c1",
      mimeType: "image/png",
      sizeBytes: testing.PNG_BYTES.length,
    } as const;
    await Effect.runPromise(
      run.adapter.startSession(SESSION, SPEC, {
        ...WORKING,
        attachmentUploader: {
          upload: (sessionId, bytes) =>
            Effect.sync(() => {
              uploaded.push({ sessionId, bytes });
              return { type: "image", attachment: stored };
            }),
        },
      }),
    );
    run.say({
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "tool_use", id: "toolu_read", name: "Read", input: { file_path: "/tmp/a.png" } },
        ],
      },
      parent_tool_use_id: null,
      session_id: SESSION,
    });
    run.say({
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_read",
            content: [{ type: "image", source: { type: "base64", media_type: "image/png", data } }],
          },
        ],
      },
      tool_use_result: {
        type: "image",
        file: { base64: data, type: "image/png", originalSize: testing.PNG_BYTES.length },
      },
      parent_tool_use_id: null,
      session_id: SESSION,
    });

    await waitUntil("completed the read", () =>
      run.seen.some((event) => event._tag === "item.completed"),
    );
    const completed = run.seen.find((event) => event._tag === "item.completed");
    const reference = { type: "image", attachment: stored };
    expect(completed?.detail).toMatchObject({ content: [reference] });
    expect(completed?.raw?.payload).toMatchObject({
      tool_use_result: { file: { base64: reference } },
    });
    expect(JSON.stringify(completed)).not.toContain(data);
    // The same image in the content and in the structured output is one upload.
    expect(uploaded.map((upload) => ({ ...upload, bytes: Buffer.from(upload.bytes) }))).toEqual([
      { sessionId: SESSION, bytes: testing.PNG_BYTES },
    ]);
  });
});

describe("a text generation", () => {
  const TITLE_SCHEMA: OutputSchema = {
    type: "object",
    additionalProperties: false,
    required: ["title", "needsRefinement"],
    properties: { title: { type: "string" }, needsRefinement: { type: "boolean" } },
  };

  const TITLE = { title: "Fix flaky login test", needsRefinement: false };

  const GENERATION: TextGenerationSpec = {
    model: "haiku",
    instructions: "Write a short title for the user's message.",
    input: "fix the flaky login test",
    outputSchema: TITLE_SCHEMA,
  };

  /** What one fake query did: the options it got, the messages it read, and how often it was closed. */
  interface Query {
    readonly options: Options;
    readonly messages: Array<SDKUserMessage>;
    readonly closes: () => number;
  }

  /**
   * Builds an adapter whose harness answers a text generation with `answer`:
   * the messages it yields, an error it throws instead, or `"hangs"` for a
   * harness that never answers. `closing` is what closing the query returns,
   * for a harness that takes time to shut down.
   */
  const createGenerating = (
    answer: ReadonlyArray<unknown> | Error | "hangs",
    closing?: Promise<void>,
  ): { readonly adapter: HarnessAdapter; readonly queries: Array<Query> } => {
    const queries: Array<Query> = [];
    const seam: ClaudeSeam = {
      query: () => {
        throw new Error("a text generation must not use the probe query");
      },
      stream: ({ options, input }) => {
        let closes = 0;
        const messages: Array<SDKUserMessage> = [];
        queries.push({ options, messages, closes: () => closes });
        return {
          async *[Symbol.asyncIterator]() {
            for await (const message of input) messages.push(message);
            if (answer === "hangs") await new Promise<never>(() => undefined);
            if (answer instanceof Error) throw answer;
            for (const message of answer) yield message as SDKMessage;
          },
          interrupt: () => Promise.resolve(),
          setModel: () => Promise.resolve(),
          stopTask: () => Promise.resolve(),
          close: () => {
            closes += 1;
            return closing;
          },
        };
      },
      run: () => Effect.die("a text generation must not run a process"),
    };
    return { adapter: makeClaudeCodeAdapter(seam), queries };
  };

  const generate = (
    adapter: HarnessAdapter,
    context: SessionStartContext = CONTEXT,
  ): Promise<TextGenerationOutcome> =>
    Effect.runPromise(
      Effect.catch(
        adapter.generateText(testing.buildTextGenerationContext(context), GENERATION),
        (message) => Effect.succeed<TextGenerationOutcome>({ outcome: "failed", message }),
      ),
    );

  it("returns structured output with usage (or null when modelUsage is empty) and ignores messages before result", async () => {
    const { adapter: okAdapter } = createGenerating([{ ...RESULT, structured_output: TITLE }]);
    expect(await generate(okAdapter), "ok with usage").toEqual({
      outcome: "ok",
      value: TITLE,
      usage: {
        inputTokens: 10,
        outputTokens: 3,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0.01,
      },
    });

    const { adapter: noUsage } = createGenerating([
      { ...RESULT, structured_output: TITLE, modelUsage: {} },
    ]);
    expect(await generate(noUsage), "no modelUsage").toMatchObject({ outcome: "ok", usage: null });

    const { adapter: withLeading } = createGenerating([
      { type: "system", subtype: "init" },
      { type: "assistant", message: { role: "assistant", content: [] } },
      { ...RESULT, structured_output: TITLE },
    ]);
    expect(await generate(withLeading), "ignores leading messages").toMatchObject({
      outcome: "ok",
      value: TITLE,
    });
  });

  it("reports invalid-output when schema does not match, structured output is absent, or retries/turns are exhausted", async () => {
    const { adapter: badField } = createGenerating([
      { ...RESULT, structured_output: { title: 7, needsRefinement: false } },
    ]);
    expect(await generate(badField), "field mismatch").toEqual({
      outcome: "invalid-output",
      reason: expect.stringContaining("title") as string,
    });

    const { adapter: missing } = createGenerating([RESULT]);
    expect(await generate(missing), "missing structured_output").toEqual({
      outcome: "invalid-output",
      reason: expect.stringMatching(/\S/) as string,
    });

    for (const subtype of ["error_max_structured_output_retries", "error_max_turns"]) {
      const { adapter } = createGenerating([{ ...RESULT, subtype, is_error: true, errors: [] }]);
      expect(await generate(adapter), subtype).toEqual({
        outcome: "invalid-output",
        reason: expect.stringMatching(/\S/) as string,
      });
    }
  });

  it("fails on error results, aborted turns (without leaking partial text), launch errors, or missing results", async () => {
    const { adapter: errResult } = createGenerating([
      { ...RESULT, is_error: true, result: "Not logged in · Please run /login" },
    ]);
    expect(await generate(errResult), "error result").toEqual({
      outcome: "failed",
      message: "Not logged in · Please run /login",
    });

    const { adapter: aborted } = createGenerating([
      {
        ...RESULT,
        terminal_reason: "aborted_by_user",
        result: "PRIVATE_CUSTOMER_KEY_73dbfa is what I had so far",
      },
    ]);
    const abortedOutcome = await generate(aborted);
    expect(abortedOutcome, "aborted turn").toEqual({
      outcome: "failed",
      message: expect.stringMatching(/\S/) as string,
    });
    expect(JSON.stringify(abortedOutcome)).not.toContain("PRIVATE_CUSTOMER_KEY_73dbfa");

    const { adapter: launchErr } = createGenerating(new Error("spawn claude ENOENT"));
    expect(await generate(launchErr), "launch error").toEqual({
      outcome: "failed",
      message: "spawn claude ENOENT",
    });

    const { adapter: noResult } = createGenerating([{ type: "system", subtype: "init" }]);
    expect(await generate(noResult), "no result").toEqual({
      outcome: "failed",
      message: expect.stringMatching(/\S/) as string,
    });
  });

  it("configures the underlying query options, env, cwd, and input, and closes it on answer, error, slow close, or caller abort", async () => {
    const { adapter, queries } = createGenerating([{ ...RESULT, structured_output: TITLE }]);
    const ctx = testing.buildTextGenerationContext({
      ...CONTEXT,
      env: { PATH: "/usr/bin", ANTHROPIC_API_KEY: "key" },
    });
    await Effect.runPromise(adapter.generateText(ctx, GENERATION));

    const query = queries[0]!;
    expect(query.options.tools).toEqual([]);
    expect(query.options.persistSession).toBe(false);
    expect(query.options.settingSources).toEqual([]);
    expect(query.options.strictMcpConfig).toBe(true);
    expect(query.options.mcpServers).toBeUndefined();
    expect(query.options.plugins).toBeUndefined();
    expect(query.options.extraArgs).toBeUndefined();
    expect(query.options.cwd).toBe(ctx.cwd);
    expect(query.options).toMatchObject({
      pathToClaudeCodeExecutable: "/usr/local/bin/claude",
      outputFormat: { type: "json_schema", schema: TITLE_SCHEMA },
      model: "haiku",
      systemPrompt: GENERATION.instructions,
      thinking: { type: "disabled" },
      effort: "low",
    });
    expect(query.options.env).toMatchObject({
      PATH: "/usr/bin",
      ANTHROPIC_API_KEY: "key",
      CLAUDE_CONFIG_DIR: CONTEXT.home,
    });
    expect(query.messages.map((message) => message.message)).toEqual([
      { role: "user", content: GENERATION.input },
    ]);
    expect(query.closes(), "closed on answer").toBe(1);

    const { adapter: failAdapter, queries: failQueries } = createGenerating(new Error("boom"));
    await generate(failAdapter);
    expect(failQueries[0]!.closes(), "closed on failure").toBe(1);

    // Waits for slow close before returning.
    const closed = Promise.withResolvers<void>();
    const { adapter: slowCloseAdapter, queries: slowQueries } = createGenerating(
      [{ ...RESULT, structured_output: TITLE }],
      closed.promise,
    );
    const slowOutcome = generate(slowCloseAdapter);
    await waitUntil("closed the query", () => slowQueries[0]?.closes() === 1);
    let returned = false;
    void slowOutcome.then(() => {
      returned = true;
    });
    await testing.settle();
    expect(returned, "waits for close").toBe(false);
    closed.resolve();
    expect(await slowOutcome).toMatchObject({ outcome: "ok" });

    // Closes when caller times out / interrupts.
    const { adapter: hangAdapter, queries: hangQueries } = createGenerating("hangs");
    const hangOutcome = await Effect.runPromise(
      hangAdapter
        .generateText(testing.buildTextGenerationContext(CONTEXT), GENERATION)
        .pipe(Effect.timeoutOption("50 millis")),
    );
    expect(Option.isNone(hangOutcome), "timed out").toBe(true);
    expect(hangQueries[0]!.closes(), "closed on abort").toBe(1);
  });
});

/** The skills the tests below reference: two library skills and one repository skill. */
const LOADED_SKILLS: LoadedSkills = new Map([
  ["review", { source: "library", skillName: "review", folder: "/skills/review" }],
  ["implement", { source: "library", skillName: "implement", folder: "/skills/implement" }],
  [
    "webshop:release",
    {
      source: "repository",
      skillName: "release",
      checkoutName: "webshop",
      folder: "/repos/webshop/.claude/skills/release",
    },
  ],
]);

/** Returns an input whose Skill References are resolved against `LOADED_SKILLS`, as the supervisor does. */
function buildSkillInput(text: string): AdapterTurnInput {
  return { text, skillReferences: resolveSkillReferences(text, LOADED_SKILLS) };
}

describe("the text Claude gets for the Skill References of an input", () => {
  const SENDER = "0199e0e7-0000-7000-8000-0000000000e1";
  const HEADER = `[Message from session ${SENDER}, another agent. To reply: hercule session input ${SENDER}]`;

  it("translates skill references into leading text and slash commands across positions, punctuation, whitespace, repo skills, and sender headers", () => {
    const cases: ReadonlyArray<
      readonly [
        label: string,
        input: AdapterTurnInput,
        expected: { leading: string; command: string | undefined },
      ]
    > = [
      [
        "plain prompt with no skills",
        { text: "no $skills here, only $20" },
        { leading: "no $skills here, only $20", command: undefined },
      ],
      [
        "skill at start with args",
        buildSkillInput("$review the diff"),
        { leading: "", command: "/skills:review the diff" },
      ],
      [
        "skill alone without trailing text",
        buildSkillInput("$review"),
        { leading: "", command: "/skills:review" },
      ],
      [
        "skill alone with trailing whitespace",
        buildSkillInput("$review   \n"),
        { leading: "", command: "/skills:review" },
      ],
      [
        "text before skill keeps whole text in leading",
        buildSkillInput("please $review the diff"),
        { leading: "please /skills:review the diff", command: "/skills:review" },
      ],
      [
        "multiple skills replace all in place, last becomes command",
        buildSkillInput("please $review the diff, then $implement"),
        {
          leading: "please /skills:review the diff, then /skills:implement",
          command: "/skills:implement",
        },
      ],
      [
        "skill in middle of list item",
        buildSkillInput(
          "What I want:\n- one subagent to $review a good site\n- a simple CMS\n\nEnd.",
        ),
        {
          leading:
            "What I want:\n- one subagent to /skills:review a good site\n- a simple CMS\n\nEnd.",
          command: "/skills:review",
        },
      ],
      [
        "repository skill at start",
        buildSkillInput("$webshop:release now"),
        { leading: "", command: "/repo-webshop:release now" },
      ],
      [
        "repository skill followed by library skill",
        buildSkillInput("after $webshop:release do $review"),
        { leading: "after /repo-webshop:release do /skills:review", command: "/skills:review" },
      ],
      [
        "repeated same skill",
        buildSkillInput("$review, then $review again"),
        { leading: "/skills:review, then /skills:review again", command: "/skills:review" },
      ],
      [
        "unknown skill token left as typed",
        buildSkillInput("$nothing, then $review"),
        { leading: "$nothing, then /skills:review", command: "/skills:review" },
      ],
      [
        "colon after skill at start",
        buildSkillInput("$review: now"),
        { leading: "", command: "/skills:review : now" },
      ],
      [
        "colon after skill mid-text",
        buildSkillInput("run $review: now"),
        { leading: "run /skills:review: now", command: "/skills:review" },
      ],
      [
        "leading whitespace before skill",
        buildSkillInput("\n $review this"),
        { leading: "", command: "/skills:review this" },
      ],
      [
        "trailing whitespace preserved",
        buildSkillInput("please $review this  \n"),
        { leading: "please /skills:review this  \n", command: "/skills:review" },
      ],
      [
        "sender header with leading text",
        { ...buildSkillInput("please $review it"), senderSessionId: SENDER },
        { leading: `${HEADER}\n\nplease /skills:review it`, command: "/skills:review" },
      ],
      [
        "sender header with command-only text",
        { ...buildSkillInput("$review it"), senderSessionId: SENDER },
        { leading: HEADER, command: "/skills:review it" },
      ],
    ];

    for (const [label, input, expected] of cases) {
      expect(buildClaudePromptParts(input), label).toEqual(expected);
    }
  });
});
