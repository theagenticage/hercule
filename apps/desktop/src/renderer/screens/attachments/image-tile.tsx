import type { JSX } from "react";
import type { ImageRead } from "./attachment-contents";
import { useBlobImageSource } from "./thumbnail";
import "./attachments.css";

/**
 * The size an image tile is drawn at, in CSS pixels: 210 wide, at 4:3. The
 * grids that hold tiles size their columns to match.
 */
export const IMAGE_TILE_WIDTH = 210;
export const IMAGE_TILE_HEIGHT = 158;

/** One image as a grid of tiles draws it. */
export interface TileImage {
  /** The tile's React key, unique within its grid. */
  readonly key: string;
  readonly name: string;
  /** The image at the tile's size, `undefined` while it is built, or `failed`. */
  readonly thumbnail: ImageRead;
}

/**
 * Renders one image as a button that calls `onOpen` to show it large in the
 * lightbox. The tile fills the width of its grid column, at 4:3. `name` is
 * the button's label and tooltip. `thumbnail` is the image at the tile's
 * size, or `undefined` while it is built, when the tile shows its empty
 * background, so the row does not move when the image lands. A thumbnail
 * that `failed` draws a placeholder that says so in place of the button:
 * the lightbox would fail to show it too.
 *
 * Used for the images a user sent, above their bubble, and for the images a
 * tool returned, under its step.
 */
export function ImageTile({
  name,
  thumbnail,
  onOpen,
}: {
  readonly name: string;
  readonly thumbnail: ImageRead;
  readonly onOpen: () => void;
}): JSX.Element {
  const image = useBlobImageSource(thumbnail === "failed" ? undefined : thumbnail);
  if (thumbnail === "failed") {
    return <ImagePlaceholder title="Image did not load" detail={name} />;
  }
  return (
    <button
      type="button"
      className="image-tile"
      aria-label={`Preview ${name}`}
      aria-busy={thumbnail === undefined}
      title={name}
      onClick={onOpen}
    >
      {thumbnail === undefined ? null : <img ref={image} alt="" draggable={false} />}
    </button>
  );
}

/**
 * Renders a tile, the size of an image's, that holds no image: `title` says
 * why, such as "Image not kept", and `detail` under it says more, such as
 * the reason the runner gave. A detail longer than the tile has room for is
 * cut at four lines, and shows whole in its tooltip.
 */
export function ImagePlaceholder({
  title,
  detail,
}: {
  readonly title: string;
  readonly detail: string;
}): JSX.Element {
  return (
    <div className="image-tile image-placeholder">
      <p className="image-placeholder-title">{title}</p>
      <p className="image-placeholder-detail" title={detail}>
        {detail}
      </p>
    </div>
  );
}
