/**
 * Shows the image a `read_file` of a picture showed the model (spec 06,
 * images in tool results). ACP carries no image: a read of a PNG completes
 * with the text `Showing binary file of type image/png` and nothing more. The
 * bytes are only in `agy`'s own copy of what it sent the model,
 *
 *   <home>/antigravity-acp/brain/<conversation>/.system_generated/logs/media/step_<n>_media_<k>.<ext>
 *
 * which the transcript's `GENERIC` step of that result names in `media`. The
 * file at the read's own path is never read: it may have changed since.
 *
 * Only reads of the session's own agent get an image; a subagent's do not.
 *
 * How a read finds its image:
 *
 * - The transcript has no tool call id. A `PLANNER_RESPONSE` lists the calls
 *   of one model reply, and its results follow as `GENERIC` steps in call
 *   order. That batch is the unit that is matched.
 * - Both sides are fenced by prompt. Each prompt written to `agy` (a first,
 *   a steer or a follow-up) is counted, and so is each `USER_INPUT` step of
 *   the transcript; a batch belongs to the `USER_INPUT` before it and is
 *   matched only with ACP calls that followed the same prompt. A synthetic
 *   turn has neither, so its calls and steps stay with the prompt before.
 * - Within its prompt, the batches come in the order the calls were
 *   announced, so a batch is the prompt's oldest calls not yet matched, and
 *   must have their names and `Path`s, and no later run of waiting calls may
 *   look the same. When it does not, the pairing is lost for that prompt,
 *   and none of its reads gets an image from then on.
 * - A matched batch gives each of its calls the one image of its result,
 *   kept until ACP completes the call, whichever comes first. A batch whose
 *   results did not all come (an interrupt, or a step of another kind came
 *   first) gives none. The calls of earlier prompts, once a later
 *   `USER_INPUT` came, will never match, so they go without an image.
 * - Where the pairing is not sure, nothing matches: the rest of a prompt
 *   whose batch did not align, the prompt before a steer and the steer itself (where a steer lands in the transcript is not seen
 *   over ACP), and, for the rest of the session, after a gap in the step
 *   numbers, more `USER_INPUT` steps than prompts, or a prompt that failed.
 *
 * Whatever does not match surely gets no image: the read shows why instead.
 *
 * How the image reaches the read's item: the transcript lags ACP by about
 * 100 ms, so `publish` holds back the `item.completed` of an image read alone,
 * and publishes it once the image is matched and uploaded, or after
 * `IMAGE_WAIT` without it. Every other event goes on meanwhile: every consumer
 * finds an item by its id, and a tool result may complete its item after its
 * Turn ended (spec 06 §6.3). The interrupted end of a Turn, however it was
 * interrupted, and `session.exited` publish the reads still waiting first,
 * without their image.
 */
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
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
import { describeFileFailure, UUID_PATTERN } from "../session-files";
import { truncateFact } from "../text";
import type { AgyStep, AgyStepMedia } from "./agy-files";
import { APP_DATA_DIR, readRegularFileBytes } from "./harness-home";

/**
 * How long an image read's completion waits for its image, all of it: the
 * transcript step, the file read and the upload. The step lands about 100 ms
 * after ACP, the files are read every 500 ms, and the upload of a local file
 * takes little, so an image is in well under this. Past it the read completes
 * without its image, and a late upload is dropped.
 */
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
     * that showed an image, returns that read's choice: undefined while the
     * transcript has not settled it.
     */
    recordAcpUpdate: (
      update: SessionUpdate,
    ): { readonly choice: MediaChoice | undefined } | undefined => {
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
      return { choice: call.choice };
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

/** The name `agy` gives a media file: `step_<n>_media_<k>.<ext>`. The step is compared as text, never put in a pattern. */
const MEDIA_FILE_NAME = /^step_(\d{1,9})_media_\d{1,4}\.[A-Za-z0-9]{1,10}$/;

const isSameFile = (a: BigIntStats, b: BigIntStats): boolean => a.dev === b.dev && a.ino === b.ino;

/**
 * Reads `agy`'s copy of an image, after checking that it is the media of step
 * `stepIndex` of the conversation, in its media folder, and that no link leads
 * there. Fails with the reason it cannot be read; `IMAGE_TOO_LARGE` when it is
 * larger than `MAX_ATTACHMENT_BYTES`.
 *
 * The Harness Home may sit under a link on purpose (`/home` to `/data/home`),
 * so it is resolved first; below it, nothing may be a link. Node cannot open a
 * file relative to an open folder, so the folder is held open and must still
 * be the same folder after the file is opened, and the file opened must be the
 * one at the expected path. A file with a second name (a hard link) is
 * refused: it may be any file of the user's.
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
  const folder = join(await realpath(input.home), ...below);
  // `agy` names the file under the Home it was given, which may be the unresolved one.
  const isInFolder = dirname(path) === folder || dirname(path) === join(input.home, ...below);
  const name = basename(path);
  if (!isInFolder || MEDIA_FILE_NAME.exec(name)?.[1] !== String(input.stepIndex)) {
    throw new Error("it is not where Antigravity saves the media of this step");
  }
  const isFolderUnlinked = async (): Promise<boolean> => (await realpath(folder)) === folder;
  if (!(await isFolderUnlinked())) throw new Error("its folder is a link, or is inside one");
  const openFolder = await open(
    folder,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    const folderStat = await openFolder.stat({ bigint: true });
    const file = join(folder, name);
    const { bytes, isTruncated, stat } = await readRegularFileBytes(file, MAX_ATTACHMENT_BYTES);
    const isSameFolder =
      isSameFile(folderStat, await lstat(folder, { bigint: true })) && (await isFolderUnlinked());
    if (!isSameFolder || !isSameFile(stat, await lstat(file, { bigint: true }))) {
      throw new Error("its folder changed while it was read");
    }
    if (stat.nlink !== 1n) throw new Error("it has another name (a hard link)");
    if (isTruncated) throw new Error(IMAGE_TOO_LARGE);
    if (detectImageMimeType(bytes) === undefined) throw new Error("it is not an image");
    return bytes;
  } finally {
    await openFolder.close();
  }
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

/** A read whose completion waits for its image. Its fiber is set right after the read is registered. */
interface WaitingRead {
  readonly event: ItemCompleted;
  fiber: Fiber.Fiber<void> | undefined;
}

/**
 * Returns what shows the images of the session's image reads. The work of
 * each waiting read runs in a fiber of the provided scope. Never fails.
 */
export const makeToolResultImages = (
  input: ToolResultImagesInput,
): Effect.Effect<ToolResultImages, never, Scope.Scope> =>
  Effect.gen(function* () {
    const run = yield* FiberSet.makeRuntime<never>();
    const matcher = makeMediaMatcher();
    /** The choice of each image read ACP completed whose completion has not been published. */
    const choices = new Map<string, Deferred.Deferred<MediaChoice>>();
    /** The image reads whose completion waits, by tool call id. */
    const waiting = new Map<string, WaitingRead>();
    let hasExited = false;

    const settle = (settled: ReadonlyArray<SettledRead>): void => {
      for (const { toolCallId, choice } of settled) {
        const deferred = choices.get(toolCallId);
        if (deferred !== undefined) Deferred.doneUnsafe(deferred, Effect.succeed(choice));
      }
    };

    /** Publishes a waiting read's completion with `image`, once: the first of its work, the deadline, an interrupt or the exit wins. */
    const finish = (toolCallId: string, image: ToolResultImage): void => {
      const read = waiting.get(toolCallId);
      if (read === undefined) return;
      waiting.delete(toolCallId);
      choices.delete(toolCallId);
      input.emit([withImage(read.event, image)]);
    };

    /** Finishes every waiting read with `reason`, and drops the work still under way for them. */
    const finishAll = (reason: string): void => {
      for (const [toolCallId, read] of [...waiting]) {
        finish(toolCallId, unavailable(reason));
        if (read.fiber !== undefined) run(Fiber.interrupt(read.fiber));
      }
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

    /** Returns the choice of an event that is the completion of an image read of the session's own agent. */
    const readChoice = (event: HarnessEvent) => {
      if (event._tag !== "item.completed" || event.status !== "completed") return undefined;
      if (event.subagentId !== undefined) return undefined;
      const toolCallId = event.harnessRefs?.toolCallId;
      if (toolCallId === undefined || waiting.has(toolCallId)) return undefined;
      const choice = choices.get(toolCallId);
      return choice === undefined ? undefined : { event, toolCallId, choice };
    };

    /** Registers the read as waiting, then starts its work, which may finish it at once. */
    const hold = (read: NonNullable<ReturnType<typeof readChoice>>): void => {
      const { toolCallId, choice } = read;
      const entry: WaitingRead = { event: read.event, fiber: undefined };
      waiting.set(toolCallId, entry);
      const work = Deferred.await(choice).pipe(
        Effect.flatMap(keepImage),
        Effect.timeoutOrElse({
          duration: IMAGE_WAIT,
          orElse: () =>
            Effect.sync(() =>
              unavailable(Deferred.isDoneUnsafe(choice) ? IMAGE_NOT_READY : IMAGE_NOT_MATCHED),
            ),
        }),
        Effect.flatMap((image) => Effect.sync(() => finish(toolCallId, image))),
      );
      const fiber = run(work);
      if (waiting.get(toolCallId) === entry) entry.fiber = fiber;
    };

    return {
      startPrompt: (isSteer) => settle(matcher.startPrompt(isSteer)),
      losePrompt: () => settle(matcher.lose()),
      recordAcpUpdate: (update) => {
        const read = hasExited ? undefined : matcher.recordAcpUpdate(update);
        if (read === undefined) return;
        if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
          return;
        }
        const choice = Deferred.makeUnsafe<MediaChoice>();
        if (read.choice !== undefined) Deferred.doneUnsafe(choice, Effect.succeed(read.choice));
        choices.set(update.toolCallId, choice);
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
          const read = readChoice(event);
          if (read === undefined) {
            shown.push(event);
            continue;
          }
          flush();
          hold(read);
        }
        flush();
      },
      isHolding: () => waiting.size > 0,
    } satisfies ToolResultImages;
  });
