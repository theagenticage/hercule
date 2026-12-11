import type { SyntaxRun } from "./highlighter";

export type { SyntaxRun } from "./highlighter";

/**
 * Colours code blocks without making a block wait for the highlighter: the
 * store both apps' code blocks read their colours from. The highlighter is
 * one large module (every language it knows), so it is loaded with
 * `import()` the first time a block with a language subscribes, never with
 * the first screen. Until it has loaded, every block draws plain; once it
 * has, every subscribed block is told to redraw, and later blocks are
 * coloured in their first render. Once it has loaded, nothing subscribes.
 *
 * An app reads it through a hook of a few lines over `subscribeToHighlighter`,
 * `isHighlighterLoaded` and `readSyntaxRuns`, with React's
 * `useSyncExternalStore`. It is a subpath of its own, never the package's
 * index, so the web app's first paint does not carry it.
 */

type HighlighterModule = typeof import("./highlighter");

/** The loaded highlighter, or undefined until `import()` resolves. */
let highlighter: HighlighterModule | undefined;
let loading: Promise<void> | undefined;
/** Whether loading the highlighter failed, which leaves every block plain for good. */
let failed = false;
const listeners = new Set<() => void>();

/**
 * Loads the highlighter, once, and tells every subscribed block. Returns a
 * promise that resolves when it has loaded, or has failed to load. A page
 * that must draw its blocks coloured in their first render, such as a
 * specimen whose pixels are compared, awaits it before rendering.
 *
 * A failed load is not tried again, and every block stays plain, as a block
 * in a language the highlighter does not know does. The promise never
 * rejects, so no failure goes unhandled.
 */
export function preloadHighlighter(): Promise<void> {
  loading ??= import("./highlighter").then(
    (loaded) => {
      highlighter = loaded;
      for (const listener of listeners) listener();
      listeners.clear();
    },
    () => {
      failed = true;
      listeners.clear();
    },
  );
  return loading;
}

/**
 * Subscribes a block with a language, and starts loading the highlighter.
 * Once the highlighter has loaded, or has failed to load, the block's colours
 * can no longer change, so a block that subscribes after that subscribes to
 * nothing. A block without a language needs no highlighter and should not
 * subscribe, so that it never loads it.
 */
export function subscribeToHighlighter(listener: () => void): () => void {
  if (highlighter !== undefined || failed) return () => undefined;
  listeners.add(listener);
  void preloadHighlighter();
  return () => listeners.delete(listener);
}

/** Whether the highlighter has loaded. Stays false for good when it failed to load. */
export function isHighlighterLoaded(): boolean {
  return highlighter !== undefined;
}

/**
 * Returns the language the code of the file at `path` is coloured as: the
 * extension of its name, `cs` for `src/User.cs`, which the highlighter knows
 * as an alias of its language. Returns undefined for a name without one.
 */
export function readFileLanguage(path: string): string | undefined {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1) : undefined;
}

/** The most blocks whose runs are kept. */
const CACHE_SIZE = 200;

/**
 * The most runs kept over all cached blocks, so 200 blocks of up to 20,000
 * runs each cannot fill memory. Each block stays under it on its own.
 */
const MAX_CACHED_RUNS = 100_000;

/**
 * The runs of the blocks tokenized last, keyed by the block's language and
 * text, least recently used first. A block the highlighter left plain is
 * kept too, as null, so it is not tokenized again.
 */
const cache = new Map<string, ReadonlyArray<SyntaxRun> | null>();
/** The runs the cache holds, over all its blocks. */
let cachedRunCount = 0;

/**
 * Returns the coloured runs of a code block, or null while it draws plain:
 * before the highlighter has loaded, and for a block the highlighter leaves
 * plain (see `tokenizeCode`). The runs come from the cache when the block
 * was tokenized before, and the block is marked used. A block too long to
 * colour is never tokenized or cached, so a long pasted log neither stays in
 * memory as a key nor pushes real blocks out.
 */
export function readSyntaxRuns(text: string, language: string): ReadonlyArray<SyntaxRun> | null {
  if (highlighter === undefined || highlighter.exceedsHighlightBytes(text)) return null;
  const key = `${language}\0${text}`;
  // An entry is never undefined, so undefined means the block is not cached.
  const cached = cache.get(key);
  const runs = cached === undefined ? highlighter.tokenizeCode(text, language) : cached;
  if (cached === undefined) cachedRunCount += runs?.length ?? 0;
  cache.delete(key);
  cache.set(key, runs);
  while (cache.size > CACHE_SIZE || cachedRunCount > MAX_CACHED_RUNS) {
    const [oldestKey, oldestRuns] = cache.entries().next().value!;
    cache.delete(oldestKey);
    cachedRunCount -= oldestRuns?.length ?? 0;
  }
  return runs;
}
