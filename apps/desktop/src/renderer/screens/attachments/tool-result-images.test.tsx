/**
 * Tests the images in a tool's result against the stubbed controller: each
 * stored image is read from the controller and drawn whole as its
 * thumbnail, an image that could not be kept or did not load is a tile that
 * says so in its place, and a click or ↩ opens a stored image in the
 * lightbox, counted among the stored images only. An image whose bytes are
 * read but do not decode says so in the lightbox too. An image the tool
 * returned twice is two tiles.
 *
 * jsdom cannot decode images, so the thumbnail builder is stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { StepImage } from "@hercule/client-core";
import { buildErrorBody, THREAD_FIXTURES } from "../../app/testing";
import { renderThreadPart } from "../thread/testing";
import { ToolResultImages } from "./tool-result-images";

const { buildThumbnail } = vi.hoisted(() => ({ buildThumbnail: vi.fn() }));
vi.mock("../../app/thumbnails", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../app/thumbnails")>()),
  buildThumbnail,
}));

/** The thumbnail the stubbed builder returns for every image. */
const THUMBNAIL = new Blob(["thumbnail"], { type: "image/webp" });

beforeEach(() => {
  buildThumbnail.mockResolvedValue(THUMBNAIL);
  // jsdom has no object URLs.
  vi.spyOn(URL, "createObjectURL").mockImplementation((blob) =>
    blob === THUMBNAIL ? "blob:thumbnail" : "blob:other",
  );
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  buildThumbnail.mockReset();
});

const TOO_LARGE = "The image is larger than 10 MB, so it was not kept.";

const STORED_IDS = ["01a06d02-7700-7000-8000-0000000000c1", "01a06d02-7700-7000-8000-0000000000c2"];

/** The id of a stored image whose read the controller refuses. */
const BROKEN_ID = "01a06d02-7700-7000-8000-0000000000c3";

/** The id of a stored image the controller reads, whose bytes do not decode. */
const TRUNCATED_ID = "01a06d02-7700-7000-8000-0000000000c4";
const TRUNCATED_PATH = `/api/v1/attachments/${TRUNCATED_ID}/content`;

const IMAGES: readonly StepImage[] = [
  { kind: "stored", attachmentId: STORED_IDS[0]!, name: "Image 1" },
  { kind: "unavailable", reason: TOO_LARGE },
  { kind: "stored", attachmentId: STORED_IDS[1]!, name: "Image 2" },
];

/**
 * Renders `images` as the images in a tool's result, and returns the
 * controller's calls.
 */
const renderToolResultImages = async (images: readonly StepImage[] = IMAGES) => {
  const { calls } = await renderThreadPart(() => <ToolResultImages images={images} />, {
    thread: THREAD_FIXTURES.finished,
    handlers: {
      ...Object.fromEntries(
        STORED_IDS.map((id) => [`GET /api/v1/attachments/${id}/content`, { body: "" }]),
      ),
      [`GET /api/v1/attachments/${BROKEN_ID}/content`]: {
        status: 500,
        body: buildErrorBody("internal", "The image file could not be read."),
      },
      [`GET ${TRUNCATED_PATH}`]: { body: "truncated" },
    },
  });
  return calls;
};

/** Returns the tiles of the images, in order, as the reader sees them. */
const listTiles = (): HTMLElement[] => [
  ...document.querySelectorAll<HTMLElement>(".tool-result-images > .image-tile"),
];

describe("the images in a tool's result", () => {
  it("reads each stored image and draws it whole, as its thumbnail", async () => {
    const calls = await renderToolResultImages();

    const tiles = screen.getAllByRole("button", { name: /^Preview / });
    expect(tiles.map((tile) => tile.getAttribute("aria-label"))).toEqual([
      "Preview Image 1",
      "Preview Image 2",
    ]);
    await waitFor(() => {
      expect(tiles.map((tile) => tile.querySelector("img")?.getAttribute("src"))).toEqual([
        "blob:thumbnail",
        "blob:thumbnail",
      ]);
    });
    expect(calls.map((call) => call.path)).toEqual(
      expect.arrayContaining(STORED_IDS.map((id) => `/api/v1/attachments/${id}/content`)),
    );
    // jsdom's device pixel ratio is 1, so device pixels equal CSS pixels.
    expect(buildThumbnail).toHaveBeenCalledWith(
      expect.any(Blob),
      210,
      158,
      "contain",
      expect.any(AbortSignal),
    );
  });

  it("draws an image that could not be kept as a tile in its place, with its reason", async () => {
    await renderToolResultImages();

    const [, notKept] = listTiles();
    expect(notKept!.tagName).toBe("DIV");
    expect(within(notKept!).getByText("Image not kept")).toBeTruthy();
    expect(within(notKept!).getByText(TOO_LARGE)).toBeTruthy();
  });

  it("draws an image whose read fails as a tile that says so, which opens nothing", async () => {
    await renderToolResultImages([
      { kind: "stored", attachmentId: BROKEN_ID, name: "receipt.png" },
    ]);

    const failed = await screen.findByText("Image did not load");
    expect(failed.closest("button")).toBeNull();
    expect(within(listTiles()[0]!).getByText("receipt.png")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Preview / })).toBeNull();
  });

  it("opens a clicked image in the lightbox, counted among the stored images", async () => {
    const user = userEvent.setup();
    await renderToolResultImages();

    await user.click(screen.getByRole("button", { name: "Preview Image 2" }));

    expect((await screen.findByText(/Image 2 \(2\/2\)/)).className).toBe("lightbox-caption");
  });

  it("opens the focused image on ↩, named for its file when the step read one", async () => {
    const user = userEvent.setup();
    await renderToolResultImages([
      { kind: "stored", attachmentId: STORED_IDS[0]!, name: "declined.png" },
    ]);

    await user.tab();
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Preview declined.png");
    await user.keyboard("{Enter}");

    expect(
      (await screen.findByText("declined.png", { selector: ".lightbox-caption" })).textContent,
    ).toBe("declined.png");
  });

  it("says in the lightbox that an image did not load when its bytes do not decode, without reading it again", async () => {
    buildThumbnail.mockImplementation(async (source: Blob) => {
      if ((await source.text()).includes("truncated"))
        throw new Error("The image cannot be decoded.");
      return THUMBNAIL;
    });
    const user = userEvent.setup();
    const calls = await renderToolResultImages([
      { kind: "stored", attachmentId: STORED_IDS[0]!, name: "Image 1" },
      { kind: "stored", attachmentId: TRUNCATED_ID, name: "Image 2" },
    ]);
    await screen.findByText("Image did not load");

    // The failed tile opens nothing, but → from the image before reaches it.
    await user.click(screen.getByRole("button", { name: "Preview Image 1" }));
    await screen.findByText("Image 1 (1/2)");
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "ArrowRight" });

    expect(within(screen.getByRole("dialog")).getByText("This image did not load.")).toBeTruthy();
    expect(within(screen.getByRole("dialog")).queryByRole("img")).toBeNull();
    // Read once, for its thumbnail; never again at full size.
    expect(calls.filter((call) => call.path === TRUNCATED_PATH)).toHaveLength(1);
  });

  it("draws an image the tool returned twice as two tiles, each opening its own place", async () => {
    // The runner puts the same reference in every place a repeated image
    // appeared, so the two entries share one attachment id.
    const repeated = { kind: "stored", attachmentId: STORED_IDS[0]!, name: "Image 1" } as const;
    const consoleError = vi.spyOn(console, "error");
    const user = userEvent.setup();
    await renderToolResultImages([repeated, { ...repeated, name: "Image 2" }]);

    expect(
      screen
        .getAllByRole("button", { name: /^Preview / })
        .map((tile) => tile.getAttribute("aria-label")),
    ).toEqual(["Preview Image 1", "Preview Image 2"]);
    expect(consoleError).not.toHaveBeenCalledWith(
      expect.stringContaining("Encountered two children with the same key"),
      expect.anything(),
    );

    await user.click(screen.getByRole("button", { name: "Preview Image 2" }));

    expect((await screen.findByText(/Image 2 \(2\/2\)/)).className).toBe("lightbox-caption");
  });
});
