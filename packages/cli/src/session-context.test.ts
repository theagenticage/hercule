/**
 * Tests `hercule session context`: what it reads in which phase, what it
 * prints when a read is refused or does not apply, and its `--json` object.
 * Also tests `hercule session input --review-comment`, which sends the
 * comments a message carries.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildSession, buildWorkspace } from "@hercule/client-core/threads/testing";
import type { ReviewComment, Session } from "@hercule/contract";
import { main } from "./index";
import { buildErrorEnvelope, buildId, stubFetch, stubIo, type StubRequest } from "./testing";

const SESSION_ID = buildId("5e55100a");
const WORKSPACE_ID = buildId("90a4c5a1");
const TASK_ID = buildId("7a5c0001");
const AT = "2026-12-03T10:00:00.000Z";

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "hercule-session-context-"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const session = (over: Partial<Session> = {}): Session =>
  buildSession({
    id: SESSION_ID,
    runnerId: buildId("1"),
    providerAccountId: buildId("2"),
    permissionProfileId: buildId("3"),
    workspaceId: WORKSPACE_ID,
    taskId: TASK_ID,
    ...over,
  });

const comment = (tail: string): ReviewComment => ({
  id: buildId(tail),
  sessionId: SESSION_ID,
  anchor: {
    kind: "workspaceDiff",
    checkoutId: buildId("c0"),
    path: "src/cart.ts",
    side: "new",
    startLine: 3,
    endLine: 3,
    excerpt: "return total;",
  },
  body: `Comment ${tail}`,
  state: "open",
  createdAt: AT,
  createdBy: "user",
  updatedAt: AT,
});

/** Returns a CLI on a stub controller that answers each read with `answers`, by path. */
const createCli = (answers: Readonly<Record<string, unknown>>) => {
  const fetch = stubFetch((request: StubRequest) => answers[request.path] ?? {});
  const io = stubIo({
    env: { HERCULE_TOKEN: "test-token", HERCULE_API_URL: "http://controller.test" },
    fetch,
  });
  return {
    io,
    fetch,
    run: (...argv: ReadonlyArray<string>) => main(["--home", home, ...argv], io),
  };
};

const ANSWERS = {
  [`/api/v1/sessions/${SESSION_ID}`]: session(),
  [`/api/v1/sessions/${SESSION_ID}/review-comments`]: {
    items: [comment("1"), comment("2")],
    nextCursor: "more",
  },
  [`/api/v1/workspaces/${WORKSPACE_ID}`]: buildWorkspace({
    id: WORKSPACE_ID,
    runnerId: buildId("1"),
  }),
  [`/api/v1/tasks/${TASK_ID}/external-entities`]: { items: [] },
};

describe("hercule session context", () => {
  it("reads the session and its open and included comments, then its workspace and its Task's things", async () => {
    const { run, fetch } = createCli(ANSWERS);

    expect(await run("session", "context", SESSION_ID)).toBe(0);

    expect(fetch.calls.map((call) => call.path)).toEqual([
      `/api/v1/sessions/${SESSION_ID}`,
      `/api/v1/sessions/${SESSION_ID}/review-comments`,
      `/api/v1/workspaces/${WORKSPACE_ID}`,
      `/api/v1/tasks/${TASK_ID}/external-entities`,
    ]);
    const comments = fetch.calls[1]!;
    expect(comments.query.getAll("state")).toEqual(["open", "included"]);
    expect(comments.query.get("limit")).toBe("500");
  });

  it("prints a line for a read that does not apply or is refused, and the rest", async () => {
    const { run, io } = createCli({
      ...ANSWERS,
      [`/api/v1/sessions/${SESSION_ID}`]: session({ workspaceId: null }),
      [`/api/v1/tasks/${TASK_ID}/external-entities`]: buildErrorEnvelope(
        "forbidden",
        403,
        "missing grant task.read",
        { grant: "task.read" },
      ),
    });

    expect(await run("session", "context", SESSION_ID)).toBe(0);

    const out = io.stdout.join("\n");
    expect(out).toContain("Workspace: The session has no workspace.");
    expect(out).toContain("Linked things: could not be read: missing grant task.read");
    expect(out).toContain("Comment 2");
    expect(out).toContain("--cursor more");
  });

  it("prints one object holding the four replies with --json", async () => {
    const { run, io } = createCli({
      ...ANSWERS,
      [`/api/v1/sessions/${SESSION_ID}`]: session({ workspaceId: null }),
    });

    expect(await run("session", "context", SESSION_ID, "--json")).toBe(0);

    const printed = JSON.parse(io.stdout.join("\n")) as Record<string, unknown>;
    expect(Object.keys(printed)).toEqual([
      "session",
      "workspace",
      "linkedEntities",
      "reviewComments",
    ]);
    expect(printed["workspace"]).toBeNull();
    expect(printed["linkedEntities"]).toEqual({ items: [] });
    expect((printed["reviewComments"] as { items: unknown[] }).items).toHaveLength(2);
  });

  it("prints the comments and says what it could not read when the session itself is refused", async () => {
    // A response's body is read once, so each CLI gets its own refusal.
    const refuseSession = () => ({
      ...ANSWERS,
      [`/api/v1/sessions/${SESSION_ID}`]: buildErrorEnvelope(
        "forbidden",
        403,
        "missing grant session.read",
        { grant: "session.read" },
      ),
    });
    const human = createCli(refuseSession());
    const json = createCli(refuseSession());

    expect(await human.run("session", "context", SESSION_ID)).toBe(1);
    expect(await json.run("session", "context", SESSION_ID, "--json")).toBe(1);

    const out = human.io.stdout.join("\n");
    expect(out).toContain("Session: could not be read: missing grant session.read");
    expect(out).toContain("Workspace: Not read, because the session could not be read.");
    expect(out).toContain("Comment 1");
    expect(human.fetch.calls.map((call) => call.path)).toEqual([
      `/api/v1/sessions/${SESSION_ID}`,
      `/api/v1/sessions/${SESSION_ID}/review-comments`,
    ]);
    const printed = JSON.parse(json.io.stdout.join("\n")) as Record<string, unknown>;
    expect(printed).toMatchObject({
      session: { error: { code: "forbidden" } },
      workspace: null,
      linkedEntities: null,
      reviewComments: { items: [{ body: "Comment 1" }, { body: "Comment 2" }] },
    });
  });

  it("exits with the connection code when the controller cannot be reached for the session, and prints the rest", async () => {
    const fetch = stubFetch((request: StubRequest) => {
      if (request.path === `/api/v1/sessions/${SESSION_ID}`) {
        throw new TypeError("connect ECONNREFUSED");
      }
      return ANSWERS[request.path] ?? {};
    });
    const io = stubIo({
      env: { HERCULE_TOKEN: "test-token", HERCULE_API_URL: "http://controller.test" },
      fetch,
    });

    expect(await main(["--home", home, "session", "context", SESSION_ID], io)).toBe(3);

    const out = io.stdout.join("\n");
    expect(out).toContain("Session: could not be read:");
    expect(out).toContain("Workspace: Not read, because the session could not be read.");
    expect(out).toContain("Comment 2");
  });

  it("has help of its own", async () => {
    const { run, io } = createCli(ANSWERS);
    expect(await run("session", "context", "--help")).toBe(0);
    expect(io.stdout[0]).toBe("usage: hercule session context <id> [--json]");
  });
});

describe("hercule session input --review-comment", () => {
  it("sends each comment as a reference, in order, without waiting for text at a terminal", async () => {
    const fetch = stubFetch((request) =>
      request.path.endsWith("/input") ? { inputId: buildId("10"), result: "queued" } : {},
    );
    const io = stubIo({
      env: { HERCULE_TOKEN: "test-token", HERCULE_API_URL: "http://controller.test" },
      fetch,
      tty: true,
    });
    const first = buildId("c1");
    const second = buildId("c2");

    const code = await main(
      [
        "--home",
        home,
        "session",
        "input",
        SESSION_ID,
        "--review-comment",
        second,
        "--review-comment",
        first,
      ],
      io,
    );

    expect(code, io.stderr.join("\n")).toBe(0);
    expect(fetch.calls.at(-1)?.body).toEqual({
      text: "",
      context: [
        { kind: "reviewComment", commentId: second },
        { kind: "reviewComment", commentId: first },
      ],
    });
  });
});
