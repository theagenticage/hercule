/**
 * Runs `main.ts` as a real process against fake runner sockets. The unit tests
 * of the github-token client cannot see whether `main.ts` hands it the words
 * after the verb, which is what keeps `--help` from printing a token. The
 * dispatcher's unit tests replace the credential helper with a mock, so they
 * cannot see that `hercule git-credential` really loads and runs it.
 */
import { createServer, type Server } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const folder = mkdtempSync(join(tmpdir(), "hercule-main-"));
const socketPath = join(folder, "daemon.sock");
let asked = 0;
const server: Server = createServer((socket) => {
  socket.on("data", () => {
    asked += 1;
    socket.write('{"token":"ghp_fake_for_test"}\n');
  });
  socket.on("error", () => undefined);
});
const listening = new Promise<void>((resolve) => server.listen(socketPath, resolve));

const credentialSocketPath = join(folder, "credentials.sock");
const credentialRequests: Array<unknown> = [];
const credentialServer: Server = createServer((socket) => {
  socket.setEncoding("utf8");
  socket.on("data", (line: string) => {
    credentialRequests.push(JSON.parse(line));
    socket.write('{"username":"x-access-token","password":"fake-for-test"}\n');
  });
  socket.on("error", () => undefined);
});
const credentialListening = new Promise<void>((resolve) =>
  credentialServer.listen(credentialSocketPath, resolve),
);

afterAll(() => {
  server.close();
  credentialServer.close();
  rmSync(folder, { recursive: true, force: true });
});

/** Runs `hercule github-token <args>` from source and returns what it printed. */
const runGithubTokenVerb = async (
  args: readonly string[],
): Promise<{ out: string; err: string; code: number }> => {
  await listening;
  const child = Bun.spawn(["bun", join(import.meta.dirname, "main.ts"), "github-token", ...args], {
    env: { ...process.env, HERCULE_RUNNER_SOCKET: socketPath, HERCULE_TOKEN: "session-token" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { out, err, code };
};

describe("hercule github-token, started through main.ts", () => {
  it("prints the token for a bare call", async () => {
    const result = await runGithubTokenVerb([]);

    expect(result).toEqual({ out: "ghp_fake_for_test\n", err: "", code: 0 });
  });

  it.each([["--help"], ["-h"], ["--bogus"]])(
    "does not ask the runner for a token when given %s",
    async (argument) => {
      const before = asked;

      const result = await runGithubTokenVerb([argument]);

      expect(asked).toBe(before);
      expect(result.out).not.toContain("ghp_fake_for_test");
    },
  );
});

/** Runs `hercule <argv>` from source with git's request for github.com on stdin. */
const runWithCredentialRequest = async (
  argv: readonly string[],
): Promise<{ out: string; err: string; code: number }> => {
  await credentialListening;
  const child = Bun.spawn(["bun", join(import.meta.dirname, "main.ts"), ...argv], {
    env: {
      ...process.env,
      HERCULE_RUNNER_SOCKET: credentialSocketPath,
      HERCULE_TOKEN: "session-token",
    },
    stdin: new TextEncoder().encode("protocol=https\nhost=github.com\npath=acme/app.git\n\n"),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { out, err, code };
};

describe("hercule git-credential, started through main.ts", () => {
  it.each([
    [["git-credential", "get"]],
    [["--home", folder, "git-credential", "get"]],
    [["git-credential", `--home=${folder}`, "get"]],
  ])("asks the runner's socket and prints the credential for %j", async (argv) => {
    credentialRequests.length = 0;

    const result = await runWithCredentialRequest(argv);

    expect(result).toEqual({
      out: "username=x-access-token\npassword=fake-for-test\n",
      err: "",
      code: 0,
    });
    expect(credentialRequests).toEqual([
      {
        protocol: "https",
        host: "github.com",
        path: "acme/app.git",
        sessionToken: "session-token",
      },
    ]);
  });

  // A flag after the verb must reach the helper, which refuses it, and never
  // the runner role, which would read `--local` as a daemon to start.
  it("refuses a flag in place of the action without asking the socket", async () => {
    credentialRequests.length = 0;

    const result = await runWithCredentialRequest(["git-credential", "--local"]);

    expect(result.code).toBe(2);
    expect(result.out).toBe("");
    expect(result.err).toContain("git-credential takes one action");
    expect(credentialRequests).toEqual([]);
  });
});
