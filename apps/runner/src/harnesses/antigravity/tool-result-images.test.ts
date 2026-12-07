/**
 * Tests how the read of an image finds `agy`'s copy of it: the matching of ACP
 * calls with the transcript's batches, the checks on the media file, and the
 * order the session's events keep while a read waits for its image. The steps
 * and updates have the shape `agy` 1.5.25 wrote when four files were read in
 * one reply (a PNG, a text file, a missing file and a second PNG).
 */
import { linkSync, mkdirSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import { TestClock } from "effect/testing";
import type { SessionUpdate } from "@hercule/acp";
import { MAX_ATTACHMENT_BYTES, type HarnessEvent, type ToolResultImage } from "@hercule/protocol";
import { IMAGE_TOO_LARGE, SESSION_STOPPED, type AttachmentUploader } from "../../attachments";
import { cleanupHomes, createScratchHome, PNG_BYTES, waitUntil } from "../testing";
import type { AgyStep } from "./agy-files";
import { APP_DATA_DIR } from "./harness-home";
import {
  IMAGE_NOT_MATCHED,
  makeMediaMatcher,
  makeToolResultImages,
  IMAGE_INTERRUPTED,
  IMAGE_NOT_READY,
  IMAGE_WAIT,
  type MediaChoice,
  readMediaFile,
} from "./tool-result-images";

afterEach(() => {
  cleanupHomes();
});

const SESSION = "0199e0e7-0000-7000-8000-0000000000ff";
const CONVERSATION = "38c8aa50-2cad-4f5f-9bf7-eede7d5da21a";
const IMAGE_OUTPUT = "Showing binary file of type image/png";

const mediaFolderOf = (home: string, conversation = CONVERSATION): string =>
  join(home, APP_DATA_DIR, "brain", conversation, ".system_generated", "logs", "media");

const mediaUri = (home: string, step: number, conversation = CONVERSATION): string =>
  pathToFileURL(join(mediaFolderOf(home, conversation), `step_${String(step)}_media_0.png`)).href;

/** The two ACP messages of a call: its start and its end. `output` undefined leaves it running. */
const acpCall = (
  id: string,
  name: string,
  path: string,
  end?: { readonly status: "completed" | "failed"; readonly output: string },
): ReadonlyArray<SessionUpdate> => [
  {
    sessionUpdate: "tool_call",
    toolCallId: id,
    name,
    status: "in_progress",
    rawInput: { Path: path },
  },
  ...(end === undefined
    ? []
    : [
        {
          sessionUpdate: "tool_call_update" as const,
          toolCallId: id,
          status: end.status,
          rawInput: { Path: path },
          rawOutput: end.output,
        },
      ]),
];

const imageRead = (id: string, path: string) =>
  acpCall(id, "read_file", path, { status: "completed", output: IMAGE_OUTPUT });
const textRead = (id: string, path: string) =>
  acpCall(id, "read_file", path, { status: "completed", output: "Showing lines 1-2 of 2" });
const failedRead = (id: string, path: string) =>
  acpCall(id, "read_file", path, { status: "failed", output: "file does not exist" });
const write = (id: string, path: string) =>
  acpCall(id, "write_to_file", path, { status: "completed", output: "Created file" });

const planner = (index: number, calls: ReadonlyArray<readonly [string, string]>): AgyStep => ({
  index,
  type: "PLANNER_RESPONSE",
  status: "DONE",
  toolCalls: calls.map(([name, path]) => ({ name, args: { Path: path } })),
});

const result = (
  index: number,
  options: { readonly media?: AgyStep["media"]; readonly status?: string } = {},
): AgyStep => ({
  index,
  type: "GENERIC",
  status: options.status ?? "DONE",
  toolCalls: [],
  ...(options.media === undefined ? {} : { media: options.media }),
});

const imageResult = (home: string, index: number): AgyStep =>
  result(index, { media: [{ mimeType: "image/png", uri: mediaUri(home, index) }] });

const HOME = "/home/someone/agy";

/** Feeds a matcher the ACP updates, then the steps, and returns what the steps settled, by call id. */
const match = (
  updates: ReadonlyArray<SessionUpdate>,
  steps: ReadonlyArray<AgyStep>,
): Record<string, unknown> => {
  const matcher = makeMediaMatcher();
  for (const update of updates) matcher.recordAcpUpdate(update);
  const settled: Record<string, unknown> = {};
  for (const step of steps) {
    for (const { toolCallId, choice } of matcher.recordStep(step)) {
      settled[toolCallId] = choice.kind === "media" ? choice.stepIndex : "withheld";
    }
  }
  return settled;
};

describe("matching a read with its image", () => {
  it("gives each image read of a batch the image of its own result, and gives a text read and a failed read nothing", () => {
    expect(
      match(
        [
          ...imageRead("blue", "/w/blue.png"),
          ...textRead("notes", "/w/notes.txt"),
          ...failedRead("missing", "/w/missing.png"),
          ...imageRead("green", "/w/green.png"),
        ],
        [
          planner(1, [
            ["read_file", "/w/blue.png"],
            ["read_file", "/w/notes.txt"],
            ["read_file", "/w/missing.png"],
            ["read_file", "/w/green.png"],
          ]),
          imageResult(HOME, 2),
          result(3),
          result(4, { status: "ERROR" }),
          imageResult(HOME, 5),
        ],
      ),
    ).toEqual({ blue: 2, green: 5 });
  });

  it("settles nothing until the batch has all its results", () => {
    const matcher = makeMediaMatcher();
    for (const update of [...imageRead("a", "/w/a.png"), ...imageRead("b", "/w/b.png")]) {
      matcher.recordAcpUpdate(update);
    }
    expect(
      matcher.recordStep(
        planner(1, [
          ["read_file", "/w/a.png"],
          ["read_file", "/w/b.png"],
        ]),
      ),
    ).toEqual([]);
    expect(matcher.recordStep(imageResult(HOME, 2))).toEqual([]);
    expect(matcher.recordStep(imageResult(HOME, 3)).map((settled) => settled.toolCallId)).toEqual([
      "a",
      "b",
    ]);
  });

  it("tells apart two reads of one path with a write between them, each in its own batch", () => {
    // A model call lies between two replies, so a batch's steps are read before the next reply's calls come.
    const matcher = makeMediaMatcher();
    const settled: Record<string, unknown> = {};
    const feed = (updates: ReadonlyArray<SessionUpdate>, steps: ReadonlyArray<AgyStep>) => {
      for (const update of updates) matcher.recordAcpUpdate(update);
      for (const step of steps) {
        for (const { toolCallId, choice } of matcher.recordStep(step)) {
          settled[toolCallId] = choice.kind === "media" ? choice.stepIndex : "withheld";
        }
      }
    };
    feed(imageRead("before", "/w/x.png"), [
      planner(1, [["read_file", "/w/x.png"]]),
      imageResult(HOME, 2),
    ]);
    feed(write("write", "/w/x.png"), [planner(3, [["write_to_file", "/w/x.png"]]), result(4)]);
    feed(imageRead("after", "/w/x.png"), [
      planner(5, [["read_file", "/w/x.png"]]),
      imageResult(HOME, 6),
    ]);
    expect(settled).toEqual({ before: 2, after: 6 });
  });

  it("withholds two reads of one path when the second was announced before the first one's steps were read", () => {
    expect(
      match(
        [
          ...imageRead("before", "/w/x.png"),
          ...write("write", "/w/x.png"),
          ...imageRead("after", "/w/x.png"),
        ],
        [planner(1, [["read_file", "/w/x.png"]]), imageResult(HOME, 2)],
      ),
    ).toEqual({ before: "withheld", after: "withheld" });
  });

  it("gives two reads of one path in one batch the results in call order", () => {
    expect(
      match(
        [...imageRead("first", "/w/x.png"), ...imageRead("second", "/w/x.png")],
        [
          planner(1, [
            ["read_file", "/w/x.png"],
            ["read_file", "/w/x.png"],
          ]),
          imageResult(HOME, 2),
          imageResult(HOME, 3),
        ],
      ),
    ).toEqual({ first: 2, second: 3 });
  });

  it("withholds the images of a batch whose results stopped coming, as after an interrupt", () => {
    expect(
      match(
        [...imageRead("a", "/w/a.png"), ...acpCall("b", "read_file", "/w/b.png")],
        [
          planner(1, [
            ["read_file", "/w/a.png"],
            ["read_file", "/w/b.png"],
          ]),
          imageResult(HOME, 2),
          { index: 3, type: "USER_INPUT", toolCalls: [] },
        ],
      ),
    ).toEqual({ a: "withheld" });
  });

  it("withholds the rest of a prompt once a batch is not its oldest waiting calls", () => {
    expect(
      match(
        [
          ...acpCall("unseen", "run_command", "/w"),
          ...imageRead("read", "/w/x.png"),
          ...imageRead("later", "/w/y.png"),
        ],
        [
          planner(1, [["read_file", "/w/x.png"]]),
          imageResult(HOME, 2),
          planner(3, [["read_file", "/w/y.png"]]),
          imageResult(HOME, 4),
        ],
      ),
    ).toEqual({ read: "withheld", later: "withheld" });
  });

  it("withholds every read a batch could be when two runs of ACP calls are the same", () => {
    expect(
      match(
        [
          ...acpCall("unseen", "run_command", "/w"),
          ...imageRead("one", "/w/x.png"),
          ...imageRead("two", "/w/x.png"),
        ],
        [planner(1, [["read_file", "/w/x.png"]]), imageResult(HOME, 2)],
      ),
    ).toEqual({ one: "withheld", two: "withheld" });
  });

  it("withholds both reads when an older read of the same path, whose batch never came, is first in line", () => {
    expect(
      match(
        [...imageRead("older", "/w/x.png"), ...imageRead("newer", "/w/x.png")],
        [planner(1, [["read_file", "/w/x.png"]]), imageResult(HOME, 2)],
      ),
    ).toEqual({ older: "withheld", newer: "withheld" });
  });

  it("keeps the match of a read whose result came before ACP completed it", () => {
    const matcher = makeMediaMatcher();
    const [started, ended] = imageRead("read", "/w/x.png");
    matcher.recordAcpUpdate(started!);
    expect(matcher.recordStep(planner(1, [["read_file", "/w/x.png"]]))).toEqual([]);
    expect(matcher.recordStep(imageResult(HOME, 2))).toEqual([]);
    expect(matcher.recordAcpUpdate(ended!)).toEqual({
      choice: { kind: "media", stepIndex: 2, media: imageResult(HOME, 2).media![0]! },
    });
  });

  const userInput = (index: number): AgyStep => ({ index, type: "USER_INPUT", toolCalls: [] });

  /** Feeds one matcher, in the order given, and collects what it settles, by call id. */
  const makeFeed = () => {
    const matcher = makeMediaMatcher();
    const settled: Record<string, unknown> = {};
    const take = (reads: ReadonlyArray<{ toolCallId: string; choice: MediaChoice }>) => {
      for (const { toolCallId, choice } of reads) {
        settled[toolCallId] = choice.kind === "media" ? choice.stepIndex : "withheld";
      }
    };
    return {
      settled,
      prompt: (isSteer = false) => take(matcher.startPrompt(isSteer)),
      acp: (updates: ReadonlyArray<SessionUpdate>) => {
        for (const update of updates) {
          const read = matcher.recordAcpUpdate(update);
          if (read?.choice !== undefined && "toolCallId" in update) {
            take([{ toolCallId: update.toolCallId, choice: read.choice }]);
          }
        }
      },
      lose: () => take(matcher.lose()),
      steps: (steps: ReadonlyArray<AgyStep>) => {
        for (const step of steps) take(matcher.recordStep(step));
      },
    };
  };

  it("never gives a read the image of a batch of an earlier prompt, however late its steps come", () => {
    const feed = makeFeed();
    feed.prompt();
    feed.acp(imageRead("first", "/w/x.png"));
    feed.prompt();
    feed.prompt();
    feed.acp(imageRead("third", "/w/x.png"));
    feed.steps([userInput(0), planner(1, [["read_file", "/w/x.png"]]), imageResult(HOME, 2)]);
    expect(feed.settled).toEqual({ first: 2 });
    feed.steps([userInput(3), userInput(4), planner(5, [["read_file", "/w/x.png"]])]);
    feed.steps([imageResult(HOME, 6)]);
    expect(feed.settled).toEqual({ first: 2, third: 6 });
  });

  it("does not match the batch of a prompt with a call of the prompt before it, while the newer call is not yet announced", () => {
    const feed = makeFeed();
    feed.prompt();
    feed.acp(imageRead("older", "/w/x.png"));
    feed.prompt();
    feed.steps([userInput(0), userInput(1), planner(2, [["read_file", "/w/x.png"]])]);
    expect(feed.settled).toEqual({ older: "withheld" });
    feed.steps([imageResult(HOME, 3)]);
    expect(feed.settled).toEqual({ older: "withheld" });
  });

  it("withholds the reads of the prompt before a steer and of the steer itself", () => {
    const feed = makeFeed();
    feed.prompt();
    feed.acp(acpCall("before", "read_file", "/w/a.png"));
    feed.prompt(true);
    feed.acp([
      ...acpCall("before", "read_file", "/w/a.png", { status: "completed", output: IMAGE_OUTPUT }),
      ...imageRead("after", "/w/b.png"),
    ]);
    feed.steps([
      userInput(0),
      planner(1, [["read_file", "/w/a.png"]]),
      imageResult(HOME, 2),
      userInput(3),
      planner(4, [["read_file", "/w/b.png"]]),
      imageResult(HOME, 5),
    ]);
    expect(feed.settled).toEqual({ before: "withheld", after: "withheld" });
  });

  it("matches nothing more once a step was missed, or the transcript has more prompts than were written", () => {
    const gap = makeFeed();
    gap.prompt();
    gap.acp(imageRead("read", "/w/x.png"));
    gap.steps([userInput(0), planner(2, [["read_file", "/w/x.png"]]), imageResult(HOME, 3)]);
    expect(gap.settled).toEqual({ read: "withheld" });

    const extra = makeFeed();
    extra.prompt();
    extra.acp(imageRead("read", "/w/x.png"));
    extra.steps([userInput(0), userInput(1), planner(2, [["read_file", "/w/x.png"]])]);
    extra.steps([imageResult(HOME, 3)]);
    expect(extra.settled).toEqual({ read: "withheld" });
  });

  it("matches nothing more after a prompt that may not have reached agy", () => {
    const feed = makeFeed();
    feed.prompt();
    feed.acp(imageRead("waiting", "/w/x.png"));
    feed.prompt();
    feed.lose();
    feed.acp(imageRead("read", "/w/y.png"));
    feed.steps([userInput(0), planner(1, [["read_file", "/w/y.png"]]), imageResult(HOME, 2)]);
    expect(feed.settled).toEqual({ waiting: "withheld", read: "withheld" });
  });

  it("withholds a read when no ACP call has the batch's path", () => {
    expect(
      match(imageRead("read", "/w/x.png"), [
        planner(1, [["read_file", "/w/other.png"]]),
        imageResult(HOME, 2),
      ]),
    ).toEqual({ read: "withheld" });
  });

  it("never gives a later read of a path the image of an earlier one, once a batch could be two reads", () => {
    const feed = makeFeed();
    feed.prompt();
    feed.acp([...imageRead("one", "/w/x.png"), ...imageRead("two", "/w/x.png")]);
    feed.steps([userInput(0), planner(1, [["read_file", "/w/x.png"]]), imageResult(HOME, 2)]);
    expect(feed.settled).toEqual({ one: "withheld", two: "withheld" });
    feed.acp(imageRead("three", "/w/x.png"));
    feed.steps([planner(3, [["read_file", "/w/x.png"]]), imageResult(HOME, 4)]);
    expect(feed.settled).toEqual({ one: "withheld", two: "withheld", three: "withheld" });
  });

  it("never gives a read the image of a later batch when its own batch came before it was announced", () => {
    const feed = makeFeed();
    feed.prompt();
    feed.steps([userInput(0), planner(1, [["read_file", "/w/x.png"]]), imageResult(HOME, 2)]);
    feed.acp(imageRead("one", "/w/x.png"));
    feed.steps([planner(3, [["read_file", "/w/x.png"]]), imageResult(HOME, 4)]);
    expect(feed.settled).toEqual({ one: "withheld" });
  });

  it("withholds the image of a result that has no media, two media, a media of another type, or an error", () => {
    const uri = mediaUri(HOME, 2);
    for (const step of [
      result(2),
      result(2, { media: [] }),
      result(2, {
        media: [
          { mimeType: "image/png", uri },
          { mimeType: "image/png", uri },
        ],
      }),
      result(2, { media: [{ mimeType: "application/pdf", uri }] }),
      result(2, { media: [{ uri }] }),
      result(2, { status: "ERROR", media: [{ mimeType: "image/png", uri }] }),
    ]) {
      expect(
        match(imageRead("read", "/w/x.png"), [planner(1, [["read_file", "/w/x.png"]]), step]),
      ).toEqual({ read: "withheld" });
    }
  });

  it("matches the next batch when a late update of a matched call comes", () => {
    const matcher = makeMediaMatcher();
    for (const update of imageRead("first", "/w/x.png")) matcher.recordAcpUpdate(update);
    matcher.recordStep(planner(1, [["read_file", "/w/x.png"]]));
    matcher.recordStep(imageResult(HOME, 2));
    for (const update of [...imageRead("first", "/w/x.png"), ...imageRead("second", "/w/y.png")]) {
      matcher.recordAcpUpdate(update);
    }
    matcher.recordStep(planner(3, [["read_file", "/w/y.png"]]));
    expect(matcher.recordStep(imageResult(HOME, 4))).toEqual([
      {
        toolCallId: "second",
        choice: { kind: "media", stepIndex: 4, media: imageResult(HOME, 4).media![0]! },
      },
    ]);
  });
});

describe("reading agy's copy of an image", () => {
  const writeMedia = (home: string, step: number, bytes: Uint8Array = PNG_BYTES): string => {
    const path = join(mediaFolderOf(home), `step_${String(step)}_media_0.png`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
    return path;
  };

  const read = (home: string, stepIndex: number, uri: string) =>
    readMediaFile({ home, conversationId: CONVERSATION, stepIndex, media: { uri } });

  it("reads the media file of the step", async () => {
    const home = createScratchHome("agy-media");
    writeMedia(home, 2);
    expect(Buffer.from(await read(home, 2, mediaUri(home, 2)))).toEqual(PNG_BYTES);
  });

  it("refuses a file of another step, of another conversation, outside the media folder, or an address that is no file", async () => {
    const home = createScratchHome("agy-media");
    writeMedia(home, 2);
    const other = "11111111-2222-4333-8444-555555555555";
    mkdirSync(mediaFolderOf(home, other), { recursive: true });
    writeFileSync(join(mediaFolderOf(home, other), "step_2_media_0.png"), PNG_BYTES);
    writeFileSync(join(home, "secret.png"), PNG_BYTES);

    const outside = /not where Antigravity saves the media of this step/;
    await expect(read(home, 3, mediaUri(home, 2))).rejects.toThrow(outside);
    await expect(read(home, 2, mediaUri(home, 2, other))).rejects.toThrow(outside);
    await expect(read(home, 2, pathToFileURL(join(home, "secret.png")).href)).rejects.toThrow(
      outside,
    );
    await expect(
      read(home, 2, `${pathToFileURL(mediaFolderOf(home)).href}/../../../../../../secret.png`),
    ).rejects.toThrow(outside);
    await expect(read(home, 2, "https://example.com/step_2_media_0.png")).rejects.toThrow(
      "its address is not a file path",
    );
  });

  it("refuses a link in place of the file or of its folder", async () => {
    const home = createScratchHome("agy-media");
    mkdirSync(mediaFolderOf(home), { recursive: true });
    writeFileSync(join(home, "secret.png"), PNG_BYTES);
    symlinkSync(join(home, "secret.png"), join(mediaFolderOf(home), "step_2_media_0.png"));
    await expect(read(home, 2, mediaUri(home, 2))).rejects.toThrow("it is a link");

    const linked = createScratchHome("agy-media");
    const real = join(linked, "elsewhere");
    mkdirSync(real);
    writeFileSync(join(real, "step_2_media_0.png"), PNG_BYTES);
    mkdirSync(dirname(mediaFolderOf(linked)), { recursive: true });
    symlinkSync(real, mediaFolderOf(linked));
    await expect(read(linked, 2, mediaUri(linked, 2))).rejects.toThrow(
      "its folder is a link, or is inside one",
    );
  });

  it("reads through a link above the Harness Home, which the runner's storage may sit under on purpose", async () => {
    const real = createScratchHome("agy-media");
    writeMedia(real, 2);
    const linked = `${createScratchHome("agy-media")}/home`;
    symlinkSync(real, linked);
    // `agy` may name the file under either path.
    expect(Buffer.from(await read(linked, 2, mediaUri(linked, 2)))).toEqual(PNG_BYTES);
    expect(Buffer.from(await read(linked, 2, mediaUri(real, 2)))).toEqual(PNG_BYTES);
  });

  it("refuses a step that is not a whole number, so it cannot reach another name", async () => {
    const home = createScratchHome("agy-media");
    writeMedia(home, 2);
    for (const stepIndex of [2.5, -2, Number.NaN, 2 ** 60]) {
      await expect(read(home, stepIndex, mediaUri(home, 2))).rejects.toThrow(
        "its step is not a step number",
      );
    }
  });

  it("refuses a file with a second name, which may be any file of the user's", async () => {
    const home = createScratchHome("agy-media");
    const path = writeMedia(home, 2);
    linkSync(path, join(home, "kept.png"));
    await expect(read(home, 2, mediaUri(home, 2))).rejects.toThrow(
      "it has another name (a hard link)",
    );
  });

  it("refuses a file larger than an Attachment may be, and one that is not an image", async () => {
    const home = createScratchHome("agy-media");
    const path = writeMedia(home, 2);
    truncateSync(path, MAX_ATTACHMENT_BYTES + 1);
    await expect(read(home, 2, mediaUri(home, 2))).rejects.toThrow(IMAGE_TOO_LARGE);

    writeMedia(home, 4, Buffer.from("not an image"));
    await expect(read(home, 4, mediaUri(home, 4))).rejects.toThrow("it is not an image");
  });
});

describe("holding back the completion of an image read", () => {
  type Completed = Extract<HarnessEvent, { _tag: "item.completed" }>;

  const completed = (toolCallId: string): Completed => ({
    _tag: "item.completed",
    eventId: `event-${toolCallId}`,
    sessionId: SESSION,
    at: "2026-12-07T10:00:00.000Z",
    harnessRefs: { nativeSessionId: CONVERSATION, toolCallId },
    turnId: "turn-1",
    itemId: `item-${toolCallId}`,
    kind: "file_read",
    status: "completed",
    detail: { path: "/w/x.png" },
  });

  const turnCompleted: HarnessEvent = {
    _tag: "turn.completed",
    eventId: "event-turn",
    sessionId: SESSION,
    at: "2026-12-07T10:00:01.000Z",
    turnId: "turn-1",
    state: "completed",
  };

  const exited: HarnessEvent = {
    _tag: "session.exited",
    eventId: "event-exit",
    sessionId: SESSION,
    at: "2026-12-07T10:00:02.000Z",
    reason: "stopped",
  };

  /** An uploader that keeps what it was given and returns a stored image. */
  const makeUploader = () => {
    const uploaded: Array<Uint8Array> = [];
    const uploader: AttachmentUploader = {
      upload: (_sessionId, bytes) =>
        Effect.sync(() => {
          uploaded.push(bytes);
          return {
            type: "image",
            attachment: { id: "attachment-1", mimeType: "image/png", sizeBytes: bytes.length },
          };
        }),
    };
    return { uploader, uploaded };
  };

  const start = (home: string, uploader: AttachmentUploader) =>
    Effect.gen(function* () {
      const emitted: Array<HarnessEvent> = [];
      const images = yield* makeToolResultImages({
        sessionId: SESSION,
        home,
        readConversationId: () => CONVERSATION,
        uploader,
        emit: (events) => emitted.push(...events),
      });
      return { images, emitted };
    });

  const run = (program: Effect.Effect<void, never, Scope.Scope | TestClock.TestClock>) =>
    Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(TestClock.layer())));

  const contentOf = (event: HarnessEvent | undefined): unknown =>
    event?._tag === "item.completed" ? (event.detail as { content?: unknown }).content : undefined;

  const waitFor = (what: string, ready: () => boolean) =>
    Effect.promise(() => waitUntil(what, ready));

  const writeStepMedia = (home: string): string => {
    mkdirSync(mediaFolderOf(home), { recursive: true });
    const path = join(mediaFolderOf(home), "step_2_media_0.png");
    writeFileSync(path, PNG_BYTES);
    return path;
  };

  /** An uploader that never answers, and records whether its upload was aborted. */
  const makeStalledUploader = () => {
    const signals: Array<AbortSignal> = [];
    const uploader: AttachmentUploader = {
      upload: (_sessionId, _bytes, signal) =>
        Effect.suspend(() => {
          signals.push(signal);
          return Effect.never;
        }),
    };
    return { uploader, signals };
  };

  const tagsOf = (events: ReadonlyArray<HarnessEvent>) => events.map((event) => event._tag);

  it("holds back only an image read's completion, and publishes it with agy's copy once uploaded", () =>
    run(
      Effect.gen(function* () {
        const home = createScratchHome("agy-media");
        writeStepMedia(home);
        const { uploader, uploaded } = makeUploader();
        const { images, emitted } = yield* start(home, uploader);

        for (const update of imageRead("read", "/w/x.png")) images.recordAcpUpdate(update);
        images.publish([completed("read"), turnCompleted]);
        expect(tagsOf(emitted)).toEqual(["turn.completed"]);
        expect(images.isHolding()).toBe(true);

        images.recordRootStep(planner(1, [["read_file", "/w/x.png"]]));
        images.recordRootStep(imageResult(home, 2));
        yield* waitFor("showed the read", () => emitted.length === 2);

        expect(tagsOf(emitted)).toEqual(["turn.completed", "item.completed"]);
        expect(contentOf(emitted[1])).toEqual([
          {
            type: "image",
            attachment: { id: "attachment-1", mimeType: "image/png", sizeBytes: PNG_BYTES.length },
          },
        ] satisfies ReadonlyArray<ToolResultImage>);
        expect(uploaded.map((bytes) => Buffer.from(bytes))).toEqual([PNG_BYTES]);
        expect(JSON.stringify(emitted)).not.toContain(PNG_BYTES.toString("base64"));
        expect(images.isHolding()).toBe(false);
      }),
    ));

  it("publishes events that are no image read at once", () =>
    run(
      Effect.gen(function* () {
        const { images, emitted } = yield* start(
          createScratchHome("agy-media"),
          makeUploader().uploader,
        );
        for (const update of textRead("read", "/w/notes.txt")) images.recordAcpUpdate(update);
        images.publish([completed("read"), turnCompleted]);
        expect(tagsOf(emitted)).toEqual(["item.completed", "turn.completed"]);
        expect(contentOf(emitted[0])).toBeUndefined();
      }),
    ));

  it("completes the read without its image after IMAGE_WAIT with no step for it", () =>
    run(
      Effect.gen(function* () {
        const { uploader, uploaded } = makeUploader();
        const { images, emitted } = yield* start(createScratchHome("agy-media"), uploader);
        for (const update of imageRead("read", "/w/x.png")) images.recordAcpUpdate(update);
        images.publish([completed("read")]);

        yield* TestClock.adjust(IMAGE_WAIT);
        yield* waitFor("showed the read", () => emitted.length === 1);

        expect(contentOf(emitted[0])).toEqual([{ type: "image", unavailable: IMAGE_NOT_MATCHED }]);
        expect(uploaded).toEqual([]);
      }),
    ));

  it("completes the read without its image after IMAGE_WAIT when the upload stalls, and drops the upload", () =>
    run(
      Effect.gen(function* () {
        const home = createScratchHome("agy-media");
        writeStepMedia(home);
        const { uploader, signals } = makeStalledUploader();
        const { images, emitted } = yield* start(home, uploader);
        for (const update of imageRead("read", "/w/x.png")) images.recordAcpUpdate(update);
        images.publish([completed("read")]);
        images.recordRootStep(planner(1, [["read_file", "/w/x.png"]]));
        images.recordRootStep(imageResult(home, 2));
        yield* waitFor("started the upload", () => signals.length === 1);
        images.publish([turnCompleted]);
        expect(tagsOf(emitted)).toEqual(["turn.completed"]);

        yield* TestClock.adjust(IMAGE_WAIT);
        yield* waitFor("showed the read", () => emitted.length === 2);

        expect(contentOf(emitted[1])).toEqual([{ type: "image", unavailable: IMAGE_NOT_READY }]);
        expect(signals[0]?.aborted).toBe(true);
        expect(images.isHolding()).toBe(false);
      }),
    ));

  // Every way a Turn is interrupted (the interrupt itself, the answer `cancel` to an approval) ends in this event.
  it("completes a waiting read before the Turn's interrupted end, without its image, and never again", () =>
    run(
      Effect.gen(function* () {
        const home = createScratchHome("agy-media");
        writeStepMedia(home);
        const { uploader, uploaded } = makeUploader();
        const { images, emitted } = yield* start(home, uploader);
        for (const update of imageRead("read", "/w/x.png")) images.recordAcpUpdate(update);
        images.publish([completed("read")]);

        images.publish([{ ...turnCompleted, state: "interrupted" }]);
        expect(tagsOf(emitted)).toEqual(["item.completed", "turn.completed"]);
        expect(contentOf(emitted[0])).toEqual([{ type: "image", unavailable: IMAGE_INTERRUPTED }]);
        expect(images.isHolding()).toBe(false);

        images.recordRootStep(planner(1, [["read_file", "/w/x.png"]]));
        images.recordRootStep(imageResult(home, 2));
        yield* TestClock.adjust(IMAGE_WAIT);
        expect(emitted).toHaveLength(2);
        expect(uploaded).toEqual([]);
      }),
    ));

  it("completes at once a read whose image was withheld before its completion was published", () =>
    run(
      Effect.gen(function* () {
        const { images, emitted } = yield* start(
          createScratchHome("agy-media"),
          makeUploader().uploader,
        );
        const [started, ended] = imageRead("read", "/w/x.png");
        images.recordAcpUpdate(started!);
        images.recordRootStep(planner(1, [["read_file", "/w/x.png"]]));
        images.recordRootStep(result(2));
        images.recordAcpUpdate(ended!);
        images.publish([completed("read")]);

        yield* waitFor("showed the read", () => emitted.length === 1);
        expect(contentOf(emitted[0])).toEqual([{ type: "image", unavailable: IMAGE_NOT_MATCHED }]);
        expect(images.isHolding()).toBe(false);
      }),
    ));

  it("says why when agy's copy is too large to keep", () =>
    run(
      Effect.gen(function* () {
        const home = createScratchHome("agy-media");
        truncateSync(writeStepMedia(home), MAX_ATTACHMENT_BYTES + 1);
        const { images, emitted } = yield* start(home, makeUploader().uploader);
        for (const update of imageRead("read", "/w/x.png")) images.recordAcpUpdate(update);
        images.publish([completed("read")]);
        images.recordRootStep(planner(1, [["read_file", "/w/x.png"]]));
        images.recordRootStep(imageResult(home, 2));
        yield* waitFor("showed the read", () => emitted.length === 1);

        expect(contentOf(emitted[0])).toEqual([{ type: "image", unavailable: IMAGE_TOO_LARGE }]);
      }),
    ));

  it("completes the reads still waiting before the session's exit", () =>
    run(
      Effect.gen(function* () {
        const { images, emitted } = yield* start(
          createScratchHome("agy-media"),
          makeUploader().uploader,
        );
        for (const update of imageRead("read", "/w/x.png")) images.recordAcpUpdate(update);
        images.publish([completed("read"), turnCompleted]);
        images.publish([exited]);

        expect(tagsOf(emitted)).toEqual(["turn.completed", "item.completed", "session.exited"]);
        expect(contentOf(emitted[1])).toEqual([{ type: "image", unavailable: SESSION_STOPPED }]);
        expect(images.isHolding()).toBe(false);
      }),
    ));
});
