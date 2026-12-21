/**
 * Replaces the images in a completed pi step by references. pi sends the whole
 * result of a tool in its `tool_execution_end` line, which the event keeps as
 * `raw`. That result is the only place searched: the event's ids and paths can
 * hold the same characters as a short data URL in the result's text.
 */
import type * as Schema from "effect/Schema";
import type { ItemCompleted } from "../held-completions";
import { replaceImages, type ImageReferences } from "../tool-result-images";

type JsonRecord = Readonly<Record<string, Schema.Json>>;

const asRecord = (value: unknown): JsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonRecord) : {};

/** Returns what the step's tool returned, or undefined for a step that is no tool call. */
export const readToolResult = (event: ItemCompleted): unknown =>
  asRecord(event.raw?.payload)["result"];

/**
 * Returns the completion with each image of its tool's result replaced by its
 * reference. The images in the result's `content` also go into the detail's
 * `content`, which is what the step shows. An image elsewhere in the result
 * is not shown: MCP asks a tool to put what it returns in `content` too.
 */
export const replaceToolResultImages = (
  event: ItemCompleted,
  references: ImageReferences,
): ItemCompleted => {
  const result = replaceImages(readToolResult(event), references) as Schema.Json;
  const { content } = asRecord(result);
  const shown = Array.isArray(content)
    ? content.filter((block) => asRecord(block)["type"] === "image")
    : [];
  return {
    ...event,
    ...(shown.length === 0 ? {} : { detail: { ...asRecord(event.detail), content: shown } }),
    ...(event.raw === undefined
      ? {}
      : { raw: { ...event.raw, payload: { ...asRecord(event.raw.payload), result } } }),
  };
};

/** Checks whether a completion `replaceToolResultImages` returned shows any image. */
export const showsImages = (event: ItemCompleted): boolean =>
  asRecord(event.detail)["content"] !== undefined;
