/**
 * What a client works out to draw a checkout's changes: the Diff Scopes it
 * offers and their keys, the order of its Changed Files and which start
 * folded, the Viewed marks, and the file edits in a transcript that call for
 * a new read. It is the subpath `@hercule/client-core/changes`, not part of
 * the library's index, so its code stays out of the first screen's chunk.
 */
export * from "./file-changes";
export * from "./file-order";
export * from "./patch-lines";
export * from "./readable";
export * from "./review-comments";
export * from "./review-placement";
export * from "./scope";
export * from "./viewed-files";
