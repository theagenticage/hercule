/**
 * What the end-to-end files that drive a composer share (`composer.test.ts`,
 * `composer-field.test.ts` and `menu.test.ts`): arranging a thread with a
 * composer and reading it.
 */
import type { Locator, Page } from "playwright";
import { expect } from "vitest";
import { recordFrames, type FrameRecordingGlobal } from "./harness";

/** The parts of the open thread's composer that a test reads or clicks. */
export interface Composer {
  /** The composer itself, whose class says whether it is shrunk. */
  readonly root: Locator;
  readonly field: Locator;
  readonly send: Locator;
  readonly stop: Locator;
  /** The button that opens the model options menu. Its text is the effort, such as "Effort: Medium". */
  readonly optionsTrigger: Locator;
  /** The model pill, the button that opens the model menu. */
  readonly modelPick: Locator;
  readonly optionsMenu: Locator;
  readonly modelMenu: Locator;
  /** The note that a picked model applies on send. It is empty while no model is picked. */
  readonly note: Locator;
}

/**
 * Returns the parts of the open thread's composer. The two triggers are found
 * by their place in the row, because their names are what they show, and
 * that changes with a pick.
 */
export function locateComposer(page: Page): Composer {
  return {
    root: page.locator(".composer"),
    field: page.getByRole("textbox", { name: "Message" }),
    send: page.getByRole("button", { name: "Send", exact: true }),
    stop: page.getByRole("button", { name: "Stop", exact: true }),
    optionsTrigger: page.locator(".composer-row button.pick:not(.pick--model)"),
    modelPick: page.locator(".composer-row button.pick--model"),
    optionsMenu: page.getByRole("dialog", { name: "Model options", exact: true }),
    modelMenu: page.getByRole("dialog", { name: "Model", exact: true }),
    note: page.locator(".composer-note"),
  };
}

/** The page's global object, with the reads `recordCommentReads` keeps on it. */
type CommentReadsGlobal = FrameRecordingGlobal & { commentReadStarts?: number[] };

/**
 * Starts recording when each finished read of a thread's review comments
 * began, on the page's `performance.now()` clock, in `commentReadStarts` on
 * the page's global object. It runs in the page, so it closes over nothing in
 * this file.
 */
function recordCommentReads(): void {
  const starts: number[] = [];
  (globalThis as CommentReadsGlobal).commentReadStarts = starts;
  new PerformanceObserver((entries) => {
    for (const entry of entries.getEntries()) {
      if (new URL(entry.name).pathname.endsWith("/review-comments")) starts.push(entry.startTime);
    }
  }).observe({ type: "resource" });
}

/**
 * Starts watching what `waitForSendEnabled` waits for. Call it before the
 * thread opens, so that it sees the thread subscribe to its review comments.
 */
export async function watchCommentReads(page: Page): Promise<void> {
  await page.evaluate(recordFrames);
  await page.evaluate(recordCommentReads);
}

/**
 * Checks, in the page, whether the open thread's review comments have been
 * read since the controller's first push on the `reviewComment` topic: a read
 * that began after that push has finished. Returns "unwatched" when
 * `watchCommentReads` did not run.
 */
function readCommentsReadAfterFirstPush(): boolean | "unwatched" {
  const { sentFrames, receivedFrames, receivedAt, commentReadStarts } =
    globalThis as CommentReadsGlobal;
  if (
    sentFrames === undefined ||
    receivedFrames === undefined ||
    receivedAt === undefined ||
    commentReadStarts === undefined
  ) {
    return "unwatched";
  }
  interface Message {
    readonly _tag?: string;
    readonly id?: unknown;
    readonly requestId?: unknown;
    readonly payload?: { readonly topic?: string };
  }
  const parse = (frame: string): Message[] => {
    try {
      return [JSON.parse(frame) as Message | Message[]].flat();
    } catch {
      return [];
    }
  };
  const subscription = sentFrames
    .flatMap(parse)
    .findLast(
      (message) => message._tag === "Request" && message.payload?.topic === "reviewComment",
    );
  if (subscription === undefined) return false;
  const pushIndex = receivedFrames.findIndex((frame) =>
    parse(frame).some(
      (message) => message._tag === "Chunk" && message.requestId === subscription.id,
    ),
  );
  if (pushIndex === -1) return false;
  const pushedAt = receivedAt[pushIndex]!;
  return commentReadStarts.some((start) => start > pushedAt);
}

/**
 * Waits until the composer's Send button is enabled for good. The composer
 * sends nothing while it is disabled, whether the user presses ⏎ in the field
 * or chooses Thread > Send. A click on the button needs no such wait, because
 * Playwright waits for the button to be enabled before it clicks.
 *
 * Send is disabled until the thread's review comments are read, and again
 * whenever something marks them stale. Opening a thread reads them first and
 * subscribes to their topic after, and the controller's first push on that
 * subscription marks them stale. Send then turns off until the next read
 * answers, so a Send seen enabled before that push can be off again a moment
 * later. This waits for the read after the push first, which needs
 * `watchCommentReads` called before the thread opened.
 */
export async function waitForSendEnabled(composer: Composer): Promise<void> {
  const page = composer.root.page();
  await expect
    .poll(
      async () => {
        const read = await page.evaluate(readCommentsReadAfterFirstPush);
        if (read === "unwatched") {
          throw new Error("call watchCommentReads before the thread opens");
        }
        return read;
      },
      { timeout: 30_000 },
    )
    .toBe(true);
  await expect.poll(() => composer.send.isEnabled()).toBe(true);
}

/** Where an element is drawn, in CSS pixels from the window's top left corner. */
export interface Box {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
  readonly width: number;
  readonly height: number;
}

/** Returns where the element `locator` finds is drawn. */
export function readBox(locator: Locator): Promise<Box> {
  return locator.evaluate((element) => {
    const { top, bottom, left, right, width, height } = element.getBoundingClientRect();
    return { top, bottom, left, right, width, height };
  });
}
