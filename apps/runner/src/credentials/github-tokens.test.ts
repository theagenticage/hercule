/**
 * Tests when the runner serves its copy of a GitHub token and when it asks the
 * controller instead. What matters:
 *
 * - a copy is trusted for 5 minutes, and never when it expires within 10;
 * - a deleted or disconnected Connection stops reaching its sessions: a
 *   refusal drops the copy, and so does releasing the last session;
 * - a controller that cannot be reached never hides an unexpired token, and
 *   never serves an expired one.
 */
import { describe, expect, it } from "vitest";
import type { GithubTokenAnswer } from "@hercule/protocol";
import { makeGithubTokenCopies } from "./github-tokens";

/** What a test has the controller answer: a token, or a reason there is none. */
type Reply = { readonly token: string; readonly expiresAt?: string } | { readonly reason: string };

const MINUTE = 60 * 1000;
const START = Date.parse("2026-10-26T10:00:00.000Z");

const isoAfter = (minutes: number): string => new Date(START + minutes * MINUTE).toISOString();

/** A runner with a controllable clock and a controller whose answers the test decides. */
const setUp = () => {
  let time = START;
  const asked: Array<string> = [];
  const waiting: Array<{
    resolve: (answer: GithubTokenAnswer) => void;
    reject: (why: Error) => void;
  }> = [];
  const tokens = makeGithubTokenCopies({
    now: () => time,
    ask: (sessionToken) => {
      asked.push(sessionToken);
      return new Promise((resolve, reject) => {
        waiting.push({ resolve, reject });
      });
    },
  });
  return {
    tokens,
    asked,
    advance: (minutes: number) => {
      time += minutes * MINUTE;
    },
    /** Lets the next pending ask of the controller answer. */
    answer: (reply: Reply) =>
      waiting.shift()!.resolve({ _tag: "githubTokenAnswer", requestId: "request-1", ...reply }),
    failToAnswer: () => waiting.shift()!.reject(new Error("no controller connection")),
  };
};

const startSession = (
  runner: ReturnType<typeof setUp>,
  overrides: Partial<{
    sessionToken: string;
    connectionId: string;
    githubToken: string;
    expiresAt: string;
  }> = {},
) =>
  runner.tokens.hold({
    sessionToken: "session-1",
    connectionId: "connection-1",
    githubToken: "start-token",
    ...overrides,
  });

describe("serving the copy", () => {
  it("caches fresh copies for 5 minutes, refreshes inside the 10-minute expiry margin, deduplicates per Connection, and rejects unknown sessions", async () => {
    // 1. Fresh copy served without asking; 5 min triggers refresh; answer expiry is honoured.
    {
      const runner = setUp();
      startSession(runner, { expiresAt: isoAfter(8 * 60) });
      runner.advance(4);
      expect(await runner.tokens.read("session-1"), "fresh").toEqual({ token: "start-token" });
      expect(runner.asked).toEqual([]);

      runner.advance(1);
      const read = runner.tokens.read("session-1");
      expect(runner.asked).toEqual(["session-1"]);
      runner.answer({ token: "short-lived", expiresAt: isoAfter(5 + 12) });
      expect(await read, "refreshed").toEqual({ token: "short-lived" });
      expect(await runner.tokens.read("session-1"), "cached answer").toEqual({
        token: "short-lived",
      });
      expect(runner.asked).toHaveLength(1);

      runner.advance(3); // 9 minutes left -> inside 10 min margin
      void runner.tokens.read("session-1");
      expect(runner.asked, "inside expiry margin").toHaveLength(2);
    }

    // 2. Immediate expiry margin even when newly seeded.
    {
      const runner = setUp();
      startSession(runner, { expiresAt: isoAfter(10) });
      const read = runner.tokens.read("session-1");
      expect(runner.asked).toEqual(["session-1"]);
      runner.answer({ token: "refreshed", expiresAt: isoAfter(8 * 60) });
      expect(await read).toEqual({ token: "refreshed" });
    }

    // 3. Concurrent reads share one ask per Connection, separate Connections ask separately, unknown session refused.
    {
      const runner = setUp();
      startSession(runner);
      runner.tokens.hold({
        sessionToken: "session-2",
        connectionId: "connection-1",
        githubToken: "start-token",
      });
      startSession(runner, { sessionToken: "session-3", connectionId: "connection-2" });
      runner.advance(6);

      const first = runner.tokens.read("session-1");
      const second = runner.tokens.read("session-2");
      const third = runner.tokens.read("session-3");
      expect(runner.asked).toEqual(["session-1", "session-3"]);
      runner.answer({ token: "shared" });
      runner.answer({ token: "other" });
      expect(await first).toEqual({ token: "shared" });
      expect(await second).toEqual({ token: "shared" });
      expect(await third).toEqual({ token: "other" });

      expect(await runner.tokens.read("someone-else")).toEqual({
        reason: "this runner holds no GitHub token for this session",
      });
      expect(runner.asked).toHaveLength(2);
    }
  });

  it("handles start-token seeding precedence across sessions and in-flight refreshes", async () => {
    // 1. Session without start token asks controller; another session's copy is preserved if present.
    {
      const runner = setUp();
      runner.tokens.hold({ sessionToken: "session-1", connectionId: "connection-1" });
      const read = runner.tokens.read("session-1");
      expect(runner.asked).toEqual(["session-1"]);
      runner.answer({ token: "asked-token" });
      expect(await read).toEqual({ token: "asked-token" });
    }
    {
      const runner = setUp();
      startSession(runner, { expiresAt: isoAfter(8 * 60) });
      runner.tokens.hold({ sessionToken: "session-2", connectionId: "connection-1" });
      expect(await runner.tokens.read("session-2")).toEqual({ token: "start-token" });
      expect(runner.asked).toEqual([]);
    }

    // 2. Later-expiring start token replaces copy; older or expiry-less start token does not.
    {
      const runner = setUp();
      startSession(runner, { expiresAt: isoAfter(60) });
      runner.advance(4);
      startSession(runner, {
        sessionToken: "session-2",
        githubToken: "newer-start-token",
        expiresAt: isoAfter(120),
      });
      expect(await runner.tokens.read("session-2")).toEqual({ token: "newer-start-token" });
      expect(await runner.tokens.read("session-1")).toEqual({ token: "newer-start-token" });
      expect(runner.asked).toEqual([]);

      // Expiry-less start token never replaces an expiring copy.
      startSession(runner, { sessionToken: "session-3", githubToken: "pasted-token" });
      expect(await runner.tokens.read("session-3")).toEqual({ token: "newer-start-token" });
    }

    // 3. Older start token does not replace newer copy or reset its age.
    {
      const runner = setUp();
      startSession(runner, { githubToken: "newer-token", expiresAt: isoAfter(120) });
      runner.advance(4);
      startSession(runner, {
        sessionToken: "session-2",
        githubToken: "older-token",
        expiresAt: isoAfter(60),
      });
      expect(await runner.tokens.read("session-2")).toEqual({ token: "newer-token" });
      runner.advance(1.5);
      const asking = runner.tokens.read("session-1");
      runner.answer({ token: "asked-token", expiresAt: isoAfter(180) });
      expect(await asking).toEqual({ token: "asked-token" });
    }

    // 4. Late answer does not overwrite a newer start token seeded while in flight.
    {
      const runner = setUp();
      startSession(runner, { expiresAt: isoAfter(60) });
      runner.advance(6);
      const ask = runner.tokens.read("session-1");
      startSession(runner, {
        sessionToken: "session-2",
        githubToken: "newer-start-token",
        expiresAt: isoAfter(120),
      });
      runner.answer({ token: "older-answer", expiresAt: isoAfter(90) });
      expect(await ask).toEqual({ token: "older-answer" });
      expect(await runner.tokens.read("session-2")).toEqual({ token: "newer-start-token" });
    }
  });
});

describe("when the controller refuses", () => {
  it("drops the copy and returns the reason, and the session asks again next time", async () => {
    const runner = setUp();
    startSession(runner);
    runner.advance(6);

    const refused = runner.tokens.read("session-1");
    runner.answer({ reason: "the session's GitHub Connection no longer exists" });
    expect(await refused).toEqual({ reason: "the session's GitHub Connection no longer exists" });

    const again = runner.tokens.read("session-1");
    expect(runner.asked).toHaveLength(2);
    runner.failToAnswer();
    expect(await again).toEqual({
      reason:
        "the controller could not be reached, and this runner's copy of the token has expired",
    });
  });
});

describe("when the controller cannot be reached", () => {
  it("falls back to unexpired or expiry-less copies, and fails once expired", async () => {
    {
      const runner = setUp();
      startSession(runner, { expiresAt: isoAfter(30) });
      runner.advance(25);
      const read = runner.tokens.read("session-1");
      runner.failToAnswer();
      expect(await read, "unexpired inside margin").toEqual({ token: "start-token" });

      runner.advance(6);
      const expired = runner.tokens.read("session-1");
      runner.failToAnswer();
      expect(await expired, "expired").toEqual({
        reason:
          "the controller could not be reached, and this runner's copy of the token has expired",
      });
    }

    {
      const runner = setUp();
      startSession(runner);
      runner.advance(60);
      const read = runner.tokens.read("session-1");
      runner.failToAnswer();
      expect(await read, "no expiry").toEqual({ token: "start-token" });
    }
  });
});

describe("releasing sessions", () => {
  it("keeps copies while sibling sessions run, drops on last release, and ignores stale in-flight answers", async () => {
    // 1. Sibling keeps copy alive; released session is forgotten.
    {
      const runner = setUp();
      const release = startSession(runner);
      startSession(runner, { sessionToken: "session-2" });
      release();
      expect(await runner.tokens.read("session-2")).toEqual({ token: "start-token" });
      expect(await runner.tokens.read("session-1")).toEqual({
        reason: "this runner holds no GitHub token for this session",
      });
    }

    // 2. Last release (idempotent) drops copy so next session uses its own seed.
    {
      const runner = setUp();
      const release = startSession(runner);
      release();
      release();
      expect(await runner.tokens.read("session-1")).toEqual({
        reason: "this runner holds no GitHub token for this session",
      });
      startSession(runner, { sessionToken: "session-3", githubToken: "new-start-token" });
      expect(await runner.tokens.read("session-3")).toEqual({ token: "new-start-token" });
    }

    // 3. Late answer after last release neither recreates nor touches a replacement Connection.
    for (const reply of [
      { token: "late-token" },
      { reason: "the session's GitHub Connection no longer exists" },
    ] as const) {
      const runner = setUp();
      const release = startSession(runner);
      runner.advance(6);
      const late = runner.tokens.read("session-1");
      release();
      startSession(runner, { sessionToken: "session-3", githubToken: "new-start-token" });
      runner.answer(reply);
      await late;
      expect(await runner.tokens.read("session-3")).toEqual({ token: "new-start-token" });
    }
  });
});
