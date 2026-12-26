/**
 * Checks the Codex adapter against a real `codex` binary.
 *
 * The first checks what a Thread that sees the user's material is shown, and
 * what another session is shown. It renders the prompt with
 * `codex debug prompt-input`, which needs no login and calls no API, so it
 * runs whenever `codex` is on the `PATH`.
 *
 * The second checks that a real Codex session answers with its output
 * schema, and reports a schema failure when no value can satisfy the schema.
 * Codex itself constrains the turn's final assistant message; these tests
 * check that the runner's result matches: `ok` with a value that really fits,
 * and a `schema-failure` that arrives as an ended turn rather than a hang.
 *
 * The second suite needs two opt-ins, so that `pnpm test` never quietly
 * spends a developer's subscription:
 *
 * - `HERCULE_LIVE_SESSION_TEST` must be set.
 * - `CODEX_HOME` must name the directory to copy the login from. The
 *   developer's own Codex home is never searched for or read.
 *
 * The login is copied into a throwaway Harness Home, because the session
 * runs under that home.
 *
 * The third suite drives real native subagents and approvals against a local
 * Responses API fixture. It needs no login and makes no external API calls.
 *
 * Three more tests need no login either. Two check that the app-server lists
 * a skill from a session skills folder, and a skill linked into a repository
 * skills folder, the way the adapter names them. The
 * other checks that a Thread's shell commands run in the user's HOME while
 * Codex itself does not list the skills in that HOME, using a local fixture
 * model that runs one command.
 *
 * `HERCULE_CODEX_TEST_BINARY` can select a pinned binary without changing PATH.
 */
import { unrecordedFolders } from "../../recorded-folders.testing";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Duration, Effect } from "effect";
import {
  computeSubagentAfter,
  createBareSubagent,
} from "../../../../controller/src/sessions/subagents";
import type { OutputSchema, HarnessEvent, SessionSpec } from "@hercule/protocol";
import {
  ASSESSOR_SYSTEM_PROMPT,
  FIXTURE_PROMPT,
  FIXTURE_SCHEMA,
  IMPOSSIBLE_PROMPT,
  IMPOSSIBLE_SCHEMA,
} from "@hercule/protocol/testing";
import { takeStartMarks } from "../../edit-marks";
import { ensureRootBoundary } from "../../workspaces";
import { codex, makeCodexAdapter } from "./adapter";
import { runProcess, spawnAppServer } from "../process";
import type { AppServerChild, AppServerSpawn } from "./rpc";
import type { SkillsListParams } from "./generated/v2/SkillsListParams";
import type { SkillsListResponse } from "./generated/v2/SkillsListResponse";
import { createFixtureWatch } from "./fixture-watch.testing";
import {
  ASYNC_QUESTION_CATALOG,
  startAsyncQuestionModel,
  startMockModel,
} from "./mock-model.testing";
import type { SessionStartContext } from "../index";
import { createLines, NO_CONTROLLER_UPLOADER, NO_USER_MATERIAL } from "../testing";
import { findCodexTestBinary } from "./codex-binary.testing";
import { buildScriptedSeam, listSentParams, SESSION, SPEC } from "./testing";

const binary = findCodexTestBinary();

const wanted = process.env["HERCULE_LIVE_SESSION_TEST"] !== undefined;

/** The directory the login is copied from. If it is unset, this suite is skipped. */
const borrowed = process.env["CODEX_HOME"];

const scratch: Array<string> = [];

afterAll(() => {
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const createScratchDir = (label: string): string => {
  const made = mkdtempSync(join(tmpdir(), `hercule-codex-${label}-`));
  scratch.push(made);
  return made;
};

/**
 * Creates a Harness Home with the copied login in it. The adapter points
 * `CODEX_HOME` at the home's own `codex/` directory, so the credential must be
 * there for the session to be logged in.
 */
const createHomeWithLogin = (): string => {
  const home = createScratchDir("home");
  const codexHome = join(home, "codex");
  mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  copyFileSync(join(borrowed!, "auth.json"), join(codexHome, "auth.json"));
  return home;
};

const buildContext = (home: string, cwd = createScratchDir("cwd")): SessionStartContext => ({
  cwd,
  attachmentsDir: null,
  mcpServers: [],
  editMarks: null,
  attachmentUploader: NO_CONTROLLER_UPLOADER,
  home,
  binary: binary!,
  env: { PATH: process.env["PATH"] ?? "" },
  modelArgument: "{model}",
  credentialVariables: [],
  herculeTool: { orientation: "", skill: "", claudePluginDir: join(home, "claude-plugin") },
  recordedFolders: unrecordedFolders,
});

/**
 * Renders the prompt Codex would send for a session the adapter starts with
 * `ctx`, and returns it as JSON text. The adapter runs against a scripted
 * app-server, which records the environment it was started with and the
 * developer instructions of its thread. `codex debug prompt-input` is then run
 * with that environment, and the developer instructions are passed as the
 * `developer_instructions` config value, the setting that the app-server's
 * `developerInstructions` param overrides.
 */
const renderPrompt = async (ctx: SessionStartContext): Promise<string> => {
  const { seam, spawns, requests } = buildScriptedSeam();
  await Effect.runPromise(
    makeCodexAdapter(seam).startSession(SESSION, SPEC, {
      ...ctx,
      recordedFolders: { ...unrecordedFolders, make: () => createScratchDir("process") },
    }),
  );
  const { developerInstructions } = listSentParams(requests, "thread/start")[0] as {
    readonly developerInstructions: string;
  };
  const rendered = Bun.spawnSync({
    cmd: [
      binary!,
      "debug",
      "prompt-input",
      "-c",
      "check_for_update_on_startup=false",
      "-c",
      // A JSON string is also a valid TOML string for this text.
      `developer_instructions=${JSON.stringify(developerInstructions)}`,
      "hello",
    ],
    cwd: ctx.cwd!,
    env: Object.fromEntries(
      Object.entries(spawns[0]!.env).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    ),
  });
  expect(rendered.exitCode, rendered.stderr.toString()).toBe(0);
  return rendered.stdout.toString();
};

describe.skipIf(binary === undefined)("what a real Codex is shown of the user's material", () => {
  const SKILL = "hercule-test-user-skill";
  const INSTRUCTIONS = "hercule-test-user-instructions: always answer in English.";
  const GLOBAL = "hercule-test-global-agents-file";

  /**
   * Creates a stand-in for the user's home directory: one skill in
   * `.agents/skills`, and an `AGENTS.md` in its `.codex` directory. The
   * adapter points `CODEX_HOME` at the account's own Harness Home, so Codex must
   * never read that `AGENTS.md` by itself.
   */
  const createUserHome = (): string => {
    const home = createScratchDir("user");
    mkdirSync(join(home, ".agents", "skills", SKILL), { recursive: true });
    writeFileSync(
      join(home, ".agents", "skills", SKILL, "SKILL.md"),
      `---\nname: ${SKILL}\ndescription: A skill only the user has.\n---\n\nSay hi.\n`,
    );
    mkdirSync(join(home, ".codex"));
    writeFileSync(join(home, ".codex", "AGENTS.md"), GLOBAL);
    return home;
  };

  it("shows a Thread the user's instructions, but not the user's skills", async () => {
    const userHome = createUserHome();
    const ctx = buildContext(createScratchDir("home"));

    const prompt = await renderPrompt({
      ...ctx,
      env: { ...ctx.env, HOME: userHome },
      userMaterial: { ...NO_USER_MATERIAL, instructions: INSTRUCTIONS },
    });

    // A Thread's skills come from the Skill Library. The user's own
    // `.agents/skills` would put a second skill of the same name beside them.
    expect(prompt).not.toContain(SKILL);
    expect(prompt).toContain(INSTRUCTIONS);
    // The user's `.codex/AGENTS.md` stays out: Codex reads its account's own
    // CODEX_HOME, so the instructions reach the Thread only through the
    // developer instructions.
    expect(prompt).not.toContain(GLOBAL);
  });

  it("shows any other session none of the user's material", async () => {
    const userHome = createUserHome();
    const ctx = buildContext(createScratchDir("home"));

    const prompt = await renderPrompt({ ...ctx, env: { ...ctx.env, HOME: userHome } });

    expect(prompt).not.toContain(SKILL);
    expect(prompt).not.toContain(GLOBAL);
  });
});

/**
 * Makes a Codex adapter that starts real app-servers, and a way to send the
 * last one started a `skills/list` request of the test's own. The reply is
 * taken out of the app-server's output before the adapter reads it, so the
 * adapter never sees an answer to a request it did not send. Returns the
 * names and paths of the skills the app-server lists for `cwd`, and the
 * effort Codex selected when it loaded the project configuration.
 */
const makeSkillListingAdapter = () => {
  /** The id of the one request the test sends itself, apart from the adapter's ids. */
  const LIST_ID = "test-skills-list";
  let child: AppServerChild | undefined;
  let reasoningEffort: string | null | undefined;
  let answerList: (frame: unknown) => void = () => undefined;
  const adapter = makeCodexAdapter({
    run: runProcess,
    appServer: (...args) => {
      const spawned = spawnAppServer(...args);
      child = {
        ...spawned,
        stdout: {
          async *[Symbol.asyncIterator]() {
            for await (const line of spawned.stdout) {
              const frame = JSON.parse(line) as {
                readonly id?: unknown;
                readonly result?: { readonly reasoningEffort?: string | null };
              };
              if (frame.result?.reasoningEffort !== undefined)
                reasoningEffort = frame.result.reasoningEffort;
              if (frame.id === LIST_ID) answerList(frame);
              else yield line;
            }
          },
        },
      };
      return child;
    },
  });
  const listSkills = async (cwd: string) => {
    const listed = new Promise<unknown>((resolve) => {
      answerList = resolve;
    });
    const params: SkillsListParams = { cwds: [cwd], forceReload: true };
    child!.write(`${JSON.stringify({ id: LIST_ID, method: "skills/list", params })}\n`);
    const reply = (await listed) as { readonly result: SkillsListResponse };
    return reply.result.data.flatMap((entry) => entry.skills);
  };
  return {
    adapter,
    listSkills,
    readReasoningEffort: () => reasoningEffort,
    waitForExit: () => child!.exited,
  };
};

/** Writes one skill named `name` into the skills directory `dir`. */
const writeSkill = (dir: string, name: string): void => {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(
    join(dir, name, "SKILL.md"),
    `---\nname: ${name}\ndescription: The ${name} skill.\n---\n\nUse it.\n`,
  );
};

describe.skipIf(binary === undefined)("the Skill Library in a real Codex app-server", () => {
  it("lists a skill from the session skills folder under its plain name", async () => {
    const librarySkillsFolder = createScratchDir("session-skills");
    writeSkill(join(librarySkillsFolder, "skills"), "implement");
    const { adapter, listSkills } = makeSkillListingAdapter();
    const ctx = buildContext(createHomeWithoutLoginRequirement());
    const sessionId = "0199e0e7-0000-7000-8000-00000000ff09";
    try {
      await Effect.runPromise(
        adapter.startSession(
          sessionId,
          { ...SESSION_SPEC, modelSelection: { model: "gpt-5.4", options: {} } },
          { ...ctx, env: { ...ctx.env, HOME: createScratchDir("user") }, librarySkillsFolder },
        ),
      );
      const skills = await listSkills(ctx.cwd!);

      const implement = skills.find((skill) => skill.name === "implement");
      expect(implement, JSON.stringify(skills)).toBeDefined();
      // Codex reports the path with symbolic links resolved, as macOS's
      // `/var` is a link to `/private/var`.
      expect(implement!.path).toBe(
        join(realpathSync(librarySkillsFolder), "skills", "implement", "SKILL.md"),
      );
    } finally {
      await Effect.runPromise(adapter.stopSession(sessionId, "stopped"));
    }
  });
});

describe.skipIf(binary === undefined)("repository skills in a real Codex app-server", () => {
  it("lists a skill that a repository skills folder links to, under its plain name and real path", async () => {
    // A checkout holding the skill, and the folder the runner stages for it:
    // `<folder>/skills/<name>` is a symbolic link to the skill's folder.
    const checkout = createScratchDir("checkout");
    writeSkill(join(checkout, "skills-source"), "deploy");
    const repositorySkillsFolder = createScratchDir("repository-skills");
    mkdirSync(join(repositorySkillsFolder, "skills"));
    symlinkSync(
      join(checkout, "skills-source", "deploy"),
      join(repositorySkillsFolder, "skills", "deploy"),
    );
    const { adapter, listSkills } = makeSkillListingAdapter();
    const ctx = buildContext(createHomeWithoutLoginRequirement());
    const sessionId = "0199e0e7-0000-7000-8000-00000000ff0a";
    try {
      await Effect.runPromise(
        adapter.startSession(
          sessionId,
          { ...SESSION_SPEC, modelSelection: { model: "gpt-5.4", options: {} } },
          {
            ...ctx,
            env: { ...ctx.env, HOME: createScratchDir("user") },
            repositorySkillsFolders: [repositorySkillsFolder],
          },
        ),
      );
      const skills = await listSkills(ctx.cwd!);

      const deploy = skills.find((skill) => skill.name === "deploy");
      expect(deploy, JSON.stringify(skills)).toBeDefined();
      expect(deploy!.path).toBe(
        join(realpathSync(checkout), "skills-source", "deploy", "SKILL.md"),
      );
    } finally {
      await Effect.runPromise(adapter.stopSession(sessionId, "stopped"));
    }
  });
});

/**
 * Builds the `config.toml` text that points Codex at a model provider of its
 * own at `baseUrl`. Such a provider needs no OpenAI login, so a session on it
 * starts in a home with no login.
 */
const buildFixtureProviderConfig = (baseUrl: string): string =>
  [
    'model_provider = "fixture"',
    'model = "gpt-5.4"',
    "[model_providers.fixture]",
    'name = "Isolated fixture"',
    `base_url = "${baseUrl}"`,
    'env_key = "HERCULE_CODEX_FIXTURE_KEY"',
    'wire_api = "responses"',
    "supports_websockets = false",
  ].join("\n");

/**
 * Creates a Harness Home whose Codex uses a model provider that needs no
 * login, and returns its path. For a test that starts a session and runs no
 * turn, so the provider's address is never called.
 */
const createHomeWithoutLoginRequirement = (): string => {
  const home = createScratchDir("home");
  mkdirSync(join(home, "codex"));
  writeFileSync(
    join(home, "codex", "config.toml"),
    'model_reasoning_effort = "low"\n' + buildFixtureProviderConfig("http://127.0.0.1:9/v1"),
  );
  return home;
};

/**
 * Starts a local Responses API fixture whose model runs one shell command,
 * `command`, at the start of every turn, and ends the turn once the command's
 * output comes back. Returns the provider config that points Codex at it, and
 * a way to stop it.
 */
const startCommandModel = (command: string) => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.method !== "POST") return Response.json({ data: [] });
      const { input } = (await request.json()) as {
        readonly input: ReadonlyArray<{ readonly type?: string }>;
      };
      const item =
        input.at(-1)?.type === "function_call_output"
          ? {
              type: "message",
              role: "assistant",
              id: "message-1",
              content: [{ type: "output_text", text: "Done." }],
            }
          : {
              type: "function_call",
              name: "exec_command",
              call_id: "command-1",
              arguments: JSON.stringify({ cmd: command, login: true }),
            };
      const events = [
        { type: "response.created", response: { id: "response-1" } },
        { type: "response.output_item.done", item },
        {
          type: "response.completed",
          response: {
            id: "response-1",
            usage: {
              input_tokens: 1,
              input_tokens_details: { cached_tokens: 0 },
              output_tokens: 1,
              output_tokens_details: null,
              total_tokens: 2,
            },
          },
        },
      ];
      return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  return {
    config: buildFixtureProviderConfig(`${server.url.toString()}v1`),
    stop: () => server.stop(true),
  };
};

describe.skipIf(binary === undefined)("a real Codex Thread's HOME", () => {
  it.each(["user", "neutral"])("isolates skills from %s HOME", async (source) => {
    const home = createScratchDir("thread-home");
    // A path with a space, quotes and a backslash, which the override must
    // still pass to Codex as one TOML string.
    const userHome = join(createScratchDir("user"), `some "one" 'x' back\\slash`);
    const commandHome = source === "user" ? userHome : join(home, "home");
    writeSkill(join(commandHome, ".agents", "skills"), "user-only");
    // Git finds the identity only by expanding `~` in the include under the
    // user's HOME.
    writeFileSync(join(commandHome, ".gitconfig"), "[include]\n\tpath = ~/.gitconfig-identity\n");
    writeFileSync(join(commandHome, ".gitconfig-identity"), "[user]\n\tname = Real User\n");
    const librarySkillsFolder = createScratchDir("session-skills");
    writeSkill(join(librarySkillsFolder, "skills"), "implement");
    const model = startCommandModel(
      `printf '%s\\n' "$HOME" > seen.txt; git config --global --includes user.name >> seen.txt`,
    );
    mkdirSync(join(home, "codex"));
    writeFileSync(join(home, "codex", "config.toml"), model.config);
    const { adapter, listSkills, waitForExit } = makeSkillListingAdapter();
    const watch = createFixtureWatch();
    watch.record(adapter.events);
    const { seen } = watch;
    const ctx = buildContext(home);
    const sessionId = "0199e0e7-0000-7000-8000-00000000ff0a";
    const run = async (carried?: SessionSpec["continue"]) => {
      const binding = await Effect.runPromise(
        adapter.startSession(
          sessionId,
          {
            ...SESSION_SPEC,
            accessMode: "full-access",
            modelSelection: { model: "gpt-5.4", options: {} },
            ...(carried === undefined ? {} : { continue: carried }),
          },
          {
            ...ctx,
            env: { ...ctx.env, HOME: userHome, HERCULE_CODEX_FIXTURE_KEY: "dummy-local-key" },
            ...(source === "user" ? { userMaterial: NO_USER_MATERIAL } : {}),
            librarySkillsFolder,
          },
        ),
      );
      const names = (await listSkills(ctx.cwd!)).map((skill) => skill.name);
      expect(names).toContain("implement");
      expect(names).not.toContain("user-only");
      const output = join(ctx.cwd!, "seen.txt");
      rmSync(output, { force: true });
      const before = seen.length;
      await Effect.runPromise(adapter.sendInput(sessionId, { text: "Run the command." }));
      await watch.waitUntil("the command's turn", () =>
        seen.slice(before).some((event) => event._tag === "turn.completed"),
      );
      expect(readFileSync(output, "utf8")).toBe(`${commandHome}\nReal User\n`);
      return binding.nativeSessionId;
    };
    try {
      const nativeSessionId = await run();
      if (source === "neutral") {
        await Effect.runPromise(adapter.stopSession(sessionId, "stopped"));
        await waitForExit();
        await run({ mode: "resume", nativeSessionId });
      }
    } finally {
      await Effect.runPromise(adapter.stopSession(sessionId, "stopped"));
      await model.stop();
    }
  });
});

describe.skipIf(binary === undefined)("project trust in a real Codex app-server", () => {
  const runGit = (cwd: string, ...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], {
      cwd,
      env: { PATH: process.env["PATH"], HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" },
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  };

  // The chosen effort in the thread/start reply shows whether Codex actually
  // loaded the project's config. No model request is needed.
  const writeProjectConfig = (cwd: string) => {
    mkdirSync(join(cwd, ".codex"));
    writeFileSync(join(cwd, ".codex", "config.toml"), 'model_reasoning_effort = "high"');
  };

  const readEffortAtStart = async (
    home: string,
    cwd: string,
    workspaceId: string | null,
    accessMode: SessionSpec["accessMode"],
    userHome?: string,
  ) => {
    const { adapter, readReasoningEffort } = makeSkillListingAdapter();
    const ctx = buildContext(home, cwd);
    try {
      await Effect.runPromise(
        adapter.startSession(
          SESSION,
          { ...SPEC, workspaceId, accessMode },
          {
            ...ctx,
            env: { ...ctx.env, HOME: userHome, HERCULE_CODEX_FIXTURE_KEY: "dummy-local-key" },
          },
        ),
      );
      return readReasoningEffort();
    } finally {
      await Effect.runPromise(adapter.stopSession(SESSION, "stopped"));
    }
  };

  it("keeps a writable worktree's project trust out of its read-only sibling", async () => {
    const home = createHomeWithoutLoginRequirement();
    const repo = createScratchDir("repo");
    runGit(repo, "init", "--quiet");
    runGit(
      repo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "initial",
    );
    const writable = createScratchDir("first");
    const sibling = createScratchDir("second");
    for (const checkout of [writable, sibling]) {
      runGit(repo, "worktree", "add", "--detach", checkout);
      writeProjectConfig(checkout);
    }
    expect(
      await readEffortAtStart(
        home,
        writable,
        "0199e0e7-0000-7000-8000-00000000000a",
        "full-access",
      ),
    ).toBe("high");
    const config = join(home, "codex", "config.toml");
    const initial = readFileSync(config, "utf8");
    expect(initial).not.toContain(realpathSync(repo));
    // A previous Codex version may already have trusted the main clone.
    const main = JSON.stringify(realpathSync(repo));
    writeFileSync(config, initial + `\n[projects.${main}]\ntrust_level="trusted"\n`);
    const local = join(sibling, ".codex", "config.toml");
    writeFileSync(
      local,
      readFileSync(local, "utf8") +
        `\n[projects.${JSON.stringify(realpathSync(sibling))}]\ntrust_level="trusted"\n`,
    );
    expect(
      await readEffortAtStart(
        home,
        sibling,
        "0199e0e7-0000-7000-8000-00000000000b",
        "approval-required",
      ),
    ).toBe("low");
    writeFileSync(config, initial + `\n[projects.${main}]\ntrust_level="untrusted"\n`);
    expect(
      await readEffortAtStart(
        home,
        writable,
        "0199e0e7-0000-7000-8000-00000000000a",
        "full-access",
      ),
    ).toBe("low");
  });

  it("keeps a session without a workspace from trusting a Git home around its scratch directory", async () => {
    const home = createHomeWithoutLoginRequirement();
    const userHome = realpathSync(createScratchDir("git-home"));
    runGit(userHome, "init", "--quiet");
    writeProjectConfig(userHome);
    const cwd = join(userHome, "runner", "scratch", SESSION);
    mkdirSync(cwd, { recursive: true });

    expect(await readEffortAtStart(home, cwd, null, "full-access", userHome)).toBe("low");
    expect(readFileSync(join(home, "codex", "config.toml"), "utf8")).not.toContain(userHome);
  });
});

/**
 * Checks that a real Codex works in a workspace root whose `.git` is the empty
 * boundary file (#369). Git reads that file as a broken gitfile, and Codex runs
 * git in its working directory, so the session must start, list its skills and
 * finish a turn without a warning. The root holds two real Git checkouts, inside
 * a fake user home that has a skill named `user-skill` in `.claude/skills` and
 * in `.agents/skills`.
 */
describe.skipIf(binary === undefined)(
  "the workspace root boundary in a real Codex app-server",
  () => {
    /** Lays out the root and the fake user home. Returns both. */
    const layOutRoot = (): { readonly root: string; readonly userHome: string } => {
      const userHome = createScratchDir("user");
      writeSkill(join(userHome, ".claude", "skills"), "user-skill");
      writeSkill(join(userHome, ".agents", "skills"), "user-skill");
      const root = join(userHome, "storage", "workspaces", "w");
      for (const name of ["a", "b"]) {
        mkdirSync(join(root, name), { recursive: true });
        const initialized = Bun.spawnSync(["git", "-C", join(root, name), "init", "--quiet"]);
        expect(initialized.exitCode, initialized.stderr.toString()).toBe(0);
        writeSkill(join(root, name, ".agents", "skills"), `from-${name}`);
      }
      return { root, userHome };
    };

    it("starts, lists none of the user's skills, and finishes a turn in a root with the empty .git file", async () => {
      const { root, userHome } = layOutRoot();
      await Effect.runPromise(ensureRootBoundary(root));
      const model = startCommandModel("printf done > seen.txt");
      const home = createScratchDir("root-home");
      mkdirSync(join(home, "codex"));
      writeFileSync(join(home, "codex", "config.toml"), model.config);
      const { adapter, listSkills } = makeSkillListingAdapter();
      const watch = createFixtureWatch();
      watch.record(adapter.events);
      const { seen } = watch;
      const ctx = buildContext(home);
      const sessionId = "0199e0e7-0000-7000-8000-00000000ff0d";
      try {
        await Effect.runPromise(
          adapter.startSession(
            sessionId,
            {
              ...SESSION_SPEC,
              workspaceId: "0199e0e7-0000-7000-8000-00000000000b",
              accessMode: "full-access",
              modelSelection: { model: "gpt-5.4", options: {} },
            },
            {
              ...ctx,
              cwd: root,
              env: { ...ctx.env, HOME: userHome, HERCULE_CODEX_FIXTURE_KEY: "dummy-local-key" },
            },
          ),
        );

        const names = (await listSkills(root)).map((skill) => skill.name);
        expect(names, "none of the user's skills").not.toContain("user-skill");

        await Effect.runPromise(adapter.sendInput(sessionId, { text: "Run the command." }));
        await watch.waitUntil("the command's turn", () =>
          seen.some((event) => event._tag === "turn.completed"),
        );
        expect(readFileSync(join(root, "seen.txt"), "utf8")).toBe("done");
        expect(listWarnings(seen)).toEqual([]);
      } finally {
        await Effect.runPromise(adapter.stopSession(sessionId, "stopped"));
        await model.stop();
      }
    });
  },
);

const ready =
  binary !== undefined &&
  wanted &&
  borrowed !== undefined &&
  existsSync(join(borrowed, "auth.json"));

/**
 * Probes the copied login the same way the runner does: whether it is logged
 * in, and which model the account gets by default. A model slug hardcoded here
 * would need updating whenever OpenAI's catalogue changes.
 */
const probed = !ready
  ? undefined
  : await Effect.runPromise(codex.probe(buildContext(createHomeWithLogin()), { readUsage: false }));

const authed = probed?.auth.status === "ok";

const SESSION_SPEC: SessionSpec = {
  providerAccountId: "0199e0e7-0000-7000-8000-00000000000a",
  workspaceId: null,
  modelSelection: {
    model: (probed?.models.find((model) => model.isDefault) ?? probed?.models[0])?.slug ?? "",
    options: {},
  },
  accessMode: "approval-required",
  timeouts: { inactivityMs: 1_800_000, absoluteMs: 28_800_000 },
};

/**
 * How long a live turn may run before vitest stops its test. Long enough for
 * a cold app-server to start, connect and reply to one prompt over the
 * network. It is a hang limit, not a speed check.
 */
const LIVE_TURN_LIMIT = Duration.seconds(120);

/**
 * Lists the warnings the runner itself adds, which is what these tests are
 * about. A warning Codex sent has its notification in `raw` and is left out:
 * the adapter shows those, and what Codex complains about depends on the
 * machine (a mock model it has no metadata for, a sandbox it cannot set up).
 */
const listWarnings = (seen: ReadonlyArray<HarnessEvent>): ReadonlyArray<HarnessEvent> =>
  seen.filter((event) => event._tag === "runtime.warning" && event.raw === undefined);

/**
 * Returns the token counts of the latest usage report for a subagent, or for
 * the root when `subagentId` is undefined. Returns undefined before the first
 * report. Codex sends a turn's usage in its own notification, which can arrive
 * after the turn's completion, so a test waits for the counts it checks.
 */
const readLatestUsage = (seen: ReadonlyArray<HarnessEvent>, subagentId: string | undefined) => {
  const report = seen
    .filter(
      (event): event is Extract<HarnessEvent, { _tag: "session.usage.updated" }> =>
        event._tag === "session.usage.updated" && event.subagentId === subagentId,
    )
    .at(-1);
  return report && (report.usage ?? report.usageReport.counts);
};

const STRUCTURED = "0199e0e7-0000-7000-8000-00000000ff05";
const IMPOSSIBLE = "0199e0e7-0000-7000-8000-00000000ff06";

describe.skipIf(!authed)("a real Codex session under an output schema", () => {
  /** Starts a session with a schema, sends one input, waits for the turn to end, and stops it. */
  const runTurnUnderSchema = async (
    sessionId: string,
    outputSchema: OutputSchema,
    text: string,
  ): Promise<Extract<HarnessEvent, { _tag: "turn.completed" }>> => {
    const watch = createFixtureWatch();
    watch.record(codex.events);
    const { seen } = watch;
    await Effect.runPromise(
      codex.startSession(
        sessionId,
        { ...SESSION_SPEC, systemPrompt: ASSESSOR_SYSTEM_PROMPT, outputSchema },
        buildContext(createHomeWithLogin()),
      ),
    );
    try {
      await Effect.runPromise(codex.sendInput(sessionId, { text }));
      await watch.waitUntil("the turn's end", () =>
        seen.some((event) => event._tag === "turn.completed"),
      );
    } finally {
      await Effect.runPromise(codex.stopSession(sessionId, "stopped"));
    }
    await watch.waitUntil("the session's exit", () =>
      seen.some((event) => event._tag === "session.exited"),
    );
    return seen.find(
      (event): event is Extract<HarnessEvent, { _tag: "turn.completed" }> =>
        event._tag === "turn.completed",
    )!;
  };

  it(
    "answers the fixture schema with a value the schema accepts",
    async () => {
      const completed = await runTurnUnderSchema(STRUCTURED, FIXTURE_SCHEMA, FIXTURE_PROMPT);

      expect(completed.structuredResult?.outcome, JSON.stringify(completed.structuredResult)).toBe(
        "ok",
      );
      const answer = completed.structuredResult as { outcome: "ok"; value: { verdict?: unknown } };
      expect(answer.value.verdict).toBe("accept");
    },
    Duration.toMillis(LIVE_TURN_LIMIT) * 2,
  );

  it(
    "ends the turn with a schema failure when no value can satisfy the schema",
    async () => {
      const completed = await runTurnUnderSchema(IMPOSSIBLE, IMPOSSIBLE_SCHEMA, IMPOSSIBLE_PROMPT);

      expect(completed.structuredResult?.outcome, JSON.stringify(completed.structuredResult)).toBe(
        "schema-failure",
      );
      const failure = completed.structuredResult as { outcome: "schema-failure"; reason: string };
      expect(failure.reason).not.toBe("");
      expect(await Effect.runPromise(codex.listSessions)).toEqual([]);
    },
    Duration.toMillis(LIVE_TURN_LIMIT) * 2,
  );
});

/** These tests run real native tools against a local model fixture, with no account or API calls. */
describe.skipIf(binary === undefined)(
  "a real Codex session with concurrent child approvals",
  () => {
    it.each(["v1", "v2"] as const)(
      "%s keeps both approvals open, completes children independently, and sums thread usage",
      async (version) => {
        const model = startMockModel(version);
        const home = createScratchDir("subagents");
        const marksDir = createScratchDir("marks");
        const requestsOnRunningItems: Array<string> = [];
        mkdirSync(join(home, "codex"));
        writeFileSync(join(home, "codex", "config.toml"), model.config);
        const nativeNicknames = new Map<string, string>();
        const adapter = makeCodexAdapter({
          run: runProcess,
          appServer: (...args) => {
            const process = spawnAppServer(...args);
            return {
              ...process,
              stdout: {
                async *[Symbol.asyncIterator]() {
                  for await (const line of process.stdout) {
                    const frame = JSON.parse(line) as {
                      readonly result?: {
                        readonly thread?: {
                          readonly id: string;
                          readonly agentNickname?: string | null;
                        };
                      };
                    };
                    const thread = frame.result?.thread;
                    if (thread?.agentNickname) nativeNicknames.set(thread.id, thread.agentNickname);
                    yield line;
                  }
                },
              },
            };
          },
        });
        const watch = createFixtureWatch();
        watch.record(adapter.events);
        const { seen } = watch;
        const childCompletions = () =>
          seen.filter(
            (event): event is Extract<HarnessEvent, { _tag: "turn.completed" }> =>
              event._tag === "turn.completed" && event.subagentId !== undefined,
          );
        const approvals = () =>
          seen.filter(
            (event): event is Extract<HarnessEvent, { _tag: "request.opened" }> =>
              event._tag === "request.opened",
          );
        const sessionId =
          version === "v1"
            ? "0199e0e7-0000-7000-8000-00000000ff07"
            : "0199e0e7-0000-7000-8000-00000000ff08";
        try {
          await Effect.runPromise(
            adapter.startSession(
              sessionId,
              {
                ...SESSION_SPEC,
                modelSelection: { model: "gpt-5.4", options: {} },
              },
              {
                ...buildContext(home),
                editMarks: {
                  sessionMarksDir: marksDir,
                  recordToolStart: () => {},
                  recordProcessStart: () => {},
                  recordProcessEnd: () => {},
                  recordRequestOnRunningItem: (requestId) =>
                    void requestsOnRunningItems.push(requestId),
                },
                env: {
                  PATH: process.env["PATH"] ?? "",
                  HERCULE_CODEX_FIXTURE_KEY: "dummy-local-key",
                },
              },
            ),
          );
          await Effect.runPromise(
            adapter.sendInput(sessionId, { text: "Establish root history." }),
          );
          await watch.waitUntil("the first root turn", () =>
            seen.some((event) => event._tag === "turn.completed"),
          );
          await Effect.runPromise(adapter.sendInput(sessionId, { text: "Spawn both children." }));
          await watch.waitUntil(
            "both approvals and the second root turn",
            () =>
              approvals().length === 2 &&
              seen.filter(
                (event) => event._tag === "turn.completed" && event.subagentId === undefined,
              ).length === 2,
          );
          const [first, second] = approvals();
          expect(first!.subagentId).toBeDefined();
          expect(second!.subagentId).toBeDefined();
          expect(first!.subagentId).not.toBe(second!.subagentId);
          expect(childCompletions()).toHaveLength(0);
          const introduced = seen.filter((event) => event._tag === "subagent.started");
          expect(introduced).toHaveLength(2);
          expect(introduced.every((event) => event.parentSubagentId === undefined)).toBe(true);
          if (version === "v1") {
            const descriptions = introduced.map(
              (child) =>
                seen.reduce(
                  (record, event) => computeSubagentAfter(record, event, { inFirstTurn: true }),
                  createBareSubagent(sessionId, child.subagentId, child.at),
                ).description,
            );
            expect(descriptions.sort()).toEqual([
              "Child first: ask approval, then finish.",
              "Child second: ask approval, then finish.",
            ]);
          } else {
            for (const child of introduced) {
              expect(nativeNicknames.has(child.subagentId)).toBe(true);
              expect(child.description).toBe(nativeNicknames.get(child.subagentId));
            }
          }
          expect(
            seen
              .filter((event) => event._tag === "turn.started" && event.subagentId !== undefined)
              .map((event) => (event._tag === "turn.started" ? event.model : undefined)),
          ).toEqual(["gpt-5.4", "gpt-5.4"]);
          const commands = seen.filter(
            (event): event is Extract<HarnessEvent, { _tag: "item.started" }> =>
              event._tag === "item.started" &&
              event.subagentId !== undefined &&
              event.kind === "command_execution",
          );
          expect(commands).toHaveLength(2);
          // The gate's hook ran before each command's approval opened, trusted
          // by its hash, and its mark names the command's item. When Codex no
          // longer computes the hash the adapter holds, it skips the hook and
          // no mark is written.
          expect(
            takeStartMarks(marksDir)
              .map((mark) => mark.toolUseId)
              .sort(),
          ).toEqual(commands.map((event) => event.itemId).sort());
          // Each approval comes before its command runs, so none is taken
          // for a Request on a running item.
          expect(requestsOnRunningItems).toEqual([]);
          await Effect.runPromise(
            adapter.respondToApprovalRequest(sessionId, second!.request.requestId, "allow"),
          );
          await watch.waitUntil("the second child's turn", () => childCompletions().length === 1);
          expect(childCompletions()[0]!.subagentId).toBe(second!.subagentId);
          expect(
            seen.some(
              (event) =>
                event._tag === "request.resolved" && event.requestId === first!.request.requestId,
            ),
          ).toBe(false);
          await Effect.runPromise(
            adapter.respondToApprovalRequest(sessionId, first!.request.requestId, "allow"),
          );
          await watch.waitUntil(
            "the first child's turn and every thread's final usage",
            () =>
              childCompletions().length === 2 &&
              [...model.children].every(
                (childId) => readLatestUsage(seen, childId)?.inputTokens === 600,
              ) &&
              readLatestUsage(seen, undefined)?.inputTokens === (version === "v1" ? 2_500 : 2_400),
          );
          const usage = seen.filter((event) => event._tag === "session.usage.updated");
          const children = usage.filter((event) => event.subagentId !== undefined);
          expect(new Set(children.map((event) => event.subagentId)).size).toBe(2);
          for (const childId of model.children) {
            expect(children.filter((event) => event.subagentId === childId).at(-1)!.usage).toEqual({
              inputTokens: 600,
              outputTokens: 20,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
            });
          }
          expect(usage.filter((event) => event.subagentId === undefined).at(-1)!.usage).toEqual({
            inputTokens: version === "v1" ? 2_500 : 2_400,
            outputTokens: version === "v1" ? 80 : 70,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          });
        } finally {
          await Effect.runPromise(adapter.stopSession(sessionId, "stopped"));
          await model.stop();
        }
      },
    );

    it("runs each command when the gate cannot write its mark, and warns nobody", async () => {
      const model = startMockModel("v1");
      const home = createScratchDir("gate-block");
      // A marks directory that does not exist, so the gate cannot write a mark.
      const marksDir = join(home, "does-not-exist", "marks");
      mkdirSync(join(home, "codex"));
      writeFileSync(join(home, "codex", "config.toml"), model.config);
      const adapter = makeCodexAdapter({ run: runProcess, appServer: spawnAppServer });
      const watch = createFixtureWatch();
      watch.record(adapter.events);
      const { seen } = watch;
      const sessionId = "0199e0e7-0000-7000-8000-00000000ff77";
      try {
        await Effect.runPromise(
          adapter.startSession(
            sessionId,
            { ...SESSION_SPEC, modelSelection: { model: "gpt-5.4", options: {} } },
            {
              ...buildContext(home),
              editMarks: {
                sessionMarksDir: marksDir,
                recordToolStart: () => {},
                recordProcessStart: () => {},
                recordProcessEnd: () => {},
                recordRequestOnRunningItem: () => {},
              },
              env: {
                PATH: process.env["PATH"] ?? "",
                HERCULE_CODEX_FIXTURE_KEY: "dummy-local-key",
              },
            },
          ),
        );
        await Effect.runPromise(adapter.sendInput(sessionId, { text: "Establish root history." }));
        await watch.waitUntil("first turn", () =>
          seen.some((event) => event._tag === "turn.completed"),
        );
        await Effect.runPromise(adapter.sendInput(sessionId, { text: "Spawn both children." }));
        // Each child's command asks for approval only after the gate's hook
        // ran, so an approval shows that the hook let the command through.
        await watch.waitUntil(
          "children ask approval",
          () =>
            seen.filter(
              (event) =>
                event._tag === "request.opened" &&
                event.subagentId !== undefined &&
                event.request.kind === "command_approval",
            ).length === 2,
        );
        expect(listWarnings(seen)).toEqual([]);
      } finally {
        await Effect.runPromise(adapter.stopSession(sessionId, "stopped"));
        await model.stop();
      }
    });
  },
);

/** Checks native whole-session, subtree and selective Stops with real nested subagents and Requests. */
describe.skipIf(binary === undefined)("Stop against real Codex subagents", () => {
  it.each([
    ["v1", "whole"],
    ["v2", "whole"],
    ["v1", "subtree"],
    ["v2", "subtree"],
    ["v1", "selective"],
    ["v2", "selective"],
    ["v1", "discovering-subtree"],
    ["v2", "discovering-subtree"],
  ] as const)("%s stops %s work while preserving unrelated work", async (version, target) => {
    const watch = createFixtureWatch();
    const model = startMockModel(version, {
      stopScenario: true,
      onWaitingChange: watch.recheckWaits,
    });
    const home = createScratchDir("native-stop");
    mkdirSync(join(home, "codex"));
    // V2 exposes delegation tools to subagents only for a V2 model preset.
    // A small local catalog makes that capability explicit for the fixture.
    const catalog = join(home, "codex", "model-catalog.json");
    if (version === "v2")
      writeFileSync(
        catalog,
        JSON.stringify({
          models: [
            {
              slug: "gpt-5.4",
              display_name: "Local fixture",
              description: "Local model fixture",
              supported_reasoning_levels: [],
              shell_type: "unified_exec",
              visibility: "list",
              supported_in_api: true,
              priority: 0,
              support_verbosity: false,
              truncation_policy: { mode: "tokens", limit: 10000 },
              experimental_supported_tools: [],
              base_instructions: "Complete the isolated fixture task.",
              multi_agent_version: "v2",
            },
          ],
        }),
      );
    writeFileSync(
      join(home, "codex", "config.toml"),
      `${version === "v2" ? `model_catalog_json = ${JSON.stringify(catalog)}\n` : ""}${model.config}`,
    );
    const delayed = createLines();
    let heldMetadata: { line: string; id: string; parentId: string } | undefined;
    // Codex can send the descendant's approval request before or after the
    // answer to the read of its metadata, so both are recorded on their own.
    const approvalThreadIds = new Set<string>();
    const adapter = makeCodexAdapter({
      appServer:
        target !== "discovering-subtree"
          ? spawnAppServer
          : (...args) => {
              const child = spawnAppServer(...args);
              const reads = new Set<string | number>();
              let rootId: string | undefined;
              void (async () => {
                try {
                  for await (const line of child.stdout) {
                    const frame = JSON.parse(line) as {
                      id?: string | number;
                      method?: string;
                      params?: { threadId?: string };
                      result?: { thread?: { id: string; parentThreadId?: string | null } };
                    };
                    const thread = frame.result?.thread;
                    rootId ??= thread?.id;
                    if (
                      frame.id !== undefined &&
                      reads.has(frame.id) &&
                      thread?.parentThreadId != null &&
                      thread.parentThreadId !== rootId
                    ) {
                      heldMetadata = { line, id: thread.id, parentId: thread.parentThreadId };
                      watch.recheckWaits();
                      continue;
                    }
                    if (
                      frame.method === "item/commandExecution/requestApproval" &&
                      frame.params?.threadId !== undefined
                    ) {
                      approvalThreadIds.add(frame.params.threadId);
                      watch.recheckWaits();
                    }
                    delayed.push(line);
                  }
                } finally {
                  delayed.end();
                }
              })();
              return {
                ...child,
                stdout: delayed.iterable,
                write: (line) => {
                  const frame = JSON.parse(line) as { id?: string | number; method?: string };
                  if (frame.method === "thread/read" && frame.id !== undefined) reads.add(frame.id);
                  child.write(line);
                },
              };
            },
      run: runProcess,
    });
    watch.record(adapter.events);
    const { seen } = watch;
    const sessionId = "0199e0e7-0000-7000-8000-00000000ff10";
    try {
      await Effect.runPromise(
        adapter.startSession(
          sessionId,
          { ...SESSION_SPEC, modelSelection: { model: "gpt-5.4", options: {} } },
          {
            ...buildContext(home),
            env: {
              PATH: process.env["PATH"] ?? "",
              HERCULE_CODEX_FIXTURE_KEY: "dummy-local-key",
            },
          },
        ),
      );
      await Effect.runPromise(adapter.sendInput(sessionId, { text: "Establish history." }));
      await watch.waitUntil("the first root turn", () =>
        seen.some((event) => event._tag === "turn.completed" && event.subagentId === undefined),
      );
      await Effect.runPromise(adapter.sendInput(sessionId, { text: "Spawn the tree." }));
      await watch.waitUntil(
        "the tree's approvals and the held root call",
        () =>
          (target === "discovering-subtree"
            ? heldMetadata !== undefined &&
              approvalThreadIds.has(heldMetadata.id) &&
              seen.filter((event) => event._tag === "request.opened").length === 2
            : seen.filter((event) => event._tag === "request.opened").length === 3) &&
          model.waitingChildren.size === 1,
      );
      const introduced = seen.filter((event) => event._tag === "subagent.started");
      const descendant =
        target === "discovering-subtree"
          ? { subagentId: heldMetadata!.id, parentSubagentId: heldMetadata!.parentId }
          : introduced.find((event) => event.parentSubagentId !== undefined)!;
      expect(descendant).toBeDefined();
      const branch = introduced.find((event) => event.subagentId === descendant.parentSubagentId)!;
      const sibling = introduced.find(
        (event) => event.parentSubagentId === undefined && event.subagentId !== branch.subagentId,
      )!;
      const subtree = target === "subtree" || target === "discovering-subtree";
      const stoppedIds =
        target === "whole"
          ? introduced.map((event) => event.subagentId)
          : subtree
            ? [branch.subagentId, descendant.subagentId]
            : [descendant.subagentId];
      await Effect.runPromise(
        adapter.interrupt(
          sessionId,
          target === "whole" ? undefined : subtree ? branch.subagentId : descendant.subagentId,
        ),
      );
      if (target === "discovering-subtree") {
        await watch.waitUntil("the branch's interrupted turn", () =>
          seen.some(
            (event) =>
              event._tag === "turn.completed" &&
              event.subagentId === branch.subagentId &&
              event.state === "interrupted",
          ),
        );
        expect(
          seen.filter(
            (event) =>
              event._tag === "subagent.started" && event.subagentId === descendant.subagentId,
          ),
        ).toEqual([]);
        delayed.push(heldMetadata!.line);
      }
      await watch.waitUntil("the stopped subagents' interrupted turns", () =>
        stoppedIds.every((id) =>
          seen.some(
            (event) =>
              event._tag === "turn.completed" &&
              event.subagentId === id &&
              event.state === "interrupted",
          ),
        ),
      );
      for (const request of seen
        .filter((event) => event._tag === "request.opened")
        .filter((event) => stoppedIds.includes(event.subagentId!))) {
        expect(
          seen.some(
            (event) =>
              event._tag === "request.resolved" &&
              event.requestId === request.request.requestId &&
              "decision" in event &&
              event.decision === "cancel",
          ),
        ).toBe(true);
      }
      if (target === "discovering-subtree") {
        const request = seen
          .filter((event) => event._tag === "request.opened")
          .find((event) => event.subagentId === descendant.subagentId)!;
        expect(request).toBeDefined();
        const completions = seen.filter(
          (event) => event._tag === "turn.completed" && event.subagentId === descendant.subagentId,
        ).length;
        await Effect.runPromise(
          adapter.respondToApprovalRequest(sessionId, request.request.requestId, "allow"),
        );
        expect(
          seen.filter(
            (event) =>
              event._tag === "turn.completed" && event.subagentId === descendant.subagentId,
          ),
        ).toHaveLength(completions);
      }
      if (target === "whole") {
        await watch.waitUntil("the root's interrupted turn", () =>
          seen.some(
            (event) =>
              event._tag === "turn.completed" &&
              event.subagentId === undefined &&
              event.state === "interrupted",
          ),
        );
      } else {
        expect(
          seen.filter(
            (event) => event._tag === "turn.completed" && event.subagentId === sibling.subagentId,
          ),
        ).toEqual([]);
        expect(
          seen.filter((event) => event._tag === "turn.completed" && event.subagentId === undefined),
        ).toHaveLength(1);
        const request = seen.find(
          (event) => event._tag === "request.opened" && event.subagentId === sibling.subagentId,
        )!;
        if (request._tag !== "request.opened")
          throw new Error("the sibling did not ask for approval");
        await Effect.runPromise(
          adapter.respondToApprovalRequest(sessionId, request.request.requestId, "allow"),
        );
        await watch.waitUntil("the sibling's completed turn", () =>
          seen.some(
            (event) =>
              event._tag === "turn.completed" &&
              event.subagentId === sibling.subagentId &&
              event.state === "completed",
          ),
        );
      }
      expect(await Effect.runPromise(adapter.listSessions)).toHaveLength(1);
    } finally {
      await Effect.runPromise(adapter.stopSession(sessionId, "stopped"));
      await model.stop();
    }
  });
});

/**
 * Checks an async question against a real Codex app-server: the tool, the
 * item it completes, the Request Hercule opens for it, and the answer Codex
 * hands to the model. The model is a local fixture, so no login is needed.
 */
describe.skipIf(binary === undefined)("a real Codex async question", () => {
  it("opens a Request, outlives its turn, and reaches the model as the user's answer", async () => {
    const title = "Which fixture should run next?";
    const model = startAsyncQuestionModel(title, ["Alpha", "Beta"]);
    const home = createScratchDir("async-question");
    mkdirSync(join(home, "codex"));
    const catalog = join(home, "codex", "model-catalog.json");
    writeFileSync(catalog, JSON.stringify(ASYNC_QUESTION_CATALOG));
    writeFileSync(
      join(home, "codex", "config.toml"),
      `model_catalog_json = ${JSON.stringify(catalog)}\n${model.config}`,
    );
    const adapter = makeCodexAdapter({ appServer: spawnAppServer, run: runProcess });
    const watch = createFixtureWatch();
    watch.record(adapter.events);
    const { seen } = watch;
    const sessionId = "0199e0e7-0000-7000-8000-00000000ff11";
    const completedTurns = () => seen.filter((event) => event._tag === "turn.completed").length;
    try {
      await Effect.runPromise(
        adapter.startSession(
          sessionId,
          { ...SESSION_SPEC, modelSelection: { model: "gpt-5.4", options: {} } },
          {
            ...buildContext(home),
            env: { PATH: process.env["PATH"] ?? "", HERCULE_CODEX_FIXTURE_KEY: "dummy-local-key" },
          },
        ),
      );
      await Effect.runPromise(adapter.sendInput(sessionId, { text: "Ask me something." }));
      await watch.waitUntil("the asking turn", () => completedTurns() === 1);

      const opened = seen.filter((event) => event._tag === "request.opened");
      expect(opened).toHaveLength(1);
      const request = opened[0]!.request;
      expect(request).toMatchObject({
        kind: "question",
        async: true,
        itemId: "call-async-question",
        detail: {
          questions: [
            {
              question: title,
              header: "Question",
              options: [{ label: "Alpha" }, { label: "Beta" }],
              multiSelect: false,
            },
          ],
        },
      });
      // The question's text reaches the stream once, although Codex streams no delta for it.
      expect(
        seen.flatMap((event) =>
          event._tag === "content.delta" && event.itemId === "call-async-question"
            ? [event.delta]
            : [],
        ),
      ).toEqual([`${title}\n- Alpha\n- Beta`]);
      // The asking turn is over, and the question is still open.
      expect(seen.filter((event) => event._tag === "request.resolved")).toEqual([]);

      await Effect.runPromise(
        adapter.respondToQuestion(
          sessionId,
          request.requestId,
          { Question: "Beta" },
          { model: "gpt-5.4", options: {} },
        ),
      );
      await watch.waitUntil("the answering turn", () => completedTurns() === 2);

      expect(seen.filter((event) => event._tag === "request.resolved")).toMatchObject([
        { requestId: request.requestId, answers: { Question: "Beta" } },
      ]);
      const shown = seen
        .filter((event) => event._tag === "item.completed" && event.kind === "user_message")
        .at(-1);
      expect(shown).toMatchObject({ detail: { text: `> ${title}\n\nBeta` } });
      // The model was shown the answer as a user message holding the reply envelope.
      const texts = model.bodies
        .at(-1)!
        .input.flatMap((item) =>
          item["role"] === "user"
            ? (item["content"] as Array<{ text?: string }>).map((part) => part.text ?? "")
            : [],
        );
      expect(texts.at(-1)).toBe(
        `<send_user_message_question_reply>\n${JSON.stringify([
          {
            answer: "Beta",
            question: title,
            questionItemId: JSON.stringify(["request_user_input_async", "call-async-question", 0]),
          },
        ])}\n</send_user_message_question_reply>`,
      );
    } finally {
      await Effect.runPromise(adapter.stopSession(sessionId, "stopped"));
      await model.stop();
    }
  });
});

const NO_USAGE = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

/** Proves accounting across a real process restart, including cancellation before a model completes. */
describe.skipIf(binary === undefined)("a real Codex child's usage after process restart", () => {
  it.each([
    ["v1", true],
    ["v2", true],
    ["v1", false],
    ["v2", false],
  ] as const)("%s counts only new calls with saved report=%s", async (version, saveReport) => {
    const watch = createFixtureWatch();
    const model = startMockModel(version, { onWaitingChange: watch.recheckWaits });
    const home = createScratchDir("usage-resume");
    mkdirSync(join(home, "codex"));
    writeFileSync(join(home, "codex", "config.toml"), model.config);
    const context: SessionStartContext = {
      ...buildContext(home),
      env: { PATH: process.env["PATH"] ?? "", HERCULE_CODEX_FIXTURE_KEY: "dummy-local-key" },
    };
    const sessionId = "0199e0e7-0000-7000-8000-00000000ff09";
    const spec: SessionSpec = {
      ...SESSION_SPEC,
      modelSelection: { model: "gpt-5.4", options: {} },
    };
    // `stopSession` returns as soon as it has signalled the app-server, not
    // when the process is gone. Codex lets only one process write a thread,
    // so resuming the thread while the old process is still ending fails
    // with "already has an active writer". A real restart has no old
    // process, so the test waits for each one to exit before it resumes.
    const spawned: Array<AppServerChild> = [];
    const spawnTracked: AppServerSpawn = (...args) => {
      const child = spawnAppServer(...args);
      spawned.push(child);
      return child;
    };
    let adapter = makeCodexAdapter({ appServer: spawnTracked, run: runProcess });
    watch.record(adapter.events);
    const { seen } = watch;
    const childCompletions = () =>
      seen.filter(
        (event): event is Extract<HarnessEvent, { _tag: "turn.completed" }> =>
          event._tag === "turn.completed" && event.subagentId !== undefined,
      );
    const rootCompletions = () =>
      seen.filter((event) => event._tag === "turn.completed" && event.subagentId === undefined);
    try {
      const binding = await Effect.runPromise(adapter.startSession(sessionId, spec, context));
      await Effect.runPromise(adapter.sendInput(sessionId, { text: "Establish history." }));
      await watch.waitUntil("the first root turn", () => rootCompletions().length === 1);
      await Effect.runPromise(adapter.sendInput(sessionId, { text: "Spawn children." }));
      await watch.waitUntil(
        "both children's approvals",
        () => seen.filter((event) => event._tag === "request.opened").length === 2,
      );
      for (const event of seen.filter((event) => event._tag === "request.opened")) {
        await Effect.runPromise(
          adapter.respondToApprovalRequest(sessionId, event.request.requestId, "allow"),
        );
      }
      await watch.waitUntil(
        "both children's and the second root turn, and each child's usage",
        () =>
          childCompletions().length === 2 &&
          rootCompletions().length === 2 &&
          seen
            .filter((event) => event._tag === "subagent.started")
            .every((event) => readLatestUsage(seen, event.subagentId)?.inputTokens === 600),
      );
      const carried = seen
        .filter((event) => event._tag === "subagent.started")
        .map((event) => {
          const report = seen
            .filter(
              (usage) =>
                usage._tag === "session.usage.updated" && usage.subagentId === event.subagentId,
            )
            .at(-1);
          expect(
            report?._tag === "session.usage.updated" ? report.usage?.inputTokens : undefined,
          ).toBe(600);
          expect(report?.raw).toBeDefined();
          return {
            subagentId: event.subagentId,
            ...(event.itemId === undefined ? {} : { itemId: event.itemId }),
            ...(saveReport ? { lastUsageReport: report!.raw! } : {}),
          };
        });
      const childId = carried[0]!.subagentId;
      await Effect.runPromise(adapter.stopSession(sessionId, "stopped"));
      await Promise.all(spawned.map((child) => child.exited));
      await watch.stopRecording();
      seen.length = 0;
      adapter = makeCodexAdapter({ appServer: spawnTracked, run: runProcess });
      watch.record(adapter.events);
      await Effect.runPromise(
        adapter.startSession(
          sessionId,
          {
            ...spec,
            continue: {
              nativeSessionId: binding.nativeSessionId,
              mode: "resume",
              subagents: carried,
            },
          },
          context,
        ),
      );
      model.scheduleFollowup(childId, true);
      await Effect.runPromise(adapter.sendInput(sessionId, { text: "Continue the known child." }));
      await watch.waitUntil(
        "the held child call and the root turn",
        () => model.waitingChildren.has(childId) && rootCompletions().length === 1,
      );
      await Effect.runPromise(adapter.interrupt(sessionId, childId));
      /** Returns the child's usage report for the native turn `turnId`, or undefined before one arrives. */
      const findChildUsageReport = (turnId: string) =>
        seen.find(
          (event) =>
            event._tag === "session.usage.updated" &&
            event.subagentId === childId &&
            (event.raw?.payload as { turnId?: string } | undefined)?.turnId === turnId,
        );
      await watch.waitUntil("the child's interrupted turn", () => childCompletions().length === 1);
      expect(childCompletions()[0]!.state).toBe("interrupted");
      // Codex does not always report usage for a turn it interrupted: on a
      // loaded machine the app-server sometimes sends no report at all, and
      // no amount of waiting brings one. So this requires no report, only
      // that a report, if one came, adds nothing: the child's earlier calls
      // must not be counted again.
      expect(readLatestUsage(seen, childId) ?? NO_USAGE).toEqual(NO_USAGE);
      model.scheduleFollowup(childId, false);
      await Effect.runPromise(
        adapter.sendInput(sessionId, { text: "Continue the child to completion." }),
      );
      // Codex reports a turn's usage in its own notification, which may
      // arrive after the turn's completion, so the test waits for both.
      await watch.waitUntil(
        "the child's completed turn and its usage",
        () =>
          childCompletions().length === 2 &&
          findChildUsageReport(childCompletions()[1]!.turnId) !== undefined,
      );
      // Without a saved report, the adapter learns a V1 child's earlier
      // total only from a usage report sent after the restart: Codex
      // replays none for a V1 child forked from a turn that had not ended.
      // When Codex also sent no report for the interrupted turn, the
      // completed turn's report is the first one, so it becomes the
      // baseline and counts nothing rather than counting old calls again.
      const baselineKnown =
        saveReport ||
        version === "v2" ||
        findChildUsageReport(childCompletions()[0]!.turnId) !== undefined;
      expect(readLatestUsage(seen, childId)).toEqual(
        baselineKnown
          ? { inputTokens: 300, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 }
          : NO_USAGE,
      );
      const introducedIds = seen
        .filter((event) => event._tag === "subagent.started")
        .map((event) => event.subagentId);
      expect(introducedIds.every((id) => carried.some((known) => known.subagentId === id))).toBe(
        true,
      );
      expect(new Set(introducedIds).size).toBe(introducedIds.length);
    } finally {
      await Effect.runPromise(adapter.stopSession(sessionId, "stopped"));
      await model.stop();
    }
  });
});
