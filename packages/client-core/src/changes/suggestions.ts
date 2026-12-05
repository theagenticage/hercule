/** A part of a review comment's body: prose to draw as Markdown, or a suggested change. */
export type BodyPart =
  | { readonly type: "markdown"; readonly text: string }
  | {
      readonly type: "suggestion";
      /** The lines that replace the ones the comment is about. Empty when it suggests deleting them. */
      readonly lines: readonly string[];
    };

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/**
 * Splits `body`, a review comment's text, into Markdown parts and the
 * suggested changes written as a fence tagged `suggestion`, in order. A
 * fence that is never closed, and a `suggestion` inside another fence, stay
 * Markdown. Parts of blank prose are left out.
 */
export const splitSuggestions = (body: string): readonly BodyPart[] => {
  const parts: BodyPart[] = [];
  const lines = body.split("\n");
  let prose: string[] = [];
  const flush = (): void => {
    const text = prose.join("\n");
    if (text.trim() !== "") parts.push({ type: "markdown", text });
    prose = [];
  };
  /** Returns the index of the line that closes a fence of `fence` opened before `from`, or -1. */
  const findClose = (from: number, fence: string): number => {
    const closing = new RegExp(`^ {0,3}${fence[0]}{${String(fence.length)},}[ \\t]*$`);
    for (let at = from; at < lines.length; at += 1) {
      if (closing.test(lines[at]!.replace(/\r$/, ""))) return at;
    }
    return -1;
  };

  let index = 0;
  while (index < lines.length) {
    const open = FENCE_OPEN.exec(lines[index]!.replace(/\r$/, ""));
    if (open === null) {
      prose.push(lines[index]!);
      index += 1;
      continue;
    }
    const close = findClose(index + 1, open[1]!);
    if (close === -1) {
      // Never closed: the rest is prose, as Markdown reads it.
      prose.push(...lines.slice(index));
      break;
    }
    if (open[2]!.trim() === "suggestion" && open[1]!.startsWith("`")) {
      flush();
      parts.push({
        type: "suggestion",
        lines: lines.slice(index + 1, close).map((line) => line.replace(/\r$/, "")),
      });
    } else {
      prose.push(...lines.slice(index, close + 1));
    }
    index = close + 1;
  }
  flush();
  return parts;
};
