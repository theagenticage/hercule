/**
 * Tests the response compression through the real controller over a real
 * socket, so the order of the wrappers is tested too: the compression runs on
 * the finished response, after CORS and the envelope.
 */
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { DESKTOP_APP_ORIGIN } from "@hercule/contract";
import { completeSetup, withServer } from "./testing";

/** A list the controller answers with more than 1 KiB of JSON on a fresh database. */
const BIG_PATH = "/api/v1/profiles";

/** Reads a path with a given `Accept-Encoding`, leaving the body as the wire carried it. */
const readRaw = (
  base: string,
  token: string,
  acceptEncoding: string | undefined,
  path = BIG_PATH,
) =>
  fetch(`${base}${path}`, {
    headers: {
      authorization: `Bearer ${token}`,
      connection: "close",
      ...(acceptEncoding === undefined ? {} : { "accept-encoding": acceptEncoding }),
      origin: DESKTOP_APP_ORIGIN,
    },
    decompress: false,
  });

describe("response compression", () => {
  it("negotiates br/gzip, preserves CORS+Vary, skips declined/small/HEAD responses, and decodes transparently", async () => {
    await withServer(async ({ base }) => {
      const token = await completeSetup(base);
      const plain = await readRaw(base, token, "identity");
      const plainText = await plain.text();
      expect(plain.headers.get("content-encoding")).toBeNull();
      expect(plainText.length).toBeGreaterThan(1024);

      for (const [label, acceptEncoding, coding, decode] of [
        ["brotli", "gzip, deflate, br, zstd", "br", brotliDecompressSync],
        ["gzip only", "gzip", "gzip", gunzipSync],
        ["gzip when br refused", "br;q=0, gzip", "gzip", gunzipSync],
      ] as const) {
        const response = await readRaw(base, token, acceptEncoding);
        const bytes = new Uint8Array(await response.arrayBuffer());
        expect(response.status, label).toBe(200);
        expect(response.headers.get("content-encoding"), label).toBe(coding);
        expect(response.headers.get("content-length"), label).toBe(String(bytes.length));
        expect(bytes.length, label).toBeLessThan(plainText.length);
        expect(new TextDecoder().decode(decode(bytes)), label).toBe(plainText);
        if (coding === "gzip" && label === "gzip only") {
          expect(response.headers.get("access-control-allow-origin")).toBe(DESKTOP_APP_ORIGIN);
          const vary = (response.headers.get("vary") ?? "").toLowerCase().split(/,\s*/);
          expect(vary).toContain("origin");
          expect(vary).toContain("accept-encoding");
        }
      }

      for (const [label, acceptEncoding] of [
        ["no Accept-Encoding", undefined],
        ["identity", "identity"],
        ["gzip q=0", "gzip;q=0"],
        ["unsupported zstd", "zstd"],
        ["wildcard q=0", "*;q=0"],
      ] as const) {
        const response = await readRaw(base, token, acceptEncoding);
        const text = await response.text();
        expect(response.status, label).toBe(200);
        expect(response.headers.get("content-encoding"), label).toBeNull();
        expect((JSON.parse(text) as { items: unknown[] }).items.length, label).toBeGreaterThan(0);
      }

      // Small answer (< 1 KiB) stays uncompressed
      const small = await readRaw(base, "", "gzip", "/api/v1/setup");
      const smallText = await small.text();
      expect(small.status).toBe(200);
      expect(smallText.length).toBeLessThan(1024);
      expect(small.headers.get("content-encoding")).toBeNull();

      // HEAD returns empty body
      const head = await fetch(`${base}${BIG_PATH}`, {
        method: "HEAD",
        headers: {
          authorization: `Bearer ${token}`,
          "accept-encoding": "gzip",
          connection: "close",
        },
        decompress: false,
      });
      expect(head.status).toBe(200);
      expect(await head.text()).toBe("");

      // Ordinary fetch decodes transparently
      const normal = await fetch(`${base}${BIG_PATH}`, {
        headers: { authorization: `Bearer ${token}`, connection: "close" },
      });
      expect(normal.status).toBe(200);
      expect(normal.headers.get("content-encoding")).toBe("br");
      expect(((await normal.json()) as { items: unknown[] }).items.length).toBeGreaterThan(0);

      // Binary image attachment stays uncompressed
      const image = new Uint8Array(8192);
      image.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const upload = await fetch(`${base}/api/v1/attachments?name=big.png`, {
        method: "POST",
        headers: {
          "content-type": "application/octet-stream",
          authorization: `Bearer ${token}`,
          connection: "close",
        },
        body: image,
      });
      expect(upload.status).toBe(201);
      const { id } = (await upload.json()) as { id: string };
      const imgResp = await readRaw(base, token, "gzip", `/api/v1/attachments/${id}/content`);
      expect(imgResp.status).toBe(200);
      expect(imgResp.headers.get("content-type")).toBe("image/png");
      expect(imgResp.headers.get("content-encoding")).toBeNull();
      expect(new Uint8Array(await imgResp.arrayBuffer())).toEqual(image);
    });
  });
});
