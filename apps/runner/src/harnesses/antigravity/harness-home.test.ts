/**
 * Tests the files of an Antigravity account in its Harness Home: reading the
 * login file and deleting one conversation's files. Each test uses a real
 * temporary folder laid out the way `agy` lays out its files.
 */
import { chmodSync, existsSync, mkdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { cleanupHomes, createScratchHome } from "../testing";
import { APP_DATA_DIR, deleteSessionFiles, readLoginFile, writeLoginFile } from "./harness-home";

const isRoot = process.getuid?.() === 0;

afterEach(() => {
  cleanupHomes();
});

const createHome = (): string => createScratchHome("antigravity");

/** Writes `content` to a file, creating the folders above it. */
const createFile = (path: string, content = "{}"): string => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
};

const tokenPath = (home: string): string => join(home, APP_DATA_DIR, "antigravity-oauth-token");

const tokenText = (email: unknown): string =>
  JSON.stringify({
    token: { access_token: "secret-access", refresh_token: "secret-refresh" },
    auth_method: "consumer",
    id_token_email: email,
  });

const createToken = (home: string, content: string): void => {
  createFile(tokenPath(home), content);
};

const createFifo = (path: string): void => {
  mkdirSync(dirname(path), { recursive: true });
  expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0);
};

/** Makes `<home>/antigravity-acp` a link to a folder elsewhere that holds a valid token. */
const linkAppDataDir = (home: string): void => {
  const elsewhere = createHome();
  createToken(elsewhere, tokenText("linked@example.com"));
  symlinkSync(join(elsewhere, APP_DATA_DIR), join(home, APP_DATA_DIR));
};

describe("readLoginFile", () => {
  const read = (home: string) => Effect.runPromise(readLoginFile(home));
  const readFailure = (home: string) => Effect.runPromise(Effect.flip(readLoginFile(home)));

  it("reads consumer/gcp tokens, returns undefined when absent, strips invalid/oversized emails, and fails on non-regular files or symlinks", async () => {
    const consumer = createHome();
    createToken(consumer, tokenText("person@example.com"));
    expect(await read(consumer)).toEqual({ email: "person@example.com", authMethod: "consumer" });

    const gcp = createHome();
    createToken(
      gcp,
      JSON.stringify({
        token: { access_token: "secret-access", refresh_token: "secret-refresh" },
        auth_method: "gcp",
        id_token_email: "work@example.com",
        user_tier: "gcp-ge-plus-tier",
      }),
    );
    expect(await read(gcp)).toEqual({ email: "work@example.com", authMethod: "gcp" });

    const withFolder = createHome();
    mkdirSync(join(withFolder, APP_DATA_DIR));
    expect(await read(createHome())).toBeUndefined();
    expect(await read(withFolder)).toBeUndefined();

    for (const [label, content] of [
      ["not JSON", "this is not json {"],
      ["no id_token_email", JSON.stringify({ token: {}, auth_method: "oauth" })],
      ["an empty id_token_email", tokenText("")],
      ["an id_token_email that is not text", tokenText(42)],
      ["an email with a space", tokenText("a b@example.com")],
      ["an email with two @", tokenText("a@b@example.com")],
      ["an email with no @", tokenText("example.com")],
      ["an email with a control character", tokenText("a\u0007@example.com")],
      ["an email with a text direction override", tokenText("a@\u202eexample.com")],
      ["an email of 255 characters", tokenText(`${"a".repeat(243)}@example.com`)],
      [
        "more than 64 KiB, with the email in it",
        JSON.stringify({ id_token_email: "a@example.com", pad: "x".repeat(70_000) }),
      ],
    ] as const) {
      const home = createHome();
      createToken(home, content);
      expect((await read(home))?.email, label).toBeUndefined();
    }

    for (const [label, prepare, reason] of [
      [
        "a link",
        (home: string) => {
          createFile(join(home, "real-token"), tokenText("a@example.com"));
          mkdirSync(join(home, APP_DATA_DIR));
          symlinkSync(join(home, "real-token"), tokenPath(home));
        },
        "it is a link",
      ],
      [
        "a folder",
        (home: string) => mkdirSync(tokenPath(home), { recursive: true }),
        "it is not a regular file",
      ],
      ["a FIFO", (home: string) => createFifo(tokenPath(home)), "it is not a regular file"],
    ] as const) {
      const home = createHome();
      prepare(home);
      const error = await readFailure(home);
      expect(error._tag, label).toBe("AdapterFailed");
      expect(error.message, label).toBe(
        `Could not look for the login file of this account on this runner: ${reason}.`,
      );
    }

    const linked = createHome();
    linkAppDataDir(linked);
    const linkedErr = await readFailure(linked);
    expect(linkedErr._tag).toBe("AdapterFailed");
    expect(linkedErr.message).toContain("antigravity-acp is not a real folder");
  });

  it.skipIf(isRoot)(
    "fails with permission denied when the token file or its folder cannot be accessed",
    async () => {
      const unreadableFile = createHome();
      createToken(unreadableFile, tokenText("a@example.com"));
      chmodSync(tokenPath(unreadableFile), 0o000);
      const fileErr = await readFailure(unreadableFile);
      chmodSync(tokenPath(unreadableFile), 0o600);
      expect(fileErr.message).toBe(
        "Could not look for the login file of this account on this runner: permission denied.",
      );

      const unreadableDir = createHome();
      createToken(unreadableDir, tokenText("a@example.com"));
      chmodSync(join(unreadableDir, APP_DATA_DIR), 0o000);
      const dirErr = await readFailure(unreadableDir);
      chmodSync(join(unreadableDir, APP_DATA_DIR), 0o700);
      expect(dirErr.message).toBe(
        "Could not look for the login file of this account on this runner: permission denied.",
      );
    },
  );
});

describe("deleteSessionFiles", () => {
  const SESSION = "11111111-1111-4111-8111-111111111111";
  const OTHER = "22222222-2222-4222-8222-222222222222";

  const sessionFiles = (home: string, id: string): ReadonlyArray<string> => [
    join(home, APP_DATA_DIR, "conversations", `${id}.db`),
    join(home, APP_DATA_DIR, "conversations", `${id}.db-wal`),
    join(home, APP_DATA_DIR, "conversations", `${id}.db-shm`),
    join(home, APP_DATA_DIR, "annotations", `${id}.pbtxt`),
    join(home, APP_DATA_DIR, "brain", id, "notes", "plan.md"),
  ];

  const sharedFiles = (home: string): ReadonlyArray<string> => [
    join(home, APP_DATA_DIR, "conversation_summaries.db"),
    join(home, APP_DATA_DIR, "jetbox_summaries_proto.pb"),
    join(home, APP_DATA_DIR, "implicit", "state.json"),
    tokenPath(home),
  ];

  const remaining = (paths: ReadonlyArray<string>): ReadonlyArray<string> =>
    paths.filter((path) => existsSync(path));

  it("deletes own session files, ignores missing files and symlinked dirs, and refuses non-UUID ids", async () => {
    const home = createHome();
    const own = sessionFiles(home, SESSION);
    const kept = [...sessionFiles(home, OTHER), ...sharedFiles(home)];
    for (const file of [...own, ...kept]) createFile(file);
    await Effect.runPromise(deleteSessionFiles(home, SESSION));
    expect(remaining(own)).toEqual([]);
    expect(existsSync(join(home, APP_DATA_DIR, "brain", SESSION))).toBe(false);
    expect(remaining(kept)).toEqual(kept);

    const withData = createHome();
    createFile(tokenPath(withData));
    await Effect.runPromise(deleteSessionFiles(withData, SESSION));
    await Effect.runPromise(deleteSessionFiles(createHome(), SESSION));
    expect(existsSync(tokenPath(withData))).toBe(true);

    const linkedSubHome = createHome();
    const outsideSub = createHome();
    const outsideSubFiles = sessionFiles(outsideSub, SESSION).map((file) =>
      createFile(file.replace(join(outsideSub, APP_DATA_DIR), outsideSub)),
    );
    mkdirSync(join(linkedSubHome, APP_DATA_DIR));
    symlinkSync(
      join(outsideSub, "conversations"),
      join(linkedSubHome, APP_DATA_DIR, "conversations"),
    );
    symlinkSync(join(outsideSub, "brain"), join(linkedSubHome, APP_DATA_DIR, "brain"));
    symlinkSync(join(outsideSub, "annotations"), join(linkedSubHome, APP_DATA_DIR, "annotations"));
    await Effect.runPromise(deleteSessionFiles(linkedSubHome, SESSION));
    expect(remaining(outsideSubFiles)).toEqual(outsideSubFiles);

    const linkedAppHome = createHome();
    const outsideApp = createHome();
    const outsideAppFiles = sessionFiles(outsideApp, SESSION).map((file) => createFile(file));
    symlinkSync(join(outsideApp, APP_DATA_DIR), join(linkedAppHome, APP_DATA_DIR));
    await Effect.runPromise(deleteSessionFiles(linkedAppHome, SESSION));
    expect(remaining(outsideAppFiles)).toEqual(outsideAppFiles);

    for (const id of ["..", "brain", "*", "11111111"]) {
      const h = createHome();
      const files = [...sessionFiles(h, SESSION), ...sharedFiles(h)];
      for (const file of files) createFile(file);
      const error = await Effect.runPromise(Effect.flip(deleteSessionFiles(h, id)));
      expect(error._tag, id).toBe("AdapterFailed");
      expect(remaining(files), id).toEqual(files);
    }
  });
});

describe("writeLoginFile", () => {
  it("writes the token atomically with mode 0600 and refuses a symlinked app data folder", async () => {
    const home = createHome();
    const stageDir = createHome();
    const content = JSON.stringify({ auth_method: "gcp", id_token_email: "work@example.com" });

    await writeLoginFile(home, content, stageDir);

    expect(await Effect.runPromise(readLoginFile(home))).toEqual({
      email: "work@example.com",
      authMethod: "gcp",
    });
    if (!isRoot) {
      expect(statSync(tokenPath(home)).mode & 0o777).toBe(0o600);
    }

    const linkedHome = createHome();
    linkAppDataDir(linkedHome);
    await expect(writeLoginFile(linkedHome, content, stageDir)).rejects.toThrow(
      "not a real folder",
    );
  });
});
