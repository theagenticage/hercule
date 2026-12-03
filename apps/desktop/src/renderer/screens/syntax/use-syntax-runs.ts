import { useSyncExternalStore } from "react";
import {
  isHighlighterLoaded,
  readSyntaxRuns,
  subscribeToHighlighter,
  type SyntaxRun,
} from "@hercule/client-core/syntax";

/** Subscribes a block without a language, which never needs the highlighter, to nothing. */
const subscribeToNothing = (): (() => void) => () => undefined;

/**
 * Returns the coloured runs of a code block, or null while it draws plain:
 * before the highlighter has loaded, and for a block the highlighter leaves
 * plain. A block without a language never loads the highlighter. The store
 * behind it is `@hercule/client-core/syntax`.
 */
export function useSyntaxRuns(
  text: string,
  language: string | undefined,
): ReadonlyArray<SyntaxRun> | null {
  const loaded = useSyncExternalStore(
    language === undefined ? subscribeToNothing : subscribeToHighlighter,
    isHighlighterLoaded,
  );
  return loaded && language !== undefined ? readSyntaxRuns(text, language) : null;
}
