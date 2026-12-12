/**
 * The reads of stored images: the images a user sent, for the bubble's grid
 * and a queued input's row, and the images a tool returned, under its step.
 * Rows show only thumbnails; the lightbox alone reads an image at full size.
 * Both hooks take only an image's id, which both kinds of image have.
 */
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import type { Attachment } from "@hercule/contract";
import { attachmentContentQuery, attachmentThumbnailQuery } from "../../app/queries";
import { toDevicePixels, type ThumbnailFit } from "../../app/thumbnails";

/**
 * A stored image as a read leaves it: its bytes, `undefined` while they
 * load, or `failed` when the read or the decode failed.
 */
export type ImageRead = Blob | "failed" | undefined;

/**
 * Returns a thumbnail of each of `attachments`, in order, at most `width` ×
 * `height` CSS pixels and fitted to that box as `fit` says: a small WebP
 * blob, `undefined` while it is being built, or `failed` when the image
 * cannot be read or decoded. A failed read is tried again when a component
 * that reads it mounts again.
 */
export function useAttachmentThumbnails(
  attachments: readonly Pick<Attachment, "id">[],
  width: number,
  height: number,
  fit: ThumbnailFit,
): readonly ImageRead[] {
  const { controller } = useRouteContext({ from: "/_connected" });
  const queryClient = useQueryClient();
  return useQueries({
    queries: attachments.map((attachment) =>
      attachmentThumbnailQuery(
        controller.client,
        queryClient,
        attachment.id,
        toDevicePixels(width),
        toDevicePixels(height),
        fit,
      ),
    ),
  }).map((query) => (query.isError ? "failed" : query.data));
}

/**
 * Returns the full bytes of `attachment`, for the lightbox: `undefined`
 * while they load and while `attachment` is `undefined`, when nothing is
 * read, or `failed` when the read failed. `thumbnail` is the image's
 * thumbnail as `useAttachmentThumbnails` returned it: when that failed, the
 * image is `failed` here too, without reading it, so the lightbox never
 * draws what its tile said did not load. A browser draws a truncated file
 * as far as it goes, so the lightbox could not tell by itself.
 */
export function useAttachmentContent(
  attachment: Pick<Attachment, "id"> | undefined,
  thumbnail: ImageRead,
): ImageRead {
  const { controller } = useRouteContext({ from: "/_connected" });
  const thumbnailFailed = thumbnail === "failed";
  const query = useQuery({
    ...attachmentContentQuery(controller.client, attachment?.id ?? ""),
    enabled: attachment !== undefined && !thumbnailFailed,
  });
  return thumbnailFailed || query.isError ? "failed" : query.data;
}
