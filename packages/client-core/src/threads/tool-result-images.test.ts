/**
 * Tests `readStepImages(content, readPath)`, which returns the images a tool
 * returned, each named, from its step's result content.
 */
import { describe, expect, it } from "vitest";
import { readStepImages } from "./tool-result-images";

/** Returns a stored image's reference, as the runner writes it in a step's result. */
const buildStored = (id: string, mimeType = "image/png") =>
  ({ type: "image", attachment: { id, mimeType, sizeBytes: 2048 } }) as const;

const STORED = buildStored("01a06d02-7700-7000-8000-0000000000b1");
const SECOND = buildStored("01a06d02-7700-7000-8000-0000000000b2");
const TOO_LARGE = "The image is larger than 10 MB, so it was not kept.";
const UNAVAILABLE = { type: "image", unavailable: TOO_LARGE } as const;

describe("readStepImages", () => {
  it("returns the stored and the unavailable images in the order the tool returned them", () => {
    const content = [{ type: "text", text: "Took two screenshots." }, UNAVAILABLE, STORED, SECOND];

    expect(readStepImages(content, "")).toEqual([
      { kind: "unavailable", reason: TOO_LARGE },
      { kind: "stored", attachmentId: STORED.attachment.id, name: "Image 1" },
      { kind: "stored", attachmentId: SECOND.attachment.id, name: "Image 2" },
    ]);
  });

  it("names the one stored image of a file read for the file it read", () => {
    expect(readStepImages([STORED], "/tmp/checkout-shots/declined.png")).toEqual([
      { kind: "stored", attachmentId: STORED.attachment.id, name: "declined.png" },
    ]);
    expect(readStepImages([STORED], "shot.png")).toEqual([
      { kind: "stored", attachmentId: STORED.attachment.id, name: "shot.png" },
    ]);
  });

  it("names the images by their place when a read returned more than one", () => {
    expect(
      readStepImages([STORED, SECOND], "/tmp/sheet.pdf").map((image) =>
        image.kind === "stored" ? image.name : image.reason,
      ),
    ).toEqual(["Image 1", "Image 2"]);
  });

  it("skips an image block that is not a reference, such as one with its bytes inline", () => {
    const content = [
      {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
      },
      buildStored(STORED.attachment.id, "image/tiff"),
      STORED,
    ];

    expect(readStepImages(content, "")).toEqual([
      { kind: "stored", attachmentId: STORED.attachment.id, name: "Image 1" },
    ]);
  });

  it("returns no images when the content is not a list of blocks", () => {
    expect(readStepImages("Done.", "")).toEqual([]);
    expect(readStepImages({ type: "image" }, "")).toEqual([]);
    expect(readStepImages(undefined, "")).toEqual([]);
  });
});
