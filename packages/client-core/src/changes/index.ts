/**
 * What a client works out to draw a checkout's changes and a change review's:
 * the Diff Scopes it offers and their keys, the order of its Changed Files
 * and which start folded, the Viewed marks, the file edits in a transcript
 * that call for a new read, Review Comments and outside review threads, and
 * what to say when a linked thing cannot be read, and the limit File Diffs
 * are read under. It is the subpath `@hercule/client-core/changes`, not part
 * of the library's index, so its code stays out of the first screen's chunk.
 */
export * from "./entity-reads";
export * from "./file-changes";
export * from "./file-diff-reads";
export * from "./file-order";
export * from "./line-pick";
export * from "./patch-lines";
export * from "./posting-account";
export * from "./quote-comments";
export * from "./read-ahead";
export * from "./readable";
export * from "./review-comments";
export * from "./review-placement";
export * from "./review-threads";
export * from "./scope";
export * from "./suggestions";
export * from "./viewed-files";
