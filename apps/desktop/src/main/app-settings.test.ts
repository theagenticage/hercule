import { beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import {
  AppSettings,
  makeAppSettingsLayer,
  NoControllerSaved,
  type WindowState,
} from "./app-settings";
import { DEFAULT_APPEARANCE } from "../ipc/appearance";
import type { Appearance, FirstRunProgress } from "../ipc/contract";
import { makeTemporarySettingsFile } from "./testing";

let file: string;

beforeEach(() => {
  const settingsFile = makeTemporarySettingsFile();
  file = settingsFile.path;
  return settingsFile.remove;
});

/**
 * Runs `effect` against a settings service built on `file`, as main builds it
 * at start, on `fileSystem`: Node's file system unless a test passes another.
 */
const runWithAppSettings = <A, E>(
  effect: Effect.Effect<A, E, AppSettings>,
  fileSystem: Layer.Layer<FileSystem.FileSystem> = NodeFileSystem.layer,
): Promise<A> =>
  Effect.runPromise(
    Effect.provide(effect, makeAppSettingsLayer(file).pipe(Layer.provide(fileSystem))),
  );

const readBoth = Effect.gen(function* () {
  const settings = yield* AppSettings;
  return {
    controllerUrl: yield* settings.readControllerUrl,
    window: yield* settings.readWindowState,
  };
});

const saveWindowState = (state: WindowState) =>
  AppSettings.use((settings) => settings.saveWindowState(state));

const readFileObject = (): unknown => JSON.parse(readFileSync(file, "utf8"));

const windowState: WindowState = {
  bounds: { x: 40, y: 60, width: 1440, height: 900 },
  fullScreen: false,
};

/**
 * Builds a file system that works as Node's does and records, in `calls`,
 * each flush of an open file to the disk and each rename, by file name.
 */
const makeRecordingFileSystem = (calls: Array<string>): Layer.Layer<FileSystem.FileSystem> =>
  Layer.effect(FileSystem.FileSystem)(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const record = (call: string) => Effect.sync(() => calls.push(call));
      return FileSystem.FileSystem.of({
        ...fs,
        open: (path, options) =>
          fs.open(path, options).pipe(
            Effect.map(
              (handle): FileSystem.File =>
                Object.create(handle, {
                  sync: { get: () => Effect.tap(handle.sync, record(`sync ${basename(path)}`)) },
                }) as FileSystem.File,
            ),
          ),
        rename: (from, to) =>
          Effect.tap(fs.rename(from, to), record(`rename ${basename(from)} ${basename(to)}`)),
      });
    }),
  ).pipe(Layer.provide(NodeFileSystem.layer));

describe("the app's settings", () => {
  it("reads missing, valid, malformed JSON, and partially invalid files gracefully", async () => {
    expect(await runWithAppSettings(readBoth)).toEqual({ controllerUrl: null, window: null });

    writeFileSync(
      file,
      JSON.stringify({ controllerUrl: "http://127.0.0.1:4937", window: windowState }),
    );
    expect(await runWithAppSettings(readBoth)).toEqual({
      controllerUrl: "http://127.0.0.1:4937",
      window: windowState,
    });

    for (const bad of ["{ controllerUrl: ", JSON.stringify([windowState])]) {
      writeFileSync(file, bad);
      expect(await runWithAppSettings(readBoth)).toEqual({ controllerUrl: null, window: null });
    }

    for (const badUrl of ["file:///x", "127.0.0.1:4937"]) {
      writeFileSync(file, JSON.stringify({ controllerUrl: badUrl, window: windowState }));
      expect(await runWithAppSettings(readBoth)).toEqual({
        controllerUrl: null,
        window: windowState,
      });
    }

    for (const badWindow of [
      { ...windowState, bounds: { ...windowState.bounds, width: 0 } },
      { bounds: windowState.bounds },
    ]) {
      writeFileSync(
        file,
        JSON.stringify({ controllerUrl: "https://hercule.example", window: badWindow }),
      );
      expect(await runWithAppSettings(readBoth)).toEqual({
        controllerUrl: "https://hercule.example",
        window: null,
      });
    }
  });

  it("saves indented JSON while preserving untouched/unknown keys and replacing unreadable files", async () => {
    const newerKey = { theme: "orient-express", panes: [1, 2] };
    writeFileSync(
      file,
      JSON.stringify({ controllerUrl: "file:///x", window: windowState, newerKey }),
    );
    const saved = { ...windowState, fullScreen: true };
    await runWithAppSettings(saveWindowState(saved));
    expect(readFileSync(file, "utf8")).toBe(
      JSON.stringify({ controllerUrl: "file:///x", window: saved, newerKey }, null, 2),
    );
    expect(existsSync(`${file}.tmp`)).toBe(false);

    writeFileSync(file, "not json");
    await runWithAppSettings(saveWindowState(windowState));
    expect(readFileObject()).toEqual({ window: windowState });
  });

  it("keep every change when saves overlap", async () => {
    const other = { ...windowState, fullScreen: true };
    await runWithAppSettings(
      Effect.all([saveWindowState(windowState), saveWindowState(other)], {
        concurrency: "unbounded",
      }),
    );
    expect(readFileObject()).toEqual({ window: other });
  });

  it("flush the temporary file to the disk before renaming it over the file", async () => {
    const calls: Array<string> = [];
    await runWithAppSettings(saveWindowState(windowState), makeRecordingFileSystem(calls));
    expect(calls).toEqual(["sync settings.json.tmp", "rename settings.json.tmp settings.json"]);
  });

  it("remove the temporary file, and keep the state saved before, when the rename fails", async () => {
    // A folder that is not empty cannot be replaced by a file, so the rename
    // over it fails.
    mkdirSync(join(file, "in-the-way"), { recursive: true });
    const outcome = await runWithAppSettings(
      Effect.gen(function* () {
        const exit = yield* Effect.exit(saveWindowState(windowState));
        return { failed: Exit.isFailure(exit), settings: yield* readBoth };
      }),
    );
    expect(outcome).toEqual({ failed: true, settings: { controllerUrl: null, window: null } });
    expect(existsSync(`${file}.tmp`)).toBe(false);
  });
});

describe("the controller URL and the token", () => {
  const encrypted = new Uint8Array([0, 1, 2, 254, 255]);
  const encryptedInBase64 = "AAEC/v8=";

  const readUrlAndToken = Effect.gen(function* () {
    const settings = yield* AppSettings;
    return {
      controllerUrl: yield* settings.readControllerUrl,
      token: yield* settings.readEncryptedToken,
    };
  });

  const saveControllerUrl = (origin: string) =>
    AppSettings.use((settings) => settings.saveControllerUrl(origin));

  const saveEncryptedToken = (token: Uint8Array | null) =>
    AppSettings.use((settings) => settings.saveEncryptedToken(token));

  it("saves, reads, ignores non-base64, and removes encrypted tokens", async () => {
    writeFileSync(file, JSON.stringify({ controllerUrl: "http://127.0.0.1:4937", token: "?!" }));
    expect(await runWithAppSettings(readUrlAndToken)).toEqual({
      controllerUrl: "http://127.0.0.1:4937",
      token: null,
    });

    const afterSave = await runWithAppSettings(
      Effect.andThen(saveEncryptedToken(encrypted), readUrlAndToken),
    );
    expect(afterSave).toEqual({ controllerUrl: "http://127.0.0.1:4937", token: encrypted });
    expect(readFileObject()).toEqual({
      controllerUrl: "http://127.0.0.1:4937",
      token: encryptedInBase64,
    });

    const afterRemove = await runWithAppSettings(
      Effect.andThen(saveEncryptedToken(null), readUrlAndToken),
    );
    expect(afterRemove).toEqual({ controllerUrl: "http://127.0.0.1:4937", token: null });
    expect(readFileObject()).toEqual({ controllerUrl: "http://127.0.0.1:4937" });

    writeFileSync(file, JSON.stringify({ controllerUrl: "file:///x", token: encryptedInBase64 }));
    await runWithAppSettings(saveEncryptedToken(null));
    expect(readFileObject()).toEqual({ controllerUrl: "file:///x" });
  });

  it("refuses to save a token with no controller URL saved, and writes nothing", async () => {
    const exit = await runWithAppSettings(Effect.exit(saveEncryptedToken(encrypted)));
    expect(exit).toEqual(Exit.fail(new NoControllerSaved("a login token")));
    expect(existsSync(file)).toBe(false);
  });

  it("keeps the token for the same controller and atomically drops it when the controller changes", async () => {
    const newerKey = { theme: "orient-express" };
    writeFileSync(
      file,
      JSON.stringify({
        controllerUrl: "http://127.0.0.1:4937",
        token: encryptedInBase64,
        window: windowState,
        newerKey,
      }),
    );
    expect(
      await runWithAppSettings(
        Effect.andThen(saveControllerUrl("http://127.0.0.1:4937"), readUrlAndToken),
      ),
    ).toEqual({ controllerUrl: "http://127.0.0.1:4937", token: encrypted });

    const calls: Array<string> = [];
    const afterChange = await runWithAppSettings(
      Effect.andThen(saveControllerUrl("https://hercule.example"), readUrlAndToken),
      makeRecordingFileSystem(calls),
    );
    expect(afterChange).toEqual({ controllerUrl: "https://hercule.example", token: null });
    expect(readFileObject()).toEqual({
      controllerUrl: "https://hercule.example",
      window: windowState,
      newerKey,
    });
    expect(calls).toEqual(["sync settings.json.tmp", "rename settings.json.tmp settings.json"]);
  });
});

describe("the first run's progress", () => {
  const saveControllerUrl = (origin: string) =>
    AppSettings.use((settings) => settings.saveControllerUrl(origin));
  const readFirstRunProgress = AppSettings.use((settings) => settings.readFirstRunProgress);
  const saveFirstRunProgress = (progress: FirstRunProgress | null) =>
    AppSettings.use((settings) => settings.saveFirstRunProgress(progress));

  it("saves, reads, removes, keeps on same controller, and clears when controller changes", async () => {
    const exit = await runWithAppSettings(Effect.exit(saveFirstRunProgress({ putOff: [] })));
    expect(exit).toEqual(Exit.fail(new NoControllerSaved("the first run's progress")));
    expect(existsSync(file)).toBe(false);

    writeFileSync(file, JSON.stringify({ controllerUrl: "http://127.0.0.1:4937" }));
    expect(
      await runWithAppSettings(
        Effect.andThen(
          saveFirstRunProgress({ putOff: ["providers", "project"] }),
          readFirstRunProgress,
        ),
      ),
    ).toEqual({ putOff: ["providers", "project"] });
    expect(
      await runWithAppSettings(
        Effect.andThen(saveControllerUrl("http://127.0.0.1:4937"), readFirstRunProgress),
      ),
    ).toEqual({ putOff: ["providers", "project"] });
    expect(
      await runWithAppSettings(
        Effect.andThen(saveControllerUrl("https://hercule.example"), readFirstRunProgress),
      ),
    ).toBeNull();
    expect(readFileObject()).toEqual({ controllerUrl: "https://hercule.example" });

    expect(
      await runWithAppSettings(Effect.andThen(saveFirstRunProgress(null), readFirstRunProgress)),
    ).toBeNull();
  });
});

describe("the Appearance", () => {
  const readAppearance = AppSettings.use((settings) => settings.readAppearance);
  const saveAppearance = (appearance: Appearance) =>
    AppSettings.use((settings) => settings.saveAppearance(appearance));
  const nile: Appearance = {
    ...DEFAULT_APPEARANCE,
    theme: "nile",
    followSystem: false,
    glassPercent: 0,
  };

  it("defaults when missing or invalid, migrates legacy openOn, and saves beside other keys", async () => {
    expect(await runWithAppSettings(readAppearance)).toEqual(DEFAULT_APPEARANCE);

    writeFileSync(file, JSON.stringify({ appearance: { ...nile, openOn: "threads" } }));
    expect(await runWithAppSettings(readAppearance)).toEqual({ ...nile, openOn: "lastScreen" });

    writeFileSync(
      file,
      JSON.stringify({
        controllerUrl: "http://127.0.0.1:4937",
        appearance: { ...nile, theme: "poirot" },
      }),
    );
    expect(
      await runWithAppSettings(
        Effect.all([readAppearance, AppSettings.use((settings) => settings.readControllerUrl)]),
      ),
    ).toEqual([DEFAULT_APPEARANCE, "http://127.0.0.1:4937"]);

    expect(await runWithAppSettings(Effect.andThen(saveAppearance(nile), readAppearance))).toEqual(
      nile,
    );
    expect(readFileObject()).toEqual({ controllerUrl: "http://127.0.0.1:4937", appearance: nile });
  });
});

describe("the turn end notifications switch", () => {
  const read = AppSettings.use((settings) => settings.readTurnResultNotifications);
  const save = (on: boolean) =>
    AppSettings.use((settings) => settings.saveTurnResultNotifications(on));

  it("is on when missing or invalid, and saves beside other keys", async () => {
    expect(await runWithAppSettings(read)).toBe(true);

    writeFileSync(
      file,
      JSON.stringify({ controllerUrl: "http://127.0.0.1:4937", notifyTurnResults: "off" }),
    );
    expect(await runWithAppSettings(read)).toBe(true);

    expect(await runWithAppSettings(Effect.andThen(save(false), read))).toBe(false);
    expect(readFileObject()).toEqual({
      controllerUrl: "http://127.0.0.1:4937",
      notifyTurnResults: false,
    });
    expect(await runWithAppSettings(read)).toBe(false);
  });
});
