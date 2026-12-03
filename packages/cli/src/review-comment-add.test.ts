/**
 * Tests `hercule review-comment add`: it quotes the lines from the checkout's
 * diff and creates the comment with them, and it creates nothing when it
 * cannot quote them.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildSession, buildWorkspace } from "@hercule/client-core/threads/testing";
import { main } from "./index";
import { buildId, stubFetch, stubIo, type StubRequest } from "./testing";

const SESSION_ID = buildId("5e55100a");
const WORKSPACE_ID = buildId("90a4c5a1");
const CHECKOUT_ID = buildId("c4ec0a17");
const AT = "2026-12-03T10:00:00.000Z";

const PATCH = [
  "@@ -10,3 +10,4 @@",
  " const sum = items.reduce(add, 0);",
  "-return sum;",
  "+const delivery = deliveryCost(items);",
  "+return sum + delivery;",
  " }",
].join("\n");

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "hercule-review-comment-"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

/** Returns a CLI on a stub controller whose session works in one checkout, with `patch` as the file's diff. */
const createCli = (patch: string | null = PATCH, stdin = "This skips the delivery cost.") => {
  const fetch = stubFetch((request: StubRequest) => {
    if (request.path === `/api/v1/sessions/${SESSION_ID}`)
      return buildSession({
        id: SESSION_ID,
        workspaceId: WORKSPACE_ID,
        runnerId: buildId("1"),
        providerAccountId: buildId("2"),
        permissionProfileId: buildId("3"),
      });
    if (request.path === `/api/v1/workspaces/${WORKSPACE_ID}`)
      return buildWorkspace({
        id: WORKSPACE_ID,
        runnerId: buildId("1"),
        checkouts: [
          {
            checkoutId: CHECKOUT_ID,
            resourceId: buildId("4"),
            form: "worktree",
            subdirectory: null,
            branch: "delivery",
            branches: ["delivery"],
            defaultBranch: "main",
            remoteBranches: [],
            headCommit: null,
            baseCommit: null,
            startingRevision: null,
            baseBranch: null,
            changeTotals: null,
          },
        ],
      });
    if (request.path === `/api/v1/workspaces/${WORKSPACE_ID}/file-diff`)
      return {
        path: "src/cart.ts",
        previousPath: null,
        change: "modified",
        additions: 2,
        deletions: 1,
        binary: patch === null,
        patch,
        ...(patch === null ? { patchOmitted: "binary" } : {}),
      };
    if (
      request.method === "POST" &&
      request.path === `/api/v1/sessions/${SESSION_ID}/review-comments`
    )
      return {
        id: buildId("c0"),
        sessionId: SESSION_ID,
        ...(request.body as object),
        state: "included",
        createdAt: AT,
        createdBy: "user",
        updatedAt: AT,
      };
    return {};
  });
  const io = stubIo({
    env: { HERCULE_TOKEN: "test-token", HERCULE_API_URL: "http://controller.test" },
    fetch,
    stdin,
  });
  return {
    io,
    fetch,
    run: (...argv: ReadonlyArray<string>) => main(["--home", home, ...argv], io),
  };
};

/** The body of the create request the CLI sent, or undefined when it sent none. */
const readCreated = (calls: ReadonlyArray<StubRequest>) =>
  calls.find((call) => call.method === "POST")?.body as
    | { anchor: Record<string, unknown>; body: string }
    | undefined;

describe("hercule review-comment add", () => {
  it("quotes the lines of the new side from the diff, and creates the comment with them", async () => {
    const { run, fetch } = createCli();

    const code = await run(
      "review-comment",
      "add",
      SESSION_ID,
      "--checkout",
      CHECKOUT_ID.slice(-8),
      "--path",
      "src/cart.ts",
      "--lines",
      "11-12",
    );

    expect(code).toBe(0);
    expect(readCreated(fetch.calls)).toEqual({
      anchor: {
        kind: "workspaceDiff",
        checkoutId: CHECKOUT_ID,
        path: "src/cart.ts",
        side: "new",
        startLine: 11,
        endLine: 12,
        excerpt: "const delivery = deliveryCost(items);\nreturn sum + delivery;",
      },
      body: "This skips the delivery cost.",
    });
    const diffRead = fetch.calls.find((call) => call.path.endsWith("/file-diff"));
    expect(diffRead?.query.get("checkoutId")).toBe(CHECKOUT_ID);
    expect(diffRead?.query.get("path")).toBe("src/cart.ts");
  });

  it("quotes one line of the old side", async () => {
    const { run, fetch } = createCli();

    await run(
      "review-comment",
      "add",
      SESSION_ID,
      "--checkout",
      CHECKOUT_ID,
      "--path",
      "src/cart.ts",
      "--lines",
      "11",
      "--side",
      "old",
    );

    expect(readCreated(fetch.calls)?.anchor).toMatchObject({
      side: "old",
      startLine: 11,
      endLine: 11,
      excerpt: "return sum;",
    });
  });

  it.each([
    ["lines outside every hunk", PATCH, ["--lines", "40"], "not all in a hunk"],
    ["a file whose patch is left out", null, ["--lines", "11"], "left out"],
    ["one empty line", `@@ -1,1 +1,2 @@\n line\n+`, ["--lines", "2"], "is empty"],
  ])("creates nothing for %s, and says why", async (_name, patch, flags, reason) => {
    const { run, fetch, io } = createCli(patch);

    const code = await run(
      "review-comment",
      "add",
      SESSION_ID,
      "--checkout",
      CHECKOUT_ID,
      "--path",
      "src/cart.ts",
      ...flags,
    );

    expect(code).toBe(2);
    expect(readCreated(fetch.calls)).toBeUndefined();
    expect(io.stderr.join("\n")).toContain(reason);
  });

  it.each([
    [["--path", "src/cart.ts", "--lines", "11"], "--checkout is required"],
    [["--checkout", "c4ec0a17", "--path", "src/cart.ts", "--lines", "12-11"], "--lines takes"],
    [
      ["--checkout", "c4ec0a17", "--path", "src/cart.ts", "--lines", "11", "--side", "both"],
      "--side takes old or new",
    ],
    [
      ["--checkout", "00000000", "--path", "src/cart.ts", "--lines", "11"],
      "is no checkout of the session's workspace",
    ],
  ])("refuses a bad command line before it creates anything: %j", async (flags, message) => {
    const { run, fetch, io } = createCli();

    expect(await run("review-comment", "add", SESSION_ID, ...flags)).toBe(2);
    expect(readCreated(fetch.calls)).toBeUndefined();
    expect(io.stderr.join("\n")).toContain(message);
  });

  it("shows the whole command line, its own flags too, when the body would be read from a terminal", async () => {
    const fetch = stubFetch(() => ({}));
    const io = stubIo({
      env: { HERCULE_TOKEN: "test-token", HERCULE_API_URL: "http://controller.test" },
      fetch,
      tty: true,
    });

    const code = await main(
      [
        "--home",
        home,
        "review-comment",
        "add",
        SESSION_ID,
        "--checkout",
        "c4ec0a17",
        "--path",
        "src/cart.ts",
        "--lines",
        "11",
      ],
      io,
    );

    expect(code).toBe(2);
    expect(fetch.calls).toEqual([]);
    expect(io.stderr.join("\n")).toContain(
      `hercule review-comment add ${SESSION_ID} --checkout c4ec0a17 --path src/cart.ts --lines 11`,
    );
  });

  it("lists its own flags in its help", async () => {
    const { run, io } = createCli();

    expect(await run("review-comment", "add", "--help")).toBe(0);
    const help = io.stdout.join("\n");
    for (const flag of [
      "--checkout <id>",
      "--path <path>",
      "--lines <start>[-<end>]",
      "--side <side>",
    ])
      expect(help).toContain(flag);
  });
});
