/**
 * Test helpers every adapter needs but no adapter owns:
 *
 * - a scratch home per test;
 * - a stream of lines a test pushes into;
 * - waiting for an adapter that reports on its event stream rather than
 *   through the return value of the call;
 * - the User Material of a Thread that has no paths to pass;
 * - attachment uploaders: one for tests that have no controller, and one that
 *   keeps every image as soon as the test lets it.
 *
 * They live here rather than in one adapter's folder so that copies cannot
 * drift apart, for example a wait with a different timeout, or a home one copy
 * forgets to remove.
 */
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFailed, onTestFinished } from "vitest";
import * as Effect from "effect/Effect";
import type { HarnessEvent, ToolResultImage } from "@hercule/protocol";
import { SESSION_STOPPED, type AttachmentUploader } from "../attachments";
import type {
  LocalAttachment,
  HarnessRunnerContext,
  TextGenerationContext,
  UserMaterial,
} from "./index";

const homes: Array<string> = [];

/** Deletes every scratch home the tests created. Each test file calls it once. */
export const cleanupHomes = (): void => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
};

/**
 * Creates a scratch home for one test, with `label` (the harness) in its name, and returns its
 * path. The path has no symbolic link in it: on macOS the temporary folder is reached through a
 * link, and code that returns resolved paths would otherwise not match what a test expects.
 */
export const createScratchHome = (label: string): string => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), `hercule-${label}-`)));
  homes.push(home);
  return home;
};

/**
 * Returns the context of a text generation made from `ctx`: the runner has
 * found the binary and made an empty scratch directory for the call. The
 * directory is removed by `cleanupHomes`, because an adapter never removes it.
 */
export const buildTextGenerationContext = (ctx: HarnessRunnerContext): TextGenerationContext => ({
  ...ctx,
  binary: ctx.binary ?? "/usr/local/bin/harness",
  cwd: createScratchHome("text-generation"),
});

/** The native session id a test resumes. `CWD` is the directory that session ran in. */
export const PRIOR = "0199e0e7-0000-7000-8000-0000000000fa";

export const CWD = "/tmp/work";

/** Creates a stream of lines that a test pushes into and the code under test reads once. */
export const createLines = (): {
  readonly push: (line: string) => void;
  readonly end: () => void;
  /** Makes the reader fail with `error` once it has read the lines pushed before. */
  readonly fail: (error: Error) => void;
  readonly iterable: AsyncIterable<string>;
} => {
  const queued: Array<string> = [];
  let wake: (() => void) | undefined;
  let ended = false;
  let failure: Error | undefined;
  const wakeReader = (): void => {
    const pending = wake;
    wake = undefined;
    pending?.();
  };
  return {
    push: (line) => {
      queued.push(line);
      wakeReader();
    },
    end: () => {
      ended = true;
      wakeReader();
    },
    fail: (error) => {
      failure = error;
      wakeReader();
    },
    iterable: {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          while (queued.length > 0) yield queued.shift()!;
          if (failure !== undefined) throw failure;
          if (ended) return;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      },
    },
  };
};

/**
 * Waits until `ready` returns true. It has no deadline of its own: how long an
 * adapter takes depends on how busy the machine is, so a budget would fail a
 * correct adapter on a slow one. A hang is caught by the test's own limit
 * (`HANG_LIMIT_MS` in `vitest.config.ts`), and then `what` is logged, so the
 * failure still says what the adapter never did. `what` may be a function, so
 * the message can describe the state at the failure rather than at the start of
 * the wait.
 *
 * `ready` reads state that nobody tells the wait about, so the wait checks it
 * again after each short yield to the event loop. That cadence only decides how
 * soon the wait notices; it never decides whether the wait passes.
 */
export const waitUntil = async (
  what: string | (() => string),
  ready: () => boolean,
): Promise<void> => {
  if (ready()) return;
  const buildHangMessage = (): string =>
    `the adapter never ${typeof what === "string" ? what : what()}`;
  let waiting = true;
  let testFinished = false;
  onTestFailed(() => {
    if (waiting) console.error(buildHangMessage());
  });
  onTestFinished(() => {
    testFinished = true;
  });
  try {
    for (;;) {
      if (testFinished) throw new Error(buildHangMessage());
      if (ready()) return;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  } finally {
    waiting = false;
  }
};

/** The least event-loop turns `settle` lets pass. */
const SETTLE_TURNS = 50;

/** The least time `settle` lets pass, for what turns cannot count. */
const SETTLE_MS = 20;

/**
 * Waits long enough for anything already in flight to arrive, so a test that
 * then sees nothing can trust it. It waits for at least `SETTLE_TURNS` turns of
 * the event loop and at least `SETTLE_MS`, whichever takes longer. The turns are
 * what a busy machine cannot shorten: what a scripted adapter does in answer to a
 * pushed line is a chain of promises, and that chain takes turns, not
 * milliseconds. The time is for work the turns cannot count, such as a file read,
 * which is still no proof. Prefer waiting for an event that must come after the
 * thing that should not have happened.
 */
export const settle = async (): Promise<void> => {
  const time = new Promise<void>((resolve) => setTimeout(resolve, SETTLE_MS));
  for (let turn = 0; turn < SETTLE_TURNS; turn++)
    await new Promise<void>((resolve) => setImmediate(resolve));
  await time;
};

export const filterByTag = <Tag extends HarnessEvent["_tag"]>(
  seen: ReadonlyArray<HarnessEvent>,
  tag: Tag,
): ReadonlyArray<Extract<HarnessEvent, { _tag: Tag }>> =>
  seen.filter((event): event is Extract<HarnessEvent, { _tag: Tag }> => event._tag === tag);

/**
 * User Material with nothing in it: what a Thread gets when its user has none
 * of the material, and what a Claude Code Thread always gets, because Claude
 * reads the user's material through links in its Harness Home.
 */
export const NO_USER_MATERIAL: UserMaterial = {
  promptTemplateDirs: [],
  instructions: undefined,
  instructionsFile: undefined,
  warnings: [],
};

/**
 * An attachment uploader for a test with no controller: it uploads nothing
 * and returns every image from a tool's result as unavailable.
 */
export const NO_CONTROLLER_UPLOADER: AttachmentUploader = {
  upload: () =>
    Effect.succeed({ type: "image", unavailable: "This test has no controller to keep images." }),
};

/**
 * Creates an uploader that keeps each image once the test calls `release`, and
 * not before. `uploads` records the bytes of every image it was given, and
 * `reference` is what it answers for each. Like the real one, it answers that
 * the session stopped when the signal is aborted first.
 */
export const createHoldingUploader = () => {
  const uploads: Array<Buffer> = [];
  const reference: ToolResultImage = {
    type: "image",
    attachment: {
      id: "0199e0e7-0000-7000-8000-0000000000a2",
      mimeType: "image/png",
      sizeBytes: PNG_BYTES.length,
    },
  };
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const uploader: AttachmentUploader = {
    upload: (_sessionId, bytes, signal) => {
      uploads.push(Buffer.from(bytes));
      return Effect.promise(
        () =>
          new Promise<ToolResultImage>((resolve) => {
            void released.then(() => resolve(reference));
            signal.addEventListener("abort", () =>
              resolve({ type: "image", unavailable: SESSION_STOPPED }),
            );
          }),
      );
    },
  };
  return { uploader, uploads, reference, release: () => release() };
};

/** A one-pixel PNG, small enough for every harness. */
export const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
  "base64",
);

/**
 * Writes `PNG_BYTES` into a scratch directory, as the runner's cache would,
 * and returns the image as an adapter receives it. `overrides` changes the
 * reference, for example its size, without changing the file.
 */
export const writeTestImage = (overrides: Partial<LocalAttachment> = {}): LocalAttachment => {
  const id = "0199e0e7-0000-7000-8000-0000000000a1";
  const path = join(createScratchHome("attachments"), id);
  writeFileSync(path, PNG_BYTES);
  return {
    id,
    name: "screenshot.png",
    mimeType: "image/png",
    sizeBytes: PNG_BYTES.length,
    sha256: "0".repeat(64),
    path,
    ...overrides,
  };
};
