import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type { DesktopPlatform } from "../ipc/platform/desktop-platform";
import { makeSafeStorageLayer, SafeStorage, type ElectronSafeStorageCalls } from "./safe-storage";

/** What Electron's `safeStorage` reports on Linux, and what the fake records. */
interface FakeElectronOptions {
  readonly backend: ReturnType<ElectronSafeStorageCalls["getSelectedStorageBackend"]>;
  readonly available: boolean;
}

/**
 * Returns a fake of Electron's `safeStorage` and the calls made on it. It
 * "encrypts" by prefixing the text with `sealed:`, and, like Electron before
 * version 44, reports `basic_text` as available when `available` says so.
 * Every call it gets is recorded by name; `getSelectedStorageBackend` and
 * `isEncryptionAvailable` exist on Linux only, so on macOS the test fails
 * when either is called.
 */
const makeFakeElectron = (
  platform: DesktopPlatform,
  { backend, available }: FakeElectronOptions,
) => {
  const calls: Array<string> = [];
  const linuxOnly = <A>(name: string, value: A): A => {
    if (platform !== "linux") throw new Error(`${name} does not exist on ${platform}`);
    calls.push(name);
    return value;
  };
  const electron: ElectronSafeStorageCalls = {
    isEncryptionAvailable: () => linuxOnly("isEncryptionAvailable", available),
    getSelectedStorageBackend: () => linuxOnly("getSelectedStorageBackend", backend),
    setUsePlainTextEncryption: (usePlainText) => {
      calls.push(`setUsePlainTextEncryption(${String(usePlainText)})`);
    },
    encryptString: (text) => {
      calls.push("encryptString");
      return Buffer.from(`sealed:${text}`);
    },
    decryptString: (encrypted) => {
      calls.push("decryptString");
      return encrypted.toString().slice("sealed:".length);
    },
  };
  return { electron, calls };
};

/** Encrypts "secret" and decrypts the result, with the layer built on `electron`. */
const roundTrip = (electron: ElectronSafeStorageCalls, platform: DesktopPlatform) =>
  Effect.runPromiseExit(
    SafeStorage.use((safeStorage) =>
      safeStorage.encrypt("secret").pipe(Effect.flatMap(safeStorage.decrypt)),
    ).pipe(Effect.provide(makeSafeStorageLayer(electron, platform))),
  );

/** Returns the error the round trip fails with. */
const roundTripError = (electron: ElectronSafeStorageCalls, platform: DesktopPlatform) =>
  Effect.runPromise(
    Effect.flip(
      SafeStorage.use((safeStorage) =>
        safeStorage.encrypt("secret").pipe(Effect.flatMap(safeStorage.decrypt)),
      ),
    ).pipe(Effect.provide(makeSafeStorageLayer(electron, platform))),
  );

describe("the SafeStorage layer on Linux", () => {
  it("refuses plaintext/unknown backends and unavailable keyrings", async () => {
    for (const backend of ["basic_text", "unknown"] as const) {
      const { electron, calls } = makeFakeElectron("linux", { backend, available: true });
      const error = await roundTripError(electron, "linux");
      expect(error.message).toContain("no keyring");
      expect(error.unavailable).toBe(true);
      expect(error.advice).toContain("gnome-keyring or KeePassXC");
      expect(calls).toEqual(["isEncryptionAvailable", "getSelectedStorageBackend"]);
    }

    const { electron, calls } = makeFakeElectron("linux", {
      backend: "gnome_libsecret",
      available: false,
    });
    expect(String(await roundTrip(electron, "linux"))).toContain("keyring is not available");
    expect(calls).not.toContain("encryptString");
  });

  it("encrypts with available keyring backends (gnome_libsecret, kwallet5, kwallet6)", async () => {
    for (const backend of ["gnome_libsecret", "kwallet5", "kwallet6"] as const) {
      const { electron, calls } = makeFakeElectron("linux", { backend, available: true });
      expect(await roundTrip(electron, "linux"), backend).toEqual(Exit.succeed("secret"));
      expect(calls).not.toContain("setUsePlainTextEncryption(true)");
    }
  });
});

describe("the SafeStorage layer on macOS and key store names", () => {
  it("calls only encrypt/decrypt on macOS and reports platform key store names", async () => {
    const { electron, calls } = makeFakeElectron("mac", { backend: "basic_text", available: true });
    expect(await roundTrip(electron, "mac")).toEqual(Exit.succeed("secret"));
    expect(calls).toEqual(["encryptString", "decryptString"]);

    for (const [platform, name] of [
      ["mac", "Keychain"],
      ["linux", "keyring"],
    ] as const) {
      const fake = makeFakeElectron(platform, { backend: "basic_text", available: false });
      const keyStoreName = await Effect.runPromise(
        SafeStorage.use((safeStorage) => Effect.succeed(safeStorage.keyStoreName)).pipe(
          Effect.provide(makeSafeStorageLayer(fake.electron, platform)),
        ),
      );
      expect(keyStoreName).toBe(name);
    }
  });
});
