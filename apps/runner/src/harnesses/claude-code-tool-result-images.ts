/**
 * Takes the images out of the tool results in a Claude SDK message, before
 * the normalizer sees it, so no event carries an image's bytes
 * (`tool-result-images.ts` says how).
 *
 * For example, a Claude `Read` of a PNG returns the image twice: as an image
 * block with base64 data in the `tool_result`'s content, and again in the
 * message's `tool_use_result`, the tool's structured output. The normalizer
 * passes the first on in `item.completed.detail.content` and the whole
 * message in `raw`.
 */
import * as Effect from "effect/Effect";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AttachmentUploader } from "../attachments";
import { findImages, replaceImages, uploadImages } from "./tool-result-images";

/** Checks whether a content block of a user message is a `tool_result`. */
const isToolResultBlock = (block: unknown): block is { readonly content?: unknown } =>
  (block as { readonly type?: unknown } | null)?.type === "tool_result";

/**
 * Returns the message with each image in its tool results replaced by a
 * `ToolResultImage`. Images are found by shape (see `readImageData` and
 * `readImageFieldData`) in two places: the content of each `tool_result` block, and
 * `tool_use_result`, the tool's structured output. The user's own images in
 * a prompt are not in either, so they are never taken for a tool's.
 *
 * Each distinct image is uploaded once, and up to `MAX_PARALLEL_UPLOADS`
 * uploads of one message run in parallel. A message with no such image is
 * returned as the same object, with no work done, because every SDK message
 * passes through here. Aborting `signal`, when the session stops, ends the
 * uploads in progress and starts no more. Never fails: an image that cannot
 * be kept becomes `unavailable`, and its bytes are dropped all the same.
 */
export const replaceToolResultImages = (
  uploader: AttachmentUploader,
  sessionId: string,
  sdk: SDKMessage,
  signal: AbortSignal,
): Effect.Effect<SDKMessage> => {
  if (sdk.type !== "user" || !Array.isArray(sdk.message.content)) return Effect.succeed(sdk);
  const blocks: ReadonlyArray<unknown> = sdk.message.content;
  const found = new Set<string>();
  for (const block of blocks) if (isToolResultBlock(block)) findImages(block.content, found);
  findImages(sdk.tool_use_result, found);
  if (found.size === 0) return Effect.succeed(sdk);
  return Effect.map(uploadImages(uploader, sessionId, found, signal), (references) => {
    const content = blocks.map((block) =>
      isToolResultBlock(block)
        ? { ...block, content: replaceImages(block.content, references) }
        : block,
    );
    // The SDK's types have no reference block, so the copy is cast back to
    // an SDK message. The normalizer passes a tool result's content array
    // through untouched, and the event's `detail` is plain JSON.
    return {
      ...sdk,
      message: { ...sdk.message, content },
      ...(sdk.tool_use_result === undefined
        ? {}
        : { tool_use_result: replaceImages(sdk.tool_use_result, references) }),
    } as SDKMessage;
  });
};
