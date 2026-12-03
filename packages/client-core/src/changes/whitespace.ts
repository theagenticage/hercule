/**
 * Hides changes of whitespace alone from a patch, for the diff's "Hide
 * whitespace" toggle. The source's patch is complete and the app keeps it as
 * read; this only changes what is drawn.
 */

/** Checks whether two lines differ only in whitespace, as `git diff -w` compares them. */
const differOnlyInWhitespace = (a: string, b: string): boolean =>
  a.replaceAll(/\s+/g, "") === b.replaceAll(/\s+/g, "");

/**
 * Returns `patch`, a unified patch, with each change that only changes
 * whitespace drawn as unchanged lines: a run of removed lines followed by as
 * many added lines, each pair the same but for whitespace, becomes those
 * added lines as context. Every line keeps its numbers on both sides, so a
 * comment placed on the patch sits at the same lines on what is drawn. A run
 * where any pair differs in more than whitespace is kept as it is.
 */
export const hideWhitespaceChanges = (patch: string): string => {
  const lines = patch.split("\n");
  const drawn: string[] = [];
  let inHunk = false;
  for (let index = 0; index < lines.length;) {
    const line = lines[index]!;
    if (line.startsWith("@@")) inHunk = true;
    else if (line.startsWith("diff --git ")) inHunk = false;
    if (!inHunk || !line.startsWith("-")) {
      drawn.push(line);
      index += 1;
      continue;
    }
    let addedFrom = index;
    while (addedFrom < lines.length && lines[addedFrom]!.startsWith("-")) addedFrom += 1;
    let end = addedFrom;
    while (end < lines.length && lines[end]!.startsWith("+")) end += 1;
    const removed = lines.slice(index, addedFrom);
    const added = lines.slice(addedFrom, end);
    const onlyWhitespace =
      removed.length === added.length &&
      removed.every((each, at) => differOnlyInWhitespace(each.slice(1), added[at]!.slice(1)));
    drawn.push(
      ...(onlyWhitespace ? added.map((each) => ` ${each.slice(1)}`) : [...removed, ...added]),
    );
    index = end;
  }
  return drawn.join("\n");
};
