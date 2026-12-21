/**
 * The fake pi that every adapter test in this folder uses. Its child process
 * responds to one line at a time, records the arguments, the environment and
 * every command written to it, and lets a test push events of its own. No
 * vendor code runs. The frames it responds with follow the shapes pi 0.85.1
 * declares - `dist/modes/rpc/rpc-types.d.ts` for the commands and responses,
 * and the bundled `models.json` for the GLM models - and are not invented
 * here.
 *
 * It lives in its own file because the probe tests and the adapter tests use
 * the same fake child. Helpers that are not specific to pi - scratch homes, a
 * line stream a test can push to, waiting on an adapter - are in `../testing`.
 *
 * It fakes `PiSeam`: a `spawn` for the line-based RPC child and a `run` for a
 * one-shot command. The child supports `write`, `stdout`, `stderr`, `exited`,
 * `kill` and `end`. `end` closes stdin, which tells pi to exit.
 */
import { unrecordedFolders } from "../../recorded-folders.testing";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { Effect, Stream } from "effect";
import type { HarnessCredential, HarnessEvent, SessionSpec } from "@hercule/protocol";
import type { SessionStartContext } from "../index";
import type { Ran } from "../process";
import {
  CWD,
  cleanupHomes as cleanupScratchHomes,
  createLines,
  createScratchHome,
  filterByTag,
  NO_CONTROLLER_UPLOADER,
  waitUntil,
} from "../testing";
import { makePiAdapter, type PiSeam } from "./adapter";

export { CWD, createLines, PRIOR, settle, filterByTag, waitUntil } from "../testing";

/** The private agent folders the fake pi was started in, which no session has removed yet. */
const agentFolders = new Set<string>();

/**
 * Deletes every scratch home the tests created, and the private agent folders
 * of the sessions they left running. Each test file calls it once.
 */
export const cleanupHomes = (): void => {
  cleanupScratchHomes();
  for (const folder of agentFolders) rmSync(folder, { recursive: true, force: true });
  agentFolders.clear();
};

export const createPiHome = (): string => createScratchHome("pi");

/** A placeholder, not a real key: no provider would accept it, on purpose. */
export const TEST_ZAI_KEY = "zai-key-for-a-test-only";

/** The credential of the test account: the variable pi reads its Z.ai key from. */
export const TEST_CREDENTIAL: HarnessCredential = { variable: "ZAI_API_KEY", value: TEST_ZAI_KEY };

/** Builds a pi context for the Z.ai test account. `credential` is null for an account with no key. */
export const buildContext = (
  home: string,
  cwd: string | null = null,
  credential: HarnessCredential | null = TEST_CREDENTIAL,
): SessionStartContext => ({
  cwd,
  attachmentsDir: null,
  mcpServers: [],
  editMarks: null,
  attachmentUploader: NO_CONTROLLER_UPLOADER,
  home,
  binary: "/usr/local/bin/pi",
  env: { PATH: "/usr/local/bin:/usr/bin", HERCULE_RUNNER: "runner-1" },
  modelArgument: "zai/{model}",
  credentialVariables: ["ZAI_API_KEY"],
  ...(credential === null ? {} : { credential }),
  herculeTool: { orientation: "", skill: "", claudePluginDir: join(home, "claude-plugin") },
  recordedFolders: unrecordedFolders,
});

export const SESSION = "0199e0e7-0000-7000-8000-0000000000ff";

export const SPEC: SessionSpec = {
  providerAccountId: "0199e0e7-0000-7000-8000-00000000000a",
  workspaceId: null,
  modelSelection: { model: "glm-5.3", options: { thinking: "high" } },
  accessMode: "approval-required",
  timeouts: { inactivityMs: 1_800_000, absoluteMs: 28_800_000 },
};

/**
 * Builds one Z.ai model as pi 0.85.1's catalog lists it. The catalog below has
 * all seven, and the default `get_available_models` response adds one model
 * from another provider, so the probe's filter has something to leave out.
 * The thinking maps are pi's too: a level mapped to null is one the model
 * does not support, and the 5.2 models support `off` while the 5.3 models do
 * not.
 */
const buildZaiModel = (
  id: string,
  name: string,
  thinkingLevelMap: Readonly<Record<string, string | null>> | undefined,
  cost: Readonly<Record<string, number>>,
  contextWindow: number,
  input: ReadonlyArray<string> = ["text"],
): Record<string, unknown> => ({
  id,
  name,
  api: "openai-completions",
  provider: "zai",
  baseUrl: "https://api.z.ai/api/coding/paas/v4",
  reasoning: true,
  ...(thinkingLevelMap === undefined ? {} : { thinkingLevelMap }),
  input,
  cost,
  contextWindow,
  maxTokens: 131_072,
});

/** The thinking levels of the 5.2 models, which differ from the 5.3 models'. */
const THINKING_52 = {
  off: "none",
  minimal: null,
  low: null,
  medium: null,
  high: "high",
  xhigh: null,
  max: "max",
};

const THINKING_53 = {
  off: null,
  minimal: null,
  low: "low",
  medium: null,
  high: "high",
  xhigh: null,
  max: "max",
};

const FULL_COST = { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 };

const FREE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

export const GLM_53 = buildZaiModel("glm-5.3", "GLM-5.3", THINKING_53, FULL_COST, 1_000_000);

const GLM_53_FLASH = buildZaiModel(
  "glm-5.3-flash",
  "GLM-5.3-Flash",
  THINKING_53,
  { input: 0.075, output: 0.25, cacheRead: 0.015, cacheWrite: 0 },
  1_000_000,
  ["text", "image"],
);

/** The catalog in the order pi lists it. */
export const ZAI_MODELS: ReadonlyArray<Record<string, unknown>> = [
  buildZaiModel(
    "glm-4.7",
    "GLM-4.7",
    undefined,
    { input: 0.6, output: 2.2, cacheRead: 0.11, cacheWrite: 0 },
    204_800,
  ),
  buildZaiModel(
    "glm-5-turbo",
    "GLM-5-Turbo",
    undefined,
    { input: 1.2, output: 4, cacheRead: 0.24, cacheWrite: 0 },
    200_000,
  ),
  buildZaiModel("glm-5.2", "GLM-5.2", THINKING_52, FULL_COST, 1_000_000),
  buildZaiModel("glm-5.2-highspeed", "GLM-5.2 Highspeed", THINKING_52, FREE, 1_000_000),
  GLM_53,
  GLM_53_FLASH,
  buildZaiModel("glm-5.3-highspeed", "GLM-5.3 Highspeed", THINKING_53, FREE, 1_000_000),
];

const ANOTHER_PROVIDERS_MODEL = {
  id: "claude-sonnet-4-20250514",
  name: "Claude Sonnet 4",
  api: "anthropic-messages",
  provider: "anthropic",
  baseUrl: "https://api.anthropic.com",
  reasoning: true,
  input: ["text", "image"],
  contextWindow: 200_000,
  maxTokens: 16_384,
  cost: { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
};

/** A pi process the adapter spawned, with what it was spawned with and controls for the test. */
export interface Spawn {
  readonly command: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The directory pi was started in, where its session's files go. */
  readonly cwd: string | null;
  /** Pushes an event to pi's stdout, as pi does with everything but responses. */
  readonly push: (event: unknown) => void;
  /** The commands the adapter wrote to this pi alone, in the order written. */
  readonly sent: ReadonlyArray<Sent>;
  readonly stdinClosed: () => boolean;
  readonly kills: () => number;
  /**
   * Makes pi exit by itself, not because the adapter stopped it, after writing
   * the given lines to stderr.
   */
  readonly crash: (...complaints: ReadonlyArray<string>) => void;
  /**
   * Like `crash`, but stderr stays open, as when a descendant of pi holds the
   * pipe after pi is gone.
   */
  readonly crashHoldingStderr: (...complaints: ReadonlyArray<string>) => void;
  /**
   * Makes reading pi's stdout fail, as a line over the limit does, while pi
   * itself keeps running until the adapter stops it. `complaints` are written
   * to stderr first.
   */
  readonly failRead: (message: string, ...complaints: ReadonlyArray<string>) => void;
}

/** Returns the private agent folder pi was started in. */
export const agentFolderOf = (spawn: Spawn): string => spawn.env["PI_CODING_AGENT_DIR"]!;

/** A command the adapter wrote to pi. The list keeps them in the order written. */
export interface Sent {
  readonly type: string;
  readonly command: Record<string, unknown>;
}

/**
 * The fake's response to each command type: the body of the `response` frame,
 * without the `type`, `command` and `id` fields the fake adds. Returning
 * `undefined` means pi never responds to the command.
 */
export type Answers = Readonly<
  Record<string, (command: Record<string, unknown>) => Record<string, unknown> | undefined>
>;

const DEFAULT_ANSWERS: Answers = {
  prompt: () => ({ success: true }),
  steer: () => ({ success: true }),
  abort: () => ({ success: true }),
  set_model: () => ({ success: true, data: GLM_53 }),
  set_thinking_level: () => ({ success: true }),
  get_available_models: () => ({
    success: true,
    data: { models: [ANOTHER_PROVIDERS_MODEL, ...ZAI_MODELS] },
  }),
};

/**
 * Returns pi's response to `get_state` for a pi spawned with `command`: the
 * model it was asked for with `--model <provider>/<model id>`, as a pi that
 * knows the model reports it.
 */
const answerGetState = (command: ReadonlyArray<string>): Record<string, unknown> => {
  const requested = command[command.indexOf("--model") + 1] ?? "";
  const slash = requested.indexOf("/");
  return {
    success: true,
    data: { model: { provider: requested.slice(0, slash), id: requested.slice(slash + 1) } },
  };
};

/** Builds pi's response to a command it rejects, with the given error message. */
export const buildRefusal = (error: string): Record<string, unknown> => ({ success: false, error });

export const FAKE_PI_VERSION = "1.3.0";

/** Returns what `pi auth check --provider zai --json` prints in pi 0.85.1, with and without a key. */
const answerAuthCheck = (env: Readonly<Record<string, string | undefined>>): Ran =>
  (env["ZAI_API_KEY"] ?? "") === ""
    ? {
        code: 1,
        stdout: `${JSON.stringify({
          status: "not_ready",
          provider: "zai",
          reason: "credentials_not_configured",
        })}\n`,
        stderr: "",
      }
    : {
        code: 0,
        stdout: `${JSON.stringify({ status: "ready", provider: "zai", authType: "api_key" })}\n`,
        stderr: "",
      };

/** What `pi update --models` prints in pi 1.3.0 once it has stored a fresh model list. */
export const MODEL_STORE_REFRESHED: Ran = {
  code: 0,
  stdout: "Model catalogs refreshed\n",
  stderr: "",
};

/** A one-shot command the adapter ran, and the environment it ran with. */
interface RunCall {
  readonly command: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string | undefined>>;
}

export interface FakePiBehaviour {
  /** Responses to RPC commands, replacing the defaults above. */
  readonly answers?: Answers;
  /** Results for one-shot commands, checked before the defaults of `pi --version`, `pi auth check` and `pi update --models`. */
  readonly ran?: (
    command: ReadonlyArray<string>,
    env: Readonly<Record<string, string | undefined>>,
  ) => Ran | undefined;
  /** How `pi update --models` ends, replacing the default of a model list refreshed at once. */
  readonly refresh?: Effect.Effect<Ran>;
  /**
   * Called as pi is spawned, before it exists, with the environment pi gets,
   * so a test can look at the disk the way pi would.
   */
  readonly atSpawn?: (env: Readonly<Record<string, string | undefined>>) => void;
  /** A pi that exits at once without responding, like a broken install. */
  readonly dies?: boolean;
  /**
   * A pi whose stderr stays open when it exits or is killed, as when a
   * descendant of pi holds the pipe.
   */
  readonly holdsStderr?: boolean;
  /** A pi that keeps running after its stdin closes, like one waiting on an approval. */
  readonly lingers?: boolean;
  /** A pi that, once killed, exits only when this promise resolves, like one that shuts down slowly. */
  readonly exitsAfterKill?: Promise<void>;
  /** The exit code of a killed pi. It is 143, a pi stopped by SIGTERM, unless set; 0 is a pi that caught the signal and exited cleanly. */
  readonly exitCodeAfterKill?: number;
}

/**
 * Builds a fake `PiSeam` whose pi responds line by line. Returns the seam and
 * the lists it records into: every spawn with its arguments and environment,
 * every command sent, and every one-shot run.
 */
export const buildFakePiSeam = (
  behaviour: FakePiBehaviour = {},
): {
  readonly seam: PiSeam;
  readonly spawns: Array<Spawn>;
  readonly sent: Array<Sent>;
  readonly runs: Array<RunCall>;
  readonly cleanedFiles: Array<string>;
} => {
  const spawns: Array<Spawn> = [];
  const sent: Array<Sent> = [];
  const runs: Array<RunCall> = [];
  const cleanedFiles: Array<string> = [];
  const replies: Answers = { ...DEFAULT_ANSWERS, ...behaviour.answers };
  const spawn = (
    command: ReadonlyArray<string>,
    env: Readonly<Record<string, string | undefined>>,
    cwd: string | null,
  ) => {
    behaviour.atSpawn?.(env);
    const folder = env["PI_CODING_AGENT_DIR"];
    if (
      folder !== undefined &&
      dirname(folder) === tmpdir() &&
      basename(folder).startsWith("hercule-pi-agent-")
    ) {
      agentFolders.add(folder);
    }
    const out = createLines();
    const err = createLines();
    const sentToThisPi: Array<Sent> = [];
    let kills = 0;
    let closed = false;
    let resolveExited: (code: number) => void = () => undefined;
    const done = new Promise<number>((resolve) => {
      resolveExited = resolve;
    });
    if (behaviour.dies === true) {
      err.push("pi: could not start");
      out.end();
      if (behaviour.holdsStderr !== true) err.end();
      resolveExited(1);
    }
    const handleLine = (line: string): void => {
      const frame = JSON.parse(line) as Record<string, unknown>;
      const type = frame["type"];
      if (typeof type !== "string") return;
      sent.push({ type, command: frame });
      sentToThisPi.push({ type, command: frame });
      // An extension UI response is not a command, so pi never responds to it.
      if (type === "extension_ui_response") return;
      const reply =
        type === "get_state" && behaviour.answers?.["get_state"] === undefined
          ? answerGetState(command)
          : replies[type]?.(frame);
      if (reply === undefined) return;
      out.push(
        JSON.stringify({
          type: "response",
          command: type,
          ...(typeof frame["id"] === "string" ? { id: frame["id"] } : {}),
          ...reply,
        }),
      );
    };
    const exitCleanly = (): void => {
      out.end();
      err.end();
      resolveExited(0);
    };
    const child = {
      write: (text: string) => {
        for (const line of text.split("\n")) if (line.trim() !== "") handleLine(line);
      },
      stdout: out.iterable,
      stderr: err.iterable,
      /** Closes stdin, which tells pi the conversation is over. */
      end: () => {
        closed = true;
        if (behaviour.lingers !== true) exitCleanly();
      },
      kill: () => {
        kills += 1;
        out.end();
        if (behaviour.holdsStderr !== true) err.end();
        void (behaviour.exitsAfterKill ?? Promise.resolve()).then(() =>
          resolveExited(behaviour.exitCodeAfterKill ?? 143),
        );
      },
      exited: done,
    };
    spawns.push({
      command,
      env,
      cwd,
      push: (event) => out.push(JSON.stringify(event)),
      sent: sentToThisPi,
      stdinClosed: () => closed,
      kills: () => kills,
      failRead: (message, ...complaints) => {
        for (const line of complaints) err.push(line);
        out.fail(new Error(message));
      },
      crash: (...complaints) => {
        for (const line of complaints) err.push(line);
        out.end();
        err.end();
        resolveExited(1);
      },
      crashHoldingStderr: (...complaints) => {
        for (const line of complaints) err.push(line);
        out.end();
        resolveExited(1);
      },
    });
    return child;
  };
  const seam: PiSeam = {
    spawn,
    run: (command, env) => {
      runs.push({ command, env });
      const answered = behaviour.ran?.(command, env);
      if (answered !== undefined) return Effect.succeed(answered);
      const args = command.slice(1).join(" ");
      if (args === "--version")
        return Effect.succeed({ code: 0, stdout: `${FAKE_PI_VERSION}\n`, stderr: "" });
      if (args === "auth check --provider zai --json") return Effect.succeed(answerAuthCheck(env));
      if (args === "update --models")
        return behaviour.refresh ?? Effect.succeed(MODEL_STORE_REFRESHED);
      return Effect.succeed({ code: 1, stdout: "", stderr: `unknown command: ${args}` });
    },
    // A fake pi starts no bash call, so no process holds its file. The file is
    // recorded, so a test can check that an agent's leftovers were killed.
    killProcessesHolding: (file) => Effect.sync(() => void cleanedFiles.push(file)),
  };
  return { seam, spawns, sent, runs, cleanedFiles };
};

/** Creates an adapter on a fake pi, and collects every event it emits. */
export const createDriving = (
  behaviour: FakePiBehaviour = {},
  cwd: string | null = CWD,
): {
  readonly adapter: ReturnType<typeof makePiAdapter>;
  readonly ctx: SessionStartContext;
  readonly spawns: Array<Spawn>;
  readonly sent: Array<Sent>;
  readonly runs: Array<RunCall>;
  readonly cleanedFiles: Array<string>;
  readonly seen: Array<HarnessEvent>;
} => {
  const { seam, spawns, sent, runs, cleanedFiles } = buildFakePiSeam(behaviour);
  const adapter = makePiAdapter(seam);
  const seen: Array<HarnessEvent> = [];
  Effect.runFork(
    Stream.runForEach(adapter.events, (event) => Effect.sync(() => void seen.push(event))),
  );
  return {
    adapter,
    ctx: buildContext(createPiHome(), cwd),
    spawns,
    sent,
    runs,
    cleanedFiles,
    seen,
  };
};

/**
 * Returns the spawns that are an agent's pi (a session's, a subagent's or a
 * text generation's), which carry the extension with `-e`. The other spawns
 * are listings of the models pi ships, made in a scratch directory.
 */
export const listAgentSpawns = (spawns: ReadonlyArray<Spawn>): ReadonlyArray<Spawn> =>
  spawns.filter((one) => one.command.includes("-e"));

/**
 * Builds the answer to `get_available_models` of a pi that ships the given
 * models for `provider`, with names that are not the ids.
 */
export const answerShippedModels = (provider: string, ids: ReadonlyArray<string>): Answers => ({
  get_available_models: () => ({
    success: true,
    data: { models: ids.map((id) => ({ id, name: `Shipped ${id}`, provider, input: ["text"] })) },
  }),
});

export const listSentCommands = (
  sent: ReadonlyArray<Sent>,
  type: string,
): ReadonlyArray<Record<string, unknown>> =>
  sent.filter((one) => one.type === type).map((one) => one.command);

/**
 * The fields of a session's context a test can set: its edit marks, its MCP
 * servers, its library skills folder, its repository skills folders, its
 * model argument, its catalog models and its attachment uploader. None is set
 * by default (the MCP servers are an empty list, and the uploader keeps no
 * image), and the default model argument is Z.ai's.
 */
type SessionContextOverrides = Partial<
  Pick<
    SessionStartContext,
    | "editMarks"
    | "mcpServers"
    | "librarySkillsFolder"
    | "repositorySkillsFolders"
    | "modelArgument"
    | "catalogModels"
    | "attachmentUploader"
  >
>;

/**
 * Starts a session on a fake pi. `runnerEnv` holds variables added to the
 * runner's own environment, which the adapter passes on to pi, and
 * `contextOverrides` the fields of the session's context the test sets.
 * Returns the adapter setup and the pi hosting the session.
 */
export const startTestSession = async (
  behaviour: FakePiBehaviour = {},
  spec: SessionSpec = SPEC,
  runnerEnv: Readonly<Record<string, string>> = {},
  contextOverrides: SessionContextOverrides = {},
): Promise<ReturnType<typeof createDriving> & { readonly child: Spawn }> => {
  const driving = createDriving(behaviour);
  const run = {
    ...driving,
    ctx: { ...driving.ctx, ...contextOverrides, env: { ...driving.ctx.env, ...runnerEnv } },
  };
  await Effect.runPromise(run.adapter.startSession(SESSION, spec, run.ctx));
  await waitUntil("spawned a pi", () => listAgentSpawns(run.spawns).length === 1);
  return { ...run, child: listAgentSpawns(run.spawns)[0]! };
};

/** Starts a session with a turn running, so the next input steers that turn. */
export const startBusySession = async (
  behaviour: FakePiBehaviour = {},
  spec: SessionSpec = SPEC,
  runnerEnv: Readonly<Record<string, string>> = {},
  contextOverrides: SessionContextOverrides = {},
): Promise<ReturnType<typeof createDriving> & { readonly child: Spawn }> => {
  const run = await startTestSession(behaviour, spec, runnerEnv, contextOverrides);
  await Effect.runPromise(run.adapter.sendInput(SESSION, { text: "look around" }));
  run.child.push({ type: "agent_start" });
  await waitUntil(
    "reported the turn open",
    () => filterByTag(run.seen, "turn.started").length === 1,
  );
  return run;
};
