/**
 * Tests how the images in a Claude tool result are replaced by references,
 * with a fake uploader that records what it was given.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { MAX_ATTACHMENT_BYTES, type ToolResultImage } from "@hercule/protocol";
import type { AttachmentUploader } from "../attachments";
import { replaceToolResultImages } from "./claude-code-tool-result-images";
import { PNG_BYTES } from "./testing";

const SESSION = "0199e0e7-0000-7000-8000-0000000000ff";
const PNG = PNG_BYTES.toString("base64");
/** A second, different image: the same PNG with one extra byte at the end. */
const OTHER = Buffer.concat([PNG_BYTES, Buffer.from([0])]).toString("base64");

/** Returns the id the fake uploader gives the image whose bytes encode to `data`. */
const buildStoredId = (data: string): string =>
  `0199e0e7-0000-7000-8000-${createHash("sha256").update(data).digest("hex").slice(0, 12)}`;

/** Returns the reference the fake uploader gives the image whose bytes encode to `data`. */
const buildStored = (data: string): ToolResultImage => ({
  type: "image",
  attachment: {
    id: buildStoredId(data),
    mimeType: "image/png",
    sizeBytes: Buffer.from(data, "base64").length,
  },
});

/** Creates an uploader that stores every image and records each upload's base64. */
const createRecordingUploader = (): AttachmentUploader & { readonly uploads: Array<string> } => {
  const uploads: Array<string> = [];
  return {
    uploads,
    upload: (sessionId, bytes) =>
      Effect.sync(() => {
        expect(sessionId).toBe(SESSION);
        const data = Buffer.from(bytes).toString("base64");
        uploads.push(data);
        return buildStored(data);
      }),
  };
};

const buildImageBlock = (data: string) => ({
  type: "image",
  source: { type: "base64", media_type: "image/png", data },
});

/** Builds a user message with one tool result holding `content`. */
const buildToolResult = (content: ReadonlyArray<unknown>, toolUseResult?: unknown): SDKMessage =>
  ({
    type: "user",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "toolu_read", content }],
    },
    ...(toolUseResult === undefined ? {} : { tool_use_result: toolUseResult }),
    parent_tool_use_id: null,
    session_id: "native",
  }) as SDKMessage;

const replace = (
  uploader: AttachmentUploader,
  sdk: SDKMessage,
  signal = new AbortController().signal,
) => Effect.runPromise(replaceToolResultImages(uploader, SESSION, sdk, signal));

/** Returns the content of the first tool result in a replaced message. */
const readContent = (sdk: SDKMessage): unknown =>
  (sdk as { message: { content: Array<{ content: unknown }> } }).message.content[0]?.content;

describe("replacing the images in a tool result", () => {
  it("replaces image blocks in content and structured output shapes, deduplicating identical images", async () => {
    const text = { type: "text", text: "the screenshot" };

    // Multiple images in content alongside text.
    const u1 = createRecordingUploader();
    const multi = await replace(
      u1,
      buildToolResult([text, buildImageBlock(PNG), buildImageBlock(OTHER)]),
    );
    expect(readContent(multi), "multiple content images").toEqual([
      text,
      buildStored(PNG),
      buildStored(OTHER),
    ]);
    expect(u1.uploads.toSorted()).toEqual([PNG, OTHER].toSorted());

    // Deduplicated across content and structured image output, keeping non-image base64.
    const u2 = createRecordingUploader();
    const dedup = await replace(
      u2,
      buildToolResult([buildImageBlock(PNG), buildImageBlock(PNG)], {
        type: "image",
        file: { base64: PNG, type: "image/png", originalSize: 70 },
        documents: [{ base64: "JVBERi0=" }],
      }),
    );
    expect(dedup, "structured image file").toMatchObject({
      tool_use_result: {
        type: "image",
        file: { base64: buildStored(PNG), type: "image/png", originalSize: 70 },
        documents: [{ base64: "JVBERi0=" }],
      },
    });
    expect(readContent(dedup)).toEqual([buildStored(PNG), buildStored(PNG)]);
    expect(u2.uploads).toEqual([PNG]);

    // Notebook cell output image.
    const u3 = createRecordingUploader();
    const notebook = await replace(
      u3,
      buildToolResult([buildImageBlock(PNG)], {
        type: "notebook",
        file: {
          filePath: "/work/plot.ipynb",
          cells: [{ outputs: [{ image: { image_data: PNG, media_type: "image/png" } }] }],
        },
      }),
    );
    expect(notebook, "notebook cell image").toMatchObject({
      tool_use_result: {
        file: { cells: [{ outputs: [{ image: { image_data: buildStored(PNG) } }] }] },
      },
    });
    expect(JSON.stringify(notebook)).not.toContain(PNG);
    expect(u3.uploads).toEqual([PNG]);

    // MCP repeated content block, MCP structuredContent block, and array structured output.
    const u4 = createRecordingUploader();
    const mcpContent = await replace(
      u4,
      buildToolResult([text, buildImageBlock(PNG)], {
        content: [text, buildImageBlock(PNG)],
      }),
    );
    expect(mcpContent, "MCP repeated content").toMatchObject({
      tool_use_result: { content: [text, buildStored(PNG)] },
    });
    expect(JSON.stringify(mcpContent)).not.toContain(PNG);
    expect(u4.uploads).toEqual([PNG]);

    const u5 = createRecordingUploader();
    const mcpStructured = await replace(
      u5,
      buildToolResult([buildImageBlock(PNG)], {
        structuredContent: { screenshot: { type: "image", data: PNG, mimeType: "image/png" } },
      }),
    );
    expect(mcpStructured, "MCP structuredContent").toMatchObject({
      tool_use_result: { structuredContent: { screenshot: buildStored(PNG) } },
    });
    expect(JSON.stringify(mcpStructured)).not.toContain(PNG);
    expect(u5.uploads).toEqual([PNG]);

    const u6 = createRecordingUploader();
    const arrayResult = await replace(
      u6,
      buildToolResult(
        [buildImageBlock(PNG), buildImageBlock(OTHER)],
        [buildImageBlock(OTHER), buildImageBlock(PNG)],
      ),
    );
    expect(arrayResult, "array structured output").toMatchObject({
      tool_use_result: [buildStored(OTHER), buildStored(PNG)],
    });
    expect(JSON.stringify(arrayResult)).not.toContain(PNG);
  });

  it("uploads distinct images in structured-only, mixed content/structured, and nested record fields", async () => {
    const text = { type: "text", text: "took a screenshot" };

    // Image only in structured output.
    const u1 = createRecordingUploader();
    const structuredOnly = await replace(
      u1,
      buildToolResult([text], {
        structuredContent: { screenshot: { type: "image", data: OTHER, mimeType: "image/png" } },
      }),
    );
    expect(structuredOnly, "structured-only image").toMatchObject({
      tool_use_result: { structuredContent: { screenshot: buildStored(OTHER) } },
    });
    expect(readContent(structuredOnly)).toEqual([text]);
    expect(u1.uploads).toEqual([OTHER]);

    // Different images in content and structured output.
    const u2 = createRecordingUploader();
    const distinct = await replace(
      u2,
      buildToolResult([buildImageBlock(PNG)], {
        type: "image",
        file: { base64: OTHER, type: "image/png" },
      }),
    );
    expect(readContent(distinct), "distinct content image").toEqual([buildStored(PNG)]);
    expect(distinct, "distinct structured image").toMatchObject({
      tool_use_result: { file: { base64: buildStored(OTHER) } },
    });
    expect(u2.uploads.toSorted()).toEqual([PNG, OTHER].toSorted());

    // Keeps searching a record after an image in one of its fields.
    const u3 = createRecordingUploader();
    const nested = await replace(
      u3,
      buildToolResult([buildImageBlock(PNG)], {
        type: "image",
        file: {
          base64: PNG,
          type: "image/png",
          thumbnail: { image_data: OTHER, media_type: "image/png" },
        },
      }),
    );
    expect(nested, "nested thumbnail field").toMatchObject({
      tool_use_result: {
        file: { base64: buildStored(PNG), thumbnail: { image_data: buildStored(OTHER) } },
      },
    });
    expect(JSON.stringify(nested)).not.toContain(OTHER);
  });

  it("replaces MCP image resources (with or without media type) and leaves non-images, empty data, and non-tool-result messages untouched", async () => {
    // MCP resource with media type.
    const u1 = createRecordingUploader();
    const pdfWithMime = {
      type: "resource",
      resource: { uri: "file:///a.pdf", mimeType: "application/pdf", blob: "JVBERi0=" },
    };
    const res1 = await replace(
      u1,
      buildToolResult([
        { type: "resource", resource: { uri: "file:///a.png", mimeType: "image/png", blob: PNG } },
        pdfWithMime,
      ]),
    );
    expect(readContent(res1), "MCP resource with mimeType").toEqual([
      buildStored(PNG),
      pdfWithMime,
    ]);
    expect(u1.uploads).toEqual([PNG]);

    // MCP resource without media type (magic-byte sniffing).
    const u2 = createRecordingUploader();
    const pdfNoMime = {
      type: "resource",
      resource: { uri: "file:///a.pdf", blob: "JVBERi0xLjcK" },
    };
    const res2 = await replace(
      u2,
      buildToolResult([
        { type: "resource", resource: { uri: "file:///a.png", blob: PNG } },
        pdfNoMime,
      ]),
    );
    expect(readContent(res2), "MCP resource without mimeType").toEqual([
      buildStored(PNG),
      pdfNoMime,
    ]);
    expect(u2.uploads).toEqual([PNG]);

    // Uppercase media type.
    const u3 = createRecordingUploader();
    const upper = await replace(
      u3,
      buildToolResult([{ type: "image", data: PNG, mimeType: "IMAGE/PNG" }]),
    );
    expect(readContent(upper), "uppercase media type").toEqual([buildStored(PNG)]);

    // Passthrough cases: non-image blocks, empty image data, plain text, non-tool-result user/assistant messages.
    const u4 = createRecordingUploader();
    const untouched: ReadonlyArray<readonly [string, SDKMessage]> = [
      [
        "PDF and audio",
        buildToolResult([{ type: "audio", data: "UklGRg==", mimeType: "audio/wav" }], {
          type: "pdf",
          file: { base64: "JVBERi0=", type: "application/pdf" },
        }),
      ],
      [
        "empty image data",
        buildToolResult([
          { type: "image", data: "", mimeType: "image/png" },
          { type: "text", text: "done" },
        ]),
      ],
      ["plain text tool result", buildToolResult([{ type: "text", text: "no image here" }])],
      [
        "plain user prompt",
        {
          type: "user",
          message: { role: "user", content: "a plain prompt" },
          parent_tool_use_id: null,
          session_id: "native",
        },
      ],
      [
        "assistant message with image",
        {
          type: "assistant",
          message: { role: "assistant", content: [buildImageBlock(PNG)] },
          parent_tool_use_id: null,
          session_id: "native",
        } as unknown as SDKMessage,
      ],
    ];
    for (const [label, sdk] of untouched) {
      expect(await replace(u4, sdk), label).toBe(sdk);
    }
    expect(u4.uploads).toEqual([]);
  });

  it("extracts and scrubs data URLs in stdout and text, including parameterized media types and pathological prefixes", async () => {
    // Bash stdout data URL alongside content image.
    const u1 = createRecordingUploader();
    const bash = await replace(
      u1,
      buildToolResult([buildImageBlock(PNG)], {
        stdout: `data:image/png;base64,${OTHER}`,
        stderr: "",
        isImage: true,
      }),
    );
    expect(bash, "bash stdout data URL").toMatchObject({
      tool_use_result: {
        stdout: `data:image/png;base64,[image ${buildStoredId(OTHER)}]`,
        isImage: true,
      },
    });
    expect(readContent(bash)).toEqual([buildStored(PNG)]);
    expect(u1.uploads.toSorted()).toEqual([PNG, OTHER].toSorted());

    // Multiple data URLs inside surrounding text.
    const u2 = createRecordingUploader();
    const multiText = await replace(
      u2,
      buildToolResult([
        {
          type: "text",
          text: `Before: data:image/png;base64,${PNG}\nand data:image/png;base64,${OTHER}. Saved.`,
        },
      ]),
    );
    expect(readContent(multiText), "multiple data URLs in text").toEqual([
      {
        type: "text",
        text: `Before: data:image/png;base64,[image ${buildStoredId(PNG)}]\nand data:image/png;base64,[image ${buildStoredId(OTHER)}]. Saved.`,
      },
    ]);
    expect(u2.uploads.toSorted()).toEqual([PNG, OTHER].toSorted());

    // Parameterized media type in data URL.
    const u3 = createRecordingUploader();
    const parameterized = await replace(
      u3,
      buildToolResult([
        { type: "text", text: `data:image/png;charset=utf-8;name=screen!shot~1.png;base64,${PNG}` },
      ]),
    );
    expect(readContent(parameterized), "parameterized data URL").toEqual([
      {
        type: "text",
        text: `data:image/png;charset=utf-8;name=screen!shot~1.png;base64,[image ${buildStoredId(PNG)}]`,
      },
    ]);

    // Pathological repeated prefix before a real data URL.
    const u4 = createRecordingUploader();
    const pathological = await replace(
      u4,
      buildToolResult([
        { type: "text", text: `${"data:image/png;x=".repeat(4000)}! data:image/png;base64,${PNG}` },
      ]),
    );
    expect(u4.uploads, "pathological prefix").toEqual([PNG]);
    expect(JSON.stringify(pathological)).not.toContain(PNG);
  });

  it("scrubs raw base64 copies from text and object keys, handling prefix overlap and colliding placeholders", async () => {
    // Scrubs copy of structured content repeated as JSON text.
    const screenshot = { type: "image", data: PNG, mimeType: "image/png" };
    const jsonCopy = await replace(
      createRecordingUploader(),
      buildToolResult([{ type: "text", text: JSON.stringify({ screenshot }) }], {
        structuredContent: { screenshot },
      }),
    );
    expect(readContent(jsonCopy), "JSON text copy").toEqual([
      {
        type: "text",
        text: JSON.stringify({
          screenshot: { ...screenshot, data: `[image ${buildStoredId(PNG)}]` },
        }),
      },
    ]);
    expect(JSON.stringify(jsonCopy)).not.toContain(PNG);

    // Scrubs base64 from an object key.
    const keyScrub = await replace(
      createRecordingUploader(),
      buildToolResult([buildImageBlock(PNG)], { [PNG]: "screenshot" }),
    );
    expect(keyScrub, "object key scrub").toMatchObject({
      tool_use_result: { [`[image ${buildStoredId(PNG)}]`]: "screenshot" },
    });
    expect(JSON.stringify(keyScrub)).not.toContain(PNG);

    // Scrubs when one image's base64 is a prefix of another's.
    const shorter = PNG_BYTES.subarray(0, 66).toString("base64");
    const longer = Buffer.concat([PNG_BYTES.subarray(0, 66), Buffer.from([1, 2, 3])]).toString(
      "base64",
    );
    const prefixOverlap = await replace(
      createRecordingUploader(),
      buildToolResult(
        [
          buildImageBlock(shorter),
          buildImageBlock(longer),
          { type: "text", text: `copy ${longer}` },
        ],
        { [longer]: "screenshot" },
      ),
    );
    expect(readContent(prefixOverlap), "prefix-overlapping base64 in text").toEqual([
      buildStored(shorter),
      buildStored(longer),
      { type: "text", text: `copy [image ${buildStoredId(longer)}]` },
    ]);
    expect(prefixOverlap, "prefix-overlapping base64 in key").toMatchObject({
      tool_use_result: { [`[image ${buildStoredId(longer)}]`]: "screenshot" },
    });

    // Uses "[image not kept]" placeholder and disambiguates colliding keys when unavailable.
    const unavailable: ToolResultImage = {
      type: "image",
      unavailable: "The image could not be kept.",
    };
    const unavailableText = await replace(
      { upload: () => Effect.succeed(unavailable) },
      buildToolResult([buildImageBlock(PNG), { type: "text", text: `copy: ${PNG}` }]),
    );
    expect(readContent(unavailableText), "unavailable text placeholder").toEqual([
      unavailable,
      { type: "text", text: "copy: [image not kept]" },
    ]);

    const collidingKeys = await replace(
      { upload: () => Effect.succeed({ type: "image", unavailable: "Not kept." }) },
      buildToolResult([buildImageBlock(PNG), buildImageBlock(OTHER)], {
        [PNG]: { caption: "first" },
        [OTHER]: { caption: "second" },
      }),
    );
    expect(collidingKeys, "colliding unavailable keys").toMatchObject({
      tool_use_result: {
        "[image not kept]": { caption: "first" },
        "[image not kept] (2)": { caption: "second" },
      },
    });
  });

  it("enforces MAX_ATTACHMENT_BYTES boundary and preserves uploader unavailable outcomes without leaking bytes", async () => {
    const uOver = createRecordingUploader();
    const large = Buffer.alloc(MAX_ATTACHMENT_BYTES + 1).toString("base64");
    const over = await replace(uOver, buildToolResult([buildImageBlock(large)]));
    expect(readContent(over), "over MAX_ATTACHMENT_BYTES").toEqual([
      { type: "image", unavailable: expect.stringContaining("larger than 10 MB") as string },
    ]);
    expect(uOver.uploads).toEqual([]);

    const uExact = createRecordingUploader();
    const largest = Buffer.alloc(MAX_ATTACHMENT_BYTES).toString("base64");
    await replace(uExact, buildToolResult([buildImageBlock(largest)]));
    expect(uExact.uploads, "at MAX_ATTACHMENT_BYTES").toHaveLength(1);

    const unavailable: ToolResultImage = {
      type: "image",
      unavailable: "The image could not be kept: the controller could not be reached",
    };
    const failed = await replace(
      { upload: () => Effect.succeed(unavailable) },
      buildToolResult([buildImageBlock(PNG)], {
        type: "image",
        file: { base64: PNG, type: "image/png" },
      }),
    );
    expect(readContent(failed), "uploader unavailable outcome").toEqual([unavailable]);
    expect(JSON.stringify(failed)).not.toContain(PNG);
  });

  it("caps concurrent uploads at four and stops starting uploads on abort without leaking bytes", async () => {
    let inFlight = 0;
    let mostInFlight = 0;
    const gate = Deferred.makeUnsafe<void>();
    const cappedUploader: AttachmentUploader = {
      upload: () =>
        Effect.acquireUseRelease(
          Effect.sync(() => {
            inFlight += 1;
            mostInFlight = Math.max(mostInFlight, inFlight);
            if (inFlight === 4) {
              Deferred.doneUnsafe(gate, Exit.void);
            }
          }),
          () => Effect.as(Deferred.await(gate), buildStored(PNG)),
          () => Effect.sync(() => (inFlight -= 1)),
        ),
    };
    const images = Array.from({ length: 10 }, (_, i) =>
      Buffer.concat([PNG_BYTES, Buffer.from([i])]).toString("base64"),
    );
    await replace(cappedUploader, buildToolResult(images.map(buildImageBlock)));
    expect(mostInFlight, "concurrency cap").toBe(4);

    const stopping = new AbortController();
    const started: Array<string> = [];
    const abortUploader: AttachmentUploader = {
      upload: (_sessionId, bytes) =>
        Effect.sync(() => {
          started.push(Buffer.from(bytes).toString("base64"));
          stopping.abort();
          return buildStored(PNG);
        }),
    };
    const aborted = await replace(
      abortUploader,
      buildToolResult(images.map(buildImageBlock)),
      stopping.signal,
    );
    expect(started.length, "uploads started before abort").toBeLessThanOrEqual(4);
    expect(readContent(aborted), "aborted placeholder").toContainEqual({
      type: "image",
      unavailable: "The session stopped before the image was kept.",
    });
    for (const data of images) expect(JSON.stringify(aborted)).not.toContain(data);
  });
});
