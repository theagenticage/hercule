/**
 * Tests the Entity surface and the pull request overlay of the Changes
 * surface in the packaged app (spec 17 §Change views), signed in to a real
 * controller whose GitHub Connection reaches a stand-in for api.github.com
 * (`startHttpsStandIn`), and whose thread works on a scripted runner.
 *
 * The thread's checkout is on a pushed branch, so the controller looks the
 * branch up at GitHub when the thread is in view and links its pull request,
 * #7, to the thread's Task; the user links an issue, #5, by hand. The pull
 * request changes the scripted runner's two files, has one failed check, an
 * open review thread on `src/greeting.ts` line 2 and a resolved one.
 *
 * - The Thread Card's row of #7 opens its tab in Review mode: the compact
 *   Checks name the failed check, the toolbar's "2 files" lists the files,
 *   the Review Threads list the open thread and fold the resolved one, and
 *   the open thread sits under its line. "Add all to message" makes a
 *   composer chip, which the thread's card shows too, and Send carries it.
 * - The Changes tab of the checkout on #7's branch overlays the same open
 *   thread under the same line, by its text, and shows it as sent.
 * - The row of #5 opens Reference mode: while GitHub asks to wait, the tab
 *   says so, with how long, and reads nothing again on its own; Refresh,
 *   once the wait is over, draws the issue's description.
 * - All of it draws with no Content-Security-Policy violation.
 *
 * Every run uses a throwaway Hercule Home. Run `pnpm build:desktop` and
 * `pnpm build:binary` first.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { expect, it, onTestFinished } from "vitest";
import type { Locator, Page } from "playwright";
import { startHttpsStandIn, type StandInAnswer } from "../https-stand-in";
import { locateComposer } from "./composer-helpers";
import {
  arrangeFleet,
  chooseMenuItemWithPageFocused,
  keepWindowOnTop,
  openSignedIn,
  openThread,
} from "./harness";

const REPOSITORY = "example/greeter";
const PROMPT = "Say hello to the world.";
const PULL_REQUEST_REF = `github:pr:${REPOSITORY}#7`;
const ISSUE_REF = `github:issue:${REPOSITORY}#5`;
const AT = "2026-11-02T10:00:00Z";
const BASE_SHA = "4f1c2a9e0b7d3c5a6e8f9b0a1c2d3e4f5a6b7c8d";
const HEAD_SHA = "9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d";

/** The hunk GitHub gives the open thread: from the header to the commented line, new line 2. */
const THREAD_HUNK = [
  "@@ -1,3 +1,4 @@",
  ' const greeting: string = "hi";',
  "-console.log(greeting);",
  "+// Says hello, once.",
].join("\n");

/** What the stand-in says of the world, which the test changes as it goes. */
interface GithubWorld {
  /** The branch of the thread's checkout, which is #7's head. */
  branch: string;
  /** Whether a read of #5's body is answered with a rate limit. */
  issueRateLimited: boolean;
}

/** Builds pull request #7 as GitHub's GraphQL lookups return it. */
const buildPullRequestNode = (world: GithubWorld) => ({
  __typename: "PullRequest",
  number: 7,
  title: "Say hello to the world",
  url: `https://github.com/${REPOSITORY}/pull/7`,
  bodyText: "Greets the world.",
  isDraft: false,
  state: "OPEN",
  createdAt: AT,
  updatedAt: AT,
  author: { login: "dev-sam" },
  repository: { nameWithOwner: REPOSITORY, createdAt: AT },
  headRefName: world.branch,
  headRepository: { nameWithOwner: REPOSITORY },
  reviewDecision: null,
  additions: 5,
  deletions: 1,
  changedFiles: 2,
  commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] },
});

/** Issue #5 as GitHub's GraphQL lookups return it. */
const ISSUE_NODE = {
  __typename: "Issue",
  number: 5,
  title: "Greet in Dutch too",
  url: `https://github.com/${REPOSITORY}/issues/5`,
  bodyText: "Say hallo to Dutch visitors.",
  state: "OPEN",
  stateReason: null,
  updatedAt: AT,
  repository: { nameWithOwner: REPOSITORY, createdAt: AT },
  assignees: { totalCount: 0, nodes: [] },
  labels: { nodes: [] },
};

/** #7's two review threads: one open on line 2 of the greeting, one resolved. */
const REVIEW_THREADS = [
  {
    id: "PRRT_open",
    path: "src/greeting.ts",
    diffSide: "RIGHT",
    line: 2,
    startLine: null,
    originalLine: 2,
    originalStartLine: null,
    isResolved: false,
    isOutdated: false,
    comments: {
      nodes: [
        {
          author: { login: "marta-vos" },
          body: "Why only once?",
          createdAt: AT,
          url: `https://github.com/${REPOSITORY}/pull/7#discussion_r1`,
          diffHunk: THREAD_HUNK,
        },
      ],
    },
  },
  {
    id: "PRRT_resolved",
    path: "src/styles/greeting.css",
    diffSide: "RIGHT",
    line: 2,
    startLine: null,
    originalLine: 2,
    originalStartLine: null,
    isResolved: true,
    isOutdated: false,
    comments: {
      nodes: [
        {
          author: { login: "dev-sam" },
          body: "Use the ink token.",
          createdAt: AT,
          url: `https://github.com/${REPOSITORY}/pull/7#discussion_r2`,
          diffHunk: "@@ -0,0 +1,3 @@\n+.greeting {\n+  color: var(--ink);",
        },
      ],
    },
  },
];

/** #7's files, as GitHub's REST API lists them: the scripted runner's two files. */
const PULL_REQUEST_FILES = [
  {
    filename: "src/greeting.ts",
    status: "modified",
    additions: 2,
    deletions: 1,
    patch: [
      "@@ -1,3 +1,4 @@",
      ' const greeting: string = "hi";',
      "-console.log(greeting);",
      "+// Says hello, once.",
      "+console.log(`${greeting}, world`);",
      " export { greeting };",
    ].join("\n"),
  },
  {
    filename: "src/styles/greeting.css",
    status: "added",
    additions: 3,
    deletions: 0,
    patch: ["@@ -0,0 +1,3 @@", "+.greeting {", "+  color: var(--ink);", "+}"].join("\n"),
  },
];

/** #7's change, checks and body, as the blocks read (`readBlocks`) asks for them. */
const PULL_REQUEST_BLOCKS_NODE = (world: GithubWorld) => ({
  body: "Greets the world, once.",
  headRefName: world.branch,
  baseRefName: "main",
  changedFiles: 2,
  additions: 5,
  deletions: 1,
  commits: {
    totalCount: 1,
    nodes: [
      {
        commit: {
          statusCheckRollup: {
            contexts: {
              checkRunCountsByState: [
                { state: "SUCCESS", count: 3 },
                { state: "FAILURE", count: 1 },
              ],
              statusContextCountsByState: [],
              nodes: [
                {
                  __typename: "CheckRun",
                  name: "unit tests",
                  status: "COMPLETED",
                  conclusion: "FAILURE",
                  detailsUrl: null,
                },
              ],
            },
          },
        },
      },
    ],
  },
});

/** Answers one GraphQL document the way GitHub does for the reads the GitHub plugin makes. */
function answerGraphql(query: string, world: GithubWorld): StandInAnswer {
  if (query.includes("reviewThreads(")) {
    return {
      status: 200,
      json: {
        data: {
          repository: {
            pullRequest: { reviewThreads: { totalCount: 2, nodes: REVIEW_THREADS } },
          },
        },
      },
    };
  }
  if (query.includes("{ pullRequest(number: $number)")) {
    return {
      status: 200,
      json: { data: { repository: { pullRequest: PULL_REQUEST_BLOCKS_NODE(world) } } },
    };
  }
  if (query.includes("{ issue(number: $number)")) {
    return world.issueRateLimited
      ? { status: 429, json: { message: "slow down" }, headers: { "retry-after": "2" } }
      : {
          status: 200,
          json: {
            data: {
              repository: {
                issue: {
                  body: "Say hallo to Dutch visitors.",
                  comments: { totalCount: 0 },
                  milestone: null,
                },
              },
            },
          },
        };
  }
  const data: Record<string, unknown> = { viewer: { login: "example-dev" } };
  if (query.includes("search(")) {
    data["search"] = {
      issueCount: 0,
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [],
    };
  }
  // The pull requests whose head is a branch the controller looks up.
  for (const [, index] of query.matchAll(/\bb(\d+): repository\(/g)) {
    data[`b${index}`] = { pullRequests: { nodes: [buildPullRequestNode(world)] } };
  }
  // The things a list of refs names.
  for (const [, index, selection] of query.matchAll(
    /\bt(\d+): repository\([^)]*\) \{ (\.\.\.RepositoryFields|\w+)/g,
  )) {
    data[`t${index}`] =
      selection === "...RepositoryFields"
        ? { nameWithOwner: REPOSITORY, createdAt: AT }
        : selection === "issue"
          ? { issue: ISSUE_NODE }
          : { [selection!]: buildPullRequestNode(world) };
  }
  return { status: 200, json: { data } };
}

/** Answers a request to `api.github.com` from `world`. */
function answerGithub(
  request: { readonly path: string; readonly body: string },
  world: GithubWorld,
): StandInAnswer {
  const path = request.path.split("?")[0];
  if (path === "/user") {
    return {
      status: 200,
      json: { login: "example-dev", id: 4242 },
      headers: { "x-oauth-scopes": "repo, read:org" },
    };
  }
  if (path === "/graphql") {
    return answerGraphql((JSON.parse(request.body) as { query: string }).query, world);
  }
  if (path === `/repos/${REPOSITORY}/pulls/7`) {
    return {
      status: 200,
      json: {
        base: { sha: BASE_SHA },
        head: { sha: HEAD_SHA },
        additions: 5,
        deletions: 1,
        changed_files: 2,
      },
    };
  }
  if (path === `/repos/${REPOSITORY}/pulls/7/files`) {
    return { status: 200, json: PULL_REQUEST_FILES };
  }
  if (path === "/search/issues") return { status: 200, json: { total_count: 0, items: [] } };
  // Every other feed (notifications, teams, repositories) has nothing to report.
  return { status: 200, json: [] };
}

/** Starts counting Content-Security-Policy violations in `page`. */
async function countViolations(page: Page): Promise<void> {
  await page.evaluate(() => {
    const violations: string[] = [];
    Object.assign(globalThis, { violations });
    document.addEventListener("securitypolicyviolation", (event) => {
      violations.push(event.effectiveDirective);
    });
  });
}

/**
 * Returns the violations counted since `countViolations`, once a control
 * violation, an inline script the policy refuses, has arrived: Chromium
 * reports them in order, so any violation before it has arrived too.
 */
async function readViolations(page: Page): Promise<readonly string[]> {
  return page.evaluate(async () => {
    const control = document.createElement("script");
    const refused = new Promise<void>((resolve) => {
      document.addEventListener("securitypolicyviolation", () => resolve(), { once: true });
    });
    control.textContent = "void 0;";
    document.body.append(control);
    await refused;
    control.remove();
    return (globalThis as unknown as { violations: string[] }).violations;
  });
}

/**
 * Presses the Thread Card's row of `identifier`, which opens its tab in the
 * side pane. With the side pane open, the card floats from the dock pill's
 * toggle; a thing the card does not promote is in its Linked fold.
 */
async function openFromCard(page: Page, identifier: string): Promise<void> {
  const card = page.locator(".thread-card");
  const row = card.locator(".thread-card-press", {
    has: page.locator(".thread-card-dim", { hasText: identifier }),
  });
  const firstRow = card.locator(".thread-card-row").first();
  if (!(await firstRow.isVisible())) {
    await page.locator('.header-end button[aria-label="Thread card"]').click();
    await firstRow.waitFor();
  }
  const linked = card.locator('.thread-card-press[aria-expanded="false"]', { hasText: "Linked" });
  if (!(await row.isVisible()) && (await linked.isVisible())) await linked.click();
  await row.click();
}

/** Returns the open review thread's card in `scope`, under line 2 of the greeting's diff. */
const locateOpenThread = (scope: Locator): Locator =>
  scope.locator('.changes-file[data-file-path="src/greeting.ts"] [data-thread-id="PRRT_open"]');

it("opens a pull request and an issue from the Thread Card, adds a review thread to a message, and overlays it on the Changes", async () => {
  const world: GithubWorld = { branch: "", issueRateLimited: true };
  const standIn = await startHttpsStandIn({
    host: "api.github.com",
    answer: (request) => answerGithub(request, world),
  });
  onTestFinished(standIn.stop);
  const { url, fleet, client, waitForStatus } = await arrangeFleet({
    controllerEnv: standIn.controllerEnv,
  });
  const connection = await client.connection.create({
    payload: { type: "github/github", credentials: { pat: "ghp_exampleGreeterToken" } },
  });
  const project = await fleet.createProject("Greeter");
  const repository = await client.resource.create({
    payload: {
      kind: "repo",
      remote: `https://github.com/${REPOSITORY}`,
      projectIds: [project.id],
      connectionId: connection.id,
    },
  });
  const runner = await fleet.enlistRunner("studio");
  const { thread, played } = await fleet.spawnScriptedThread(
    {
      runner,
      prompt: PROMPT,
      projectId: project.id,
      workspace: { kind: "ephemeral", checkouts: [{ resourceId: repository.id }] },
    },
    [{ kind: "end", state: "completed" }],
  );
  await played;
  await waitForStatus(thread.id, "idle");

  // The checkout's branch is pushed, so a look at the thread finds its pull request.
  const { taskId, workspaceId } = await client.session.read({ params: { id: thread.id } });
  const workspace = await client.workspace.read({ params: { id: workspaceId! } });
  world.branch = workspace.checkouts[0]!.branch!;
  const observedBefore = workspace.observedAt;
  runner.pushBranches(workspaceId!);
  // The push reaches the controller as a new observation of the workspace.
  await expect
    .poll(
      async () =>
        (await client.workspace.read({ params: { id: workspaceId! } })).observedAt !==
        observedBefore,
    )
    .toBe(true);
  await client.task.linkEntity({ params: { id: taskId! }, payload: { ref: ISSUE_REF } });
  await expect
    .poll(
      async () => {
        await client.externalEntity.reportAttention({
          payload: { target: { kind: "thread", id: thread.id } },
        });
        const { items } = await client.externalEntity.listForTask({ params: { taskId: taskId! } });
        return items.map((entity) => entity.ref).toSorted();
      },
      {
        timeout: 30_000,
        interval: 1000,
        message: `GitHub was asked: ${JSON.stringify(
          standIn.requests.map((request) => `${request.path} ${request.body.slice(0, 300)}`),
        )}`,
      },
    )
    .toEqual([ISSUE_REF, PULL_REQUEST_REF].toSorted());

  const { app, page } = await openSignedIn(url);
  await keepWindowOnTop(app);
  await openThread(page, PROMPT);
  await countViolations(page);
  const pane = page.getByRole("complementary", { name: "Side pane" });

  // The card's row of the pull request opens it in Review mode.
  await openFromCard(page, "#7");
  const review = pane.locator(".entity");
  await review.getByRole("heading", { name: "#7 Say hello to the world" }).waitFor();
  await review.locator(".entity-fold", { hasText: "1 failed" }).getByText("unit tests").waitFor();
  const reviewThread = locateOpenThread(review);
  await reviewThread.getByText("Why only once?").waitFor();
  // The resolved thread is folded to its head and its first line, shown once.
  const resolved = review.locator('[data-thread-id="PRRT_resolved"]');
  await resolved.getByText("Resolved").waitFor();
  await resolved.locator(".changes-thread-preview", { hasText: "Use the ink token." }).waitFor();
  expect(await resolved.getByText("Use the ink token.").count()).toBe(1);

  // The toolbar's "2 files" shows the list of the change's files.
  await review.getByRole("button", { name: "2 files, show the list" }).click();
  await review
    .getByRole("navigation", { name: "Changed files" })
    .getByText("greeting.css")
    .waitFor();
  await review.getByRole("button", { name: "2 files, hide the list" }).click();

  // The Review Threads list the open thread, and fold the resolved one. "Add all to message"
  // makes a chip, the thread's card in the diff says so too, and Send carries the thread.
  const section = review.getByRole("region", { name: "Review threads" });
  await section.getByText("1 open").waitFor();
  await section.locator('[data-thread-row="PRRT_open"]').getByText("Why only once?").waitFor();
  await section.getByRole("button", { name: "1 resolved" }).waitFor();
  await section.getByRole("button", { name: "Add all to message" }).click();
  await reviewThread.getByRole("button", { name: "In next message" }).waitFor();
  await section
    .getByRole("button", { name: "Take the thread on greeting.ts:2 out of the next message" })
    .waitFor();
  const chips = page.getByRole("group", { name: "Review comments in the next message" });
  await chips.getByText("greeting.ts:2").waitFor();
  await locateComposer(page).send.click();
  const transcript = page.locator('section[aria-label="Transcript"]');
  const fold = transcript.getByRole("button", { name: "Review · 1 comment" });
  await fold.waitFor();
  await chips.waitFor({ state: "detached" });
  await fold.click();
  await transcript.locator(".review-sent-card").getByText("marta-vos: Why only once?").waitFor();
  await reviewThread.getByText("Sent").waitFor();

  // The Changes tab of the checkout on #7's branch overlays the same thread, sent.
  await chooseMenuItemWithPageFocused(app, "View", "Toggle Changes");
  const changes = pane.locator('section[aria-label="Changes"]');
  const overlaid = locateOpenThread(changes);
  await overlaid.getByText("Why only once?").waitFor();
  await overlaid.getByText("Sent").waitFor();
  // The resolved thread shows here too, folded to its head and its first line.
  const resolvedOverlaid = changes.locator('[data-thread-id="PRRT_resolved"]');
  await resolvedOverlaid.getByText("Resolved").waitFor();
  await resolvedOverlaid
    .locator(".changes-thread-preview", { hasText: "Use the ink token." })
    .waitFor();
  expect(await resolvedOverlaid.getByText("Use the ink token.").count()).toBe(1);
  expect(
    await changes
      .locator('.changes-file[data-file-path="src/greeting.ts"]')
      .getByRole("img", { name: "1 open review thread" })
      .count(),
  ).toBe(1);

  // The issue opens in Reference mode. GitHub asks to wait, which the tab says, and nothing
  // reads again on its own; once the wait is over, Refresh draws the issue's body.
  const asked = standIn.requests.length;
  await openFromCard(page, "#5");
  const reference = pane.locator(".entity");
  await reference.getByRole("heading", { name: "#5 Greet in Dutch too" }).waitFor();
  await reference.getByText("The source asked Hercule to wait").waitFor();
  await sleep(3000);
  const issueReads = standIn.requests
    .slice(asked)
    .filter((request) => request.body.includes("{ issue(number: $number)"));
  expect(issueReads).toHaveLength(1);
  world.issueRateLimited = false;
  await reference.getByRole("button", { name: "Refresh" }).click();
  await reference.getByText("Say hallo to Dutch visitors.").waitFor();

  expect(await readViolations(page)).toEqual(["script-src-elem"]);
}, 180_000);
