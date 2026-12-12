/**
 * The Changes world of the counts page (perf-counts.tsx, `?screen=changes`):
 * the handlers of a stubbed controller whose working thread, "Fix flaky
 * webhook tests", is writing its answer while its workspace holds a 40-file
 * diff (spec 17 §What change views cost). Each file is a TypeScript module
 * with two changed hunks, so opening the Changes tab draws and tokenizes
 * every file near the screen while the turn streams. The thread holds a
 * Review Comment on each of the first ten files, a finding on every other
 * one, so the margin places and draws them as the files come near.
 */
import {
  buildFileDiffHandler,
  buildFileDiffsHandler,
  type Handler,
} from "@hercule/client-core/testing";
import type { FileDiff, ReviewComment, TranscriptRow } from "@hercule/contract";
import { FIXTURE_THREADS, FIXTURE_WORLD, pageTranscriptRows } from "../app/fake-controller";
import { buildFixtureChanges, buildFixtureDiff } from "./changes-fixture";

/** How many files the diff holds. */
export const CHANGES_WORLD_FILES = 40;

/** The thread that streams while its Changes tab is open. */
export const CHANGES_THREAD = FIXTURE_THREADS.flaky;

/** The turn and the item the thread's agent is writing, which the counts check taps text into. */
export const CHANGES_STREAM = { turnId: "turn-1", itemId: "turn-1-answer" } as const;

const WORKSPACE = FIXTURE_WORLD.THREAD_3F1;
const CHECKOUT_ID = WORKSPACE.checkouts[0]!.checkoutId;

/** Returns the `n`th file's diff: a webhook handler module whose retry and logging changed. */
const buildWorldDiff = (n: number): FileDiff => {
  const name = `handler${String(n).padStart(2, "0")}`;
  return buildFixtureDiff(`src/webhooks/${name}.ts`, [
    {
      oldStart: 1,
      newStart: 1,
      lines: [
        ' import type { WebhookEvent } from "../types";',
        '-import { retry } from "../retry";',
        '+import { retry, type RetryOptions } from "../retry";',
        '+import { logDelivery } from "../log";',
        " ",
        ` /** Delivers the events of ${name} to their subscriber, retrying a failed delivery. */`,
      ],
    },
    {
      oldStart: 12,
      newStart: 13,
      lines: [
        ` export async function deliver${String(n)}(event: WebhookEvent): Promise<boolean> {`,
        '-  const response = await retry(() => fetch(event.url, { method: "POST", body: event.body }), 3);',
        "-  return response.ok;",
        "+  const options: RetryOptions = { attempts: 5, backoffMs: 200, jitter: true };",
        "+  const response = await retry(",
        '+    () => fetch(event.url, { method: "POST", body: JSON.stringify(event.body) }),',
        "+    options,",
        "+  );",
        "+  logDelivery(event.id, response.status, options.attempts);",
        "+  return response.ok && response.status !== 202;",
        " }",
      ],
    },
  ]);
};

const DIFFS = Array.from({ length: CHANGES_WORLD_FILES }, (_, index) => buildWorldDiff(index + 1));

/**
 * The thread's comments: one on the logging line of each of the first ten
 * files, the user's included in the next message and a reviewer's finding
 * waiting on the user, in turn.
 */
const COMMENTS: readonly ReviewComment[] = DIFFS.slice(0, 10).map((diff, index) => ({
  id: `01a23c00-0000-7000-8000-${String(index + 1).padStart(12, "0")}`,
  sessionId: CHANGES_THREAD.id,
  anchor: {
    kind: "workspaceDiff",
    checkoutId: CHECKOUT_ID,
    path: diff.path,
    side: "new",
    startLine: 19,
    endLine: 19,
    excerpt: "  logDelivery(event.id, response.status, options.attempts);",
  },
  body: "Log the delivery before the status check, so a 202 is logged too.",
  state: index % 2 === 0 ? "included" : "open",
  createdAt: "2026-09-10T09:03:40.000Z",
  createdBy: index % 2 === 0 ? "user" : `session:${FIXTURE_THREADS.runbook.id}`,
  updatedAt: "2026-09-10T09:03:40.000Z",
}));

/** The thread's transcript: a turn that has started. The agent's answer starts live (`ANSWER_STARTED`). */
const TRANSCRIPT: readonly TranscriptRow[] = [
  {
    position: 1,
    at: "2026-09-10T09:03:30.000Z",
    event: {
      _tag: "turn.started",
      eventId: "event-1",
      sessionId: CHANGES_THREAD.id,
      at: "2026-09-10T09:03:30.000Z",
      turnId: CHANGES_STREAM.turnId,
      model: "claude-sonnet-5",
    },
  },
];

/**
 * The row that starts the agent's answer, which the stream delivers live. The
 * transcript skips the text of an item that was already open when it began
 * to follow the thread, so the answer starts after the page has opened.
 */
export const ANSWER_STARTED: TranscriptRow = {
  position: 2,
  at: "2026-09-10T09:03:52.000Z",
  event: {
    _tag: "item.started",
    eventId: "event-2",
    sessionId: CHANGES_THREAD.id,
    at: "2026-09-10T09:03:52.000Z",
    turnId: CHANGES_STREAM.turnId,
    itemId: CHANGES_STREAM.itemId,
    kind: "assistant_message",
  },
};

/** Returns the handlers that answer the thread's reads and its workspace's changes. */
export function buildChangesWorld(): Record<string, Handler> {
  const path = `/api/v1/sessions/${CHANGES_THREAD.id}`;
  return {
    [`GET ${path}`]: { body: CHANGES_THREAD },
    [`GET ${path}/subagents`]: { body: { items: [] } },
    [`GET ${path}/transcript`]: (call) => ({ body: pageTranscriptRows(TRANSCRIPT, call.search) }),
    [`GET ${path}/inputs`]: { body: { items: [] } },
    [`GET ${path}/skills`]: { body: { items: [], skipped: [] } },
    [`GET ${path}/review-comments`]: { body: { items: COMMENTS } },
    "GET /api/v1/settings": { body: { controller: {}, user: {} } },
    [`GET /api/v1/workspaces/${WORKSPACE.id}/changes`]: {
      body: buildFixtureChanges(CHECKOUT_ID, DIFFS),
    },
    [`GET /api/v1/workspaces/${WORKSPACE.id}/file-diff`]: buildFileDiffHandler((path) =>
      DIFFS.find((each) => each.path === path),
    ),
    [`POST /api/v1/workspaces/${WORKSPACE.id}/file-diffs`]: buildFileDiffsHandler((path) =>
      DIFFS.find((each) => each.path === path),
    ),
  };
}
