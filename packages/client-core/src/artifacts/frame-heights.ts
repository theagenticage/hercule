/**
 * The last height each artifact's frame reported, so a block draws at its
 * height before its frame is live again and the thread does not jump. A page
 * wraps differently at another width, so a height is kept per 40 px of width.
 */

/** The width, in CSS pixels, within which a frame's height is taken to be the same. */
const WIDTH_STEP = 40;

/** The revision of an artifact a frame shows. */
export interface ArtifactReference {
  readonly artifactId: string;
  readonly revision: number;
}

export interface FrameHeights {
  /** Returns the height kept for `reference` at about `width`, or undefined when none is. */
  readonly read: (reference: ArtifactReference, width: number) => number | undefined;
  /** Keeps `height` as the height of `reference` at about `width`. */
  readonly keep: (reference: ArtifactReference, width: number, height: number) => void;
}

/** Creates an empty store of frame heights, one per window. */
export const createFrameHeights = (): FrameHeights => {
  const heights = new Map<string, number>();
  const buildKey = ({ artifactId, revision }: ArtifactReference, width: number): string =>
    `${artifactId}@${revision}/${Math.floor(width / WIDTH_STEP)}`;
  return {
    read: (reference, width) => heights.get(buildKey(reference, width)),
    keep: (reference, width, height) => {
      heights.set(buildKey(reference, width), height);
    },
  };
};
