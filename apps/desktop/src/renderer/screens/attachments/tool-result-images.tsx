import { lazy, Suspense, useState, type JSX } from "react";
import type { StepImage } from "@hercule/client-core";
import {
  useAttachmentContent,
  useAttachmentThumbnails,
  type ImageRead,
} from "./attachment-contents";
import { IMAGE_TILE_HEIGHT, IMAGE_TILE_WIDTH, ImagePlaceholder, ImageTile } from "./image-tile";
import "./attachments.css";

// The lightbox is a chunk of its own, loaded the first time an image is
// previewed.
const ImageLightbox = lazy(() =>
  import("./image-lightbox").then((module) => ({ default: module.ImageLightbox })),
);

/** A stored image of a step, as `readStepImages` names it. */
type StoredStepImage = Extract<StepImage, { kind: "stored" }>;

/**
 * Renders the images a tool returned, under its step, and the lightbox while
 * one of them is open. `images` is the step's `WorkRow.images`.
 *
 * The step draws this only while it is open, so a closed step reads nothing.
 * Each stored image is a tile showing its whole image, scaled down to fit:
 * a screenshot's edges matter as much as its middle. Its thumbnail is built
 * when the tile first draws, and only the thumbnail is kept. The lightbox
 * reads the open image at full size, and ← and → step through the step's
 * stored images; one whose thumbnail failed shows that it did not load.
 */
export function ToolResultImages({
  images,
}: {
  readonly images: readonly StepImage[];
}): JSX.Element {
  const stored = images.filter((image): image is StoredStepImage => image.kind === "stored");
  const thumbnails = useAttachmentThumbnails(
    stored.map((image) => ({ id: image.attachmentId })),
    IMAGE_TILE_WIDTH,
    IMAGE_TILE_HEIGHT,
    "contain",
  );
  const [open, setOpen] = useState<number | null>(null);
  const openImage = open === null ? undefined : stored[open];
  const content = useAttachmentContent(
    openImage === undefined ? undefined : { id: openImage.attachmentId },
    open === null ? undefined : thumbnails[open],
  );

  return (
    <>
      <ToolResultImageList
        images={images}
        thumbnails={stored.map((image, index) => [image, thumbnails[index]] as const)}
        onOpen={(image) => {
          setOpen(stored.indexOf(image));
        }}
      />
      {open === null ? null : (
        <Suspense fallback={null}>
          <ImageLightbox
            names={stored.map((image) => image.name)}
            index={open}
            source={content}
            onIndexChange={setOpen}
            onClose={() => {
              setOpen(null);
            }}
          />
        </Suspense>
      )}
    </>
  );
}

/**
 * Renders the images in a tool's result as tiles, in the order the tool
 * returned them, as many 210px columns as fit. A stored image is a tile that
 * shows its thumbnail, which `thumbnails` pairs with it, and a click on it
 * calls `onOpen` with it. An image that could not be kept
 * is a tile that says "Image not kept" and the reason the runner gave, a
 * whole sentence written for the user, such as "The image is larger than 10
 * MB, so it was not kept."
 *
 * A tile is keyed by its position, not by the image's id: the runner puts
 * the same reference in every place a repeated image appeared, so one id can
 * be in `images` twice.
 */
function ToolResultImageList({
  images,
  thumbnails,
  onOpen,
}: {
  readonly images: readonly StepImage[];
  readonly thumbnails: ReadonlyArray<readonly [StoredStepImage, ImageRead]>;
  readonly onOpen: (image: StoredStepImage) => void;
}): JSX.Element {
  const thumbnailOf = new Map(thumbnails);
  return (
    <div className="tool-result-images">
      {images.map((image, index) => {
        if (image.kind === "unavailable") {
          return <ImagePlaceholder key={index} title="Image not kept" detail={image.reason} />;
        }
        return (
          <ImageTile
            key={index}
            name={image.name}
            thumbnail={thumbnailOf.get(image)}
            onOpen={() => {
              onOpen(image);
            }}
          />
        );
      })}
    </div>
  );
}
