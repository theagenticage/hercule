/**
 * Checks that a real pi's `read` of an image completes with a reference to the
 * kept image, and that no event carries the image's bytes. The model is the
 * scripted stand-in of `upstream.ts`, so it needs no login and calls no outside
 * service. Skipped when no `pi` is found. No CI job installs pi, so this file
 * runs on a developer's machine only.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, it, onTestFinished } from "vitest";
import { createHoldingUploader, PNG_BYTES } from "../testing";
import { startFakeMcpServer } from "../fake-mcp-server.testing";
import { findPiTestBinary } from "./pi-binary.testing";
import { startRealPiSession } from "./real-pi-session.testing";
import { cleanupHomes, filterByTag } from "./testing";
import { endsWithToolResult, startScriptedModelServer } from "./upstream";

afterAll(cleanupHomes);

const binary = findPiTestBinary();

it.skipIf(binary === undefined)(
  "shows the image a real pi read, and keeps its bytes out of every event",
  async () => {
    const mcp = startFakeMcpServer();
    const model = startScriptedModelServer((request) =>
      endsWithToolResult(request)
        ? { text: "Done." }
        : { toolCalls: [{ name: "read", args: { path: "shot.png" } }] },
    );
    onTestFinished(() => {
      mcp.stop();
      model.stop();
    });
    const holding = createHoldingUploader();
    holding.release();
    const session = await startRealPiSession({
      binary: binary!,
      mcpUrl: mcp.url,
      sessionToken: "tok-synthetic-pi-image",
      model,
      accessMode: "full-access",
      attachmentUploader: holding.uploader,
    });
    writeFileSync(join(session.folders.cwd, "shot.png"), PNG_BYTES);

    await session.runTurn("look at the screenshot");
    const listReads = () =>
      filterByTag(session.seen, "item.completed").filter((event) => event.kind === "file_read");
    await session.waitReporting("the read completed", () => listReads().length === 1);

    expect(listReads()[0]?.detail).toMatchObject({ content: [holding.reference] });
    // pi may re-encode an image, so this looks for the bytes pi sent, not the file's.
    const [uploaded] = holding.uploads;
    expect(uploaded).toBeDefined();
    expect(JSON.stringify(session.seen)).not.toContain(uploaded!.toString("base64"));
  },
  180_000,
);
