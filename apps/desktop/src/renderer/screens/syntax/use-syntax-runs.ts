import { useSyncExternalStore } from "react";
import type { SyntaxRun } from "./highlighter";

/**
 * Colours code blocks without making a block wait for the highlighter. The
 * highlighter is one large module (every language it knows), so it is loaded
 * with `import()` the first time a block with a language mounts, never with
 * the first screen. Until it has loaded, every block draws plain; once it has,
 * every block redraws coloured, and later blocks are coloured in their first
 * render.
 */

type HighlighterModule = typeof import("./highlighter");

/** The loaded highlighter, or undefined until `import()` resolves. */
let highlighter: HighlighterModule | undefined;
let loading: Promise<void> | undefined;
const listeners = new Set<() => void>();

/**
 * Loads the highlighter, once, and redraws every block that waits for it.
 * Returns a promise that resolves when it has loaded. A page that must draw
 * its blocks coloured in their first render, such as a specimen whose pixels
 * are compared, awaits it before rendering.
 */
export function preloadHighlighter(): Promise<void> {
  loading ??= import("./highlighter").then((loaded) => {
    highlighter = loaded;
    for (const listener of listeners) listener();
  });
  return loading;
}

/** Subscribes a block with a language, and starts loading the highlighter. */
const subscribeToLoad = (listener: () => void): (() => void) => {
  listeners.add(listener);
  void preloadHighlighter();
  return () => listeners.delete(listener);
};

/** Subscribes a block without a language, which never needs the highlighter, to nothing. */
const subscribeToNothing = (): (() => void) => () => undefined;

const readHighlighter = (): HighlighterModule | undefined => highlighter;

/** The most blocks whose runs are kept. */
const CACHE_SIZE = 200;

/**
 * The runs of the blocks tokenized last, keyed by the block's text, least
 * recently used first. The key is the text itself, not a string built from
 * it, so a cached block holds no second copy of its text. A block with the
 * same text in another language is tokenized again and replaces the entry.
 */
const cache = new Map<
  string,
  { readonly language: string; readonly runs: ReadonlyArray<SyntaxRun> | null }
>();

/** Returns the runs of a block, from the cache or by tokenizing it, and marks it used. */
const readRuns = (
  loaded: HighlighterModule,
  text: string,
  language: string,
): ReadonlyArray<SyntaxRun> | null => {
  const cached = cache.get(text);
  cache.delete(text);
  const runs =
    cached !== undefined && cached.language === language
      ? cached.runs
      : loaded.tokenizeCode(text, language);
  cache.set(text, { language, runs });
  if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value!);
  return runs;
};

/**
 * Returns the coloured runs of a code block, or null while it draws plain:
 * before the highlighter has loaded, and for a block the highlighter leaves
 * plain (see `tokenizeCode`). A block without a language never loads the
 * highlighter.
 */
export function useSyntaxRuns(
  text: string,
  language: string | undefined,
): ReadonlyArray<SyntaxRun> | null {
  const loaded = useSyncExternalStore(
    language === undefined ? subscribeToNothing : subscribeToLoad,
    readHighlighter,
  );
  if (loaded === undefined || language === undefined) return null;
  return readRuns(loaded, text, language);
}
