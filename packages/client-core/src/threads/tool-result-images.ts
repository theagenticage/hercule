/**
 * Reads the images a tool returned out of its step's result content
 * (`WorkItem.resultContent`). The runner stores each image the tool returned
 * and leaves only a reference to it in the content, so a client reads the
 * bytes through `attachment.readContent` and never gets them with the
 * transcript.
 */
import { Schema } from "effect";
import { ToolResultImage } from "@hercule/contract";

const isToolResultImage = Schema.is(ToolResultImage);

/**
 * One image a step returned, as the desktop draws it: either a stored image,
 * read by its attachment id and shown under `name`, or the reason it could
 * not be kept, a whole sentence written for the user.
 */
export type StepImage =
  | { readonly kind: "stored"; readonly attachmentId: string; readonly name: string }
  | { readonly kind: "unavailable"; readonly reason: string };

/**
 * Returns the images in a step's result content, in the order the tool
 * returned them. Returns `[]` when the content is not a list of blocks.
 *
 * A stored image is named for the file the step read, such as
 * `declined.png` for a read of `/tmp/shots/declined.png`, when the step read
 * a file (`readPath` is its path) and returned one stored image. Any other
 * stored image has no file name, so it is named by its place among the
 * step's stored images: "Image 1", "Image 2", and so on.
 *
 * Text blocks are skipped, and so is any entry that is not a well-formed
 * image reference, such as a raw image block from a transcript written
 * before images were stored by reference. A transcript from an older or
 * newer runner therefore still renders.
 */
export const readStepImages = (content: unknown, readPath: string): readonly StepImage[] => {
  const images = Array.isArray(content)
    ? (content as readonly unknown[]).filter(isToolResultImage)
    : [];
  const storedCount = images.filter((image) => "attachment" in image).length;
  const fileName = storedCount === 1 ? readPath.slice(readPath.lastIndexOf("/") + 1) : "";
  let storedIndex = 0;
  return images.map((image): StepImage => {
    if ("unavailable" in image) return { kind: "unavailable", reason: image.unavailable };
    storedIndex += 1;
    return {
      kind: "stored",
      attachmentId: image.attachment.id,
      name: fileName === "" ? `Image ${String(storedIndex)}` : fileName,
    };
  });
};
