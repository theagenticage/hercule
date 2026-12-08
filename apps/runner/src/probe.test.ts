/**
 * Tests the facts a runner reports about its machine, and when it reports them
 * again.
 *
 * The probe is the one part of the runner that looks outside the process, so
 * the machine is passed in: `locate` stands in for the PATH, and `version` for
 * running a binary. That lets one test file cover a machine with no `gh`, a
 * machine whose `git --version` prints something unexpected, and a machine
 * with every harness installed.
 *
 * The refresh runs every hour, so it runs on a `TestClock`, like the reconnect
 * loop's tests. The tests check that a report is sent only when a value
 * differs from the one already reported, so the fleet's rows are not rewritten
 * every hour for nothing.
 */
import { afterAll, describe, expect, it } from "vitest";
import { Cause, Duration, Effect, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { arch, platform, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { IDENTITY_PORT, MAX_FACT_LENGTH, PROBED_TOOLCHAINS, RunnerFacts } from "@hercule/protocol";
import {
  DISK_SIZE_DEADLINE,
  FACTS_REFRESH,
  VERSION_DEADLINE,
  probeFacts,
  refreshFacts,
  buildThisMachine,
  type Machine,
} from "./probe";

/** What each installed binary prints when asked for its version, by binary name. */
type Printed = Record<string, string>;

/**
 * Builds a machine with exactly the binaries in `printed` on its PATH. Each
 * binary's path is built from its name, so a test only states what is
 * installed.
 */
const buildMachine = (printed: Printed): Machine => ({
  locate: (binary) => (binary in printed ? `/usr/local/bin/${binary}` : undefined),
  version: (path) => Effect.succeed(printed[path.slice("/usr/local/bin/".length)]),
  diskTotalBytes: Effect.succeed(DISK),
});

/** The size of the stub machine's disk: 1 TiB. */
const DISK = 1024 ** 4;

/**
 * Real version output of every probed tool, with the version the probe must
 * report for it. The rows are in the order the probe reports the tools.
 */
const TOOLS = [
  { name: "git", printed: "git version 2.50.1", version: "2.50.1" },
  {
    name: "gh",
    printed: "gh version 2.103.3 (2025-10-01)\nhttps://github.com/cli/cli",
    version: "2.103.3",
  },
  { name: "node", printed: "v22.11.0", version: "22.11.0" },
  { name: "pnpm", printed: "9.12.3", version: "9.12.3" },
  { name: "bun", printed: "1.4.4", version: "1.4.4" },
  { name: "go", printed: "go version go1.25.1 darwin/arm64", version: "1.25.1" },
  { name: "rustc", printed: "rustc 1.82.0 (f6e511eec 2024-10-15)", version: "1.82.0" },
  { name: "python3", printed: "Python 3.12.4", version: "3.12.4" },
  { name: "uv", printed: "uv 0.4.18 (7b55e9790 2024-10-01)", version: "0.4.18" },
  // The comma after the version must not end up in it.
  { name: "docker", printed: "Docker version 27.3.1, build ce12230", version: "27.3.1" },
  { name: "terraform", printed: "Terraform v1.9.5\non darwin_arm64", version: "1.9.5" },
  { name: "dotnet", printed: "9.0.100", version: "9.0.100" },
] as const;

const TOOL_NAMES = TOOLS.map((tool) => tool.name);

const GIT = TOOLS[0].printed;

/** A machine with every binary installed. Tests remove binaries from it. */
const FULL: Printed = {
  ...Object.fromEntries(TOOLS.map((tool) => [tool.name, tool.printed])),
  claude: "1.0.0",
  codex: "1.0.0",
  pi: "1.0.0",
  agy: "1.0.0",
};

/** Returns `printed` without the binary `name`. */
const without = (printed: Printed, name: string): Printed =>
  Object.fromEntries(Object.entries(printed).filter(([binary]) => binary !== name));

const probePrinted = (printed: Printed, port = IDENTITY_PORT): Promise<RunnerFacts> =>
  Effect.runPromise(probeFacts(buildMachine(printed), port));

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> =>
  Effect.runPromise(Effect.provide(effect, TestClock.layer()));

/** Lets a forked loop run without moving time. */
const settle = TestClock.adjust(Duration.zero);

describe("probeFacts", () => {
  it("reports OS, architecture, memory, disk size, identity port, and docker presence", async () => {
    const facts = await probePrinted(FULL);

    expect(facts.os).toBe(platform());
    expect(facts.arch).toBe(arch());
    expect(facts.totalMemoryBytes).toBe(totalmem());
    expect(Number.isInteger(facts.totalMemoryBytes)).toBe(true);
    expect(facts.totalMemoryBytes).toBeGreaterThan(0);
    expect(facts.diskTotalBytes).toBe(DISK);
    expect(facts.identityPort).toBe(IDENTITY_PORT);
    expect(facts.docker).toBe(true);

    expect((await probePrinted(FULL, 51234)).identityPort).toBe(51234);
    expect((await probePrinted(without(FULL, "docker"))).docker).toBe(false);

    // Placement filters on the boolean fact, so docker without a version still counts as present.
    const dockerNoVersion = await Effect.runPromise(
      probeFacts(
        {
          ...buildMachine(FULL),
          version: (path) => Effect.succeed(path.endsWith("/docker") ? undefined : "1.0.0"),
        },
        IDENTITY_PORT,
      ),
    );
    expect(dockerNoVersion.docker).toBe(true);
    expect(dockerNoVersion.toolchains.map((one) => one.name)).not.toContain("docker");
  });

  it("omits diskTotalBytes when reading the disk fails or times out", async () => {
    const unreadable = await Effect.runPromise(
      probeFacts(
        {
          ...buildMachine(FULL),
          diskTotalBytes: Effect.fail(new Cause.UnknownError(new Error("statfs failed"))),
        },
        IDENTITY_PORT,
      ),
    );
    expect("diskTotalBytes" in unreadable, "failed statfs").toBe(false);
    expect(unreadable.toolchains).toHaveLength(TOOLS.length);
    expect(Schema.is(RunnerFacts)(unreadable)).toBe(true);

    const timedOut = await run(
      Effect.gen(function* () {
        const running = yield* Effect.forkChild(
          probeFacts({ ...buildMachine(FULL), diskTotalBytes: Effect.never }, IDENTITY_PORT),
        );
        yield* TestClock.adjust(DISK_SIZE_DEADLINE);
        return yield* Fiber.join(running);
      }),
    );
    expect("diskTotalBytes" in timedOut, "timed out statfs").toBe(false);
    expect(timedOut.toolchains).toHaveLength(TOOLS.length);
    expect(Schema.is(RunnerFacts)(timedOut)).toBe(true);
  });
});

describe("toolchains", () => {
  it("probes every toolchain in fixed order with the right version flag, and tolerates missing tools", async () => {
    const facts = await probePrinted(FULL);
    expect(facts.toolchains).toEqual(
      TOOLS.map((tool) => ({
        name: tool.name,
        version: tool.version,
        path: `/usr/local/bin/${tool.name}`,
      })),
    );
    expect(facts.probedToolchains).toEqual(PROBED_TOOLCHAINS);

    for (const name of TOOL_NAMES) {
      const missing = await probePrinted(without(FULL, name));
      expect(
        missing.toolchains.map((one) => one.name),
        `missing ${name}`,
      ).toEqual(TOOL_NAMES.filter((other) => other !== name));
      expect(missing.os, `missing ${name} os`).toBe(platform());
    }

    const empty = await probePrinted({ claude: "1.0.0" });
    expect(empty.toolchains).toEqual([]);
    expect(empty.probedToolchains).toEqual(PROBED_TOOLCHAINS);

    const asked = new Map<string, ReadonlyArray<string>>();
    await Effect.runPromise(
      probeFacts(
        {
          ...buildMachine(FULL),
          version: (path, args) => {
            asked.set(path.slice("/usr/local/bin/".length), args);
            return Effect.succeed("1.0.0");
          },
        },
        IDENTITY_PORT,
      ),
    );
    expect(Object.fromEntries(asked)).toMatchObject(
      Object.fromEntries(
        TOOL_NAMES.map((name) => [name, name === "go" ? ["version"] : ["--version"]]),
      ),
    );
  });

  it("parses prereleases, falls back to raw output, drops blank or unrunnable tools, and truncates long facts", async () => {
    for (const name of TOOL_NAMES) {
      const raw = await probePrinted({ ...FULL, [name]: `  ${name}: something else entirely\n` });
      expect(raw.toolchains.find((one) => one.name === name)?.version, `raw ${name}`).toBe(
        `${name}: something else entirely`,
      );
    }

    const noPatch = await probePrinted({ ...FULL, go: "go version go1.25 darwin/arm64" });
    expect(noPatch.toolchains.find((one) => one.name === "go")?.version).toBe(
      "go version go1.25 darwin/arm64",
    );

    const prerelease = await probePrinted({ ...FULL, node: "v23.0.0-rc.1+build.5, extra" });
    expect(prerelease.toolchains.find((one) => one.name === "node")?.version).toBe(
      "23.0.0-rc.1+build.5",
    );

    const blank = await probePrinted({ ...FULL, git: "   \n" });
    expect(blank.toolchains.map((one) => one.name)).toEqual(TOOL_NAMES.slice(1));

    const unrunnable = await Effect.runPromise(
      probeFacts(
        {
          locate: (binary) => (binary === "git" ? "/usr/local/bin/git" : undefined),
          version: () => Effect.succeed(undefined),
          diskTotalBytes: Effect.succeed(DISK),
        },
        IDENTITY_PORT,
      ),
    );
    expect(unrunnable.toolchains).toEqual([]);

    const deep = `/usr/local/bin/${"nested/".repeat(200)}`;
    const truncated = await Effect.runPromise(
      probeFacts(
        {
          locate: (binary) => (binary === "git" ? `${deep}git` : undefined),
          version: () => Effect.succeed("x".repeat(900)),
          diskTotalBytes: Effect.succeed(DISK),
        },
        IDENTITY_PORT,
      ),
    );
    expect(truncated.toolchains[0]?.version).toHaveLength(MAX_FACT_LENGTH);
    expect(truncated.toolchains[0]?.path).toHaveLength(MAX_FACT_LENGTH);
    expect(() => Schema.encodeUnknownSync(RunnerFacts)(truncated)).not.toThrow();
  });

  it("keeps the fixed order when a later tool answers first", async () => {
    const probed = await run(
      Effect.gen(function* () {
        const running = yield* Effect.forkChild(
          probeFacts(
            {
              ...buildMachine(FULL),
              version: (path) =>
                path.endsWith("/git")
                  ? Effect.delay(Effect.succeed("git version 2.50.1"), Duration.seconds(3))
                  : Effect.succeed("1.0.0"),
            },
            IDENTITY_PORT,
          ),
        );
        yield* TestClock.adjust(Duration.seconds(3));
        return yield* Fiber.join(running);
      }),
    );

    expect(probed.toolchains.map((one) => one.name)).toEqual(TOOL_NAMES);
  });

  it("gives up on a binary whose --version never returns", async () => {
    const probed = await run(
      Effect.gen(function* () {
        const running = yield* Effect.forkChild(
          probeFacts(
            {
              locate: (binary) => (binary === "git" ? "/usr/local/bin/git" : undefined),
              version: () => Effect.never,
              diskTotalBytes: Effect.succeed(DISK),
            },
            IDENTITY_PORT,
          ),
        );
        yield* TestClock.adjust(VERSION_DEADLINE);
        return yield* Fiber.join(running);
      }),
    );

    expect(probed.toolchains).toEqual([]);
    expect(probed.os).toBe(platform());
  });
});

describe("harness binaries and adapters", () => {
  it("lists every built-in adapter and every known harness binary with its presence", async () => {
    const expectedAdapters = [
      "claude-code/claude-code",
      "codex/codex",
      "pi/pi",
      "antigravity/antigravity",
    ];
    const { codex, ...withoutCodex } = FULL;
    expect(codex).toBeDefined();

    const partial = await probePrinted(withoutCodex);
    expect(partial.adapters).toEqual(expectedAdapters);
    expect(partial.harnesses).toEqual([
      { name: "claude", present: true, path: "/usr/local/bin/claude" },
      { name: "codex", present: false },
      { name: "pi", present: true, path: "/usr/local/bin/pi" },
      { name: "agy", present: true, path: "/usr/local/bin/agy" },
    ]);

    const none = await probePrinted({ git: GIT });
    expect(none.adapters).toEqual(expectedAdapters);
    expect(none.harnesses).toEqual([
      { name: "claude", present: false },
      { name: "codex", present: false },
      { name: "pi", present: false },
      { name: "agy", present: false },
    ]);
  });
});

/** Returns whether a process with this id exists. */
const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Waits up to two seconds for the process to end. Returns whether it did. */
const waitUntilGone = async (pid: number): Promise<boolean> => {
  for (let attempt = 0; attempt < 40; attempt++) {
    if (!isRunning(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
};

describe("buildThisMachine", () => {
  it("probes the host machine, returns undefined for missing binaries, and fails diskTotalBytes on missing paths", async () => {
    const thisMachine = buildThisMachine(tmpdir());
    expect(thisMachine.locate("a-binary-no-machine-has-installed")).toBeUndefined();

    const facts = await Effect.runPromise(probeFacts(thisMachine, IDENTITY_PORT));
    expect(facts.diskTotalBytes).toBeGreaterThan(0);
    expect(facts.os).toBe(platform());
    expect(facts.arch).toBe(arch());
    expect(facts.totalMemoryBytes).toBe(totalmem());
    expect(facts.harnesses.map((one) => one.name)).toEqual(["claude", "codex", "pi", "agy"]);

    const badDisk = buildThisMachine("/no/such/directory/on/this/machine");
    expect((await Effect.runPromise(Effect.result(badDisk.diskTotalBytes)))._tag).toBe("Failure");
  });

  describe("running a version command", () => {
    const scratch = mkdtempSync(join(tmpdir(), "probe-version-"));

    afterAll(() => {
      rmSync(scratch, { recursive: true, force: true });
    });

    /** Writes an executable shell script into the scratch directory and returns its path. */
    const writeScript = (name: string, body: string): string => {
      const path = join(scratch, name);
      writeFileSync(path, `#!/bin/sh\n${body}\n`);
      chmodSync(path, 0o755);
      return path;
    };

    it("runs in storage dir with network disabled, bounds flooded output, and returns undefined on non-zero exit", async () => {
      const storage = mkdtempSync(join(scratch, "storage-"));
      const reportScript = writeScript(
        "report",
        'echo "$PWD|$CHECKPOINT_DISABLE|$RUSTUP_AUTO_INSTALL|$COREPACK_ENABLE_NETWORK"',
      );
      const printed = await Effect.runPromise(buildThisMachine(storage).version(reportScript, []));
      expect(printed?.trim()).toBe(`${realpathSync(storage)}|1|0|0`);

      const floodScript = writeScript("flood", "exec yes 0123456789");
      const flooded = await Effect.runPromise(buildThisMachine(scratch).version(floodScript, []));
      expect(flooded).toBeDefined();
      expect(flooded!.length).toBeLessThanOrEqual(4096);
      expect(flooded!.length).toBeGreaterThan(0);

      const failScript = writeScript("fail", "echo 1.2.3; exit 1");
      expect(
        await Effect.runPromise(buildThisMachine(scratch).version(failScript, [])),
      ).toBeUndefined();
    });

    it("kills a tool that ignores SIGTERM when the caller stops waiting", async () => {
      const pidFile = join(scratch, "stubborn.pid");
      // `exec` keeps the shell's process id, and a signal ignored before `exec` stays ignored.
      const script = writeScript("stubborn", `trap '' TERM\necho $$ > "${pidFile}"\nexec sleep 30`);

      const printed = await Effect.runPromise(
        Effect.timeoutOption(buildThisMachine(scratch).version(script, []), Duration.seconds(1)),
      );
      const pid = Number(readFileSync(pidFile, "utf8"));

      try {
        expect(printed._tag, "the tool never prints, so the caller gave up").toBe("None");
        expect(await waitUntilGone(pid), `process ${pid} is still running`).toBe(true);
      } finally {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // No such process: it already ended.
        }
      }
    });
  });
});

describe("refreshFacts", () => {
  it("sends nothing while unchanged and sends all facts when values change or revert", async () => {
    await run(
      Effect.gen(function* () {
        const reported = yield* probeFacts(buildMachine(FULL), IDENTITY_PORT);
        const sent: Array<RunnerFacts> = [];
        let installed: Printed = FULL;

        const loop = yield* Effect.forkChild(
          refreshFacts({
            probe: Effect.suspend(() => probeFacts(buildMachine(installed), IDENTITY_PORT)),
            reported,
            send: (facts) => Effect.sync(() => void sent.push(facts)),
          }),
        );

        yield* settle;
        expect(sent, "the hello already sent these facts").toEqual([]);
        for (let hour = 0; hour < 6; hour++) yield* TestClock.adjust(FACTS_REFRESH);
        expect(sent).toEqual([]);

        installed = without(FULL, "gh");
        yield* TestClock.adjust(FACTS_REFRESH);
        expect(sent).toHaveLength(1);
        expect(sent[0]?.toolchains.map((one) => one.name)).not.toContain("gh");
        expect(sent[0]?.os).toBe(platform());
        expect(sent[0]?.harnesses).toHaveLength(4);

        for (let hour = 0; hour < 3; hour++) yield* TestClock.adjust(FACTS_REFRESH);
        expect(sent).toHaveLength(1);

        installed = FULL;
        yield* TestClock.adjust(FACTS_REFRESH);
        expect(sent).toHaveLength(2);
        expect(sent[1]?.toolchains.map((one) => one.name)).toEqual(TOOL_NAMES);

        yield* Fiber.interrupt(loop);
      }),
    );
  });

  it("stops reporting as soon as it is interrupted", async () => {
    await run(
      Effect.gen(function* () {
        const reported = yield* probeFacts(buildMachine(FULL), IDENTITY_PORT);
        const sent: Array<RunnerFacts> = [];
        let installed: Printed = FULL;

        const loop = yield* Effect.forkChild(
          refreshFacts({
            probe: Effect.suspend(() => probeFacts(buildMachine(installed), IDENTITY_PORT)),
            reported,
            send: (facts) => Effect.sync(() => void sent.push(facts)),
          }),
        );

        yield* settle;
        yield* Fiber.interrupt(loop);

        installed = { git: GIT };
        for (let hour = 0; hour < 5; hour++) yield* TestClock.adjust(FACTS_REFRESH);
        expect(sent).toEqual([]);
      }),
    );
  });
});
