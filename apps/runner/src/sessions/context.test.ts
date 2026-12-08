import { makeTestWorkspaces } from "../workspaces/testing";
/**
 * Tests what a session gets on this machine. Each assertion guards against a
 * leak the spec names:
 *
 * - a cwd the harness would read instruction files out of;
 * - a config directory shared with another account, or with the user's own;
 * - an environment where the runner's own variables could take `HERCULE_SESSION`
 *   away from the `hercule` CLI the session calls;
 * - a credential that reaches the environment before the adapter puts it
 *   there.
 */
import { makeFolderProblems } from "../folder-problems";
import { readReportedProblems, unobservedFolderProblems } from "../folder-problems.testing";
import { unrecordedFolders } from "../recorded-folders.testing";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Effect } from "effect";
import type { SessionStart } from "@hercule/protocol";
import { removeSessionDirectory, resolveSessionContext, type Machine } from "./context";
import { ANTIGRAVITY, CODEX } from "../harnesses";
import { NO_USER_MATERIAL } from "../harnesses/testing";

import {
  addBranch,
  buildCheckout,
  cleanTemporaries,
  runGitOrThrow,
  createId,
  makeRemote,
  buildProvisionFrame,
} from "../workspaces/testing";
import { makeAttachmentCache } from "../attachments";
import { inspectRepositorySkills, makeSessionSkillsFolders } from "../skills";
import { openFileClock } from "../edit-marks";
import { NO_CONTROLLER_UPLOADER } from "../harnesses/testing";

/**
 * The file system as the tests see it:
 * - While `hangs` is true, opening a folder does not return until a resumer in
 *   `resumers` is called.
 * - While `unresolvablePath` is set, resolving that exact path fails with
 *   EACCES. A test cannot cause this with file modes alone: macOS refuses to
 *   resolve a folder that cannot be read, Linux only needs it to be searchable.
 */
const fs = vi.hoisted(() => ({
  hangs: false,
  unresolvablePath: undefined as string | undefined,
  /** How many openings of a folder are waiting for `release`. */
  waiting: 0,
  resumers: [] as Array<() => void>,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...original,
    opendir: async (...args: Parameters<typeof original.opendir>) => {
      if (fs.hangs) {
        fs.waiting += 1;
        await new Promise<void>((resume) => {
          fs.resumers.push(() => {
            fs.waiting -= 1;
            resume();
          });
        });
      }
      return original.opendir(...args);
    },
    realpath: async (...args: Parameters<typeof original.realpath>) => {
      if (args[0] === fs.unresolvablePath) {
        throw Object.assign(new Error(`EACCES: permission denied, realpath '${args[0]}'`), {
          code: "EACCES",
        });
      }
      return original.realpath(...args);
    },
  };
});

const roots: Array<string> = [];

afterAll(async () => {
  await cleanTemporaries();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const createRoot = (): string => {
  const made = mkdtempSync(join(tmpdir(), "hercule-sessions-"));
  roots.push(made);
  return made;
};

const ACCOUNT_ID = "0199e0e7-0000-7000-8000-00000000000a";
const HARNESS_HOME = `providers/${ACCOUNT_ID}`;
const SESSION = "0199e0e7-0000-7000-8000-0000000000ff";

const buildMachine = (overrides: Partial<Machine> = {}): Machine => {
  const under = createRoot();
  return {
    storageDir: join(under, "storage"),
    scratchDir: join(under, "scratch"),
    attachmentsDir: join(under, "attachments"),
    editMarksDir: join(under, "edit-marks"),
    fileClock: openFileClock(join(under, "edit-marks", "clock")),
    attachmentUploader: NO_CONTROLLER_UPLOADER,
    attachments: makeAttachmentCache({
      controllerUrl: "https://controller.example:4938",
      credential: "test",
    }),
    sessionSkillsFolders: makeSessionSkillsFolders({
      sessionSkillsDir: join(under, "session-skills"),
      credential: "test",
      readControllerUrl: () => "https://controller.example:4938",
    }),
    binDir: join(under, "runner", "bin"),
    herculeTool: {
      orientation: "",
      skill: "# hercule",
      claudePluginDir: join(under, "claude-plugin"),
    },
    recordedFolders: unrecordedFolders,
    folderProblems: unobservedFolderProblems,
    controllerUrl: "https://controller.example:4938",
    baseEnv: { PATH: "/usr/bin", HOME: "/home/somebody" },
    findBinary: (name) => `/usr/local/bin/${name}`,
    workspaces: makeTestWorkspaces({ storageDir: join(under, "storage") }),
    socketPath: join(under, "daemon.sock"),
    ...overrides,
  };
};

const buildSessionStart = (overrides: Partial<SessionStart> = {}): SessionStart => ({
  _tag: "sessionStart",
  requestId: "0199e0e7-0000-7000-8000-0000000000fc",
  sessionId: SESSION,
  input: { text: "hi" },
  harnessId: "claude-code/claude-code",
  harnessAccount: {
    providerAccountId: ACCOUNT_ID,
    harnessHome: HARNESS_HOME,
    modelArgument: "{model}",
    credentialVariables: [],
  },
  token: "a-session-token",
  spec: {
    providerAccountId: ACCOUNT_ID,
    workspaceId: null,
    modelSelection: { model: "claude-haiku-4-5", options: {} },
    accessMode: "approval-required",
    timeouts: { inactivityMs: 1_800_000, absoluteMs: 28_800_000 },
  },
  ...overrides,
});

const resolveSync = (frame: SessionStart, machine: Machine) =>
  Effect.runSync(Effect.result(resolveSessionContext(frame, machine, "claude")));

/** Like `resolveSync`, for cases where resolving a workspace calls real git, which is async. */
const resolveAsync = (frame: SessionStart, machine: Machine, githubToken?: string) =>
  Effect.runPromise(Effect.result(resolveSessionContext(frame, machine, "claude", githubToken)));

describe("what a workspace-less session runs in", () => {
  it("resolves an empty scratch directory, a private Harness Home, and the probed binary", () => {
    const machine = buildMachine();

    const outcome = resolveSync(buildSessionStart(), machine);

    expect(outcome._tag).toBe("Success");
    const resolved = outcome._tag === "Success" ? outcome.success : undefined;
    // Its own, so no two sessions read each other's files, and empty, because
    // every harness reads instruction files out of its cwd (spec 06 section 9.1).
    expect(resolved?.ctx.cwd).toBe(join(machine.scratchDir, SESSION));
    expect(readdirSync(resolved!.ctx.cwd!)).toEqual([]);
    expect(resolved?.scratch).toBe(resolved?.ctx.cwd);
    const home = join(machine.storageDir, HARNESS_HOME);
    expect(resolved?.ctx.home).toBe(home);
    // A login lives in here, so nobody else on the machine reads it.
    expect(statSync(home).mode & 0o777).toBe(0o700);

    // No guessed path: when the machine has no harness, it is up to the adapter to fail the start.
    const missing = resolveSync(buildSessionStart(), buildMachine({ findBinary: () => undefined }));
    expect(missing._tag === "Success" ? missing.success.ctx.binary : "").toBeUndefined();
  });

  it("reuses an account's Harness Home across sessions and clears stale scratch files", () => {
    const machine = buildMachine();
    const first = resolveSync(buildSessionStart(), machine);
    expect(first._tag).toBe("Success");
    const home = join(machine.storageDir, HARNESS_HOME);
    const scratch = join(machine.scratchDir, SESSION);
    writeFileSync(join(home, ".credentials.json"), "the login");
    writeFileSync(join(scratch, "CLAUDE.md"), "instructions nobody asked for");

    // The second session of the same account must find the same login.
    resolveSync(buildSessionStart({ sessionId: crypto.randomUUID() }), machine);
    expect(existsSync(join(home, ".credentials.json"))).toBe(true);

    // Re-starting the same session clears the scratch directory so stale instructions are not read.
    resolveSync(buildSessionStart(), machine);
    expect(readdirSync(scratch)).toEqual([]);
  });
});

describe.skipIf(process.getuid?.() === 0)("a session folder the runner cannot remove", () => {
  /** Makes `<parent>/<name>/locked/file`, so the user cannot remove `<parent>/<name>`. */
  const createStuckFolder = (folder: string): string => {
    mkdirSync(join(folder, "locked"), { recursive: true });
    writeFileSync(join(folder, "locked", "file"), "");
    chmodSync(join(folder, "locked"), 0o500);
    return folder;
  };

  it("is reported when the teardown removes it, and teardown still finishes", async () => {
    const stuck = createStuckFolder(join(createRoot(), "scratch", SESSION));

    try {
      const held = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const folderProblems = yield* makeFolderProblems();
            yield* removeSessionDirectory(folderProblems, stuck);
            return (yield* readReportedProblems(folderProblems)).map((problem) => problem.path);
          }),
        ),
      );

      expect(held).toEqual([stuck]);
    } finally {
      chmodSync(join(stuck, "locked"), 0o700);
    }
  });

  it("fails the next start of the same session, and clears once that start can remove it", async () => {
    const machine = buildMachine();
    const stuck = createStuckFolder(join(machine.scratchDir, SESSION));

    const outcome = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const folderProblems = yield* makeFolderProblems();
          const failed = yield* Effect.result(
            resolveSessionContext(buildSessionStart(), { ...machine, folderProblems }, "claude"),
          );
          const whileStuck = (yield* readReportedProblems(folderProblems)).map(
            (problem) => problem.path,
          );
          chmodSync(join(stuck, "locked"), 0o700);
          const retried = yield* Effect.result(
            resolveSessionContext(buildSessionStart(), { ...machine, folderProblems }, "claude"),
          );
          return {
            failed,
            whileStuck,
            retried,
            after: yield* readReportedProblems(folderProblems),
          };
        }),
      ),
    );

    // The start keeps failing in the user's thread, as before, and the problem is held too.
    expect(outcome.failed._tag).toBe("Failure");
    expect(outcome.whileStuck).toEqual([stuck]);
    expect(outcome.retried._tag).toBe("Success");
    expect(outcome.after).toEqual([]);
  });

  it("drops the problem of an attachments folder the next start of the session takes over", async () => {
    const machine = buildMachine();
    const attachments = join(machine.attachmentsDir, SESSION);
    mkdirSync(attachments, { recursive: true });

    const held = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const folderProblems = yield* makeFolderProblems();
          // A teardown that failed to remove the folder held it.
          folderProblems.couldNotRemove(attachments, new Error("busy"));
          const started = yield* Effect.result(
            resolveSessionContext(buildSessionStart(), { ...machine, folderProblems }, "claude"),
          );
          expect(started._tag).toBe("Success");
          return yield* readReportedProblems(folderProblems);
        }),
      ),
    );

    // The folder is in use again, so it is not one for the user to remove.
    expect(held).toEqual([]);
  });
});

describe("the MCP servers a session is given", () => {
  const GATEWAY = { name: "tools", type: "http", url: "/mcp", bearer: "session-token" } as const;
  const withEntry = (entry: unknown): SessionStart => {
    const base = buildSessionStart();
    return { ...base, spec: { ...base.spec, mcpServers: [entry as typeof GATEWAY] } };
  };
  const readMcpServers = (frame: SessionStart) => {
    const outcome = resolveSync(frame, buildMachine());
    expect(outcome._tag).toBe("Success");
    return outcome._tag === "Success" ? outcome.success.ctx.mcpServers : [];
  };

  it("resolves relative gateway URLs to the controller origin, omits when absent, and drops off-origin URLs", () => {
    expect(readMcpServers(withEntry(GATEWAY)), "relative gateway URL").toEqual([
      { name: "tools", url: "https://controller.example:4938/mcp" },
    ]);
    expect(readMcpServers(buildSessionStart()), "no mcpServers entry").toEqual([]);

    for (const url of [
      "https://elsewhere.example/mcp",
      "//elsewhere.example/mcp",
      "http://controller.example:4938/mcp",
    ]) {
      expect(readMcpServers(withEntry({ ...GATEWAY, url })), `off-origin URL ${url}`).toEqual([]);
    }
  });
});

describe("the environment a session runs with", () => {
  const resolveEnv = (
    frame: SessionStart,
    machine: Machine,
  ): Record<string, string | undefined> => {
    const outcome = resolveSync(frame, machine);
    expect(outcome._tag).toBe("Success");
    return outcome._tag === "Success" ? { ...outcome.success.ctx.env } : {};
  };

  it("preserves base env and HOME, strips/overrides runner HERCULE_* variables, and prepends binDir to PATH", () => {
    // Moving HOME makes the Claude CLI report another account's login, or
    // none: on macOS the Keychain item is keyed by the real home (spec 06
    // section 9.1). Isolation is the Harness Home's job, not HOME's.
    const machine = buildMachine({
      baseEnv: {
        PATH: "/opt",
        HOME: "/home/somebody",
        LANG: "nl_NL",
        HERCULE_HOME: "/home/somebody/.hercule",
        HERCULE_BIND_PORT: "4937",
        HERCULE_SESSION: "0",
        HERCULE_API_URL: "http://elsewhere.example",
        HERCULE_TOKEN: "a token nobody minted",
      },
    });

    const env = resolveEnv(buildSessionStart(), machine);

    expect(env["HOME"]).toBe("/home/somebody");
    expect(env["LANG"]).toBe("nl_NL");
    expect(env["HERCULE_API_URL"]).toBe("https://controller.example:4938");
    expect(env["HERCULE_SESSION"]).toBe("1");
    expect(env["HERCULE_TOKEN"]).toBe("a-session-token");
    expect(env["HERCULE_HOME"]).toBeUndefined();
    expect(env["HERCULE_BIND_PORT"]).toBeUndefined();
    expect(
      Object.keys(env)
        .filter((name) => name.startsWith("HERCULE_"))
        .sort(),
    ).toEqual(["HERCULE_API_URL", "HERCULE_RUNNER_SOCKET", "HERCULE_SESSION", "HERCULE_TOKEN"]);
    expect(env["PATH"]).toBe(`${machine.binDir}:/opt`);

    // No trailing colon when baseEnv has no PATH: an empty entry means cwd.
    const noPathMachine = buildMachine({ baseEnv: { HOME: "/home/somebody" } });
    expect(resolveEnv(buildSessionStart(), noPathMachine)["PATH"]).toBe(noPathMachine.binDir);
  });

  it("passes modelArgument, keeps credentials out of env, and creates the named Harness Home privately", () => {
    const machine = buildMachine();
    const withCred = resolveSync(
      buildSessionStart({
        harnessAccount: {
          providerAccountId: ACCOUNT_ID,
          harnessHome: `providers/homes/${ACCOUNT_ID}/pi/pi`,
          modelArgument: "zai/{model}",
          credentialVariables: ["ZAI_API_KEY"],
          credential: { variable: "ZAI_API_KEY", value: "the-key" },
        },
      }),
      machine,
    );

    expect(withCred._tag).toBe("Success");
    const ctx = withCred._tag === "Success" ? withCred.success.ctx : undefined;
    expect(ctx?.modelArgument).toBe("zai/{model}");
    expect(ctx?.credential).toEqual({ variable: "ZAI_API_KEY", value: "the-key" });
    expect(ctx?.env["ZAI_API_KEY"]).toBeUndefined();
    expect(JSON.stringify(ctx?.env)).not.toContain("the-key");
    const expectedHome = join(machine.storageDir, "providers", "homes", ACCOUNT_ID, "pi", "pi");
    expect(ctx?.home).toBe(expectedHome);
    expect(statSync(expectedHome).mode & 0o777).toBe(0o700);

    const withoutCred = resolveSync(buildSessionStart(), buildMachine());
    expect(withoutCred._tag === "Success" ? "credential" in withoutCred.success.ctx : true).toBe(
      false,
    );
  });
});

describe("a session the runner cannot place", () => {
  it("fails for a workspace this machine does not hold, and names the workspace id", async () => {
    const machine = buildMachine();
    const workspaceId = "0199e0e7-0000-7000-8000-00000000000b";

    const outcome = await resolveAsync(
      buildSessionStart({ spec: { ...buildSessionStart().spec, workspaceId } }),
      machine,
    );

    // Never a silent fallback to a scratch directory: the session would run
    // somewhere the user did not choose.
    expect(outcome._tag).toBe("Failure");
    expect(outcome._tag === "Failure" ? outcome.failure : "").toContain(workspaceId);
    expect(existsSync(machine.scratchDir)).toBe(false);
  });
});

describe("a session that has a workspace", () => {
  it("runs in the workspace directory with realpath checkouts, no scratch, and no checkouts when workspace-less", async () => {
    const remote = makeRemote();
    const machine = buildMachine();
    const workspaceId = createId();
    const resourceId = createId();
    await Effect.runPromise(
      machine.workspaces.provision(
        buildProvisionFrame({
          workspaceId,
          kind: "ephemeral",
          checkouts: [
            buildCheckout({
              resourceId,
              remote: remote.url,
              branch: "hercule/run-9c9c9c9c",
            }),
          ],
        }),
      ),
    );
    const folder = Effect.runSync(machine.workspaces.resolve(workspaceId))!.cwd;

    const outcome = await resolveAsync(
      buildSessionStart({ spec: { ...buildSessionStart().spec, workspaceId } }),
      machine,
    );

    expect(outcome._tag).toBe("Success");
    const resolved = outcome._tag === "Success" ? outcome.success : undefined;
    expect(resolved?.ctx.cwd).toBe(folder);
    // Nothing to remove on exit: the workspace outlives the session.
    expect(resolved?.scratch).toBeUndefined();
    expect(resolved?.checkouts).toEqual([
      expect.objectContaining({ resourceId, path: realpathSync(folder) }),
    ]);

    const noWorkspace = await resolveAsync(buildSessionStart(), buildMachine());
    expect(noWorkspace._tag === "Success" ? noWorkspace.success.checkouts : undefined).toEqual([]);
  });

  it("switches a primary's checkout to the requested branch and fails with git's error when missing", async () => {
    const remote = makeRemote();
    addBranch(remote, "release");
    const machine = buildMachine();
    const workspaceId = createId();
    const resourceId = createId();
    await Effect.runPromise(
      machine.workspaces.provision(
        buildProvisionFrame({
          workspaceId,
          kind: "primary",
          checkouts: [buildCheckout({ resourceId, remote: remote.url })],
        }),
      ),
    );
    const folder = Effect.runSync(machine.workspaces.resolve(workspaceId))!.cwd;

    const switched = await resolveAsync(
      buildSessionStart({
        spec: { ...buildSessionStart().spec, workspaceId },
        checkoutBranch: "release",
      }),
      machine,
    );
    expect(switched._tag).toBe("Success");
    expect(runGitOrThrow(folder, "rev-parse", "--abbrev-ref", "HEAD")).toBe("release");

    const missing = await resolveAsync(
      buildSessionStart({
        spec: { ...buildSessionStart().spec, workspaceId },
        checkoutBranch: "no-such-branch",
      }),
      machine,
    );
    expect(missing._tag).toBe("Failure");
    expect(missing._tag === "Failure" ? missing.failure : "").toContain("no-such-branch");
    expect(runGitOrThrow(folder, "rev-parse", "--abbrev-ref", "HEAD")).toBe("release");
  });

  it("starts two sessions in one primary at once, and both switch without colliding", async () => {
    const remote = makeRemote();
    addBranch(remote, "release");
    addBranch(remote, "hotfix");
    const machine = buildMachine();
    const workspaceId = createId();
    await Effect.runPromise(
      machine.workspaces.provision(
        buildProvisionFrame({
          workspaceId,
          kind: "primary",
          checkouts: [buildCheckout({ resourceId: createId(), remote: remote.url })],
        }),
      ),
    );
    const spec = { ...buildSessionStart().spec, workspaceId };

    const outcomes = await Promise.all([
      resolveAsync(buildSessionStart({ spec, checkoutBranch: "release" }), machine),
      resolveAsync(
        buildSessionStart({ sessionId: createId(), spec, checkoutBranch: "hotfix" }),
        machine,
      ),
    ]);

    // Run side by side, one of the two git processes would find the other's
    // `index.lock` and fail.
    expect(outcomes.map((outcome) => outcome._tag)).toEqual(["Success", "Success"]);
  });
});

describe("the git credential environment a session runs with", () => {
  /** Reads the `GIT_CONFIG_*` variables back as the ordered key-value pairs git would see. */
  const readGitConfig = (
    env: Record<string, string | undefined>,
  ): ReadonlyArray<readonly [string | undefined, string | undefined]> =>
    Array.from({ length: Number(env["GIT_CONFIG_COUNT"] ?? "0") }, (_, n) => [
      env[`GIT_CONFIG_KEY_${String(n)}`],
      env[`GIT_CONFIG_VALUE_${String(n)}`],
    ]);

  it("configures the runner credential helper, strips machine git overrides, and scopes GH_TOKEN to caller-resolved tokens", async () => {
    const machine = buildMachine({
      baseEnv: {
        PATH: "/usr/bin",
        HOME: "/home/somebody",
        SSH_AUTH_SOCK: "/private/tmp/ssh-agent.socket",
        GIT_ASKPASS: "/usr/bin/say-the-password",
        SSH_ASKPASS: "/usr/bin/say-the-password",
        GIT_CONFIG_GLOBAL: "/home/somebody/.gitconfig",
      },
    });

    const outcome = await resolveAsync(
      buildSessionStart({ token: "the-session-token" }),
      machine,
      "ghp_for_gh_cli",
    );
    const env = outcome._tag === "Success" ? { ...outcome.success.ctx.env } : {};

    expect(env["HERCULE_RUNNER_SOCKET"]).toBe(machine.socketPath);
    expect(env["HERCULE_TOKEN"]).toBe("the-session-token");
    expect(env["GIT_ASKPASS"]).toBeUndefined();
    expect(env["SSH_ASKPASS"]).toBeUndefined();
    expect(env["GIT_CONFIG_GLOBAL"]).toBeUndefined();
    expect(env["SSH_AUTH_SOCK"]).toBe("/private/tmp/ssh-agent.socket");
    expect(env["HOME"]).toBe("/home/somebody");
    expect(env["GIT_TERMINAL_PROMPT"]).toBe("0");
    expect(env["GH_TOKEN"]).toBe("ghp_for_gh_cli");

    const pairs = readGitConfig(env);
    expect(pairs[0]).toEqual(["credential.helper", ""]);
    expect(pairs[1]?.[0]).toBe("credential.helper");
    expect(pairs[1]?.[1] ?? "").toContain("git-credential");
    expect((pairs[1]?.[1] ?? "").startsWith("/")).toBe(true);
    expect(pairs).toContainEqual(["credential.useHttpPath", "true"]);
    expect(pairs.length).toBe(Number(env["GIT_CONFIG_COUNT"]));

    const withoutCallerToken = await resolveAsync(
      buildSessionStart({ ghToken: "ghp_in_the_frame" }),
      buildMachine(),
    );
    expect(
      withoutCallerToken._tag === "Success"
        ? withoutCallerToken.success.ctx.env["GH_TOKEN"]
        : "set",
    ).toBeUndefined();
  });

  it("sets git user identity only when the frame names one", async () => {
    const named = await resolveAsync(
      buildSessionStart({
        gitIdentity: { name: "octocat", email: "octocat@users.noreply.github.com" },
      }),
      buildMachine(),
    );
    const namedEnv = named._tag === "Success" ? { ...named.success.ctx.env } : {};
    const namedPairs = readGitConfig(namedEnv);
    expect(namedPairs).toContainEqual(["user.name", "octocat"]);
    expect(namedPairs).toContainEqual(["user.email", "octocat@users.noreply.github.com"]);
    expect(namedPairs.length).toBe(Number(namedEnv["GIT_CONFIG_COUNT"]));

    const unnamed = await resolveAsync(buildSessionStart(), buildMachine());
    const unnamedEnv = unnamed._tag === "Success" ? { ...unnamed.success.ctx.env } : {};
    expect(readGitConfig(unnamedEnv).map((pair) => pair[0])).not.toContain("user.name");
  });
});

describe("the user's own material", () => {
  /** Returns a machine whose runner HOME holds the user's Claude instructions. */
  const buildMachineWithUserMaterial = (): Machine => {
    const userHome = createRoot();
    mkdirSync(join(userHome, ".claude"));
    writeFileSync(join(userHome, ".claude", "CLAUDE.md"), "the user's instructions");
    return buildMachine({ baseEnv: { PATH: "/usr/bin", HOME: userHome } });
  };

  it("is omitted when userMaterial is unset and linked into Harness Home when set", () => {
    const claudeMachine = buildMachineWithUserMaterial();
    const claudeOff = resolveSync(buildSessionStart(), claudeMachine);
    expect(claudeOff._tag).toBe("Success");
    expect(claudeOff._tag === "Success" && "userMaterial" in claudeOff.success.ctx).toBe(false);
    expect(readdirSync(join(claudeMachine.storageDir, HARNESS_HOME))).toEqual([]);

    const agyHome = createRoot();
    mkdirSync(join(agyHome, ".gemini"));
    writeFileSync(join(agyHome, ".gemini", "AGENTS.md"), "the user's instructions");
    const agyOff = resolveSync(
      buildSessionStart({ harnessId: ANTIGRAVITY }),
      buildMachine({ baseEnv: { PATH: "/usr/bin", HOME: agyHome } }),
    );
    expect(agyOff._tag).toBe("Success");
    expect(agyOff._tag === "Success" ? agyOff.success.ctx.userMaterial : "failed").toBeUndefined();

    const claudeOn = resolveSync(buildSessionStart({ userMaterial: true }), claudeMachine);
    expect(claudeOn._tag).toBe("Success");
    expect(claudeOn._tag === "Success" ? claudeOn.success.ctx.userMaterial : undefined).toEqual(
      NO_USER_MATERIAL,
    );
    const link = join(claudeMachine.storageDir, HARNESS_HOME, "CLAUDE.md");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(link, "utf8")).toBe("the user's instructions");
  });
});

describe("the user's instructions across a start and a resume", () => {
  it("are read again for every start frame, so a resumed session gets the text as it is then", () => {
    const userHome = createRoot();
    mkdirSync(join(userHome, ".codex"));
    const instructions = join(userHome, ".codex", "AGENTS.md");
    const machine = buildMachine({ baseEnv: { PATH: "/usr/bin", HOME: userHome } });
    // A resume reaches the runner as one more start frame for the same session.
    const start = buildSessionStart({ harnessId: CODEX, userMaterial: true });
    const resume = buildSessionStart({
      harnessId: CODEX,
      userMaterial: true,
      spec: {
        ...start.spec,
        continue: { nativeSessionId: "native-session", mode: "resume" },
      },
    });
    const readInstructions = (frame: SessionStart): string | undefined => {
      const outcome = resolveSync(frame, machine);
      return outcome._tag === "Success" ? outcome.success.ctx.userMaterial?.instructions : "failed";
    };

    writeFileSync(instructions, "The old text.");
    expect(readInstructions(start)).toBe("The old text.");

    writeFileSync(instructions, "The new text.");
    expect(readInstructions(resume)).toBe("The new text.");
  });
});

describe("where the session's token is written", () => {
  /** Lists every regular file under a directory, skipping symlinks. */
  const listFiles = (dir: string): ReadonlyArray<string> =>
    !existsSync(dir)
      ? []
      : readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
          entry.isDirectory()
            ? listFiles(join(dir, entry.name))
            : entry.isFile()
              ? [join(dir, entry.name)]
              : [],
        );

  it("is nowhere on disk: the token lives in the process environment alone", () => {
    const under = createRoot();
    const machine = buildMachine({
      storageDir: join(under, "storage"),
      scratchDir: join(under, "scratch"),
      binDir: join(under, "bin"),
      herculeTool: {
        orientation: "",
        skill: "# hercule",
        claudePluginDir: join(under, "claude-plugin"),
      },
      recordedFolders: unrecordedFolders,
    });
    const token = `hercule-token-${crypto.randomUUID()}`;

    const outcome = resolveSync(buildSessionStart({ token }), machine);

    expect(outcome._tag).toBe("Success");
    expect(outcome._tag === "Success" ? outcome.success.ctx.env["HERCULE_TOKEN"] : "").toBe(token);
    // A token on disk outlives the session that held it; the whole point of
    // one is that it dies with the process (spec 06 section 9.3).
    const leaked = listFiles(under).filter((path) => readFileSync(path, "utf8").includes(token));
    expect(leaked).toEqual([]);
  });
});

describe("a start the runner refuses after it made the session's directories", () => {
  /** Provisions an ephemeral workspace with `count` checkouts and returns its id. */
  const provisionEphemeral = async (machine: Machine, count: number): Promise<string> => {
    const workspaceId = createId();
    await Effect.runPromise(
      machine.workspaces.provision(
        buildProvisionFrame({
          workspaceId,
          kind: "ephemeral",
          checkouts: Array.from({ length: count }, (_, at) =>
            buildCheckout({
              resourceId: createId(),
              remote: makeRemote().url,
              subdirectory: `repo-${String(at)}`,
              branch: `work-${createId()}`,
            }),
          ),
        }),
      ),
    );
    return workspaceId;
  };

  it("cleans up previously created session directories when attachments, marks, or repository skills fail", async () => {
    // 1. Scratch directory removed when attachments directory cannot be made.
    const scratchMachine = buildMachine();
    mkdirSync(join(scratchMachine.attachmentsDir, ".."), { recursive: true });
    writeFileSync(scratchMachine.attachmentsDir, "not a directory");
    const scratchFail = await resolveAsync(buildSessionStart(), scratchMachine);
    expect(scratchFail._tag, "attachments failure").toBe("Failure");
    expect(existsSync(join(scratchMachine.scratchDir, SESSION))).toBe(false);

    // 2. Attachments directory removed when marks directory cannot be made.
    const marksMachine = buildMachine();
    const marksWorkspace = await provisionEphemeral(marksMachine, 1);
    mkdirSync(marksMachine.editMarksDir, { recursive: true });
    writeFileSync(join(marksMachine.editMarksDir, "sessions"), "not a directory");
    const marksFail = await resolveAsync(
      buildSessionStart({ spec: { ...buildSessionStart().spec, workspaceId: marksWorkspace } }),
      marksMachine,
    );
    expect(marksFail._tag, "marks failure").toBe("Failure");
    expect(marksFail._tag === "Failure" ? marksFail.failure : "").toContain("sessions");
    expect(existsSync(join(marksMachine.attachmentsDir, SESSION))).toBe(false);

    // 3. Attachments directory removed when repository skills cannot be listed.
    const skillsMachine = buildMachine();
    const skillsWorkspace = await provisionEphemeral(skillsMachine, 0);
    const { root } = Effect.runSync(skillsMachine.workspaces.resolve(skillsWorkspace))!;
    writeFileSync(join(root, ".git"), "");
    fs.unresolvablePath = root;
    let skillsFail;
    try {
      skillsFail = await resolveAsync(
        buildSessionStart({ spec: { ...buildSessionStart().spec, workspaceId: skillsWorkspace } }),
        skillsMachine,
      );
    } finally {
      fs.unresolvablePath = undefined;
    }
    expect(skillsFail._tag, "skills failure").toBe("Failure");
    const message = skillsFail._tag === "Failure" ? skillsFail.failure : "";
    expect(message).toMatch(
      /^The runner could not read the workspace's repository skills: the workspace folder cannot be read: .+\. The Thread did not start\.$/,
    );
    expect(message).not.toContain(root);
    expect(existsSync(join(skillsMachine.attachmentsDir, SESSION))).toBe(false);
  });
});

describe("a start on a file system that stalls while the runner reads the workspace's skill folders", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fs.waiting = 0;
    fs.resumers = [];
  });

  afterEach(() => {
    vi.useRealTimers();
    fs.hangs = false;
    for (const resume of fs.resumers.splice(0)) resume();
  });

  const SLOW_REFUSAL =
    "The runner could not read the workspace's repository skills: reading the workspace's skill folders took longer than 9 seconds. The Thread did not start.";

  const BUSY_REFUSAL =
    "The runner could not read the workspace's repository skills: the runner is still busy reading skill folders for earlier requests; try again in a moment. The Thread did not start.";

  /** Provisions a workspace with one checkout that holds a skill, then makes every folder opening hang. */
  const provisionHangingWorkspace = async (): Promise<{
    machine: Machine;
    workspaceId: string;
  }> => {
    const machine = buildMachine();
    const workspaceId = createId();
    // Provisioning runs real git, so it happens before the fake timers matter.
    vi.useRealTimers();
    await Effect.runPromise(
      machine.workspaces.provision(
        buildProvisionFrame({
          workspaceId,
          kind: "ephemeral",
          checkouts: [
            buildCheckout({
              resourceId: createId(),
              remote: makeRemote().url,
              subdirectory: "repo-0",
              branch: `work-${createId()}`,
            }),
          ],
        }),
      ),
    );
    // The listing only opens a folder when the checkout has a skills folder.
    const [checkout] = Effect.runSync(machine.workspaces.resolve(workspaceId))!.checkouts;
    mkdirSync(join(checkout!.path, ".agents/skills/release"), { recursive: true });
    writeFileSync(
      join(checkout!.path, ".agents/skills/release/SKILL.md"),
      "---\ndescription: Cuts a release\n---\n",
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fs.hangs = true;
    return { machine, workspaceId };
  };

  const buildSessionId = (at: number): string =>
    `0199e0e7-0000-7000-8000-0000000001${String(at).padStart(2, "0")}`;

  const start = (machine: Machine, workspaceId: string, at: number) =>
    Effect.runPromise(
      Effect.result(
        resolveSessionContext(
          buildSessionStart({
            sessionId: buildSessionId(at),
            spec: { ...buildSessionStart().spec, workspaceId },
          }),
          machine,
          "claude",
        ),
      ),
    );

  /** Waits for `milliseconds` of real time, because the fake timers hold back `setTimeout`. */
  const waitRealTime = async (milliseconds: number): Promise<void> => {
    for (const end = Date.now() + milliseconds; Date.now() < end;) {
      await new Promise((resume) => setImmediate(resume));
    }
  };

  /** Waits until `count` folder openings hang. */
  const waitForHangs = async (count: number): Promise<void> => {
    const giveUp = Date.now() + 10_000;
    while (fs.waiting < count) {
      if (Date.now() > giveUp) throw new Error(`only ${String(fs.waiting)} openings hang`);
      await waitRealTime(1);
    }
  };

  it("refuses the start at nine seconds instead of hanging, and leaves no images directory behind", async () => {
    const { machine, workspaceId } = await provisionHangingWorkspace();

    const refused = start(machine, workspaceId, 0);
    await waitForHangs(1);
    await vi.advanceTimersByTimeAsync(9000);

    const outcome = await refused;
    expect(outcome._tag === "Failure" ? outcome.failure : outcome).toBe(SLOW_REFUSAL);
    expect(existsSync(join(machine.attachmentsDir, buildSessionId(0)))).toBe(false);
  });

  it("shares its four places with the inspections: starts and inspections together fill them, and a fifth of either waits without reading", async () => {
    const { machine, workspaceId } = await provisionHangingWorkspace();

    const first = [
      start(machine, workspaceId, 1),
      start(machine, workspaceId, 2),
      inspectRepositorySkills(machine.workspaces, workspaceId).pipe(Effect.runPromise),
      inspectRepositorySkills(machine.workspaces, workspaceId).pipe(Effect.runPromise),
    ];
    await waitForHangs(4);
    const fifthStart = start(machine, workspaceId, 3);
    const fifthInspection = Effect.runPromise(
      inspectRepositorySkills(machine.workspaces, workspaceId),
    );
    await vi.advanceTimersByTimeAsync(9000);

    await Promise.all(first);
    const startOutcome = await fifthStart;
    expect(startOutcome._tag === "Failure" ? startOutcome.failure : startOutcome).toBe(
      BUSY_REFUSAL,
    );
    expect(await fifthInspection).toMatchObject({ status: "failed" });
    expect(fs.waiting).toBe(4);
  });
});
