/**
 * The live frames of one window. Each live frame costs memory in a renderer
 * process, so a window keeps at most `MAX_LIVE_FRAMES` of them, shared by the
 * artifacts inside replies, the side pane and full screen:
 *
 * - a frame in the side pane or full screen is always live;
 * - the frames inside replies take the places left, the most recently shown
 *   first.
 *
 * A frame that is not live is dropped, and its block keeps its last height
 * (`createFrameHeights`), so the thread does not jump. Its page state is lost.
 */

/** The most frames one window keeps live at once. */
export const MAX_LIVE_FRAMES = 4;

/** Where a frame is shown: inside a reply, in the side pane, or full screen. */
export type FramePlace = "inline" | "pane" | "fullScreen";

export interface LiveFrames {
  /** Marks the frame `key` as shown in `place`, now: it becomes the most recently shown. */
  readonly show: (key: string, place: FramePlace) => void;
  /** Marks the frame `key` as no longer shown: it is out of view, or gone. */
  readonly hide: (key: string) => void;
  /** Checks whether the frame `key` may be live. */
  readonly isLive: (key: string) => boolean;
  /** Calls `listener` after every change. Returns the function that stops the calls. */
  readonly subscribe: (listener: () => void) => () => void;
}

/**
 * Creates the live frames of a window, with none shown. `key` names one
 * frame on screen: two blocks of one artifact have two keys.
 */
export const createLiveFrames = (): LiveFrames => {
  // The frames shown, the least recently shown first.
  let shown: { readonly key: string; readonly place: FramePlace }[] = [];
  let live = new Set<string>();
  const listeners = new Set<() => void>();

  const update = (next: typeof shown): void => {
    shown = next;
    const pinned = shown.filter((frame) => frame.place !== "inline");
    const inline = shown.filter((frame) => frame.place === "inline");
    const room = Math.max(0, MAX_LIVE_FRAMES - pinned.length);
    live = new Set(
      [...pinned, ...inline.slice(Math.max(0, inline.length - room))].map((frame) => frame.key),
    );
    for (const listener of listeners) listener();
  };

  return {
    show: (key, place) => update([...shown.filter((frame) => frame.key !== key), { key, place }]),
    hide: (key) => update(shown.filter((frame) => frame.key !== key)),
    isLive: (key) => live.has(key),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
};
