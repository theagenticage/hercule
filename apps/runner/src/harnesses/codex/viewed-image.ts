/**
 * Keeps the image a Codex agent looked at. Codex reports an image view with
 * the file's path alone, and never sends the image, so the runner reads the
 * file when the view completes. Codex runs on the runner's machine, so the
 * path is one the runner can open.
 *
 * The image is the file as it is at that moment. An agent that overwrites the
 * file right after it looked can therefore make the step show the newer image.
 */
import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import * as Effect from "effect/Effect";
import { detectImageMimeType, MAX_ATTACHMENT_BYTES, type ToolResultImage } from "@hercule/protocol";
import { IMAGE_TOO_LARGE, type AttachmentUploader } from "../../attachments";
import { readRegularFileBytes } from "../regular-file";
import { describeFileFailure } from "../session-files";
import { truncateFact } from "../text";
import type { NotificationFrame } from "./rpc";
import type { ItemCompletedNotification } from "./types";

/**
 * Returns the path of the image whose view `frame` completes. Returns
 * undefined for any other frame, and for a view with no path.
 */
export const readViewedImagePath = (frame: NotificationFrame): string | undefined => {
  if (frame.method !== "item/completed") return undefined;
  const { item } = frame.params as ItemCompletedNotification;
  return item.type === "imageView" && item.path !== "" ? item.path : undefined;
};

/** Reads the image at `path`. Rejects with the reason when it cannot be read or is too large. */
const readImageFile = async (path: string): Promise<Uint8Array> => {
  // A relative path would be read from the runner's own folder, and could
  // find another image there.
  if (!isAbsolute(path)) throw new Error("its path is not absolute");
  // Codex follows links, so a link is resolved first: the read itself refuses one.
  const { bytes, isTruncated } = await readRegularFileBytes(
    await realpath(path),
    MAX_ATTACHMENT_BYTES,
  );
  if (isTruncated) throw new Error(IMAGE_TOO_LARGE);
  // The file may have been replaced since the agent looked, by one that is not
  // an image and that nobody meant to send to the controller.
  if (detectImageMimeType(bytes) === undefined) throw new Error("it is not an image");
  return bytes;
};

/**
 * Reads the image at `path` and uploads it as an Attachment of the session.
 * Never fails: an image that cannot be read or kept is returned as
 * `unavailable`, with the reason for the user. Aborting `signal` ends the
 * upload.
 */
export const keepViewedImage = (
  uploader: AttachmentUploader,
  sessionId: string,
  path: string,
  signal: AbortSignal,
): Effect.Effect<ToolResultImage> =>
  Effect.matchEffect(
    Effect.tryPromise({ try: () => readImageFile(path), catch: describeFileFailure }),
    {
      onFailure: (reason) =>
        Effect.succeed<ToolResultImage>({
          type: "image",
          unavailable:
            reason === IMAGE_TOO_LARGE
              ? IMAGE_TOO_LARGE
              : truncateFact(`Hercule could not read the image the agent viewed (${reason}).`),
        }),
      onSuccess: (bytes) => uploader.upload(sessionId, bytes, signal),
    },
  );
