/**
 * Tests `hercule github-token` against a real Unix socket. What the client
 * prints and its exit code are all the `gh` shim sees.
 */
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runGithubToken } from "./github-token-client";
import { cleanTemporaries, createTemporaryDir } from "../workspaces/testing";

afterAll(cleanTemporaries);

const stdout = vi.spyOn(process.stdout, "write");
const stderr = vi.spyOn(process.stderr, "write");
beforeEach(() => {
  stdout.mockReturnValue(true);
  stderr.mockReturnValue(true);
  process.exitCode = 0;
});
afterEach(() => {
  vi.clearAllMocks();
  process.exitCode = 0;
});

const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

/** Starts a socket server that handles each connection with `onRequest`, and returns its path. */
const serve = async (onRequest: (request: string, socket: Socket) => void): Promise<string> => {
  const path = join(createTemporaryDir("hercule-github-token-"), "daemon.sock");
  const server = createServer((socket) => {
    let received = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      received += chunk;
      if (received.includes("\n")) onRequest(received, socket);
    });
    // The client destroys its end as soon as it has what it needs.
    socket.on("error", () => undefined);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(path, resolve));
  return path;
};

const printed = (): { out: string; err: string } => ({
  out: stdout.mock.calls.map(([chunk]) => String(chunk)).join(""),
  err: stderr.mock.calls.map(([chunk]) => String(chunk)).join(""),
});

describe("hercule github-token", () => {
  it("prints a fresh token on success and prints the runner's reason to stderr on refusal", async () => {
    let asked = "";
    const okPath = await serve((request, socket) => {
      asked = request;
      socket.write('{"token":"ghp_fresh"}\n');
    });
    await runGithubToken([], { HERCULE_RUNNER_SOCKET: okPath, HERCULE_TOKEN: "session-token" });
    expect(JSON.parse(asked)).toEqual({ kind: "githubToken", sessionToken: "session-token" });
    expect(printed()).toEqual({ out: "ghp_fresh\n", err: "" });
    expect(process.exitCode).toBe(0);

    vi.clearAllMocks();
    process.exitCode = 0;
    const reasonPath = await serve((_request, socket) =>
      socket.write('{"reason":"the Connection \'work\' needs reconnecting"}\n'),
    );
    await runGithubToken([], { HERCULE_RUNNER_SOCKET: reasonPath, HERCULE_TOKEN: "session-token" });
    expect(printed()).toEqual({
      out: "",
      err: "hercule: no fresh GitHub token (the Connection 'work' needs reconnecting)\n",
    });
    expect(process.exitCode).toBe(1);
  });

  it("handles --help/-h and refuses unexpected arguments without querying the socket", async () => {
    const path = await serve((_request, socket) => socket.write('{"token":"ghp_fresh"}\n'));

    for (const flag of ["--help", "-h"]) {
      vi.clearAllMocks();
      process.exitCode = 0;
      await runGithubToken([flag], { HERCULE_RUNNER_SOCKET: path, HERCULE_TOKEN: "session-token" });
      const { out, err } = printed();
      expect(out, flag).toContain("hercule github-token");
      expect(out, flag).not.toContain("ghp_fresh");
      expect(err, flag).toBe("");
      expect(process.exitCode, flag).toBe(0);
    }

    for (const args of [["--bogus"], ["extra"], ["--help", "extra"]]) {
      vi.clearAllMocks();
      process.exitCode = 0;
      await runGithubToken(args, { HERCULE_RUNNER_SOCKET: path, HERCULE_TOKEN: "session-token" });
      expect(printed(), JSON.stringify(args)).toEqual({
        out: "",
        err: `hercule: github-token takes no arguments. Run "hercule github-token --help" for help.\n`,
      });
      expect(process.exitCode, JSON.stringify(args)).toBe(2);
    }
  });

  it("fails cleanly on missing env vars, unreachable socket, or timeout", async () => {
    for (const [label, env] of [
      ["missing socket", { HERCULE_TOKEN: "session-token" }],
      ["missing token", { HERCULE_RUNNER_SOCKET: "/nowhere.sock" }],
    ] as const) {
      vi.clearAllMocks();
      process.exitCode = 0;
      await runGithubToken([], env);
      expect(printed(), label).toEqual({
        out: "",
        err: "hercule: no fresh GitHub token (not in a Hercule session)\n",
      });
      expect(process.exitCode, label).toBe(1);
    }

    vi.clearAllMocks();
    process.exitCode = 0;
    const gonePath = join(createTemporaryDir("hercule-github-token-"), "gone.sock");
    await runGithubToken([], { HERCULE_RUNNER_SOCKET: gonePath, HERCULE_TOKEN: "session-token" });
    expect(printed(), "unreachable").toEqual({
      out: "",
      err: "hercule: no fresh GitHub token (the runner could not be reached)\n",
    });
    expect(process.exitCode).toBe(1);

    vi.clearAllMocks();
    process.exitCode = 0;
    const silentPath = await serve(() => undefined);
    await runGithubToken(
      [],
      { HERCULE_RUNNER_SOCKET: silentPath, HERCULE_TOKEN: "session-token" },
      50,
    );
    expect(printed(), "timeout").toEqual({
      out: "",
      err: "hercule: no fresh GitHub token (the runner did not answer in time)\n",
    });
    expect(process.exitCode).toBe(1);
  });
});
