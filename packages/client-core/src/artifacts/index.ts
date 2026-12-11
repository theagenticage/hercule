/**
 * What a client works out to show Artifacts: the messages of the artifact
 * frame, its theme, whether it may send input, the window's live frames and
 * their heights. It is the subpath `@hercule/client-core/artifacts`, not part
 * of the library's index, so its code stays out of the first screen's chunk.
 */
export * from "./frame-heights";
export * from "./frame-input";
export * from "./frame-messages";
export * from "./frame-theme";
export * from "./live-frames";
export * from "./thread-artifacts";
