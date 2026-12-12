/**
 * The lightbox: one attached image drawn large, over a scrim. The shelf and
 * the user's bubble open it. It is a chunk of its own, loaded the first time
 * an image is previewed (spec 17 §Performance, rule 6).
 */
import { useEffect, useRef, useState, type JSX } from "react";
import { GlassDialog } from "../glass-dialog";
import type { ImageRead } from "./attachment-contents";
import "./attachments.css";

/**
 * Renders the image at `index` of the images named `names`, at most 92% of
 * the window's width and 86% of its height, with its name under it, and
 * "(i/n)" after the name when there are several. `source` is that image's
 * bytes, `undefined` while they load, or `failed` when they could not be
 * read. The frame says the image did not load when the read failed, and
 * also when the bytes were read but the browser could not decode them.
 *
 * ← and → call `onIndexChange` with the image before or after, and stop at
 * the first and the last. Esc, or a click on the scrim, closes the lightbox
 * and calls `onClose`; the caller then unmounts it.
 */
export function ImageLightbox({
  names,
  index,
  source,
  onIndexChange,
  onClose,
}: {
  readonly names: readonly string[];
  readonly index: number;
  readonly source: ImageRead;
  readonly onIndexChange: (index: number) => void;
  readonly onClose: () => void;
}): JSX.Element {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  // The bytes the browser failed to decode. Kept by identity, so another
  // image's bytes show again without a reset, and these show failed again
  // when the reader steps back to them.
  const [undecodable, setUndecodable] = useState<Blob | null>(null);
  const failed = source === "failed" || (source !== undefined && source === undecodable);
  // The image is shown through an object URL of its bytes, revoked when
  // another image shows, when these bytes fail to decode, and when the
  // lightbox closes, so only one full-size image is held at a time. The
  // error listener lives as long as the URL, so a late error from the image
  // before can never mark the one after.
  useEffect(() => {
    const image = imageRef.current;
    if (image === null || !(source instanceof Blob)) return;
    const url = URL.createObjectURL(source);
    const markUndecodable = (): void => {
      setUndecodable(source);
    };
    image.addEventListener("error", markUndecodable);
    image.src = url;
    return () => {
      image.removeEventListener("error", markUndecodable);
      image.removeAttribute("src");
      URL.revokeObjectURL(url);
    };
  }, [source, failed]);
  const name = names[index] ?? "";
  return (
    <GlassDialog
      dialogRef={dialogRef}
      className="lightbox"
      label={name}
      onClose={onClose}
      onKeyDown={(event) => {
        const step = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
        const next = index + step;
        if (step === 0 || next < 0 || next >= names.length) return;
        event.preventDefault();
        onIndexChange(next);
      }}
    >
      <div className="lightbox-frame">
        {failed ? (
          <p className="lightbox-failed">This image did not load.</p>
        ) : (
          <img ref={imageRef} className="lightbox-image" alt={name} />
        )}
      </div>
      <p className="lightbox-caption">
        {names.length === 1 ? name : `${name} (${String(index + 1)}/${String(names.length)})`}
      </p>
    </GlassDialog>
  );
}
