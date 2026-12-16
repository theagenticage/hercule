/**
 * Small pictures of images, built at the size they are drawn at.
 *
 * An `<img>` with an image's full bytes makes Chromium decode the whole
 * image: a 4K screenshot is about 33 MB of pixels, kept for as long as the
 * element shows. Ten of them on a composer's shelf would cost the renderer
 * more than its whole memory budget (spec 17 §Performance). So a thumbnail
 * is decoded once, cropped and scaled to its box in device pixels, and
 * encoded again as a small WebP of a few kilobytes.
 */

/**
 * The thumbnails being built, one after the other. Each one decodes its
 * image at full size for a moment, so building them one at a time keeps the
 * peak to one full-size image, however many are attached at once.
 */
let buildQueue: Promise<unknown> = Promise.resolve();

/**
 * How a thumbnail fills its box: `cover` crops the image to fill the whole
 * box, as CSS `object-fit: cover` does, for a photo the user attached;
 * `contain` scales the whole image to fit inside the box, never above its own
 * size, for a screenshot a tool returned, whose edges matter as much as its
 * middle. A contained thumbnail is as large as the image drawn in the box,
 * not the box.
 */
export type ThumbnailFit = "cover" | "contain";

/**
 * Builds a thumbnail of the image in `source`, at most `width` × `height`
 * device pixels, fitted to that box as `fit` says, and returns it as a WebP
 * blob.
 *
 * The build waits for the thumbnails queued before it. Fails with the
 * signal's reason when `signal` is aborted before the image is decoded, so a
 * thumbnail nobody shows any more costs no full decode. Fails when the bytes
 * are not an image Chromium can decode.
 */
export const buildThumbnail = (
  source: Blob,
  width: number,
  height: number,
  fit: ThumbnailFit,
  signal: AbortSignal,
): Promise<Blob> => {
  const built = buildQueue.then(async () => {
    signal.throwIfAborted();
    const full = await createImageBitmap(source);
    try {
      const small =
        fit === "cover"
          ? await cropToCover(full, width, height)
          : await createImageBitmap(full, {
              ...scaleToContain(full, width, height),
              resizeQuality: "high",
            });
      const canvas = new OffscreenCanvas(small.width, small.height);
      // A bitmap renderer takes the bitmap over without copying its pixels.
      canvas.getContext("bitmaprenderer")!.transferFromImageBitmap(small);
      return await canvas.convertToBlob({ type: "image/webp", quality: 0.9 });
    } finally {
      full.close();
    }
  });
  // A failed or cancelled thumbnail must not stop the ones queued after it.
  buildQueue = built.catch(() => undefined);
  return built;
};

/** Returns `full` cropped to fill `width` × `height`, as CSS `object-fit: cover` does. */
const cropToCover = (full: ImageBitmap, width: number, height: number): Promise<ImageBitmap> => {
  const scale = Math.max(width / full.width, height / full.height);
  const cropWidth = Math.min(full.width, width / scale);
  const cropHeight = Math.min(full.height, height / scale);
  return createImageBitmap(
    full,
    (full.width - cropWidth) / 2,
    (full.height - cropHeight) / 2,
    cropWidth,
    cropHeight,
    { resizeWidth: width, resizeHeight: height, resizeQuality: "high" },
  );
};

/**
 * Returns the size `full` is drawn at to fit inside `width` × `height` whole,
 * never larger than its own size and never under one pixel.
 */
const scaleToContain = (
  full: { readonly width: number; readonly height: number },
  width: number,
  height: number,
): { readonly resizeWidth: number; readonly resizeHeight: number } => {
  const scale = Math.min(1, width / full.width, height / full.height);
  return {
    resizeWidth: Math.max(1, Math.round(full.width * scale)),
    resizeHeight: Math.max(1, Math.round(full.height * scale)),
  };
};

/** Returns `size` CSS pixels in this screen's device pixels, the size a thumbnail is built at. */
export const toDevicePixels = (size: number): number => Math.round(size * window.devicePixelRatio);
