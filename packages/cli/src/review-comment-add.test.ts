/**
 * Tests `hercule review-comment add`: it quotes the lines from a checkout's
 * diff, or from the pages of a change's files, and creates the comment with
 * them, and it creates nothing when it cannot quote them.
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
const ENTITY_ID = buildId("e4717e1d");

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
            defaultBranch: "main",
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

  it("creates nothing when lines cannot be quoted or the command line is invalid", async () => {
    const patchCases: ReadonlyArray<
      readonly [string, string | null, ReadonlyArray<string>, string]
    > = [
      ["lines outside every hunk", PATCH, ["--lines", "40"], "not all in a hunk"],
      ["a file whose patch is left out", null, ["--lines", "11"], "left out"],
      ["one empty line", `@@ -1,1 +1,2 @@\n line\n+`, ["--lines", "2"], "is empty"],
    ];
    for (const [label, patch, flags, reason] of patchCases) {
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
      expect(code, label).toBe(2);
      expect(readCreated(fetch.calls), label).toBeUndefined();
      expect(io.stderr.join("\n"), label).toContain(reason);
    }

    const cliCases: ReadonlyArray<readonly [ReadonlyArray<string>, string]> = [
      [["--path", "src/cart.ts", "--lines", "11"], "--checkout or --entity is required"],
      [
        ["--checkout", "c4ec0a17", "--entity", ENTITY_ID, "--path", "src/cart.ts", "--lines", "11"],
        "give --checkout or --entity, not both",
      ],
      [["--checkout", "c4ec0a17", "--path", "src/cart.ts", "--lines", "12-11"], "--lines takes"],
      [
        ["--checkout", "c4ec0a17", "--path", "src/cart.ts", "--lines", "11", "--side", "both"],
        "--side takes old or new",
      ],
      [
        ["--checkout", "00000000", "--path", "src/cart.ts", "--lines", "11"],
        "is no checkout of the session's workspace",
      ],
    ];
    for (const [flags, message] of cliCases) {
      const { run, fetch, io } = createCli();
      expect(await run("review-comment", "add", SESSION_ID, ...flags), flags.join(" ")).toBe(2);
      expect(readCreated(fetch.calls), flags.join(" ")).toBeUndefined();
      expect(io.stderr.join("\n"), flags.join(" ")).toContain(message);
    }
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
      "--entity <id>",
      "--path <path>",
      "--lines <start>[-<end>]",
      "--side <side>",
    ])
      expect(help).toContain(flag);
  });
});

describe("hercule review-comment add --entity", () => {
  /** One page of the change's files, as `externalEntity.readChanges` answers it. */
  interface Page {
    readonly base?: string;
    readonly head: string;
    readonly paths: ReadonlyArray<string>;
    readonly nextCursor?: string;
    readonly truncated?: boolean;
    readonly patch?: string | null;
  }

  /** Returns a CLI on a stub controller that answers each read of the change's files with the next of `pages`. */
  const createEntityCli = (pages: ReadonlyArray<Page>) => {
    let read = 0;
    const fetch = stubFetch((request: StubRequest) => {
      if (request.path === `/api/v1/external-entities/${ENTITY_ID}/changes`) {
        const page = pages[Math.min(read++, pages.length - 1)]!;
        const patch = page.patch === undefined ? PATCH : page.patch;
        return {
          base: page.base ?? "a".repeat(40),
          head: page.head,
          additions: 2,
          deletions: 1,
          files: page.paths.map((path) => ({
            path,
            previousPath: null,
            change: "modified",
            additions: 2,
            deletions: 1,
            binary: false,
            patch,
            ...(patch === null ? { patchOmitted: "tooLarge" } : {}),
          })),
          ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
          truncated: page.truncated ?? false,
        };
      }
      if (
        request.method === "POST" &&
        request.path === `/api/v1/sessions/${SESSION_ID}/review-comments`
      )
        return {
          id: buildId("c0"),
          sessionId: SESSION_ID,
          ...(request.body as object),
          state: "open",
          createdAt: AT,
          createdBy: "user",
          updatedAt: AT,
        };
      return {};
    });
    const io = stubIo({
      env: { HERCULE_TOKEN: "test-token", HERCULE_API_URL: "http://controller.test" },
      fetch,
      stdin: "Round the total instead.",
    });
    const run = (...flags: ReadonlyArray<string>) =>
      main(
        ["--home", home, "review-comment", "add", SESSION_ID, "--entity", ENTITY_ID, ...flags],
        io,
      );
    const cursors = () =>
      fetch.calls
        .filter((call) => call.path.endsWith("/changes"))
        .map((call) => call.query.get("cursor"));
    return { run, fetch, io, cursors };
  };

  const HEAD = "b".repeat(40);
  const NEWER_HEAD = "c".repeat(40);

  it("pages the change's files until it finds the path, and anchors the comment on the change's diff", async () => {
    const { run, fetch, cursors } = createEntityCli([
      { head: HEAD, paths: ["src/a.ts"], nextCursor: "2" },
      { head: HEAD, paths: ["src/cart.ts"] },
    ]);

    expect(await run("--path", "src/cart.ts", "--lines", "11-12")).toBe(0);

    expect(cursors()).toEqual([null, "2"]);
    expect(readCreated(fetch.calls)).toEqual({
      anchor: {
        kind: "entityDiff",
        entityId: ENTITY_ID,
        commit: HEAD,
        path: "src/cart.ts",
        side: "new",
        startLine: 11,
        endLine: 12,
        excerpt: "const delivery = deliveryCost(items);\nreturn sum + delivery;",
      },
      body: "Round the total instead.",
    });
    // The comment quotes no outside thread, and needs no session or workspace read.
    expect(fetch.calls.some((call) => call.path.startsWith("/api/v1/workspaces"))).toBe(false);
  });

  it("reads again from the first page when the change's head moves between pages", async () => {
    const { run, fetch, cursors } = createEntityCli([
      { head: HEAD, paths: ["src/a.ts"], nextCursor: "2" },
      { head: NEWER_HEAD, paths: ["src/cart.ts"] },
      { head: NEWER_HEAD, paths: ["src/a.ts"], nextCursor: "2" },
      { head: NEWER_HEAD, paths: ["src/cart.ts"] },
    ]);

    expect(await run("--path", "src/cart.ts", "--lines", "11")).toBe(0);

    expect(cursors()).toEqual([null, "2", null, "2"]);
    expect(readCreated(fetch.calls)?.anchor).toMatchObject({
      excerpt: "const delivery = deliveryCost(items);",
    });
  });

  it("reads again from the first page when the change's base moves between pages, its head the same", async () => {
    const retargeted = "d".repeat(40);
    const { run, cursors } = createEntityCli([
      { head: HEAD, paths: ["src/a.ts"], nextCursor: "2" },
      { base: retargeted, head: HEAD, paths: ["src/cart.ts"] },
      { base: retargeted, head: HEAD, paths: ["src/a.ts"], nextCursor: "2" },
      { base: retargeted, head: HEAD, paths: ["src/cart.ts"] },
    ]);

    expect(await run("--path", "src/cart.ts", "--lines", "11")).toBe(0);

    expect(cursors()).toEqual([null, "2", null, "2"]);
  });

  it("creates nothing when the path is missing, patch omitted, cursor repeats, or head keeps moving", async () => {
    const cases: ReadonlyArray<readonly [string, ReadonlyArray<Page>, string]> = [
      [
        "a path in no page",
        [{ head: HEAD, paths: ["src/a.ts"], truncated: true }],
        "is not in the change's diff, as far as the source lists its files",
      ],
      [
        "a file whose patch is left out",
        [{ head: HEAD, paths: ["src/cart.ts"], patch: null }],
        "left out (too large to send)",
      ],
      [
        "a cursor that repeats",
        [{ head: HEAD, paths: ["src/a.ts"], nextCursor: "2" }],
        "did not stop paging its files",
      ],
      [
        "a head that keeps moving",
        [
          { head: HEAD, paths: [], nextCursor: "2" },
          { head: NEWER_HEAD, paths: [], nextCursor: "2" },
          { head: HEAD, paths: [], nextCursor: "2" },
          { head: NEWER_HEAD, paths: [], nextCursor: "2" },
          { head: HEAD, paths: [], nextCursor: "2" },
          { head: NEWER_HEAD, paths: [] },
        ],
        "moved to a new commit while its files were read, 3 times",
      ],
    ];
    for (const [label, pages, reason] of cases) {
      const { run, fetch, io } = createEntityCli(pages);
      expect(await run("--path", "src/cart.ts", "--lines", "11"), label).toBe(2);
      expect(readCreated(fetch.calls), label).toBeUndefined();
      expect(io.stderr.join("\n"), label).toContain(reason);
    }
  });
});
