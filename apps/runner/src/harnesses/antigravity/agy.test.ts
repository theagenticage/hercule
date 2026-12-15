/**
 * Tests how an `agy` process of an account is started and whose login it
 * uses: the command, the working folder and the environment, the sign-in over
 * ACP and how its failures are told apart, the check that the process uses the
 * account's own login, and the cleanup when the scope closes. A fake harness
 * (`fake-agy.testing.ts`) answers over the pipes behind a spawn, and it writes
 * the worker logs the way `agy` does. The real `agy` is never started.
 */
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import { TestClock } from "effect/testing";
import { AcpError } from "@hercule/acp";
import type { NewSessionRequest } from "@hercule/acp";
import { answerWith, readRecording } from "@hercule/acp/testing";
import { buildAdapterFailed } from "../adapter-error-builders";
import {
  AdapterFailed,
  HarnessLoginMissing,
  HarnessNotInstalled,
  ResumeTranscriptMissing,
} from "@hercule/protocol";
import { ANTIGRAVITY_VERSION } from "@hercule/home/version";
import type { AdapterError, ModelDescriptor } from "@hercule/protocol";
import { unobservedFolderProblems } from "../../folder-problems.testing";
import { makeRecordedFolders, sweepRecordedFolders } from "../../recorded-folders";
import type { Run } from "../process";
import { TerminalScreen } from "../terminal-screen";
import { cleanupHomes, createScratchHome, settle, waitUntil } from "../testing";
import {
  buildLoginCommand,
  checkAccountUsable,
  isQuotaError,
  openSignedInAgy,
  parseAgyErrorNotice,
  readAgyVersion,
  type AgyPurpose,
  type SignedInAgy,
} from "./agy";
import {
  BINARY,
  CONVERSATION,
  FILE_STORAGE_LINE,
  SSH_FILE_STORAGE_LINE,
  HELD_BY_GOOGLE_LINE,
  KEYRING_LINE,
  NETWORK_ERROR_LINE,
  NO_HANDLERS,
  PLAN_LABEL,
  buildContext,
  buildFakeAgy,
  createConversationFiles,
  createSignedInHome,
  refuse,
  type FakeAgy,
  type FakeAgyOptions,
} from "./fake-agy.testing";

/** The credential socket of the daemon that makes the folders in these tests. Nobody listens at it. */
const OWNER = "/tmp/hercule-test-owner.sock";

afterEach(() => {
  cleanupHomes();
});

/** The words `agy` answers `authenticate` with when it has no login it can use. */
const RUN_LOGIN_TEXT =
  "No browser is available here (this is a remote (SSH) session). Run `agy acp --login` to sign in.";
const RUN_LOGIN = refuse(-32603, RUN_LOGIN_TEXT);

/** A fake `agy` for a new signed-in Harness Home, and the home. */
const setUp = (options: FakeAgyOptions = {}): { readonly home: string; readonly fake: FakeAgy } => {
  const home = createSignedInHome();
  return { home, fake: buildFakeAgy(home, options) };
};

/** Runs the effect in a scope that closes when it ends, and returns what it failed with. */
const runAndReadFailure = (
  effect: Effect.Effect<unknown, AdapterError, Scope.Scope>,
): Promise<AdapterError> => Effect.runPromise(Effect.scoped(Effect.flip(effect)));

/**
 * Opens `agy` for the account in `home`. The process runs in `options.cwd`,
 * which is a folder that exists unless the test says otherwise.
 */
const open = (
  fake: FakeAgy,
  home: string,
  options: {
    readonly env?: Record<string, string>;
    readonly cwd?: string;
    readonly purpose?: AgyPurpose;
  } = {},
) =>
  openSignedInAgy(fake.spawn, buildContext(home, BINARY, options.env), BINARY, {
    cwd: options.cwd ?? createScratchHome("agy-work"),
    handlers: NO_HANDLERS,
    purpose: options.purpose ?? { kind: "probe" },
  });

/** Opens `agy` and returns the plan, closing the scope at the end. */
const openAndReadPlan = (fake: FakeAgy, home: string): Promise<string | undefined> =>
  Effect.runPromise(Effect.scoped(Effect.map(open(fake, home), (signedIn) => signedIn.planLabel)));

/** The folders the runner made in the Harness Home for a process's log. */
const listLogFolders = (home: string): ReadonlyArray<string> =>
  readdirSync(home).filter((name) => name.startsWith("hercule-log-"));

describe("a home with no login", () => {
  it("fails as not signed in and spawns nothing", async () => {
    const home = createScratchHome("agy");
    const fake = buildFakeAgy(home);

    const error = await runAndReadFailure(open(fake, home));

    expect(error).toBeInstanceOf(HarnessLoginMissing);
    expect(error.message).toBe("Antigravity is not signed in on this runner.");
    expect(fake.spawns).toHaveLength(0);
    expect(listLogFolders(home)).toEqual([]);
  });
});

describe("how the process is started", () => {
  const RUNNER_ENV = {
    PATH: "/usr/bin",
    HOME: "/home/runner",
    HERCULE_RUNNER: "runner-1",
    TMPDIR: "/var/folders/runner/T",
    GEMINI_API_KEY: "key",
    GOOGLE_APPLICATION_CREDENTIALS: "/etc/google.json",
    GOOGLE_CLOUD_PROJECT: "project",
    AGY_CONFIG: "/etc/agy",
    // The variables `agy` is given must win over the runner's own.
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "0",
    AGY_CLI_DISABLE_AUTO_UPDATE: "1",
    SSH_CONNECTION: "203.0.113.5 5000 203.0.113.9 22",
  };
  const AGY_ENV = {
    PATH: "/usr/bin",
    HOME: "/home/runner",
    HERCULE_RUNNER: "runner-1",
    TMPDIR: "/var/folders/runner/T",
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true",
    SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
  };

  it("runs the exact command in the working folder, with a log of its own in the Harness Home", async () => {
    const { home, fake } = setUp();
    const cwd = createScratchHome("agy-work");

    await Effect.runPromise(Effect.scoped(open(fake, home, { cwd })));

    const spawned = fake.spawns[0]!;
    expect(fake.spawns).toHaveLength(1);
    expect(spawned.command.slice(0, -1)).toEqual([
      BINARY,
      "acp",
      "--process-per-session",
      "--gemini-dir",
      home,
      "--app-data-dir",
      "antigravity-acp",
      "--log-file",
    ]);
    const logFile = spawned.command.at(-1)!;
    expect(logFile.startsWith(join(home, "hercule-log-"))).toBe(true);
    expect(logFile.endsWith("/agy.log")).toBe(true);
    expect(spawned.cwd).toBe(cwd);
  });

  it("gives the sign-in, the version command and a session the same environment: the runner's own agy settings and credentials dropped, the three variables set, and the runner's own TMPDIR also for the process that runs tools", async () => {
    const { home, fake } = setUp();
    const ctx = buildContext(home, BINARY, RUNNER_ENV);
    const versionEnvs: Array<Readonly<Record<string, string | undefined>>> = [];
    const run: Run = (_command, env) => {
      versionEnvs.push(env);
      return Effect.succeed({ code: 0, stdout: "1.5.15\n", stderr: "" });
    };

    await Effect.runPromise(
      Effect.scoped(
        openSignedInAgy(fake.spawn, ctx, BINARY, {
          cwd: createScratchHome("agy-work"),
          handlers: NO_HANDLERS,
          purpose: { kind: "probe" },
        }),
      ),
    );
    await Effect.runPromise(readAgyVersion(run, ctx, BINARY));
    const login = buildLoginCommand(ctx, BINARY, "sign-in");

    const { HERCULE_AGY_HOOK_RULES, ...sessionEnv } = fake.spawns[0]!.env;
    expect(HERCULE_AGY_HOOK_RULES).toBeDefined();
    expect(sessionEnv).toEqual(AGY_ENV);
    expect(versionEnvs).toEqual([AGY_ENV]);
    expect(login.env).toEqual(AGY_ENV);
  });
});

describe("what the process is opened for", () => {
  const SKIP_FLAG = "--dangerously-skip-permissions";
  const REQUEST = { cwd: "/work", mcpServers: [] };
  const GATEWAY_ENTRY = {
    name: "tools",
    url: "http://127.0.0.1:1/mcp",
    headers: [{ name: "Authorization", value: "Bearer token" }],
  };
  const FULL_ACCESS: AgyPurpose = { kind: "session", accessMode: "full-access", request: REQUEST };

  it("adds the skip-permissions flag for a session in full-access only", async () => {
    const modes = ["approval-required", "auto-accept-edits", "full-access"] as const;
    const commands: Array<ReadonlyArray<string>> = [];
    for (const accessMode of modes) {
      const { home, fake } = setUp();
      await Effect.runPromise(
        Effect.scoped(
          open(fake, home, { purpose: { kind: "session", accessMode, request: REQUEST } }),
        ),
      );
      commands.push(fake.spawns[0]!.command);
    }
    const { home, fake } = setUp();
    await Effect.runPromise(Effect.scoped(open(fake, home)));

    expect(commands.map((command) => command.includes(SKIP_FLAG))).toEqual([false, false, true]);
    expect(fake.spawns[0]!.command).not.toContain(SKIP_FLAG);
  });

  it("enforces required capabilities before authenticate and skips them when unused or probing", async () => {
    const noSysPrompt = setUp({ withoutSystemPromptCapability: true });
    const sysErr = await runAndReadFailure(
      open(noSysPrompt.fake, noSysPrompt.home, { purpose: FULL_ACCESS }),
    );
    expect(sysErr).toBeInstanceOf(AdapterFailed);
    expect(sysErr.message).toContain(`agy ${ANTIGRAVITY_VERSION}`);
    const sysMethods = noSysPrompt.fake.spawns[0]!.harness.received.map((m) => m.method);
    expect(sysMethods).toContain("initialize");
    expect(sysMethods).not.toContain("authenticate");
    expect(await openAndReadPlan(noSysPrompt.fake, noSysPrompt.home)).toBe(PLAN_LABEL);

    const noAddDirs = setUp({ withoutAdditionalDirectoriesCapability: true });
    const dirsErr = await runAndReadFailure(
      open(noAddDirs.fake, noAddDirs.home, {
        purpose: { ...FULL_ACCESS, request: { ...REQUEST, additionalDirectories: ["/skills"] } },
      }),
    );
    expect(dirsErr).toBeInstanceOf(AdapterFailed);
    expect(dirsErr.message).toContain("additionalDirectories");
    const dirMethods = noAddDirs.fake.spawns[0]!.harness.received.map((m) => m.method);
    expect(dirMethods).toContain("initialize");
    expect(dirMethods).not.toContain("authenticate");
    await Effect.runPromise(
      Effect.scoped(open(noAddDirs.fake, noAddDirs.home, { purpose: FULL_ACCESS })),
    );
    expect(noAddDirs.fake.spawns[1]!.harness.received.map((m) => m.method)).toContain(
      "authenticate",
    );

    const withServers: AgyPurpose = {
      ...FULL_ACCESS,
      request: { ...REQUEST, mcpServers: [GATEWAY_ENTRY] },
    };
    const noHttpMcp = setUp({ withoutHttpMcpCapability: true });
    const mcpErr = await runAndReadFailure(
      open(noHttpMcp.fake, noHttpMcp.home, { purpose: withServers }),
    );
    expect(mcpErr).toBeInstanceOf(AdapterFailed);
    expect(mcpErr.message).toContain("MCP servers over HTTP");
    const mcpMethods = noHttpMcp.fake.spawns[0]!.harness.received.map((m) => m.method);
    expect(mcpMethods).toContain("initialize");
    expect(mcpMethods).not.toContain("authenticate");
    await Effect.runPromise(
      Effect.scoped(open(noHttpMcp.fake, noHttpMcp.home, { purpose: FULL_ACCESS })),
    );
    expect(await openAndReadPlan(noHttpMcp.fake, noHttpMcp.home)).toBe(PLAN_LABEL);

    const signedOut = setUp({ scripts: { authenticate: RUN_LOGIN } });
    expect(
      await runAndReadFailure(open(signedOut.fake, signedOut.home, { purpose: FULL_ACCESS })),
    ).toBeInstanceOf(HarnessLoginMissing);
  });
});

describe("the login command", () => {
  it("signs in to the Harness Home on plain pipes, logging to a folder of its own that the login removes", () => {
    const home = createScratchHome("agy");

    const login = buildLoginCommand(buildContext(home), BINARY, "sign-in");

    const folder = login.scratchFolder!;
    expect(dirname(folder)).toBe(home);
    expect(folder.slice(home.length + 1).startsWith("hercule-log-")).toBe(true);
    expect(statSync(folder).mode & 0o777).toBe(0o700);
    expect(login.command).toEqual([
      BINARY,
      "acp",
      "--login",
      "--gemini-dir",
      home,
      "--app-data-dir",
      "antigravity-acp",
      "--log-file",
      join(folder, "agy.log"),
    ]);
    expect(login.endsAtExit).toBe(true);
    expect(login.terminal).toBeUndefined();
  });

  it("builds an interactive TUI login for business that drives menus through TerminalScreen and installs the validated gcp token once", async () => {
    const home = createScratchHome("agy-biz");
    const login = buildLoginCommand(buildContext(home), BINARY, "sign-in", "business");

    const folder = login.scratchFolder!;
    expect(dirname(folder)).toBe(home);
    expect(login.command).toEqual([BINARY, "--log-file", join(folder, "agy.log")]);
    expect(login.env.HOME).toBe(folder);
    expect(login.terminal).toEqual({ cols: 1000, rows: 40 });
    expect(login.endsAtExit).toBeUndefined();
    expect(login.urlPattern?.test("https://antigravity.google/terms")).toBe(false);
    expect(login.urlPattern?.test("https://accounts.google.com/o/oauth2/auth?x=1")).toBe(true);

    const screen = new TerminalScreen(1000);
    const written: Array<string> = [];
    const failures: Array<string> = [];
    const feed = (chunk: string) => {
      screen.feed(chunk);
      login.onScreen?.({
        lines: screen.readLines(),
        write: (text) => written.push(text),
        fail: (message) => failures.push(message),
      });
    };

    feed("Select login method:\r\n> 1. Google OAuth\r\n  2. Use a Google Cloud project\r\n");
    feed("\x1b[2A  1. Google OAuth\r\n> 2. Use a Google Cloud project\r\n");
    feed("Google Cloud sign-in method:\r\n> 1. Continue with Google Cloud\r\n");
    expect(written).toEqual(["\x1b[B", "\r", "\r"]);

    // Wrong highlighted billing option does not press Enter; highlighted Subscription does.
    feed("Select billing model:\r\n> 1. Pay as you go\r\n  2. Subscription\r\n");
    expect(written).toHaveLength(3);
    feed("\x1b[2A  1. Pay as you go\r\n> 2. Subscription\r\n");
    feed("Select subscription:\r\n> 1. Gemini Enterprise Plus\r\n");
    expect(written).toEqual(["\x1b[B", "\r", "\r", "\r", "\r"]);
    expect(failures).toEqual([]);

    const sourcePath = join(folder, ".gemini", "antigravity-cli", "antigravity-oauth-token");
    mkdirSync(dirname(sourcePath), { recursive: true });
    const finalToken = JSON.stringify({
      token: { access_token: "a", refresh_token: "r", expiry: "2030-01-01T00:00:00Z" },
      auth_method: "gcp",
      id_token_email: "work@example.com",
      project_id: "proj-1",
      region: "global",
      user_tier: "gcp-ge-plus-tier",
    });
    writeFileSync(sourcePath, finalToken);

    const completed = await Effect.runPromise(login.completeAfterCode!);
    expect(completed.ok).toBe(true);
    if (completed.ok) {
      await Effect.runPromise(completed.install());
    }
    expect(readFileSync(join(home, "antigravity-acp", "antigravity-oauth-token"), "utf8")).toBe(
      finalToken,
    );
    expect(login.refusal?.test("No licenses found. Please enter project ID manually.")).toBe(true);
  });

  it("refuses instead of silently picking when multiple Gemini Enterprise subscriptions are listed", () => {
    const home = createScratchHome("agy-biz-multi");
    const login = buildLoginCommand(buildContext(home), BINARY, "sign-in", "business");
    const written: Array<string> = [];
    const failures: Array<string> = [];

    login.onScreen?.({
      lines: [
        "Select subscription:",
        "> 1. Gemini Enterprise Standard (proj-a)",
        "  2. Gemini Enterprise Plus (proj-b)",
      ],
      write: (text) => written.push(text),
      fail: (message) => failures.push(message),
    });

    expect(written).toEqual([]);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain("multiple Gemini Enterprise subscriptions");
  });

  it("fails immediately when the scratch token path is a symlink instead of polling forever", async () => {
    const home = createScratchHome("agy-biz-link");
    const login = buildLoginCommand(buildContext(home), BINARY, "sign-in", "business");
    const sourcePath = join(
      login.scratchFolder!,
      ".gemini",
      "antigravity-cli",
      "antigravity-oauth-token",
    );
    mkdirSync(dirname(sourcePath), { recursive: true });
    const target = join(home, "elsewhere");
    writeFileSync(target, "{}");
    symlinkSync(target, sourcePath);

    const completed = await Effect.runPromise(login.completeAfterCode!);
    expect(completed.ok).toBe(false);
  });
});

describe("the login command's folder", () => {
  it("is recorded, so a sign-in that a crash cut short is swept at the next start", async () => {
    const home = createScratchHome("agy");
    const recordsDir = createScratchHome("agy-records");
    const ctx = {
      ...buildContext(home),
      recordedFolders: makeRecordedFolders(recordsDir, OWNER, unobservedFolderProblems),
    };

    const login = buildLoginCommand(ctx, BINARY, "sign-in");
    expect(readdirSync(recordsDir)).toHaveLength(1);
    await Effect.runPromise(sweepRecordedFolders(recordsDir, OWNER, unobservedFolderProblems));

    expect(existsSync(login.scratchFolder!)).toBe(false);
    expect(readdirSync(recordsDir)).toEqual([]);
  });
});

describe("the version", () => {
  const ranWith =
    (code: number, stdout: string): Run =>
    () =>
      Effect.succeed({ code, stdout, stderr: "" });
  const read = (run: Run) =>
    Effect.runPromise(readAgyVersion(run, buildContext("/homes/google-1"), BINARY));

  it("reads the bare version agy prints, and returns null when the command fails or prints nothing", async () => {
    let command: ReadonlyArray<string> = [];
    const version = await read((given, env) => {
      command = given;
      return ranWith(0, "1.5.15\n")(given, env);
    });

    expect(version).toBe("1.5.15");
    expect(command).toEqual([BINARY, "--version"]);
    expect(await read(ranWith(1, "1.5.15\n"))).toBeNull();
    expect(await read(ranWith(0, "  \n"))).toBeNull();
  });
});

describe("the plan", () => {
  it("reads the tier name in the authenticate reply and returns undefined when missing or malformed", async () => {
    const ok = setUp();
    expect(await openAndReadPlan(ok.fake, ok.home)).toBe(PLAN_LABEL);

    const malformed: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
      ["no tier", {}],
      ["a tier that is not an object", { _meta: { antigravity: { tier: "free" } } }],
      ["a tier with no name", { _meta: { antigravity: { tier: { id: "free-tier" } } } }],
      ["an empty name", { _meta: { antigravity: { tier: { name: "  " } } } }],
    ];
    for (const [label, reply] of malformed) {
      const { home, fake } = setUp({ scripts: { authenticate: answerWith(reply) } });
      expect(await openAndReadPlan(fake, home), label).toBeUndefined();
    }
  });
});

describe("checkAccountUsable", () => {
  const model: ModelDescriptor = {
    slug: "gemini-4-hydrogen",
    name: "Gemini 4 Hydrogen",
    imageInput: null,
    options: [],
  };
  const readCheckFailure = (
    plan: string | undefined,
    models: ReadonlyArray<ModelDescriptor>,
    isHeldByGoogle = false,
  ) => Option.getOrUndefined(Result.getFailure(checkAccountUsable(plan, models, isHeldByGoogle)));

  it("succeeds with plan and models, and distinguishes held-by-Google, missing-plan, and no-models failures", () => {
    expect(checkAccountUsable(PLAN_LABEL, [model], false)).toEqual(Result.succeed(PLAN_LABEL));

    const held = readCheckFailure(undefined, [model], true);
    expect(held).toBeInstanceOf(AdapterFailed);
    expect(held?.message).toBe(
      'Google is holding this account until it is verified ("Verify your account to continue."), so Antigravity cannot use it. Sign in to this Google account in a browser and follow Google\'s steps; Google explains them at https://support.google.com/accounts?p=al_alert. The sign-in in Hercule is fine and need not be repeated.',
    );

    expect(readCheckFailure(undefined, [model], false)?.message).toBe(
      "Antigravity reported no plan for this account, so it cannot be used. Check this runner's network, then sign in to this Google account in a browser to see whether Google asks for anything.",
    );

    const noModelsMsg =
      "Antigravity listed no models for this account. The runner may be offline, or Google may have refused the sign-in.";
    expect(readCheckFailure(PLAN_LABEL, [])?.message).toBe(noModelsMsg);
    expect(readCheckFailure(undefined, [], true)?.message).toBe(noModelsMsg);
  });
});

describe("a refused authenticate", () => {
  it("is not signed in when agy asks for the login and its log has no network error", async () => {
    const { home, fake } = setUp({ scripts: { authenticate: RUN_LOGIN } });

    const error = await runAndReadFailure(open(fake, home));

    expect(error).toBeInstanceOf(HarnessLoginMissing);
    expect(error.message).toBe("Antigravity is not signed in on this runner.");
  });

  it("authenticates with oauth-business and decodes the gcp-ge-plus-tier plan when the token file has auth_method gcp", async () => {
    const { home, fake } = setUp({
      scripts: {
        authenticate: answerWith({
          _meta: {
            antigravity: {
              tier: { name: "gcp-ge-plus-tier", id: "gcp-ge-plus-tier", upgradeUri: "" },
            },
          },
        }),
      },
    });
    writeFileSync(
      join(home, "antigravity-acp", "antigravity-oauth-token"),
      JSON.stringify({
        auth_method: "gcp",
        id_token_email: "work@example.com",
        user_tier: "gcp-ge-plus-tier",
      }),
    );

    const agy = await Effect.runPromise(Effect.scoped(open(fake, home)));

    expect(agy.planLabel).toBe("gcp-ge-plus-tier");
    expect(
      fake.spawns[0]!.harness.received.find((request) => request.method === "authenticate")?.params,
    ).toEqual({
      methodId: "oauth-business",
    });
  });

  it("treats oauth-business browser-unavailable refusal as not signed in when there is no network error", async () => {
    const { home, fake } = setUp({
      scripts: {
        authenticate: refuse(
          -32603,
          "No browser is available here (this is a remote (SSH) session, so the browser's sign-in redirect can't reach this machine). Use a Gemini API key or Gemini Enterprise Agent Platform instead.",
        ),
      },
    });
    writeFileSync(
      join(home, "antigravity-acp", "antigravity-oauth-token"),
      JSON.stringify({ auth_method: "gcp", id_token_email: "work@example.com" }),
    );

    const error = await runAndReadFailure(open(fake, home));

    expect(error).toBeInstanceOf(HarnessLoginMissing);
    expect(error.message).toBe("Antigravity is not signed in on this runner.");
  });

  it("classifies network errors only from exact worker log lines, not paths, middle of messages, or front log", async () => {
    const net = setUp({
      scripts: { authenticate: RUN_LOGIN },
      workerLogs: { authenticate: `${FILE_STORAGE_LINE}\n${NETWORK_ERROR_LINE}\n` },
    });
    const netErr = await runAndReadFailure(open(net.fake, net.home));
    expect(netErr).toBeInstanceOf(AdapterFailed);
    expect(netErr.message).toBe(
      "Antigravity could not reach Google to check the sign-in of this account. Check the network of this runner.",
    );

    for (const [label, message] of [
      ["inside a path", "read /tmp/keyringAuth: token validation failed due to network error/x"],
      [
        "in the middle of a message",
        "retry after keyringAuth: token validation failed due to network error",
      ],
    ] as const) {
      const { home, fake } = setUp({
        scripts: { authenticate: RUN_LOGIN },
        workerLogs: {
          authenticate: `${FILE_STORAGE_LINE}\nW1125 16:54:07.765336     286 files.go:9] ${message}`,
        },
      });
      expect(await runAndReadFailure(open(fake, home)), label).toBeInstanceOf(HarnessLoginMissing);
    }

    const front = setUp({
      scripts: { authenticate: RUN_LOGIN },
      frontLog: NETWORK_ERROR_LINE,
    });
    expect(await runAndReadFailure(open(front.fake, front.home)), "front log").toBeInstanceOf(
      HarnessLoginMissing,
    );
  });

  it("reports missing worker log or unrelated authenticate errors as AdapterFailed", async () => {
    const noLog = setUp({
      scripts: { authenticate: RUN_LOGIN },
      workerLogs: { authenticate: [] },
    });
    const noLogErr = await runAndReadFailure(open(noLog.fake, noLog.home));
    expect(noLogErr).toBeInstanceOf(AdapterFailed);
    expect(noLogErr.message).toBe(
      "Could not tell why Antigravity refused the sign-in of this account. Sign in again on this runner. If this keeps happening, check the runner's log.",
    );

    for (const [label, script] of [
      ["another error code with the same words", refuse(-32000, RUN_LOGIN_TEXT)],
      ["the same code with other words", refuse(-32603, "quota service unavailable")],
    ] as const) {
      const { home, fake } = setUp({ scripts: { authenticate: script } });
      const error = await runAndReadFailure(open(fake, home));
      expect(error, label).toBeInstanceOf(AdapterFailed);
      expect(error.message, label).toContain("Antigravity could not be started on this runner");
    }
  });
});

const NOT_THIS_ACCOUNT = `Antigravity did not confirm that it uses this account's own login, so Hercule does not use it. This build was tested with agy ${ANTIGRAVITY_VERSION}: if another version is installed, install the tested one on this runner.`;

describe("the sign that a process uses the account's own login", () => {
  it("passes when every worker log confirms file-based storage (force or SSH) and fails otherwise", async () => {
    for (const [label, logs] of [
      [
        "every worker log has it",
        { workerLogs: { authenticate: [FILE_STORAGE_LINE, `${FILE_STORAGE_LINE}\nmore`] } },
      ],
      ["SSH_CONNECTION reason", { workerLogs: { authenticate: SSH_FILE_STORAGE_LINE } }],
    ] as const) {
      const { home, fake } = setUp(logs);
      expect(await openAndReadPlan(fake, home), label).toBe(PLAN_LABEL);
    }

    const failingCases: ReadonlyArray<readonly [string, FakeAgyOptions]> = [
      ["there is no worker log", { workerLogs: { authenticate: [] } }],
      ["the only worker log lacks it", { workerLogs: { authenticate: KEYRING_LINE } }],
      [
        "one of two worker logs lacks it",
        { workerLogs: { authenticate: [FILE_STORAGE_LINE, KEYRING_LINE] } },
      ],
      [
        "only the log of the front process has it",
        { workerLogs: { authenticate: [] }, frontLog: FILE_STORAGE_LINE },
      ],
      [
        "the phrase is only inside a longer line, such as a path",
        {
          workerLogs: {
            authenticate:
              "I1125 16:54:06.115838      87 files.go:9] opened /tmp/Using file-based token storage because SSH session detected/x",
          },
        },
      ],
      [
        "the phrase is in the middle of a message",
        {
          workerLogs: {
            authenticate:
              "I1125 16:54:06.115838      87 files.go:9] note: Using file-based token storage because SSH session detected",
          },
        },
      ],
      [
        "the line has no log header",
        {
          workerLogs: {
            authenticate: "Using file-based token storage because SSH session detected",
          },
        },
      ],
      [
        "the phrase is followed by more text on its line",
        {
          workerLogs: {
            authenticate: `${FILE_STORAGE_LINE} (not really)`,
          },
        },
      ],
      [
        "the front process has it and the only worker does not",
        { workerLogs: { authenticate: KEYRING_LINE }, frontLog: FILE_STORAGE_LINE },
      ],
    ];

    for (const [label, logs] of failingCases) {
      const { home, fake } = setUp(logs);
      const error = await runAndReadFailure(open(fake, home));
      expect(error, label).toBeInstanceOf(AdapterFailed);
      expect(error.message, label).toBe(NOT_THIS_ACCOUNT);
    }
  });
});

describe("opening a conversation", () => {
  const keepNothing = () => Effect.void;

  /** Opens `agy`, runs `use` on it, and returns what `use` returned or failed with. */
  const withSignedIn = <A, E>(
    fake: FakeAgy,
    home: string,
    use: (signedIn: SignedInAgy) => Effect.Effect<A, E>,
  ) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          return yield* Effect.result(use(yield* open(fake, home)));
        }),
      ),
    );

  it("starts a new conversation and returns its id and settings", async () => {
    const { home, fake } = setUp();

    const result = await withSignedIn(fake, home, (signedIn) =>
      signedIn.newConversation(keepNothing),
    );

    expect(Result.isSuccess(result) && result.success.id).toBe(CONVERSATION);
    expect(Result.isSuccess(result) && result.success.settings.configOptions).not.toEqual([]);
  });

  it("resumes the conversation asked for and returns its id and settings", async () => {
    const { home, fake } = setUp();
    createConversationFiles(home, CONVERSATION);

    const result = await withSignedIn(fake, home, (signedIn) =>
      signedIn.resumeConversation(CONVERSATION),
    );

    expect(Result.isSuccess(result) && result.success.id).toBe(CONVERSATION);
    expect(Result.isSuccess(result) && result.success.settings.configOptions).not.toEqual([]);
  });

  it("sends the request of the session's purpose to session/new, and the same request with the id to session/resume and session/fork", async () => {
    const { home, fake } = setUp({ withForkCapability: true });
    createConversationFiles(home, CONVERSATION);
    const request = {
      cwd: "/work",
      additionalDirectories: ["/skills"],
      mcpServers: [],
      meta: { antigravity: { systemPrompt: { append: "Be brief." } } },
    };
    const purpose: AgyPurpose = { kind: "session", accessMode: "full-access", request };

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const signedIn = yield* open(fake, home, { purpose });
          yield* signedIn.newConversation();
          yield* signedIn.resumeConversation(CONVERSATION);
          yield* signedIn.forkConversation(CONVERSATION);
        }),
      ),
    );

    const sent = fake.spawns[0]!.harness.received;
    const params = (method: string) => sent.find((message) => message.method === method)?.params;
    const sentRequest = {
      cwd: "/work",
      mcpServers: [],
      additionalDirectories: ["/skills"],
      _meta: request.meta,
    };
    expect(params("session/new")).toEqual(sentRequest);
    expect(params("session/resume")).toEqual({ ...sentRequest, sessionId: CONVERSATION });
    expect(params("session/fork")).toEqual({ ...sentRequest, sessionId: CONVERSATION });
  });

  it("sends only the working folder and no MCP server for a probe", async () => {
    const { home, fake } = setUp();
    const cwd = createScratchHome("agy-probe-work");

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const signedIn = yield* open(fake, home, { cwd });
          yield* signedIn.newConversation();
        }),
      ),
    );

    expect(
      fake.spawns[0]!.harness.received.find((message) => message.method === "session/new")?.params,
    ).toEqual({ cwd, mcpServers: [] });
  });

  it("says whether Google holds the account, and does not fail for it", async () => {
    const plain = setUp();
    const held = setUp({
      workerLogs: { "session/new": [`${FILE_STORAGE_LINE}\n${HELD_BY_GOOGLE_LINE}`] },
    });
    const lookalike = setUp({
      workerLogs: {
        "session/new": [`${FILE_STORAGE_LINE}\nread /tmp/"reason": "VALIDATION_REQUIREDX"`],
      },
    });
    const isHeld = async ({ home, fake }: typeof plain) => {
      const result = await withSignedIn(fake, home, (signedIn) =>
        signedIn.newConversation(keepNothing),
      );
      return Result.isSuccess(result) && result.success.isHeldByGoogle;
    };

    expect(await isHeld(plain)).toBe(false);
    expect(await isHeld(held)).toBe(true);
    expect(await isHeld(lookalike)).toBe(false);
  });

  it("maps missing transcripts, unsupported fork, auth required, and other refusals cleanly", async () => {
    const missingResume = setUp();
    const res1 = await withSignedIn(missingResume.fake, missingResume.home, (s) =>
      s.resumeConversation(CONVERSATION),
    );
    expect(Result.isFailure(res1) && res1.failure, "missing resume").toBeInstanceOf(
      ResumeTranscriptMissing,
    );

    const missingFork = setUp({ withForkCapability: true });
    const res2 = await withSignedIn(missingFork.fake, missingFork.home, (s) =>
      s.forkConversation(CONVERSATION),
    );
    expect(Result.isFailure(res2) && res2.failure, "missing fork").toBeInstanceOf(
      ResumeTranscriptMissing,
    );

    const noForkCap = setUp();
    createConversationFiles(noForkCap.home, CONVERSATION);
    const res3 = await withSignedIn(noForkCap.fake, noForkCap.home, (s) =>
      s.forkConversation(CONVERSATION),
    );
    expect(Result.isFailure(res3) && res3.failure, "no fork cap").toBeInstanceOf(AdapterFailed);
    expect(Result.isFailure(res3) && res3.failure.message).toContain("fork");
    expect(
      noForkCap.fake.spawns[0]!.harness.received.some((m) => m.method === "session/fork"),
    ).toBe(false);

    const authReq = setUp({
      scripts: { "session/new": refuse(-32000, "Authentication required") },
    });
    const res4 = await withSignedIn(authReq.fake, authReq.home, (s) =>
      s.newConversation(keepNothing),
    );
    expect(Result.isFailure(res4) && res4.failure, "auth required").toBeInstanceOf(
      HarnessLoginMissing,
    );

    const otherErr = setUp({ scripts: { "session/resume": refuse(-32603, "Internal error") } });
    const res5 = await withSignedIn(otherErr.fake, otherErr.home, (s) =>
      s.resumeConversation(CONVERSATION),
    );
    expect(Result.isFailure(res5) && res5.failure, "other refusal").toBeInstanceOf(AcpError);
  });

  it("verifies the conversation worker's login, hands over the id before checking, and isolates refused resumes", async () => {
    for (const [method, open_] of [
      ["session/new", "newConversation"],
      ["session/resume", "resumeConversation"],
    ] as const) {
      const { home, fake } = setUp({ workerLogs: { [method]: [] } });
      createConversationFiles(home, CONVERSATION);
      const result = await withSignedIn(fake, home, (s) =>
        open_ === "newConversation"
          ? s.newConversation(keepNothing)
          : s.resumeConversation(CONVERSATION),
      );
      expect(Result.isFailure(result) && result.failure, method).toBeInstanceOf(AdapterFailed);
      expect(Result.isFailure(result) && result.failure.message, method).toBe(NOT_THIS_ACCOUNT);
    }

    const newKept: Array<string> = [];
    const newBad = setUp({ workerLogs: { "session/new": KEYRING_LINE } });
    const newBadRes = await withSignedIn(newBad.fake, newBad.home, (s) =>
      s.newConversation((id) => Effect.sync(() => void newKept.push(id))),
    );
    expect(newKept).toEqual([CONVERSATION]);
    expect(Result.isFailure(newBadRes) && newBadRes.failure.message).toBe(NOT_THIS_ACCOUNT);

    const resumeKept: Array<string> = [];
    const resumeBad = setUp({ workerLogs: { "session/resume": KEYRING_LINE } });
    createConversationFiles(resumeBad.home, CONVERSATION);
    const resumeBadRes = await withSignedIn(resumeBad.fake, resumeBad.home, (s) =>
      s.resumeConversation(CONVERSATION, (id) => Effect.sync(() => void resumeKept.push(id))),
    );
    expect(resumeKept).toEqual([CONVERSATION]);
    expect(Result.isFailure(resumeBadRes) && resumeBadRes.failure.message).toBe(NOT_THIS_ACCOUNT);

    const keepFail = setUp();
    const keepFailRes = await withSignedIn(keepFail.fake, keepFail.home, (s) =>
      s.newConversation(() => Effect.fail(buildAdapterFailed("No room."))),
    );
    expect(Result.isFailure(keepFailRes) && keepFailRes.failure.message).toBe("No room.");

    // A refused resume starts a worker and logs, as the real agy does.
    const refusedThenNew = setUp({ workerLogs: { "session/new": [] } });
    const r = await withSignedIn(refusedThenNew.fake, refusedThenNew.home, (s) =>
      Effect.gen(function* () {
        yield* Effect.ignore(s.resumeConversation(CONVERSATION));
        return yield* s.newConversation(keepNothing);
      }),
    );
    expect(Result.isFailure(r) && r.failure.message).toBe(NOT_THIS_ACCOUNT);
  });
});

describe("a process that cannot be started", () => {
  it("maps spawn errors (ENOENT, missing cwd, other) and surfaces truncated stderr on early exit", async () => {
    const enoent = setUp({
      throws: Object.assign(new Error("spawn failed"), { code: "ENOENT" }),
    });
    const enoentErr = await runAndReadFailure(open(enoent.fake, enoent.home));
    expect(enoentErr).toBeInstanceOf(HarnessNotInstalled);
    expect(enoentErr.message).toBe("Antigravity is not installed on this runner.");
    expect(listLogFolders(enoent.home)).toEqual([]);

    const perm = setUp({ throws: new Error("permission denied") });
    const permErr = await runAndReadFailure(open(perm.fake, perm.home));
    expect(permErr).toBeInstanceOf(AdapterFailed);
    expect(permErr.message).toBe(
      "Antigravity could not be started on this runner: permission denied.",
    );

    // With the folder gone, ENOENT may be about the folder, so it does not show the binary is missing.
    const badCwd = setUp({
      throws: Object.assign(new Error("spawn failed"), { code: "ENOENT" }),
    });
    const badCwdErr = await runAndReadFailure(
      open(badCwd.fake, badCwd.home, { cwd: "/nonexistent/work-folder" }),
    );
    expect(badCwdErr).toBeInstanceOf(AdapterFailed);
    expect(badCwdErr.message).toContain("could not be started");

    const endOnInit = {
      initialize: (_call: unknown, harness: { end: () => void }) => {
        harness.end();
        return [];
      },
    };
    const earlyExit = setUp({
      scripts: endOnInit,
      stderrLines: ["", "panic: could not open the database", "goroutine 1 [running]:"],
    });
    const earlyErr = await runAndReadFailure(open(earlyExit.fake, earlyExit.home));
    expect(earlyErr).toBeInstanceOf(AdapterFailed);
    expect(earlyErr.message).toContain("Antigravity could not be started on this runner");
    expect(earlyErr.message).toContain("panic: could not open the database goroutine 1 [running]:");
    expect(earlyExit.fake.spawns[0]!.hasExited).toBe(true);
    expect(listLogFolders(earlyExit.home)).toEqual([]);

    const longStderr = setUp({ scripts: endOnInit, stderrLines: ["x".repeat(5_000)] });
    const longErr = await runAndReadFailure(open(longStderr.fake, longStderr.home));
    expect(longErr.message).toContain("…");
    expect(longErr.message.length).toBeLessThan(1_000);
  });

  it("does not wait for good for a stderr that a descendant of the process holds open", async () => {
    const { home, fake } = setUp({
      scripts: {
        initialize: (_call, harness) => {
          harness.end();
          return [];
        },
      },
      stderrLines: ["panic: could not open the database"],
      holdStderrOpen: true,
    });

    const error = await Effect.runPromise(
      Effect.gen(function* () {
        const opening = yield* Effect.forkChild(Effect.scoped(Effect.flip(open(fake, home))));
        yield* Effect.promise(() => waitUntil("exited", () => fake.spawns[0]?.hasExited === true));
        yield* Effect.promise(settle);
        yield* TestClock.adjust(Duration.seconds(1));
        return yield* Fiber.join(opening);
      }).pipe(Effect.provide(TestClock.layer())),
    );

    expect(error).toBeInstanceOf(AdapterFailed);
    expect(error.message).toContain("panic: could not open the database");
  });
});

describe("closing the scope", () => {
  it("closes the connection, stops the process and waits for its exit, then removes the log folder", async () => {
    const { home, fake } = setUp();
    const scope = Effect.runSync(Scope.make());

    const signedIn = await Effect.runPromise(
      Effect.provideService(open(fake, home), Scope.Scope, scope),
    );

    const spawned = fake.spawns[0]!;
    expect(spawned.signals).toEqual([]);
    expect(spawned.hasExited).toBe(false);
    expect(listLogFolders(home)).toHaveLength(1);

    await Effect.runPromise(Scope.close(scope, Exit.void));

    expect(spawned.signals).toEqual(["SIGTERM"]);
    expect(spawned.hasExited).toBe(true);
    expect(listLogFolders(home)).toEqual([]);
    expect(await Effect.runPromise(signedIn.connection.awaitClosed)).toBeInstanceOf(AcpError);
  });

  it.skipIf(process.getuid?.() === 0)(
    "logs a record that cannot be removed with its folder, and still removes the folder",
    async () => {
      const { home, fake } = setUp();
      const recordsDir = createScratchHome("agy-records");
      const ctx = {
        ...buildContext(home),
        recordedFolders: makeRecordedFolders(recordsDir, OWNER, unobservedFolderProblems),
      };
      const scope = Effect.runSync(Scope.make());
      await Effect.runPromise(
        Effect.provideService(
          openSignedInAgy(fake.spawn, ctx, BINARY, {
            cwd: createScratchHome("agy-work"),
            handlers: NO_HANDLERS,
            purpose: { kind: "probe" },
          }),
          Scope.Scope,
          scope,
        ),
      );
      const warnings: Array<string> = [];
      const logger = Logger.make<unknown, void>((options) => {
        if (options.logLevel === "Warn") warnings.push(String(options.message));
      });

      // The record's folder cannot be changed, so removing a record fails.
      chmodSync(recordsDir, 0o500);
      try {
        await Effect.runPromise(
          Scope.close(scope, Exit.void).pipe(Effect.provide(Logger.layer([logger]))),
        );
      } finally {
        chmodSync(recordsDir, 0o700);
      }

      expect(listLogFolders(home)).toEqual([]);
      expect(
        warnings.filter((line) => line.includes("could not remove the record of")),
      ).toHaveLength(1);
    },
  );

  it("leaves the log folder of a crashed runner for the next start to remove, and nothing else", async () => {
    const { home, fake } = setUp();
    const recordsDir = createScratchHome("agy-records");
    const ctx = {
      ...buildContext(home),
      recordedFolders: makeRecordedFolders(recordsDir, OWNER, unobservedFolderProblems),
    };
    // The folder of a process this runner never made, with a name that fits the pattern.
    const strangerLog = join(home, "hercule-log-someoneelse");
    mkdirSync(strangerLog);
    const scope = Effect.runSync(Scope.make());
    await Effect.runPromise(
      Effect.provideService(
        openSignedInAgy(fake.spawn, ctx, BINARY, {
          cwd: createScratchHome("agy-work"),
          handlers: NO_HANDLERS,
          purpose: { kind: "probe" },
        }),
        Scope.Scope,
        scope,
      ),
    );
    const logFolder = join(
      home,
      listLogFolders(home).find((name) => name !== "hercule-log-someoneelse")!,
    );
    expect(readdirSync(recordsDir)).toHaveLength(1);

    // The runner crashes here: its scope never closes. The next start sweeps.
    await Effect.runPromise(sweepRecordedFolders(recordsDir, OWNER, unobservedFolderProblems));

    expect(existsSync(logFolder)).toBe(false);
    expect(existsSync(strangerLog)).toBe(true);
    expect(readdirSync(recordsDir)).toEqual([]);
    await Effect.runPromise(Scope.close(scope, Exit.void));
  });

  it("does the same when the start fails", async () => {
    const { home, fake } = setUp({ workerLogs: { authenticate: [] } });

    await runAndReadFailure(open(fake, home));

    expect(fake.spawns[0]!.signals).toEqual(["SIGTERM"]);
    expect(fake.spawns[0]!.hasExited).toBe(true);
    expect(listLogFolders(home)).toEqual([]);
  });

  it("does the same when the start is interrupted", async () => {
    // agy never answers authenticate.
    const { home, fake } = setUp({ scripts: { authenticate: () => [] } });

    const fiber = Effect.runFork(Effect.scoped(open(fake, home)));
    await waitUntil(
      "received authenticate",
      () =>
        fake.spawns[0]?.harness.received.some((message) => message.method === "authenticate") ===
        true,
    );
    expect(listLogFolders(home)).toHaveLength(1);
    await Effect.runPromise(Fiber.interrupt(fiber));

    expect(fake.spawns[0]!.signals).toEqual(["SIGTERM"]);
    expect(fake.spawns[0]!.hasExited).toBe(true);
    expect(listLogFolders(home)).toEqual([]);
  });
});

describe("the files of the Harness Home that Hercule owns", () => {
  const SESSION: AgyPurpose = {
    kind: "session",
    accessMode: "approval-required",
    request: { cwd: "/work", mcpServers: [] },
  };
  const REMOVED = [
    ["antigravity-acp", "settings.json"],
    ["config", "plugins"],
    ["config", "plugins.json"],
    [".", "skills"],
    ["config", "skills"],
    ["antigravity-acp", "skills"],
    ["config", "skills.json"],
    [".", "GEMINI.md"],
    [".", "AGENTS.md"],
    ["config", "GEMINI.md"],
    ["config", "AGENTS.md"],
    ["config", "rules"],
  ] as const;
  const MCP_CONFIG = (home: string) => join(home, "config", "mcp_config.json");

  it("removes every Harness Home entry as file, symlink, folder, or folder symlink while leaving symlink targets intact", async () => {
    const fileRun = setUp();
    for (const [folder, name] of REMOVED) {
      mkdirSync(join(fileRun.home, folder), { recursive: true });
      writeFileSync(join(fileRun.home, folder, name), "{}");
    }
    await Effect.runPromise(Effect.scoped(open(fileRun.fake, fileRun.home, { purpose: SESSION })));
    for (const [folder, name] of REMOVED) {
      expect(existsSync(join(fileRun.home, folder, name)), `file:${folder}/${name}`).toBe(false);
    }

    const fileLinkRun = setUp();
    const fileTargets: Array<string> = [];
    for (const [i, [folder, name]] of REMOVED.entries()) {
      const target = join(createScratchHome(`agy-target-${i}`), name);
      writeFileSync(target, "{}");
      fileTargets.push(target);
      mkdirSync(join(fileLinkRun.home, folder), { recursive: true });
      symlinkSync(target, join(fileLinkRun.home, folder, name));
    }
    await Effect.runPromise(
      Effect.scoped(open(fileLinkRun.fake, fileLinkRun.home, { purpose: SESSION })),
    );
    for (const [i, [folder, name]] of REMOVED.entries()) {
      expect(existsSync(join(fileLinkRun.home, folder, name)), `symlink:${folder}/${name}`).toBe(
        false,
      );
      expect(readFileSync(fileTargets[i]!, "utf8"), `symlink-target:${folder}/${name}`).toBe("{}");
    }

    const dirRun = setUp();
    for (const [folder, name] of REMOVED) {
      mkdirSync(join(dirRun.home, folder, name, "inner"), { recursive: true });
      writeFileSync(join(dirRun.home, folder, name, "inner", "file"), "x");
    }
    await Effect.runPromise(Effect.scoped(open(dirRun.fake, dirRun.home, { purpose: SESSION })));
    for (const [folder, name] of REMOVED) {
      expect(existsSync(join(dirRun.home, folder, name)), `dir:${folder}/${name}`).toBe(false);
    }

    const dirLinkRun = setUp();
    const dirTargets: Array<string> = [];
    for (const [i, [folder, name]] of REMOVED.entries()) {
      const target = createScratchHome(`agy-dir-target-${i}`);
      writeFileSync(join(target, "file"), "x");
      dirTargets.push(target);
      mkdirSync(join(dirLinkRun.home, folder), { recursive: true });
      symlinkSync(target, join(dirLinkRun.home, folder, name));
    }
    await Effect.runPromise(
      Effect.scoped(open(dirLinkRun.fake, dirLinkRun.home, { purpose: SESSION })),
    );
    for (const [i, [folder, name]] of REMOVED.entries()) {
      expect(existsSync(join(dirLinkRun.home, folder, name)), `dirlink:${folder}/${name}`).toBe(
        false,
      );
      expect(
        readFileSync(join(dirTargets[i]!, "file"), "utf8"),
        `dirlink-target:${folder}/${name}`,
      ).toBe("x");
    }
  });

  it("resets mcp_config.json and hooks.json for sessions and probes, replacing symlinks without touching targets", async () => {
    const { home, fake } = setUp();
    mkdirSync(join(home, "config"));
    writeFileSync(MCP_CONFIG(home), '{"mcpServers":{"x":{"url":"http://x"}}}');
    await Effect.runPromise(Effect.scoped(open(fake, home, { purpose: SESSION })));
    expect(readFileSync(MCP_CONFIG(home), "utf8")).toBe("");

    const target = join(createScratchHome("agy-target"), "mcp.json");
    writeFileSync(target, "{}");
    rmSync(MCP_CONFIG(home));
    symlinkSync(target, MCP_CONFIG(home));
    await Effect.runPromise(Effect.scoped(open(fake, home, { purpose: SESSION })));
    expect(lstatSync(MCP_CONFIG(home)).isFile()).toBe(true);
    expect(readFileSync(MCP_CONFIG(home), "utf8")).toBe("");
    expect(readFileSync(target, "utf8")).toBe("{}");

    const fresh = setUp();
    await Effect.runPromise(Effect.scoped(open(fresh.fake, fresh.home, { purpose: SESSION })));
    expect(readFileSync(MCP_CONFIG(fresh.home), "utf8")).toBe("");
    expect(readdirSync(join(fresh.home, "config")).sort()).toEqual([
      "hooks.json",
      "mcp_config.json",
    ]);

    const probe = setUp();
    mkdirSync(join(probe.home, "config"));
    writeFileSync(join(probe.home, "config", "hooks.json"), "{}");
    writeFileSync(MCP_CONFIG(probe.home), "{}");
    await Effect.runPromise(Effect.scoped(open(probe.fake, probe.home)));
    expect(readFileSync(join(probe.home, "config", "hooks.json"), "utf8")).toContain("PreToolUse");
    expect(readFileSync(MCP_CONFIG(probe.home), "utf8")).toBe("");
  });

  it("refuses to start without spawning when home/config is a symlink or a folder blocks an owned file", async () => {
    const linkedConfig = setUp();
    const outside = createScratchHome("agy-outside");
    writeFileSync(join(outside, "mcp_config.json"), "{}");
    symlinkSync(outside, join(linkedConfig.home, "config"));
    const cfgErr = await runAndReadFailure(
      open(linkedConfig.fake, linkedConfig.home, { purpose: SESSION }),
    );
    expect(cfgErr._tag).toBe("AdapterFailed");
    expect(cfgErr.message).toContain(join(linkedConfig.home, "config"));
    expect(cfgErr.message).toContain("link");
    expect(readdirSync(outside)).toEqual(["mcp_config.json"]);
    expect(readFileSync(join(outside, "mcp_config.json"), "utf8")).toBe("{}");
    expect(linkedConfig.fake.spawns).toHaveLength(0);

    const linkedHome = setUp();
    const link = join(createScratchHome("agy-link"), "home");
    symlinkSync(linkedHome.home, link);
    const homeErr = await runAndReadFailure(open(linkedHome.fake, link));
    expect(homeErr.message).toContain(link);
    expect(linkedHome.fake.spawns).toHaveLength(0);

    const hooksDir = setUp();
    mkdirSync(join(hooksDir.home, "config", "hooks.json"), { recursive: true });
    const hooksErr = await runAndReadFailure(
      open(hooksDir.fake, hooksDir.home, { purpose: SESSION }),
    );
    expect(hooksErr.message).toContain(join(hooksDir.home, "config", "hooks.json"));
    expect(hooksErr.message).toContain(
      "is a folder, and Hercule needs a file there. Remove the folder",
    );
    expect(hooksDir.fake.spawns).toHaveLength(0);

    const mcpDir = setUp();
    mkdirSync(join(MCP_CONFIG(mcpDir.home), "inner"), { recursive: true });
    const mcpErr = await runAndReadFailure(open(mcpDir.fake, mcpDir.home, { purpose: SESSION }));
    expect(mcpErr._tag).toBe("AdapterFailed");
    expect(mcpErr.message).toContain("mcp_config.json");
    expect(
      readdirSync(join(mcpDir.home, "config")).filter((name) => name.endsWith(".tmp")),
    ).toEqual([]);
    expect(mcpDir.fake.spawns).toHaveLength(0);
  });
});

describe("the pre-tool hook of a session", () => {
  const SESSION: AgyPurpose = {
    kind: "session",
    accessMode: "approval-required",
    request: { cwd: "/work", mcpServers: [] },
  };
  interface HooksFile {
    readonly hercule: {
      readonly PreToolUse: ReadonlyArray<{
        readonly matcher: string;
        readonly hooks: ReadonlyArray<{ readonly command: string }>;
      }>;
    };
  }
  const HOOKS_FILE = (home: string) => join(home, "config", "hooks.json");

  /** Starts a session for the account in `home`, and returns what the spawned `agy` was given. */
  const startSession = async (home: string, sessionMarksDir: string | null) => {
    const fake = buildFakeAgy(home);
    const ctx = buildContext(home);
    await Effect.runPromise(
      Effect.scoped(
        openSignedInAgy(
          fake.spawn,
          sessionMarksDir === null
            ? ctx
            : {
                ...ctx,
                editMarks: {
                  sessionMarksDir,
                  recordToolStart: () => undefined,
                  recordProcessStart: () => undefined,
                  recordProcessEnd: () => undefined,
                  recordRequestOnRunningItem: () => undefined,
                },
              },
          BINARY,
          { cwd: createScratchHome("agy-work"), handlers: NO_HANDLERS, purpose: SESSION },
        ),
      ),
    );
    return fake.spawns[0]!;
  };

  it("is the same hooks file for every session, writes it over what is there, and leaves no temporary file", async () => {
    const home = createSignedInHome();
    await startSession(home, null);
    const hooks = readFileSync(HOOKS_FILE(home), "utf8");

    const target = join(createScratchHome("agy-target"), "hooks.json");
    writeFileSync(target, "{}");
    rmSync(HOOKS_FILE(home));
    symlinkSync(target, HOOKS_FILE(home));
    await startSession(home, createScratchHome("agy-marks"));

    expect(readFileSync(HOOKS_FILE(home), "utf8")).toBe(hooks);
    expect(lstatSync(HOOKS_FILE(home)).isFile()).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("{}");
    expect(readdirSync(join(home, "config")).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect((JSON.parse(hooks) as HooksFile).hercule.PreToolUse[0]!.matcher).toBe(
      "run_command|edit_file|write_file|search_web|invoke_subagent|mcp_.*",
    );
    expect(hooks).not.toContain("agy-marks");
  });

  it("runs the verb of the binary, quoted so a shell reads it as the same words", async () => {
    const home = createSignedInHome();
    await startSession(home, null);
    const hooks = JSON.parse(readFileSync(HOOKS_FILE(home), "utf8")) as HooksFile;
    const command = hooks.hercule.PreToolUse[0]!.hooks[0]!.command;

    const words = Bun.spawnSync(["/bin/sh", "-c", `for word in ${command}; do echo "$word"; done`])
      .stdout.toString()
      .trimEnd()
      .split("\n");

    expect(words[0]).toBe(process.execPath);
    expect(words.at(-1)).toBe("antigravity-pre-tool-hook");
  });

  it("runs the launcher the caller gives, quoted word by word, in front of the verb", async () => {
    const home = createSignedInHome();
    const fake = buildFakeAgy(home);
    await Effect.runPromise(
      Effect.scoped(
        openSignedInAgy(fake.spawn, buildContext(home), BINARY, {
          cwd: createScratchHome("agy-work"),
          handlers: NO_HANDLERS,
          purpose: SESSION,
          hookLauncher: ["/usr/bin/bun", "/a b/main.ts"],
        }),
      ),
    );

    const hooks = JSON.parse(readFileSync(HOOKS_FILE(home), "utf8")) as HooksFile;
    expect(hooks.hercule.PreToolUse[0]!.hooks[0]!.command).toBe(
      "'/usr/bin/bun' '/a b/main.ts' antigravity-pre-tool-hook",
    );
  });

  it("gives the marks directory to the agy process of a session with an edit watch only", async () => {
    const marks = createScratchHome("agy-marks");

    const watched = await startSession(createSignedInHome(), marks);
    const unwatched = await startSession(createSignedInHome(), null);

    expect(watched.env["HERCULE_SESSION_MARKS_DIR"]).toBe(marks);
    expect(unwatched.env).not.toHaveProperty("HERCULE_SESSION_MARKS_DIR");
  });

  it("gives the agy process of every session and probe the rules: the access mode, the read-only folders and the owned paths of the Harness Home", async () => {
    const spawned = async (
      purpose: (request: NewSessionRequest) => AgyPurpose,
      additionalDirectories?: ReadonlyArray<string>,
    ) => {
      const home = createSignedInHome();
      const fake = buildFakeAgy(home);
      await Effect.runPromise(
        Effect.scoped(
          openSignedInAgy(fake.spawn, buildContext(home), BINARY, {
            cwd: createScratchHome("agy-work"),
            handlers: NO_HANDLERS,
            purpose: purpose({
              cwd: "/work",
              mcpServers: [],
              ...(additionalDirectories === undefined ? {} : { additionalDirectories }),
            }),
          }),
        ),
      );
      const rules = JSON.parse(fake.spawns[0]!.env["HERCULE_AGY_HOOK_RULES"]!) as {
        accessMode: string;
        readOnlyFolders: ReadonlyArray<string>;
        harnessHomePaths: ReadonlyArray<string>;
      };
      return { home, rules };
    };
    const inMode =
      (accessMode: "approval-required" | "auto-accept-edits" | "full-access") =>
      (request: NewSessionRequest): AgyPurpose => ({ kind: "session", accessMode, request });

    const approval = await spawned(inMode("approval-required"), [
      "/made/up/skills/../skills",
      "/made/other",
    ]);
    const edits = await spawned(inMode("auto-accept-edits"));
    const full = await spawned(inMode("full-access"));
    const probe = await spawned(() => ({ kind: "probe" }));

    expect(approval.rules.accessMode).toBe("approval-required");
    expect(approval.rules.readOnlyFolders).toEqual(["/made/up/skills", "/made/other"]);
    expect(edits.rules).toMatchObject({ accessMode: "auto-accept-edits", readOnlyFolders: [] });
    expect(full.rules.accessMode).toBe("full-access");
    expect(probe.rules.accessMode).toBe("approval-required");
    for (const { home, rules } of [approval, edits, full, probe]) {
      expect(rules.harnessHomePaths).toEqual(
        expect.arrayContaining([
          join(home, "config", "hooks.json"),
          join(home, "config", "plugins"),
          join(home, "config", "plugins.json"),
          join(home, "config", "mcp_config.json"),
          join(home, "config", "config.json"),
          join(home, "antigravity-acp", "settings.json"),
          join(home, "skills"),
          join(home, "AGENTS.md"),
          join(home, "antigravity-acp", "brain", "*", ".system_generated"),
        ]),
      );
    }
  });
});

describe("the error notices of agy", () => {
  const NETWORK_NOTICE =
    'agent executor error: generating and executing: request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": Service Unavailable';
  const QUOTA_NOTICE =
    "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h22m55s.";

  it("parses recorded network and quota notices, classifies quota errors, and rejects non-notices", () => {
    const chunk = readRecording("failed-turn-network")
      .map((entry) => entry.message.params as { update?: { content?: { text?: string } } })
      .map((params) => params?.update?.content?.text)
      .find((text) => text?.includes("\u26a0"));
    expect(chunk).toBeDefined();
    expect(parseAgyErrorNotice(chunk!)).toBe(NETWORK_NOTICE);
    expect(isQuotaError(NETWORK_NOTICE)).toBe(false);

    expect(parseAgyErrorNotice(`\n\u26a0 ${QUOTA_NOTICE}\n`)).toBe(QUOTA_NOTICE);
    expect(isQuotaError(QUOTA_NOTICE)).toBe(true);
    expect(
      isQuotaError("RESOURCE_EXHAUSTED (code 429): You have exhausted your capacity on this model"),
    ).toBe(true);
    expect(isQuotaError("quota service unavailable")).toBe(false);

    for (const [label, text] of [
      ["no leading line break", `\u26a0 ${QUOTA_NOTICE}\n`],
      ["no final line break", `\n\u26a0 ${QUOTA_NOTICE}`],
      ["the sign in the middle of a text", `Note: \n\u26a0 ${QUOTA_NOTICE}\n`],
      ["the first half of a notice split over two chunks", "\n\u26a0 Individual quota"],
      ["the second half of a split notice", " reached.\n"],
      ["more text after it", `\n\u26a0 ${QUOTA_NOTICE}\nAnd here is more.\n`],
      ["no words", "\n\u26a0 \n"],
    ] as const) {
      expect(parseAgyErrorNotice(text), label).toBeUndefined();
    }
  });

  it("parses the multi-line notice of a toolbox agy could not build (#1531)", () => {
    // Copied from a real Thread on agy 1.5.25: one MCP tool's pattern is not
    // valid Go regexp, and agy writes the validator's report over several lines.
    const TOOLBOX_NOTICE = [
      `agent executor error: building toolbox: tool "mcp_tools_cloudflare__workers_diagram" advertises an invalid parameter schema: "schema://tool-parameters.json#" is not valid against metaschema: jsonschema validation failed with 'https://json-schema.org/draft/2020-12/schema#'`,
      "- at '': 'allOf' failed",
      "  - at '/properties/script_name': 'allOf' failed",
      "    - at '/properties/script_name/allOf/1': 'allOf' failed",
      "      - at '/properties/script_name/allOf/1/pattern': '^(?!\\\\.\\\\.?$)' is not valid regex: error parsing regexp: invalid or unsupported Perl syntax: `(?!`",
    ].join("\n");
    expect(parseAgyErrorNotice(`\n⚠ ${TOOLBOX_NOTICE}\n`)).toBe(TOOLBOX_NOTICE);
    expect(isQuotaError(TOOLBOX_NOTICE)).toBe(false);
  });
});
