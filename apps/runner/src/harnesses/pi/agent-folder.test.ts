import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { unobservedFolderProblems } from "../../folder-problems.testing";
import { makeRecordedFolders, sweepRecordedFolders } from "../../recorded-folders";
import { unrecordedFolders } from "../../recorded-folders.testing";
import {
  buildCompactionSettings,
  createAgentFolder,
  makeModelFilesBuilder,
  removeAgentFolder,
} from "./agent-folder";
import { buildFakePiSeam, cleanupHomes, createPiHome } from "./testing";

/** The credential socket of the daemon that makes the folders in these tests. Nobody listens at it. */
const OWNER = "/tmp/hercule-test-owner.sock";

describe("a private agent folder", () => {
  const NO_FILES = {
    store: undefined,
    modelsText: undefined,
    toolsFolder: undefined,
    settingsText: undefined,
  };

  it("is recorded, so the next start of a runner that crashed removes it", async () => {
    const recordsDir = mkdtempSync(join(tmpdir(), "hercule-pi-records-"));
    try {
      const folder = createAgentFolder(
        makeRecordedFolders(recordsDir, OWNER, unobservedFolderProblems),
        NO_FILES,
      );
      expect(readdirSync(recordsDir)).toHaveLength(1);

      await Effect.runPromise(sweepRecordedFolders(recordsDir, OWNER, unobservedFolderProblems));

      expect(existsSync(folder)).toBe(false);
    } finally {
      rmSync(recordsDir, { recursive: true, force: true });
    }
  });

  it("is removed with what is in it", () => {
    const folder = createAgentFolder(unrecordedFolders, { ...NO_FILES, modelsText: "{}" });

    removeAgentFolder(unrecordedFolders, folder);

    expect(existsSync(folder)).toBe(false);
  });
});

describe("the model files", () => {
  // No catalog models, so the builder never starts pi.
  const build = makeModelFilesBuilder(() => {
    throw new Error("pi must not start");
  });

  const createFolderFor = (home: string): string =>
    createAgentFolder(
      unrecordedFolders,
      Effect.runSync(build("pi", { home, modelArgument: "openrouter/x" }, {}, undefined)),
    );

  it("makes the tools the home holds visible in the folder", () => {
    const home = createPiHome();
    mkdirSync(join(home, "bin"));
    writeFileSync(join(home, "bin", "fd"), "#!/bin/sh\n");
    const folder = createFolderFor(home);
    try {
      expect(existsSync(join(folder, "bin", "fd"))).toBe(true);
    } finally {
      removeAgentFolder(unrecordedFolders, folder);
      cleanupHomes();
    }
  });

  it("leaves the tools folder out when the home has none", () => {
    const home = createPiHome();
    const folder = createFolderFor(home);
    try {
      expect(existsSync(join(folder, "bin"))).toBe(false);
    } finally {
      removeAgentFolder(unrecordedFolders, folder);
      cleanupHomes();
    }
  });

  it("keeps the home's tools when the folder is removed", () => {
    const home = createPiHome();
    mkdirSync(join(home, "bin"));
    writeFileSync(join(home, "bin", "fd"), "#!/bin/sh\n");
    removeAgentFolder(unrecordedFolders, createFolderFor(home));
    try {
      expect(existsSync(join(home, "bin", "fd"))).toBe(true);
    } finally {
      cleanupHomes();
    }
  });

  it("writes the same files into every folder, whatever happened to the home since", () => {
    const home = createPiHome();
    writeFileSync(join(home, "models.json"), '{"providers":{}}');
    const files = Effect.runSync(
      build("pi", { home, modelArgument: "openrouter/x" }, {}, undefined),
    );
    const first = createAgentFolder(unrecordedFolders, files);
    writeFileSync(join(home, "models.json"), "CHANGED");
    const second = createAgentFolder(unrecordedFolders, files);
    try {
      expect(readFileSync(join(first, "models.json"), "utf8")).toBe('{"providers":{}}');
      expect(readFileSync(join(second, "models.json"), "utf8")).toBe('{"providers":{}}');
    } finally {
      removeAgentFolder(unrecordedFolders, first);
      removeAgentFolder(unrecordedFolders, second);
      cleanupHomes();
    }
  });
});

describe("the compaction settings of a session with a token limit", () => {
  it("reserves each larger model's window above the limit, keyed by its full pi name, and leaves the smaller ones at pi's default", () => {
    const text = buildCompactionSettings(
      "openrouter",
      250_000,
      new Map([
        // An OpenRouter id holds a slash of its own.
        ["vendor/large", 1_000_000],
        // Exactly the limit plus pi's default reserve: pi already compacts it at the limit.
        ["vendor/edge", 266_384],
        ["vendor/small", 200_000],
        ["vendor/unknown", undefined],
      ]),
    );

    expect(JSON.parse(text!)).toEqual({
      compaction: { modelOverrides: { "openrouter/vendor/large": { reserveTokens: 750_000 } } },
    });
  });

  it("is left out when no model can outgrow the limit", () => {
    expect(buildCompactionSettings("zai", 250_000, new Map([["glm-4.7", 204_800]]))).toBe(
      undefined,
    );
  });

  it("covers the models pi ships and the catalog's, pi's own window winning for a model it ships", async () => {
    const fake = buildFakePiSeam({
      answers: {
        get_available_models: () => ({
          success: true,
          data: {
            models: [
              { id: "vendor/shipped", name: "S", provider: "openrouter", contextWindow: 1_000_000 },
              { id: "vendor/both", name: "B", provider: "openrouter", contextWindow: 400_000 },
            ],
          },
        }),
      },
    });
    const build = makeModelFilesBuilder(fake.seam.spawn);
    const home = createPiHome();
    const declare = (slug: string, contextWindow: number) => ({
      slug,
      name: slug,
      imageInput: null,
      contextWindow,
    });

    const files = await Effect.runPromise(
      build(
        "pi",
        {
          home,
          modelArgument: "openrouter/{model}",
          catalogModels: [declare("org/declared", 2_000_000), declare("vendor/both", 2_000_000)],
        },
        {},
        250_000,
      ),
    );
    const folder = createAgentFolder(unrecordedFolders, files);
    try {
      const path = join(folder, "settings.json");
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
        compaction: {
          modelOverrides: {
            "openrouter/org/declared": { reserveTokens: 1_750_000 },
            "openrouter/vendor/both": { reserveTokens: 150_000 },
            "openrouter/vendor/shipped": { reserveTokens: 750_000 },
          },
        },
      });
    } finally {
      removeAgentFolder(unrecordedFolders, folder);
      cleanupHomes();
    }
  });
});
