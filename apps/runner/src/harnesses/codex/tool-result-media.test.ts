import { describe, expect, it } from "vitest";
import type { NotificationFrame } from "./rpc";
import { removeMediaBytes } from "./tool-result-media";

const IMAGE = Buffer.from(
  "not really a picture, but long enough to count as bytes, ".repeat(3),
).toString("base64");
const AUDIO = Buffer.from(
  "not really a sound, but long enough to count as bytes, ".repeat(3),
).toString("base64");
const BLOB = Buffer.from(
  "not really a document, but long enough to count as bytes, ".repeat(3),
).toString("base64");

const NOT_KEPT = "[bytes not kept]";

const buildCall = (result: unknown, id = "call-1") => ({
  type: "mcpToolCall",
  id,
  server: "tools",
  tool: "sentry__get_snapshot_image",
  status: "completed",
  arguments: {},
  result,
  error: null,
});

const buildItemFrame = (item: unknown): NotificationFrame => ({
  method: "item/completed",
  params: { threadId: "thread", turnId: "turn", item },
});

const buildTurnFrame = (items: ReadonlyArray<unknown>): NotificationFrame => ({
  method: "turn/completed",
  params: { threadId: "thread", turn: { id: "turn", items, status: "completed" } },
});

/** Returns the frame's call results: that of `params.item`, or those of `params.turn.items`. */
const readResults = (frame: NotificationFrame): ReadonlyArray<unknown> => {
  const params = frame.params as {
    item?: { result?: unknown };
    turn?: { items: ReadonlyArray<{ result?: unknown }> };
  };
  return params.turn === undefined ? [params.item?.result] : params.turn.items.map((i) => i.result);
};

/** Builds a new result each time, because removing media changes the result it is given. */
const buildImageResult = () => ({
  content: [
    { type: "text", text: "Snapshot of the issue" },
    { type: "image", data: IMAGE, mimeType: "image/png" },
    { type: "text", text: "Taken just now" },
  ],
  structuredContent: null,
  _meta: null,
});

describe("removing the media bytes of a notification frame", () => {
  const FRAME_SHAPES: ReadonlyArray<readonly [string, (result: unknown) => NotificationFrame]> = [
    ["item frame", (result) => buildItemFrame(buildCall(result))],
    ["turn frame", (result) => buildTurnFrame([buildCall(result)])],
  ];

  it("replaces image, audio, and embedded resource blocks while preserving text in item and turn frames", () => {
    const notKeptNotice: unknown = expect.stringContaining("does not keep");

    for (const [shape, buildFrame] of FRAME_SHAPES) {
      const imageFrame = buildFrame(buildImageResult());
      removeMediaBytes(imageFrame);
      expect(readResults(imageFrame), `${shape}: image block`).toEqual([
        {
          ...buildImageResult(),
          content: [
            { type: "text", text: "Snapshot of the issue" },
            { type: "image", unavailable: notKeptNotice },
            { type: "text", text: "Taken just now" },
          ],
        },
      ]);
      expect(JSON.stringify(imageFrame), `${shape}: image scrubbed`).not.toContain(IMAGE);

      const audioAndBlobFrame = buildFrame({
        content: [
          { type: "text", text: "Recorded it" },
          { type: "audio", data: AUDIO, mimeType: "audio/wav" },
          {
            type: "resource",
            resource: { uri: "file:///report.pdf", mimeType: "application/pdf", blob: BLOB },
          },
        ],
        structuredContent: null,
        _meta: null,
      });
      removeMediaBytes(audioAndBlobFrame);
      expect(readResults(audioAndBlobFrame), `${shape}: audio and resource`).toEqual([
        {
          content: [
            { type: "text", text: "Recorded it" },
            { type: "audio", data: NOT_KEPT, mimeType: "audio/wav" },
            {
              type: "resource",
              resource: { uri: "file:///report.pdf", mimeType: "application/pdf", blob: NOT_KEPT },
            },
          ],
          structuredContent: null,
          _meta: null,
        },
      ]);
    }
  });

  it("scrubs repeated media bytes in values, keys, substrings, and call-item fields, numbering colliding keys", () => {
    const other = Buffer.from(
      "another picture, long enough too, to count as bytes".repeat(3),
    ).toString("base64");

    for (const [shape, buildFrame] of FRAME_SHAPES) {
      const imageCopies = buildFrame({
        ...buildImageResult(),
        structuredContent: { screenshot: IMAGE, [IMAGE]: "keyed by the image" },
        _meta: { preview: `data:image/png;base64,${IMAGE}`, [`key-${IMAGE}`]: ["x", IMAGE] },
      });
      removeMediaBytes(imageCopies);
      expect(readResults(imageCopies), `${shape}: image copies`).toMatchObject([
        {
          structuredContent: { screenshot: NOT_KEPT, [NOT_KEPT]: "keyed by the image" },
          _meta: {
            preview: `data:image/png;base64,${NOT_KEPT}`,
            [`key-${NOT_KEPT}`]: ["x", NOT_KEPT],
          },
        },
      ]);
      expect(JSON.stringify(imageCopies), `${shape}: image copies scrubbed`).not.toContain(IMAGE);

      const audioCopies = buildFrame({
        content: [
          { type: "audio", data: AUDIO, mimeType: "audio/wav" },
          { type: "resource", resource: { uri: "file:///report.pdf", blob: BLOB } },
        ],
        structuredContent: { recording: AUDIO, report: [BLOB] },
        _meta: { preview: `data:audio/wav;base64,${AUDIO}` },
      });
      removeMediaBytes(audioCopies);
      expect(readResults(audioCopies), `${shape}: audio/blob copies`).toMatchObject([
        {
          structuredContent: { recording: NOT_KEPT, report: [NOT_KEPT] },
          _meta: { preview: `data:audio/wav;base64,${NOT_KEPT}` },
        },
      ]);
      expect(JSON.stringify(audioCopies), `${shape}: audio scrubbed`).not.toContain(AUDIO);
      expect(JSON.stringify(audioCopies), `${shape}: blob scrubbed`).not.toContain(BLOB);

      const collidingKeys = buildFrame({
        content: [
          { type: "image", data: IMAGE, mimeType: "image/png" },
          { type: "image", data: other, mimeType: "image/png" },
        ],
        structuredContent: { [IMAGE]: "first", [other]: "second" },
        _meta: null,
      });
      removeMediaBytes(collidingKeys);
      expect(readResults(collidingKeys), `${shape}: colliding keys`).toMatchObject([
        { structuredContent: { [NOT_KEPT]: "first", [`${NOT_KEPT} (2)`]: "second" } },
      ]);
    }

    const buildCallWithCopies = () => ({
      ...buildCall(buildImageResult()),
      arguments: { previous: IMAGE, note: "kept" },
      _meta: { origin: `data:image/png;base64,${IMAGE}` },
    });
    for (const [shape, frame] of [
      ["item frame", buildItemFrame(buildCallWithCopies())],
      ["turn frame", buildTurnFrame([buildCallWithCopies()])],
    ] as const) {
      removeMediaBytes(frame);
      const params = frame.params as { item?: unknown; turn?: { items: ReadonlyArray<unknown> } };
      expect(params.turn?.items[0] ?? params.item, `${shape}: call-item copies`).toMatchObject({
        arguments: { previous: NOT_KEPT, note: "kept" },
        _meta: { origin: `data:image/png;base64,${NOT_KEPT}` },
      });
      expect(JSON.stringify(frame), `${shape}: call-item scrubbed`).not.toContain(IMAGE);
    }
  });

  it("preserves non-media text, text-only results, and unrelated frames, and strips generated image results", () => {
    const nonMediaCases: ReadonlyArray<readonly [string, string]> = [
      ["a short word", "Completed"],
      ["text that is long but not base64", "Snapshot of the issue, taken just now by the tool"],
      ["base64 shorter than any real payload", "aGVsbG8gd29ybGQ="],
    ];
    for (const [shape, buildFrame] of FRAME_SHAPES) {
      for (const [label, text] of nonMediaCases) {
        const frame = buildFrame({
          content: [
            { type: "text", text },
            { type: "image", data: text, mimeType: "image/png" },
          ],
          structuredContent: { summary: text },
          _meta: null,
        });
        removeMediaBytes(frame);
        expect(readResults(frame), `${shape}: ${label}`).toMatchObject([
          {
            content: [{ type: "text", text }, { type: "image" }],
            structuredContent: { summary: text },
          },
        ]);
      }

      const textOnly = {
        content: [{ type: "text", text: "3 issues found" }],
        structuredContent: { count: 3 },
        _meta: null,
      };
      const frame = buildFrame(textOnly);
      removeMediaBytes(frame);
      expect(readResults(frame), `${shape}: text only`).toEqual([textOnly]);
    }

    const generated = buildItemFrame({
      type: "imageGeneration",
      id: "image-1",
      status: "completed",
      revisedPrompt: "a cat",
      result: IMAGE,
    });
    removeMediaBytes(generated);
    expect(generated.params, "generated image").toMatchObject({
      item: { revisedPrompt: "a cat" },
    });
    expect(JSON.stringify(generated), "generated image scrubbed").not.toContain(IMAGE);

    const status = { method: "thread/status/changed", params: { status: "idle" } };
    const message = buildItemFrame({ type: "agentMessage", id: "m", text: IMAGE });
    removeMediaBytes(status);
    removeMediaBytes(message);
    expect(status.params, "no item").toEqual({ status: "idle" });
    expect(JSON.stringify(message), "other item kind").toContain(IMAGE);
  });

  it("drops results or call-item keys that are too deeply nested to walk", () => {
    const makeDeep = () => {
      let deep: unknown = IMAGE;
      for (let level = 0; level < 30_000; level += 1) deep = [deep];
      return deep;
    };

    for (const [shape, buildFrame] of FRAME_SHAPES) {
      const frame = buildFrame({ ...buildImageResult(), structuredContent: makeDeep() });
      removeMediaBytes(frame);
      expect(readResults(frame), `${shape}: deep result`).toEqual([undefined]);
    }

    const deepKeyFrame = buildItemFrame({
      ...buildCall(buildImageResult()),
      arguments: makeDeep(),
      _meta: { origin: `data:image/png;base64,${IMAGE}` },
    });
    removeMediaBytes(deepKeyFrame);
    const item = (deepKeyFrame.params as { item: Record<string, unknown> }).item;
    expect(item, "deep key dropped").not.toHaveProperty("arguments");
    expect(item, "other keys kept").toMatchObject({
      tool: "sentry__get_snapshot_image",
      status: "completed",
    });
    expect(JSON.stringify(deepKeyFrame), "deep key scrubbed").not.toContain(IMAGE);
  });
});
