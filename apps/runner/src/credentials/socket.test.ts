/**
 * Tests the runner's credential socket. The socket does not look up
 * credentials itself: it turns git's request into a request to the controller
 * and returns the answer. In every other case it replies empty, which lets git
 * move on to the machine's own helpers.
 */
import { existsSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { CredentialAnswer } from "@hercule/protocol";
import type { GithubTokenResult } from "./github-tokens";
import { serveCredentialSocket } from "./index";
import { cleanTemporaries, createTemporaryDir } from "../workspaces/testing";

afterAll(cleanTemporaries);

const createSocketPath = (): string =>
  join(createTemporaryDir("hercule-credentials-"), "daemon.sock");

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

/** Sends one request over the socket the way the helper does, and returns the reply line. */
const askOverSocket = (path: string, request: Record<string, string>): Promise<string> =>
  new Promise((resolve, reject) => {
    const socket = createConnection({ path });
    let received = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on("data", (chunk: string) => {
      received += chunk;
      if (received.includes("\n")) {
        socket.end();
        resolve(received);
      }
    });
    socket.on("end", () => {
      resolve(received);
    });
    socket.on("error", reject);
  });

const asked: Array<unknown> = [];

const startCredentialSocket = async (
  answer: (request: unknown) => Promise<CredentialAnswer>,
  readGithubToken: (sessionToken: string) => Promise<GithubTokenResult> = () =>
    Promise.reject(new Error("no GitHub token was expected")),
): Promise<{ path: string; close: () => Promise<void> }> => {
  const path = createSocketPath();
  const server = await serveCredentialSocket({
    path,
    ask: (request) => {
      asked.push(request);
      return answer(request);
    },
    readGithubToken,
  });
  return { path, close: () => server.close() };
};

describe("what the socket forwards", () => {
  it("forwards git credential requests with sessionToken or workspaceId and replies empty on denial, missing id, error, or newline injection", async () => {
    // 1. Valid sessionToken & workspaceId + missing identity.
    {
      asked.length = 0;
      const served = await startCredentialSocket(() =>
        Promise.resolve(buildCredentialAnswer({ token: "the-token", username: "octocat" })),
      );
      try {
        const bySession = await askOverSocket(served.path, {
          protocol: "https",
          host: "github.com",
          path: "acme/web",
          sessionToken: "the-session-token",
        });
        expect(asked, "session").toEqual([
          { remote: "github.com/acme/web", sessionToken: "the-session-token" },
        ]);
        expect(JSON.parse(bySession.trim())).toEqual({
          username: "octocat",
          password: "the-token",
        });

        asked.length = 0;
        await askOverSocket(served.path, {
          protocol: "https",
          host: "github.com",
          path: "acme/web",
          workspaceId: "0199e0e7-0000-7000-8000-00000000000b",
        });
        expect(asked, "workspace").toEqual([
          { remote: "github.com/acme/web", workspaceId: "0199e0e7-0000-7000-8000-00000000000b" },
        ]);

        asked.length = 0;
        const anonymous = await askOverSocket(served.path, {
          protocol: "https",
          host: "github.com",
          path: "acme/web",
        });
        expect(asked, "anonymous").toEqual([]);
        expect(JSON.parse(anonymous.trim())).toEqual({});
      } finally {
        await served.close();
      }
    }

    // 2. Denied, unreachable, or newline-injected answers all reply empty `{}`.
    for (const [label, handler] of [
      ["denied", () => Promise.resolve(buildCredentialAnswer({ error: "unauthorized" }))],
      ["unreachable", () => Promise.reject(new Error("the controller is disconnected"))],
      [
        "newline injection",
        () =>
          Promise.resolve(
            buildCredentialAnswer({ token: "the-token\nquit=1", username: "octocat" }),
          ),
      ],
    ] as const) {
      const served = await startCredentialSocket(handler);
      try {
        const reply = await askOverSocket(served.path, {
          protocol: "https",
          host: "github.com",
          path: "acme/web",
          sessionToken: "the-session-token",
        });
        expect(JSON.parse(reply.trim()), label).toEqual({});
      } finally {
        await served.close();
      }
    }
  });
});

describe("what the socket answers the gh shim", () => {
  const ask = (path: string, fields: Record<string, string> = { sessionToken: "the-session" }) =>
    askOverSocket(path, { kind: "githubToken", ...fields });

  it("answers githubToken requests, rejects missing tokens, and scrubs newline-bearing tokens or reasons", async () => {
    asked.length = 0;
    const read: Array<string> = [];
    const served = await startCredentialSocket(
      () => Promise.reject(new Error("git was not asked")),
      (sessionToken) => {
        read.push(sessionToken);
        return Promise.resolve(
          sessionToken === "the-session"
            ? { token: "ghs_the-token" }
            : { reason: "this runner holds no GitHub token for this session" },
        );
      },
    );
    try {
      expect(JSON.parse((await ask(served.path)).trim()), "valid token").toEqual({
        token: "ghs_the-token",
      });
      expect(
        JSON.parse((await ask(served.path, { sessionToken: "unknown-session" })).trim()),
        "unknown session",
      ).toEqual({ reason: "this runner holds no GitHub token for this session" });
      expect(JSON.parse((await ask(served.path, {})).trim()), "missing session token").toEqual({
        reason: "the request has no session token",
      });
      expect(read).toEqual(["the-session", "unknown-session"]);
      expect(asked).toEqual([]);
    } finally {
      await served.close();
    }

    for (const [label, result] of [
      ["token newline", { token: "ghs_one\nGH_HOST=evil.example" }],
      ["reason newline", { reason: "line one\nline two" }],
    ] as const) {
      const newlineServer = await startCredentialSocket(
        () => Promise.reject(new Error("git was not asked")),
        () => Promise.resolve(result),
      );
      try {
        const reply = await ask(newlineServer.path);
        const answer = JSON.parse(reply.trim()) as Record<string, string>;
        expect(Object.keys(answer), label).toEqual(["reason"]);
        expect(answer["reason"], label).not.toMatch(/[\n\r]/);
        expect(reply, label).not.toContain("ghs_one");
      } finally {
        await newlineServer.close();
      }
    }
  });
});

describe("a peer that sends no request line", () => {
  it("is disconnected instead of buffered, and the controller is not asked", async () => {
    asked.length = 0;
    const served = await startCredentialSocket(() =>
      Promise.resolve(buildCredentialAnswer({ token: "the-token", username: "octocat" })),
    );

    // How the peer notices the disconnect depends on the kernel. Where the
    // socket buffer is smaller than the write (macOS), the peer's write fails
    // with ECONNRESET. Where it is larger (Linux), the write completes and the
    // peer sees the close. The test waits for either. It also reads, because a
    // peer that never reads never sees the close.
    const cutOff = await new Promise<string>((resolve, reject) => {
      const socket = createConnection({ path: served.path });
      let received = "";
      socket.setEncoding("utf8");
      socket.on("connect", () => {
        // 100 KB with no newline: git never sends this, and the socket should
        // not keep it in memory.
        socket.write("x".repeat(100 * 1024));
      });
      socket.on("data", (chunk: string) => {
        received += chunk;
      });
      socket.on("close", () => resolve(received));
      socket.on("error", () => resolve(received));
      setTimeout(() => reject(new Error("the socket kept reading")), 5_000).unref();
    });

    // The peer is disconnected without a reply, because it sent no request.
    expect(cutOff).toBe("");
    expect(asked).toEqual([]);
    await served.close();
  }, 15_000);
});

describe("the socket itself", () => {
  it("uses 0600 permissions, rejects a second listener on the same path, and unlinks on close", async () => {
    const served = await startCredentialSocket(() =>
      Promise.resolve(buildCredentialAnswer({ error: "no_connection" })),
    );
    expect(statSync(served.path).mode & 0o777).toBe(0o600);

    await expect(
      serveCredentialSocket({
        path: served.path,
        ask: () => Promise.reject(new Error("never")),
        readGithubToken: () => Promise.reject(new Error("never")),
      }),
    ).rejects.toThrow("already listening");
    expect(existsSync(served.path)).toBe(true);

    await served.close();
    expect(existsSync(served.path)).toBe(false);
  });
});
