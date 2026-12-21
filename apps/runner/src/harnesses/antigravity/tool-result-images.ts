/**
 * Shows the image a `read_file` of a picture showed the model. ACP carries
 * no bytes, so the image is `agy`'s own copy, which the transcript's
 * `GENERIC` result step names in `media`.
 *
 * The transcript has no tool call id. So ACP calls and transcript batches (a
 * `PLANNER_RESPONSE` and its results, in call order) are paired by prompt,
 * counting each prompt written and each `USER_INPUT` step, and by order
 * within a prompt. Wherever that pairing is not sure, the read gets no image:
 * a missing image is acceptable, a wrong one never is.
 *
 * A batch can be read before or after ACP completes its call, so a match is
 * kept until both happened. Only the read's `item.completed` waits, at most
 * `IMAGE_WAIT`; an interrupted Turn end and `session.exited` first complete
 * what still waits, without its image.
 *
 * The media file's checks catch a stale or misplaced file, not a process of
 * the same user that swaps paths during the read.
 */
import { realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import type * as Scope from "effect/Scope";
import type { SessionUpdate } from "@hercule/acp";
import {
  detectImageMimeType,
  MAX_ATTACHMENT_BYTES,
  type HarnessEvent,
  type ToolResultImage,
} from "@hercule/protocol";
import { IMAGE_TOO_LARGE, SESSION_STOPPED, type AttachmentUploader } from "../../attachments";
import { readRegularFileBytes } from "../regular-file";
import { describeFileFailure, UUID_PATTERN } from "../session-files";
import { truncateFact } from "../text";
import type { AgyStep, AgyStepMedia } from "./agy-files";
import { APP_DATA_DIR } from "./harness-home";

/** How long an image read's completion waits for the step, the file read and the upload together. */
export const IMAGE_WAIT = Duration.seconds(5);

/** The reason a read shows no image when its image could not surely be found. */
export const IMAGE_NOT_MATCHED =
  "Hercule could not tell for sure which image Antigravity saved for this read, so it is not shown.";

/** The reason a read shows no image when its image was found but not kept in time. */
export const IMAGE_NOT_READY =
  "Hercule could not keep the image Antigravity saved for this read in time, so it is not shown.";

/** The reason a read shows no image when the Turn was interrupted while it waited. */
export const IMAGE_INTERRUPTED =
  "The turn was interrupted before Hercule kept the image of this read, so it is not shown.";

/** The text ACP gives as the whole output of a read of an image. */
const IMAGE_READ_OUTPUT = /^Showing binary file of type image\/[\w.+-]+$/;

/** A call of the session's own agent, as ACP announced it. */
interface AcpCall {
  readonly toolCallId: string;
  /** The prompt it followed, counted from the session's first. */
  readonly prompt: number;
  name: string | undefined;
  path: string | undefined;
  /** True once ACP completed it as a read that showed an image. */
  isImageRead: boolean;
  /** What the transcript gives it, once that is settled, whether or not ACP has completed it yet. */
  choice: MediaChoice | undefined;
}

/** An image read the matcher settled. */
export interface SettledRead {
  readonly toolCallId: string;
  readonly choice: MediaChoice;
}

/** What the transcript gives one image read. */
export type MediaChoice =
  | { readonly kind: "media"; readonly stepIndex: number; readonly media: AgyStepMedia }
  | { readonly kind: "withheld" };

/** What a call, in ACP or in the transcript, is matched by. */
interface CallSignature {
  readonly name: string | undefined;
  readonly path: string | undefined;
}

const readPath = (input: unknown): string | undefined => {
  if (typeof input !== "object" || input === null) return undefined;
  const path = (input as Record<string, unknown>).Path;
  return typeof path === "string" ? path : undefined;
};

const isSameCall = (a: CallSignature, b: CallSignature): boolean =>
  a.name !== undefined && a.name === b.name && a.path === b.path;

const WITHHELD: MediaChoice = { kind: "withheld" };

/** Returns the image a result step gives, or `withheld` when it does not give exactly one. */
const chooseMedia = (step: AgyStep): MediaChoice => {
  const media = step.media ?? [];
  const only = media[0];
  if (step.status !== "DONE" || media.length !== 1 || only === undefined) return WITHHELD;
  if (only.mimeType?.startsWith("image/") !== true) return WITHHELD;
  return { kind: "media", stepIndex: step.index, media: only };
};

/**
 * Matches the session's own ACP tool calls with the transcript's batches (see
 * the module comment). Pure and synchronous; `makeToolResultImages` owns the
 * timing.
 */
export const makeMediaMatcher = () => {
  /** The prompts written to `agy`, a steer included. */
  let prompts = 0;
  /** The `USER_INPUT` steps of the transcript: the prompts `agy` took. */
  let userInputs = 0;
  let lastStepIndex: number | undefined;
  /** Prompts on either side of a steer, whose calls cannot surely be told apart. */
  const unsure = new Set<number>();
  /** True once the prompts of the two sides can no longer surely be paired: nothing matches after. */
  let isLost = false;
  /** ACP calls whose batch has not come, in the order announced. */
  let calls: Array<AcpCall> = [];
  /** Every call of this prompt and the one before, so a late update of a settled call is not taken for a new call. */
  const byId = new Map<string, AcpCall>();
  /** The batch whose results are being read, with the prompt it followed. */
  let batch:
    | { prompt: number; calls: ReadonlyArray<CallSignature>; results: Array<AgyStep> }
    | undefined;

  /** Gives a call its choice, and returns it as settled when ACP has already completed it as an image read. */
  const decide = (call: AcpCall, choice: MediaChoice): Array<SettledRead> => {
    call.choice = choice;
    return call.isImageRead ? [{ toolCallId: call.toolCallId, choice }] : [];
  };

  /** Lets the waiting calls that `isGone` names go, without an image. */
  const withhold = (isGone: (call: AcpCall) => boolean): Array<SettledRead> => {
    const gone = calls.filter(isGone);
    calls = calls.filter((call) => !isGone(call));
    return gone.flatMap((call) => decide(call, WITHHELD));
  };

  const lose = (): Array<SettledRead> => {
    isLost = true;
    batch = undefined;
    return withhold(() => true);
  };

  const closeBatch = (): Array<SettledRead> => {
    const closing = batch;
    batch = undefined;
    if (closing === undefined || unsure.has(closing.prompt)) return [];
    // The batches of a prompt come in the order its calls were announced, so this batch is its oldest waiting calls.
    const own = calls.filter((call) => call.prompt === closing.prompt);
    const size = closing.calls.length;
    const fitsAt = (start: number): boolean =>
      start + size <= own.length &&
      own
        .slice(start, start + size)
        .every((call, index) => isSameCall(call, closing.calls[index]!));
    // Later calls that look the same as the batch compete with the oldest: the streams no longer surely agree.
    const isAligned = fitsAt(0) && !own.some((_, start) => start > 0 && fitsAt(start));
    const matched = own.slice(0, size);
    if (!isAligned) {
      // Which calls the batch was is not sure, so no read of this prompt gets an image from here on.
      unsure.add(closing.prompt);
      return withhold((call) => call.prompt === closing.prompt);
    }
    const isComplete = closing.results.length === size;
    calls = calls.filter((call) => !matched.includes(call));
    return matched.flatMap((call, index) => {
      const result = closing.results[index];
      return decide(call, isComplete && result !== undefined ? chooseMedia(result) : WITHHELD);
    });
  };

  return {
    /**
     * Counts a prompt written to `agy`, before it is written. A steer lands in
     * the transcript at a point ACP does not show, so the calls of the prompt
     * before it and of the steer itself get no image.
     */
    startPrompt: (isSteer: boolean): Array<SettledRead> => {
      prompts += 1;
      if (!isSteer) return [];
      unsure.add(prompts - 1);
      unsure.add(prompts);
      return withhold((call) => call.prompt === prompts - 1);
    },
    /** Stops all matching: a prompt that was counted may not have reached `agy`. */
    lose,
    /**
     * Records a `tool_call` or `tool_call_update`. When it completed a read
     * that showed an image, returns that read, with its choice once settled.
     */
    recordAcpUpdate: (
      update: SessionUpdate,
    ): { readonly toolCallId: string; readonly choice: MediaChoice | undefined } | undefined => {
      if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
        return undefined;
      }
      let call = byId.get(update.toolCallId);
      if (call === undefined) {
        const isUnmatchable = isLost || unsure.has(prompts);
        call = {
          toolCallId: update.toolCallId,
          prompt: prompts,
          name: undefined,
          path: undefined,
          isImageRead: false,
          choice: isUnmatchable ? WITHHELD : undefined,
        };
        byId.set(call.toolCallId, call);
        if (!isUnmatchable) calls.push(call);
      }
      if (update.name != null) call.name = update.name;
      call.path = readPath(update.rawInput) ?? call.path;
      if (
        call.isImageRead ||
        call.name !== "read_file" ||
        update.status !== "completed" ||
        typeof update.rawOutput !== "string" ||
        !IMAGE_READ_OUTPUT.test(update.rawOutput)
      ) {
        return undefined;
      }
      call.isImageRead = true;
      return { toolCallId: call.toolCallId, choice: call.choice };
    },
    /** Records a step of the session's own transcript, and returns the image reads it settles. */
    recordStep: (step: AgyStep): Array<SettledRead> => {
      if (isLost) return [];
      // A gap in the step numbers is a step missed, maybe a `USER_INPUT`, so the prompts can no longer be paired.
      const isNext = lastStepIndex === undefined || step.index === lastStepIndex + 1;
      lastStepIndex = step.index;
      if (!isNext) return lose();
      if (step.type === "GENERIC" && batch !== undefined) {
        batch.results.push(step);
        return batch.results.length === batch.calls.length ? closeBatch() : [];
      }
      const settled = closeBatch();
      if (step.type === "USER_INPUT") {
        userInputs += 1;
        if (userInputs > prompts) return [...settled, ...lose()];
        // The transcript is in order: no batch of an earlier prompt comes any more.
        settled.push(...withhold((call) => call.prompt < userInputs));
        for (const [id, call] of byId) if (call.prompt < userInputs - 1) byId.delete(id);
      }
      if (step.type === "PLANNER_RESPONSE" && step.toolCalls.length > 0) {
        batch = {
          prompt: userInputs,
          calls: step.toolCalls.map((call) => ({ name: call.name, path: readPath(call.args) })),
          results: [],
        };
      }
      return settled;
    },
  };
};

/** The name `agy` gives a media file. The step is compared as text, never put in a pattern. */
const MEDIA_FILE_NAME = /^step_(\d{1,9})_media_\d{1,4}\.[A-Za-z0-9]{1,10}$/;

/**
 * Reads `agy`'s copy of the image of step `stepIndex`, after checking that it
 * is that step's media file, in the conversation's media folder, with no link
 * below the Harness Home and no second name. Fails with the reason;
 * `IMAGE_TOO_LARGE` past the cap.
 */
export const readMediaFile = async (input: {
  readonly home: string;
  readonly conversationId: string;
  readonly stepIndex: number;
  readonly media: AgyStepMedia;
}): Promise<Uint8Array> => {
  if (!Number.isSafeInteger(input.stepIndex) || input.stepIndex < 0) {
    throw new Error("its step is not a step number");
  }
  if (!UUID_PATTERN.test(input.conversationId)) {
    throw new Error("its conversation id is not a UUID");
  }
  let path: string;
  try {
    path = fileURLToPath(input.media.uri);
  } catch {
    throw new Error("its address is not a file path");
  }
  const below = [APP_DATA_DIR, "brain", input.conversationId, ".system_generated", "logs", "media"];
  // The Harness Home may sit under a link on purpose; below it, nothing may be one.
  const folder = join(await realpath(input.home), ...below);
  // `agy` names the file under the Home it was given, which may be the unresolved one.
  const isInFolder = dirname(path) === folder || dirname(path) === join(input.home, ...below);
  const name = basename(path);
  if (!isInFolder || MEDIA_FILE_NAME.exec(name)?.[1] !== String(input.stepIndex)) {
    throw new Error("it is not where Antigravity saves the media of this step");
  }
  if ((await realpath(folder)) !== folder)
    throw new Error("its folder is a link, or is inside one");
  const { bytes, isTruncated, stat } = await readRegularFileBytes(
    join(folder, name),
    MAX_ATTACHMENT_BYTES,
  );
  // A second name, such as one a restore left, may be another conversation's file.
  if (stat.nlink !== 1n) throw new Error("it has another name (a hard link)");
  if (isTruncated) throw new Error(IMAGE_TOO_LARGE);
  if (detectImageMimeType(bytes) === undefined) throw new Error("it is not an image");
  return bytes;
};

/** What the session gives `makeToolResultImages`. */
export interface ToolResultImagesInput {
  readonly sessionId: string;
  /** The Harness Home `agy` runs in. */
  readonly home: string;
  /** The conversation of the session, once it is open. */
  readonly readConversationId: () => string | undefined;
  readonly uploader: AttachmentUploader;
  /** Shows events, in order. */
  readonly emit: (events: ReadonlyArray<HarnessEvent>) => void;
}

export interface ToolResultImages {
  /** Takes each prompt written to `agy`, a new Turn's or a steer, before it is written. */
  readonly startPrompt: (isSteer: boolean) => void;
  /** Takes a prompt that may not have reached `agy`: no read is matched after it. */
  readonly losePrompt: () => void;
  /** Takes every update of the session's own conversation, before its events are published. */
  readonly recordAcpUpdate: (update: SessionUpdate) => void;
  /** Takes every step of the session's own transcript, in order. */
  readonly recordRootStep: (step: AgyStep) => void;
  /** Shows events; the completion of an image read only once its image is in (see the module comment). */
  readonly publish: (events: ReadonlyArray<HarnessEvent>) => void;
  /** True while an image read waits, so the files must still be read. */
  readonly isHolding: () => boolean;
}

type ItemCompleted = Extract<HarnessEvent, { _tag: "item.completed" }>;

/** Returns the event with the image as its result's content. */
const withImage = (event: ItemCompleted, image: ToolResultImage): ItemCompleted => {
  const detail =
    typeof event.detail === "object" && event.detail !== null && !Array.isArray(event.detail)
      ? event.detail
      : {};
  return { ...event, detail: { ...detail, content: [image] } };
};

const unavailable = (reason: string): ToolResultImage => ({ type: "image", unavailable: reason });

/** An image read ACP completed, whose completion is not published yet. */
interface ImageRead {
  readonly choice: Deferred.Deferred<MediaChoice>;
  /** Its completion, once held back for the image. */
  held: ItemCompleted | undefined;
}

/**
 * Returns what shows the images of the session's image reads. The work of
 * each held read runs in a fiber of the provided scope. Never fails.
 */
export const makeToolResultImages = (
  input: ToolResultImagesInput,
): Effect.Effect<ToolResultImages, never, Scope.Scope> =>
  Effect.gen(function* () {
    const work = yield* FiberSet.make<void>();
    const run = yield* FiberSet.runtime(work)<never>();
    const matcher = makeMediaMatcher();
    const reads = new Map<string, ImageRead>();
    let hasExited = false;

    const settle = (settled: ReadonlyArray<SettledRead>): void => {
      for (const { toolCallId, choice } of settled) {
        const read = reads.get(toolCallId);
        if (read !== undefined) Deferred.doneUnsafe(read.choice, Effect.succeed(choice));
      }
    };

    /** Publishes a held completion with `image`, once: the first of its work, the deadline, an interrupt or the exit wins. */
    const finish = (toolCallId: string, image: ToolResultImage): void => {
      const held = reads.get(toolCallId)?.held;
      if (held === undefined) return;
      reads.delete(toolCallId);
      input.emit([withImage(held, image)]);
    };

    /** Finishes every held read with `reason`, and drops the work still under way. */
    const finishAll = (reason: string): void => {
      for (const toolCallId of [...reads.keys()]) finish(toolCallId, unavailable(reason));
      Effect.runFork(FiberSet.clear(work));
    };

    /** Reads the chosen file and uploads it; interrupting it drops a late upload. */
    const keepImage = (choice: MediaChoice): Effect.Effect<ToolResultImage> => {
      const conversationId = input.readConversationId();
      if (choice.kind === "withheld" || conversationId === undefined) {
        return Effect.succeed(unavailable(IMAGE_NOT_MATCHED));
      }
      const read = Effect.tryPromise({
        try: () =>
          readMediaFile({
            home: input.home,
            conversationId,
            stepIndex: choice.stepIndex,
            media: choice.media,
          }),
        catch: describeFileFailure,
      });
      return Effect.matchEffect(read, {
        onFailure: (reason): Effect.Effect<ToolResultImage> =>
          Effect.succeed(
            unavailable(
              reason === IMAGE_TOO_LARGE
                ? IMAGE_TOO_LARGE
                : truncateFact(
                    `Hercule could not read the image Antigravity saved for this read (${reason}).`,
                  ),
            ),
          ),
        onSuccess: (bytes) =>
          Effect.acquireUseRelease(
            Effect.sync(() => new AbortController()),
            (upload) => input.uploader.upload(input.sessionId, bytes, upload.signal),
            (upload) => Effect.sync(() => upload.abort()),
          ),
      });
    };

    /** Holds back the completion of an image read of the session's own agent until its image is in. Returns false for any other event. */
    const hold = (event: HarnessEvent): boolean => {
      if (event._tag !== "item.completed" || event.status !== "completed") return false;
      const toolCallId = event.harnessRefs?.toolCallId;
      if (toolCallId === undefined || event.subagentId !== undefined) return false;
      const read = reads.get(toolCallId);
      if (read === undefined || read.held !== undefined) return false;
      // Registered before its work starts, which may finish it at once.
      read.held = event;
      run(
        Deferred.await(read.choice).pipe(
          Effect.flatMap(keepImage),
          Effect.timeoutOrElse({
            duration: IMAGE_WAIT,
            orElse: () =>
              Effect.sync(() =>
                unavailable(
                  Deferred.isDoneUnsafe(read.choice) ? IMAGE_NOT_READY : IMAGE_NOT_MATCHED,
                ),
              ),
          }),
          Effect.flatMap((image) => Effect.sync(() => finish(toolCallId, image))),
        ),
      );
      return true;
    };

    return {
      startPrompt: (isSteer) => settle(matcher.startPrompt(isSteer)),
      losePrompt: () => settle(matcher.lose()),
      recordAcpUpdate: (update) => {
        const completed = hasExited ? undefined : matcher.recordAcpUpdate(update);
        // A replay of a call the matcher forgot must not replace the read it already has.
        if (completed === undefined || reads.has(completed.toolCallId)) return;
        const choice = Deferred.makeUnsafe<MediaChoice>();
        if (completed.choice !== undefined)
          Deferred.doneUnsafe(choice, Effect.succeed(completed.choice));
        reads.set(completed.toolCallId, { choice, held: undefined });
      },
      recordRootStep: (step) => settle(matcher.recordStep(step)),
      publish: (events) => {
        // Events go out in their order; a read's completion goes out once its image is in.
        const shown: Array<HarnessEvent> = [];
        const flush = () => {
          if (shown.length > 0) input.emit(shown.splice(0));
        };
        for (const event of events) {
          if (hasExited) {
            shown.push(event);
            continue;
          }
          const isOwnInterrupt =
            event._tag === "turn.completed" &&
            event.state === "interrupted" &&
            event.subagentId === undefined;
          if (event._tag === "session.exited" || isOwnInterrupt) {
            flush();
            hasExited = event._tag === "session.exited";
            finishAll(hasExited ? SESSION_STOPPED : IMAGE_INTERRUPTED);
            shown.push(event);
            continue;
          }
          // What came before goes out first: a held read's work may finish it at once.
          if (event._tag === "item.completed") flush();
          if (!hold(event)) shown.push(event);
        }
        flush();
      },
      isHolding: () => [...reads.values()].some((read) => read.held !== undefined),
    } satisfies ToolResultImages;
  });
