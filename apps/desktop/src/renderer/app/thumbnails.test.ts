/**
 * Tests the thumbnail build: a build cancelled while it waits in the queue
 * never decodes its image, and a contained thumbnail keeps the whole image at
 * its own shape. jsdom has no `createImageBitmap` and no `OffscreenCanvas`,
 * so the tests stand them in.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildThumbnail } from "./thumbnails";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("building a thumbnail", () => {
  it("decodes nothing when it is cancelled before its turn", async () => {
    const decode = vi.fn(() => Promise.reject(new Error("not an image")));
    vi.stubGlobal("createImageBitmap", decode);
    const cancel = new AbortController();

    const built = buildThumbnail(new Blob(["x"]), 64, 64, "cover", cancel.signal);
    cancel.abort();

    await expect(built).rejects.toThrow();
    expect(decode).not.toHaveBeenCalled();
  });

  it.each([
    ["a desktop screenshot, scaled down to the box's width", [2560, 1600], [420, 263]],
    ["a phone screenshot, scaled down to the box's height", [1170, 2532], [146, 316]],
    ["an image smaller than the box, at its own size", [200, 100], [200, 100]],
  ])("contains %s", async (_, [fullWidth, fullHeight], [width, height]) => {
    const full = { width: fullWidth, height: fullHeight, close: vi.fn() };
    const decode = vi.fn((_source: unknown, options?: ImageBitmapOptions) =>
      Promise.resolve(
        options === undefined
          ? full
          : { width: options.resizeWidth, height: options.resizeHeight, close: vi.fn() },
      ),
    );
    vi.stubGlobal("createImageBitmap", decode);
    const canvasSizes: (readonly [number, number])[] = [];
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        constructor(canvasWidth: number, canvasHeight: number) {
          canvasSizes.push([canvasWidth, canvasHeight]);
        }
        getContext() {
          return { transferFromImageBitmap: () => undefined };
        }
        convertToBlob() {
          return Promise.resolve(new Blob(["webp"], { type: "image/webp" }));
        }
      },
    );

    await buildThumbnail(new Blob(["x"]), 420, 316, "contain", new AbortController().signal);

    expect(decode).toHaveBeenLastCalledWith(full, {
      resizeWidth: width,
      resizeHeight: height,
      resizeQuality: "high",
    });
    expect(canvasSizes).toEqual([[width, height]]);
    expect(full.close).toHaveBeenCalled();
  });
});
