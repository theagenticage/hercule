/**
 * The single-letter keys of the Changes surface (spec 17 §Change views,
 * Keys; spec 14 builds the same): j and k, or ] and [, step to the next or
 * the previous file, v marks the current file Viewed, n and p step to the next or the previous
 * Review Comment not sent yet, and a adds the focused comment to the next
 * message or takes it out. They act only while the focus is inside the
 * surface, which listens for them itself, never on the window.
 */
import { isTextField } from "../text-field";

/** What a key of the Changes surface does. */
export type DiffKeyAction =
  | "nextFile"
  | "previousFile"
  | "toggleViewed"
  | "nextComment"
  | "previousComment"
  | "toggleComment";

const ACTIONS_BY_KEY: Readonly<Record<string, DiffKeyAction>> = {
  j: "nextFile",
  "]": "nextFile",
  k: "previousFile",
  "[": "previousFile",
  v: "toggleViewed",
  n: "nextComment",
  p: "previousComment",
  a: "toggleComment",
};

/**
 * Returns what `event` asks the Changes surface to do, or undefined when it
 * asks nothing of it:
 *
 * - a key held with ⌘, ⌃ or ⌥ keeps the meaning the browser gives it;
 * - a key typed into a text field edits the text. The field is judged by
 *   `composedPath()[0]`, the element the key landed on, so a field inside a
 *   shadow root, such as the diff's, counts too;
 * - a key another handler already took is left alone.
 */
export const readDiffKey = (event: KeyboardEvent): DiffKeyAction | undefined => {
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return undefined;
  if (isTextField(event.composedPath()[0] ?? null)) return undefined;
  return ACTIONS_BY_KEY[event.key];
};
