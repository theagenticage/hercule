import { describe, expect, it } from "vitest";
import { ApiError } from "../errors";
import {
  addFilesToShelf,
  applyUploadOutcome,
  createCarriedShelfItems,
  decideShelfTileState,
  describeSendBlock,
  EXPIRED_ATTACHMENT_MESSAGE,
  findExpiredShelfKeys,
  listUploadedAttachmentIds,
  markShelfItemFailed,
  markShelfItemsExpired,
  markShelfItemUploaded,
  markShelfItemUploading,
  removeShelfItem,
  type ShelfItem,
} from "./shelf";

const IMAGES = { imageInput: { maxBytes: null }, modelName: "Claude Sonnet 5" };
const NO_IMAGES = { imageInput: null, modelName: "glm-5.3" };
const SMALL_IMAGES = { imageInput: { maxBytes: 3_538_944 }, modelName: "glm-5v" };
const FOUR_MIB = 4 * 1024 * 1024;
const TOO_LARGE =
  '"photo.png" is 4 MB; this model accepts images up to 3.375 MB. Send a smaller image or pick another model.';

const buildFile = (name: string, type = "image/png", size = 2048) =>
  Object.assign(new Blob([new Uint8Array(size)], { type }), { name });

const buildAttachment = (id: string, name: string) => ({
  id,
  name,
  mimeType: "image/png" as const,
  sizeBytes: 2048,
});

const fillShelf = (count: number): readonly ShelfItem[] =>
  addFilesToShelf(
    [],
    Array.from({ length: count }, (_, index) => buildFile(`shot-${String(index)}.png`)),
    IMAGES,
  ).shelf;

const buildLargeUploadedShelf = (): readonly ShelfItem[] => {
  const [item] = addFilesToShelf([], [buildFile("photo.png", "image/png", FOUR_MIB)], IMAGES).shelf;
  return markShelfItemUploaded([item!], item!.key, buildAttachment("att-1", "photo.png"));
};

describe("attachment shelf", () => {
  it("adds valid images, enforces count/type/support/size limits, and rounds limits safely", () => {
    const ok = addFilesToShelf([], [buildFile("a.png"), buildFile("b.png")], IMAGES);
    expect(ok.refusals).toEqual([]);
    expect(ok.shelf.map((item) => [item.name, item.sizeBytes, item.status])).toEqual([
      ["a.png", 2048, "uploading"],
      ["b.png", 2048, "uploading"],
    ]);
    expect(new Set(ok.shelf.map((item) => item.key)).size).toBe(2);

    const wrongType = addFilesToShelf(
      [],
      [buildFile("notes.txt", "text/plain"), buildFile("ok.png")],
      IMAGES,
    );
    expect(wrongType.shelf.map((item) => item.name)).toEqual(["ok.png"]);
    expect(wrongType.refusals).toEqual([
      '"notes.txt" is not an image Hercule can send. Attach a PNG, JPEG, GIF or WebP image.',
    ]);

    const capped = addFilesToShelf(
      fillShelf(8),
      [buildFile("x.png"), buildFile("y.png"), buildFile("z.png")],
      IMAGES,
    );
    expect(capped.shelf).toHaveLength(10);
    expect(capped.refusals).toEqual([
      "A message can carry up to 10 images, so 1 image was not added.",
    ]);

    const unsupported = addFilesToShelf([], [buildFile("a.png")], NO_IMAGES);
    expect(unsupported.shelf).toEqual([]);
    expect(unsupported.refusals).toEqual([
      "glm-5.3 does not accept images. Pick a model that accepts them.",
    ]);

    const photo = buildFile("photo.png", "image/png", FOUR_MIB);
    const small = addFilesToShelf([], [photo, buildFile("ok.png")], SMALL_IMAGES);
    expect(small.shelf.map((item) => item.name)).toEqual(["ok.png"]);
    expect(small.refusals).toEqual([TOO_LARGE]);
    expect(addFilesToShelf([], [photo], IMAGES).refusals).toEqual([]);

    const tightLimit = { imageInput: { maxBytes: 1024 * 1024 - 1 }, modelName: "glm-5v" };
    expect(
      addFilesToShelf([], [buildFile("photo.png", "image/png", 1024 * 1024)], tightLimit).refusals,
    ).toEqual([
      '"photo.png" is 1 MB; this model accepts images up to 0.999 MB. Send a smaller image or pick another model.',
    ]);
  });

  it("transitions item statuses, applies upload outcomes, ignores removed items, and marks expired items", () => {
    const [first, second] = fillShelf(2);
    const attachment = buildAttachment("att-1", first!.name);
    let shelf = markShelfItemUploaded([first!, second!], first!.key, attachment);
    shelf = markShelfItemFailed(shelf, second!.key, "The controller is unreachable.");
    expect(shelf[0]).toMatchObject({ status: "uploaded", attachment });
    expect(shelf[1]).toMatchObject({ status: "failed", reason: "The controller is unreachable." });
    expect(markShelfItemUploading(shelf, second!.key)[1]).toEqual({
      ...second,
      status: "uploading",
    });

    let byOutcome = applyUploadOutcome([first!, second!], first!.key, {
      status: "uploaded",
      attachment,
    });
    byOutcome = applyUploadOutcome(byOutcome, second!.key, { status: "failed", reason: "offline" });
    expect(byOutcome[0]).toMatchObject({ status: "uploaded", attachment });
    expect(byOutcome[1]).toMatchObject({ status: "failed", reason: "offline" });
    expect(applyUploadOutcome(byOutcome, first!.key, { status: "cancelled" })).toBe(byOutcome);

    const removed = removeShelfItem([first!], first!.key);
    expect(markShelfItemUploaded(removed, first!.key, attachment)).toEqual([]);

    const carried = createCarriedShelfItems([attachment]);
    expect(carried).toMatchObject([
      {
        name: attachment.name,
        sizeBytes: attachment.sizeBytes,
        status: "uploaded",
        attachment,
        file: null,
        carried: true,
      },
    ]);
    expect(listUploadedAttachmentIds(carried)).toEqual([attachment.id]);
    expect(decideShelfTileState(carried[0]!, NO_IMAGES)).toMatchObject({ name: "unsupported" });

    const [a, b, c] = fillShelf(3);
    let expShelf: readonly ShelfItem[] = [a!, b!, c!];
    expShelf = markShelfItemUploaded(expShelf, a!.key, buildAttachment("att-a", a!.name));
    expShelf = markShelfItemUploaded(expShelf, c!.key, buildAttachment("att-c", c!.name));
    expect(listUploadedAttachmentIds(expShelf)).toEqual(["att-a", "att-c"]);

    const validationError = new ApiError("validation", "Invalid input.", {
      issues: [
        { path: ["attachments", "1"], message: EXPIRED_ATTACHMENT_MESSAGE },
        { path: ["text"], message: "Something else." },
      ],
    });
    const expired = findExpiredShelfKeys(validationError, expShelf);
    expect(expired).toEqual([c!.key]);
    expect(markShelfItemsExpired(expShelf, expired).map((item) => item.status)).toEqual([
      "uploaded",
      "uploading",
      "expired",
    ]);
    expect(findExpiredShelfKeys(new Error("offline"), fillShelf(1))).toEqual([]);
  });

  it("computes send blocks and tile states across uploading, failed, expired, unsupported, and oversized models", () => {
    expect(describeSendBlock([], NO_IMAGES)).toBeNull();
    const [one] = fillShelf(1);
    const uploadedOne = markShelfItemUploaded([one!], one!.key, buildAttachment("att-1", "a.png"));
    expect(describeSendBlock(uploadedOne, IMAGES)).toBeNull();

    expect(describeSendBlock(fillShelf(1), NO_IMAGES)).toBe(
      "glm-5.3 does not accept images. Remove the image or pick a model that accepts them.",
    );
    expect(describeSendBlock(fillShelf(2), NO_IMAGES)).toBe(
      "glm-5.3 does not accept images. Remove the 2 images or pick a model that accepts them.",
    );

    const [a, b, c] = fillShelf(3);
    const failed = markShelfItemFailed([a!, b!, c!], b!.key, "offline");
    expect(describeSendBlock(failed, IMAGES)).toBe(
      "An image failed to upload. Retry it or remove it.",
    );
    expect(describeSendBlock(markShelfItemsExpired(failed, [c!.key]), IMAGES)).toBe(
      EXPIRED_ATTACHMENT_MESSAGE,
    );
    expect(describeSendBlock([a!], IMAGES)).toBe("Wait for the image to finish uploading.");
    expect(describeSendBlock([a!, c!], IMAGES)).toBe("Wait for the images to finish uploading.");

    const largeShelf = buildLargeUploadedShelf();
    expect(decideShelfTileState(largeShelf[0]!, IMAGES)).toEqual({
      name: "uploaded",
      strip: null,
      reason: null,
    });
    expect(decideShelfTileState(largeShelf[0]!, SMALL_IMAGES)).toEqual({
      name: "too-large",
      strip: "Too large",
      reason: TOO_LARGE,
    });
    expect(describeSendBlock(largeShelf, SMALL_IMAGES)).toBe(TOO_LARGE);
    expect(describeSendBlock(largeShelf, IMAGES)).toBeNull();

    const [t1, t2, t3, t4] = fillShelf(4);
    let tileShelf: readonly ShelfItem[] = [t1!, t2!, t3!, t4!];
    tileShelf = markShelfItemUploaded(tileShelf, t2!.key, buildAttachment("att-b", t2!.name));
    tileShelf = markShelfItemFailed(tileShelf, t3!.key, "The disk is full.");
    tileShelf = markShelfItemsExpired(tileShelf, [t4!.key]);
    expect(tileShelf.map((item) => decideShelfTileState(item, IMAGES))).toEqual([
      { name: "uploading", strip: "Uploading…", reason: null },
      { name: "uploaded", strip: null, reason: null },
      { name: "failed", strip: "Failed", reason: "The disk is full." },
      { name: "expired", strip: "Expired", reason: EXPIRED_ATTACHMENT_MESSAGE },
    ]);

    expect(decideShelfTileState(tileShelf[1]!, NO_IMAGES)).toEqual({
      name: "unsupported",
      strip: "Unsupported",
      reason: "Not supported by glm-5.3",
    });
    expect(decideShelfTileState(tileShelf[2]!, NO_IMAGES).name).toBe("failed");
  });
});
