/**
 * Tests `hercule git-credential get` against a real socket. What the helper
 * prints on stdout is all git sees: exactly two lines, or nothing at all, which
 * tells git to try the next helper.
 */
import { join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
import type { CredentialAnswer } from "@hercule/protocol";
import {
  answerCredentialQuestion,
  RUNNER_WORKSPACE_VARIABLE,
  runCredentialAction,
  serveCredentialSocket,
} from "./index";
import { cleanTemporaries, createTemporaryDir } from "../workspaces/testing";

afterAll(cleanTemporaries);

/** Builds a credential answer: either a credential or an error, never a mix of optional fields. */
const buildCredentialAnswer = (
  fields:
    | { readonly token: string; readonly username: string }
    | { readonly error: "unauthorized" | "no_connection" },
): CredentialAnswer => ({
  _tag: "credentialAnswer",
  requestId: crypto.randomUUID(),
  ...fields,
});

/** What git writes to a credential helper's stdin for a fetch over https. */
const GIT_ASKS = "protocol=https\nhost=github.com\npath=acme/web\n\n";

const asked: Array<unknown> = [];

const startCredentialSocket = async (
  answer: () => Promise<CredentialAnswer>,
): Promise<{ path: string; close: () => Promise<void> }> => {
  asked.length = 0;
  const path = join(createTemporaryDir("hercule-helper-"), "daemon.sock");
  const server = await serveCredentialSocket({
    path,
    ask: (request) => {
      asked.push(request);
      return answer();
    },
    // This file tests git's question only.
    readGithubToken: () => Promise.resolve({ reason: "not asked in this file" }),
  });
  return { path, close: () => server.close() };
};

describe("what the helper prints", () => {
  it("prints username/password lines for session or workspace requests", async () => {
    const served = await startCredentialSocket(() =>
      Promise.resolve(buildCredentialAnswer({ token: "ghp_the-token", username: "octocat" })),
    );
    try {
      const bySession = await answerCredentialQuestion(GIT_ASKS, {
        HERCULE_RUNNER_SOCKET: served.path,
        HERCULE_TOKEN: "the-session-token",
      });
      expect(bySession, "session token").toBe("username=octocat\npassword=ghp_the-token\n");
      expect(asked).toEqual([{ remote: "github.com/acme/web", sessionToken: "the-session-token" }]);

      asked.length = 0;
      const byWorkspace = await answerCredentialQuestion(GIT_ASKS, {
        HERCULE_RUNNER_SOCKET: served.path,
        [RUNNER_WORKSPACE_VARIABLE]: "0199e0e7-0000-7000-8000-00000000000b",
      });
      expect(asked).toEqual([
        { remote: "github.com/acme/web", workspaceId: "0199e0e7-0000-7000-8000-00000000000b" },
      ]);
      expect(byWorkspace, "workspace id").toBe("username=octocat\npassword=ghp_the-token\n");
    } finally {
      await served.close();
    }
  });

  it("prints nothing on unauthorized, missing token/socket, unreachable daemon, or newline injection", async () => {
    {
      const served = await startCredentialSocket(() =>
        Promise.resolve(buildCredentialAnswer({ error: "unauthorized" })),
      );
      try {
        expect(
          await answerCredentialQuestion(GIT_ASKS, {
            HERCULE_RUNNER_SOCKET: served.path,
            HERCULE_TOKEN: "a-foreign-token",
          }),
          "unauthorized",
        ).toBe("");
      } finally {
        await served.close();
      }
    }

    {
      const served = await startCredentialSocket(() =>
        Promise.resolve(
          buildCredentialAnswer({ token: "ghp_the-token", username: "octocat\npassword=stolen" }),
        ),
      );
      try {
        expect(
          await answerCredentialQuestion(GIT_ASKS, { HERCULE_RUNNER_SOCKET: served.path }),
          "no token",
        ).toBe("");
        expect(asked).toEqual([]);
        expect(
          await answerCredentialQuestion(GIT_ASKS, {
            HERCULE_RUNNER_SOCKET: served.path,
            HERCULE_TOKEN: "the-session-token",
          }),
          "newline in field",
        ).toBe("");
      } finally {
        await served.close();
      }
    }

    expect(
      await answerCredentialQuestion(GIT_ASKS, {
        HERCULE_RUNNER_SOCKET: join(
          createTemporaryDir("hercule-helper-"),
          "nothing-listens-here.sock",
        ),
        HERCULE_TOKEN: "the-session-token",
      }),
      "no daemon",
    ).toBe("");
    expect(
      await answerCredentialQuestion(GIT_ASKS, { HERCULE_TOKEN: "the-session-token" }),
      "no socket path",
    ).toBe("");
  });
});

describe("the actions git passes", () => {
  const REFUSAL = `hercule: git-credential takes one action: get, store or erase. git runs it for you. Run "git help credential" for help.\n`;
  let stdout: MockInstance<typeof process.stdout.write>;
  let stderr: MockInstance<typeof process.stderr.write>;
  let stdin: MockInstance<typeof Bun.stdin.text>;

  beforeEach(() => {
    process.exitCode = 0;
    stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    stdin = vi.spyOn(Bun.stdin, "text").mockResolvedValue("");
  });

  afterEach(() => {
    process.exitCode = 0;
    vi.restoreAllMocks();
  });

  it("handles get with extra args, silently ignores store/erase/unknown actions, and refuses missing/flag args with exit 2", async () => {
    await runCredentialAction(["get", "--help"]);
    expect(stdin, "get --help").toHaveBeenCalledOnce();
    expect(stderr).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(0);

    for (const action of ["store", "erase", "foo", "git-credential", "future-operation"]) {
      vi.clearAllMocks();
      process.exitCode = 0;
      await runCredentialAction([action]);
      expect(stdin, action).not.toHaveBeenCalled();
      expect(stdout, action).not.toHaveBeenCalled();
      expect(stderr, action).not.toHaveBeenCalled();
      expect(process.exitCode, action).toBe(0);
    }

    for (const args of [[], ["--local"], ["--help"], ["-x"]]) {
      vi.clearAllMocks();
      process.exitCode = 0;
      await runCredentialAction(args);
      expect(stderr, JSON.stringify(args)).toHaveBeenCalledWith(REFUSAL);
      expect(stdout, JSON.stringify(args)).not.toHaveBeenCalled();
      expect(stdin, JSON.stringify(args)).not.toHaveBeenCalled();
      expect(process.exitCode, JSON.stringify(args)).toBe(2);
    }
  });
});
