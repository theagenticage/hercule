import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Effect, Result } from "effect";
import { resolveHomePath } from "@hercule/home";
import { BootstrapConfig, layer, HerculeHome } from "./index";

/**
 * The directory `os.homedir()` returns to every module this file loads: each
 * test's temporary directory. A case that names no Home makes the layer fall
 * back to `<homedir>/.hercule`, which on a developer's machine is their live
 * Home. Bun reads `HOME` once, at startup, so setting `process.env.HOME` here
 * would not move it.
 */
const fakeOs = vi.hoisted(() => ({ homedir: "" }));

vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  homedir: () => fakeOs.homedir,
}));

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "hercule-home-"));
  fakeOs.homedir = home;
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

/** Resolves config the way `hercule serve` does, against the temporary home. */
const load = (argv: ReadonlyArray<string> = [], env: Record<string, string | undefined> = {}) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return { home: yield* HerculeHome, config: yield* BootstrapConfig };
    }).pipe(Effect.provide(layer(["--home", home, ...argv], env)), Effect.result),
  );

const loadOrFail = async (
  argv: ReadonlyArray<string> = [],
  env: Record<string, string | undefined> = {},
) => {
  const result = await load(argv, env);
  if (Result.isFailure(result)) throw new Error(`unexpected failure: ${result.failure.message}`);
  return result.success;
};

const loadAndReadFailure = async (
  argv: ReadonlyArray<string> = [],
  env: Record<string, string | undefined> = {},
) => {
  const result = await load(argv, env);
  if (Result.isSuccess(result)) throw new Error("expected a failure");
  return result.failure;
};

describe("the config layer", () => {
  it("writes defaults, creates idempotent home layout, applies flag > env > file > default precedence, and accepts valid bind hosts and flags", async () => {
    const { config, home: paths } = await loadOrFail();
    expect(config).toEqual({
      dataDir: "data",
      bindHost: "127.0.0.1",
      bindPort: 4937,
      logLevel: "info",
      otlpEndpoint: undefined,
    });
    expect(readFileSync(paths.configFile, "utf8")).toBe(
      [
        'data.dir = "data"',
        'bind.host = "127.0.0.1"',
        "bind.port = 4937",
        'log.level = "info"',
        "",
      ].join("\n"),
    );
    expect(paths.dataDir).toBe(join(home, "data"));

    const marker = join(paths.logsDir, "keep-me");
    writeFileSync(marker, "");
    const second = await loadOrFail();
    for (const directory of [
      second.home.dataDir,
      second.home.runnerDir,
      second.home.logsDir,
      second.home.backupsDir,
      second.home.tlsDir,
    ]) {
      expect(existsSync(directory)).toBe(true);
    }
    expect(existsSync(marker)).toBe(true);

    // Precedence: flag > env > file > default, last -c wins, --home=<dir>, --force-unseal
    writeFileSync(join(home, "config.toml"), '[bind]\nhost = "10.0.0.1"\nport = 5000\n');
    expect((await loadOrFail()).config).toMatchObject({ bindHost: "10.0.0.1", bindPort: 5000 });
    expect(
      (await loadOrFail([], { HERCULE_BIND_HOST: "10.0.0.2", HERCULE_BIND_PORT: "5001" })).config,
    ).toMatchObject({ bindHost: "10.0.0.2", bindPort: 5001 });
    expect(
      (
        await loadOrFail(["-c", "bind.host=10.0.0.3", "-c", "bind.port=5002"], {
          HERCULE_BIND_HOST: "10.0.0.2",
          HERCULE_BIND_PORT: "5001",
        })
      ).config,
    ).toMatchObject({ bindHost: "10.0.0.3", bindPort: 5002 });
    expect(
      (await loadOrFail(["-c", "bind.port=5000", "-c", "bind.port=5001"])).config.bindPort,
    ).toBe(5001);

    const eqHome = await Effect.runPromise(
      HerculeHome.pipe(Effect.provide(layer([`--home=${home}`], {})), Effect.result),
    );
    expect(Result.isSuccess(eqHome) && eqHome.success.home).toBe(home);
    expect(Result.isSuccess(await load(["--force-unseal"]))).toBe(true);

    for (const host of ["127.0.0.1", "0.0.0.0", "::", "::1", "localhost", "hercule.local"]) {
      const cfg = await Effect.runPromise(
        BootstrapConfig.pipe(
          Effect.provide(layer(["--home", home, "-c", `bind.host=${host}`], {})),
        ),
      );
      expect(cfg.bindHost).toBe(host);
    }
  });

  it("puts the Data Root where data.dir says, and creates nothing else", async () => {
    const elsewhere = join(home, "elsewhere");
    const { home: paths } = await loadOrFail(["-c", `data.dir=${elsewhere}`]);

    expect(paths.dataDir).toBe(elsewhere);
    expect(existsSync(elsewhere)).toBe(true);
    expect(existsSync(join(home, "data"))).toBe(false);
  });

  it("reports malformed files, unknown keys, invalid values, bad bind hosts, and bad CLI options without touching live home", async () => {
    // Unknown option creates nothing
    const unknownOpt = await Effect.runPromise(
      HerculeHome.pipe(Effect.provide(layer(["--home", home, "--version"], {})), Effect.result),
    );
    expect(Result.isFailure(unknownOpt) && unknownOpt.failure._tag).toBe("InvalidOptionError");
    expect(Result.isFailure(unknownOpt) && unknownOpt.failure.message).toContain(
      "usage: hercule serve",
    );
    expect(existsSync(join(home, "config.toml"))).toBe(false);

    // Refuses inside session when no Home is named
    expect(resolveHomePath(undefined, {})).toBe(join(home, ".hercule"));
    const inSession = await Effect.runPromise(
      HerculeHome.pipe(Effect.provide(layer([], { HERCULE_SESSION: "1" })), Effect.result),
    );
    expect(Result.isFailure(inSession) && inSession.failure._tag).toBe("InvalidOptionError");
    expect(Result.isFailure(inSession) && inSession.failure.message).toContain(
      join(home, ".hercule"),
    );
    expect(existsSync(join(home, ".hercule"))).toBe(false);

    // Malformed global option
    const badOpt = await Effect.runPromise(
      HerculeHome.pipe(Effect.provide(layer(["--home", home, "-c", "oops"], {})), Effect.result),
    );
    expect(Result.isFailure(badOpt) && badOpt.failure._tag).toBe("InvalidOptionError");

    // Malformed config file
    writeFileSync(join(home, "config.toml"), "bind.host = ?\n");
    const parseErr = await loadAndReadFailure();
    expect(parseErr._tag).toBe("ConfigFileError");
    expect(parseErr.message.startsWith(`${join(home, "config.toml")} `)).toBe(true);
    expect(parseErr.message).toContain("Expected a value");

    // Unknown key in file and flag
    writeFileSync(join(home, "config.toml"), 'bind.hots = "127.0.0.1"\n');
    const unknownInFile = await loadAndReadFailure();
    expect(unknownInFile._tag).toBe("ConfigFileError");
    expect(unknownInFile.message).toContain("bind.hots");
    rmSync(join(home, "config.toml"));
    const unknownInFlag = await loadAndReadFailure(["-c", "retention.events=30d"]);
    expect(unknownInFlag._tag).toBe("ConfigValueError");
    expect(unknownInFlag.message).toContain("retention.events");

    // Invalid values from flag, env, and file
    const badPort = await loadAndReadFailure(["-c", "bind.port=nope"]);
    expect(badPort._tag).toBe("ConfigValueError");
    expect(badPort.message).toContain("-c bind.port");
    expect(badPort.message).toContain('"nope"');

    const badEnv = await loadAndReadFailure([], { HERCULE_LOG_LEVEL: "chatty" });
    expect(badEnv.message).toContain("HERCULE_LOG_LEVEL");
    expect(badEnv.message).toContain('"chatty"');

    writeFileSync(join(home, "config.toml"), "bind.port = 0\n");
    expect((await loadAndReadFailure()).message).toContain(join(home, "config.toml"));
    rmSync(join(home, "config.toml"));

    for (const pair of [
      "bind.port=0",
      "bind.port=4937.5",
      "log.level=chatty",
      "data.dir=",
      "bind.host=foo/bar",
      "bind.host=user@host",
      "bind.host=127.0.0.1:8080",
      "bind.host=http://127.0.0.1",
    ]) {
      expect((await loadAndReadFailure(["-c", pair]))._tag, pair).toBe("ConfigValueError");
    }
  });
});
