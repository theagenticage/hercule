/**
 * Checks that a real Codex's view of an image completes with a reference to
 * the kept image, which the runner reads from the path Codex reports. The model
 * is a local Responses API fixture, so it needs no login and calls no outside
 * service. Skipped when no `codex` is found.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { afterAll, expect, it, onTestFinished } from "vitest";
import { runProcess, spawnAppServer } from "../process";
import { createHoldingUploader, PNG_BYTES } from "../testing";
import { makeCodexAdapter } from "./adapter";
import { findCodexTestBinary } from "./codex-binary.testing";
import { createFixtureWatch } from "./fixture-watch.testing";
import { startScriptedModel } from "./mock-model.testing";
import { buildContext, cleanupHomes, createCodexHome, filterByTag, SESSION, SPEC } from "./testing";

afterAll(cleanupHomes);

const binary = findCodexTestBinary();

it.skipIf(binary === undefined)(
  "shows the image a real Codex viewed",
  async () => {
    const model = startScriptedModel(({ body }) =>
      body.input.at(-1)?.["type"] === "function_call_output"
        ? undefined
        : [
            {
              type: "function_call",
              name: "view_image",
              call_id: "view-1",
              arguments: JSON.stringify({ path: "shot.png" }),
            },
          ],
    );
    const home = createCodexHome();
    mkdirSync(join(home, "codex"), { recursive: true });
    writeFileSync(join(home, "codex", "config.toml"), model.config);
    const cwd = createCodexHome();
    writeFileSync(join(cwd, "shot.png"), PNG_BYTES);
    const adapter = makeCodexAdapter({ appServer: spawnAppServer, run: runProcess });
    onTestFinished(async () => {
      await Effect.runPromise(adapter.stopSession(SESSION, "stopped"));
      await model.stop();
    });
    const watch = createFixtureWatch();
    watch.record(adapter.events);
    const holding = createHoldingUploader();
    holding.release();
    const ctx = buildContext(home, cwd);

    await Effect.runPromise(
      adapter.startSession(
        SESSION,
        {
          ...SPEC,
          accessMode: "full-access",
          modelSelection: { model: "gpt-5.4", options: {} },
        },
        {
          ...ctx,
          binary: binary!,
          attachmentUploader: holding.uploader,
          env: { PATH: process.env["PATH"] ?? "", HERCULE_CODEX_FIXTURE_KEY: "dummy-local-key" },
        },
      ),
    );
    await Effect.runPromise(adapter.sendInput(SESSION, { text: "look at the screenshot" }));
    const listViews = () =>
      filterByTag(watch.seen, "item.completed").filter((event) => event.kind === "file_read");
    await watch.waitUntil("the view completed", () => listViews().length === 1);

    expect(listViews()[0]?.detail).toEqual({
      path: join(cwd, "shot.png"),
      content: [holding.reference],
    });
    expect(holding.uploads).toEqual([PNG_BYTES]);
  },
  60_000,
);
