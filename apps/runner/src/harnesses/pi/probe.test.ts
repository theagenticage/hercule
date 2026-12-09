/**
 * Tests what the pi adapter's probe reports about a machine, using a fake pi,
 * so no vendor code runs. The tests call the probe through the adapter,
 * because that is how the runner calls it.
 *
 * The one-shot commands and their output match pi 0.85.1: `pi --version`
 * prints the bare version, and `pi auth check --provider zai --json` prints a
 * status object and exits with code 1 when no key is configured.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Deferred, Duration, Effect, Fiber, Logger } from "effect";
import { TestClock } from "effect/testing";
import type { HarnessCredential, ProbeResult } from "@hercule/protocol";
import { makePiAdapter } from "./adapter";
import { fetchCatalog } from "./probe";
import {
  buildFakePiSeam,
  cleanupHomes,
  buildContext,
  FAKE_PI_VERSION,
  MODEL_STORE_REFRESHED,
  type FakePiBehaviour,
  createPiHome,
  TEST_CREDENTIAL,
  TEST_ZAI_KEY,
  waitUntil,
} from "./testing";

afterAll(cleanupHomes);

const runProbe = (
  behaviour: FakePiBehaviour = {},
  credential: HarnessCredential | null = TEST_CREDENTIAL,
  // A rest parameter, not a default: a default would replace the explicit
  // `undefined` that the no-pi test passes, and give that test a pi anyway.
  ...binary: ReadonlyArray<string | undefined>
): {
  readonly result: Promise<ProbeResult>;
  readonly runs: ReturnType<typeof buildFakePiSeam>["runs"];
  readonly spawns: ReturnType<typeof buildFakePiSeam>["spawns"];
} => {
  const { seam, runs, spawns } = buildFakePiSeam(behaviour);
  const ctx = {
    ...buildContext(createPiHome(), null, credential),
    ...(binary.length === 0 ? {} : { binary: binary[0] }),
  };
  return {
    result: Effect.runPromise(makePiAdapter(seam).probe(ctx, { readUsage: false })),
    runs,
    spawns,
  };
};

const findModelOption = (
  models: ProbeResult["models"],
  slug: string,
  id: string,
): Record<string, unknown> | undefined =>
  models.find((model) => model.slug === slug)?.options.find((option) => option.id === id);

const listChoiceValues = (option: Record<string, unknown> | undefined): ReadonlyArray<string> =>
  ((option?.["choices"] ?? []) as ReadonlyArray<{ readonly value: string }>).map(
    (choice) => choice.value,
  );

describe("the pi adapter's probe", () => {
  it("reports version, auth status, credential env, filtered Z.ai models, image limits, and thinking options", async () => {
    const { result, runs } = runProbe();

    const probed = await result;
    expect(probed.harnessVersion).toBe(FAKE_PI_VERSION);
    expect(runs.map((run) => run.command.slice(1))).toContainEqual(["--version"]);
    expect(probed.auth.status).toBe("ok");
    // Z.ai uses an API key, so there is no account name to report.
    expect(probed.auth.identity).toBeUndefined();
    expect(probed.auth.message).toBeUndefined();
    expect(runs.map((run) => run.command.slice(1))).toContainEqual([
      "auth",
      "check",
      "--provider",
      "zai",
      "--json",
    ]);
    const checked = runs.find((run) => run.command.includes("check"));
    expect(checked?.env["ZAI_API_KEY"]).toBe(TEST_ZAI_KEY);

    expect(probed.models.map((model) => model.slug)).toEqual([
      "glm-4.7",
      "glm-5-turbo",
      "glm-5.2",
      "glm-5.2-highspeed",
      "glm-5.3",
      "glm-5.3-flash",
      "glm-5.3-highspeed",
    ]);
    expect(probed.models.map((model) => model.name)).toEqual([
      "GLM-4.7",
      "GLM-5-Turbo",
      "GLM-5.2",
      "GLM-5.2 Highspeed",
      "GLM-5.3",
      "GLM-5.3-Flash",
      "GLM-5.3 Highspeed",
    ]);

    const imageInputs = Object.fromEntries(
      probed.models.map((model) => [model.slug, model.imageInput]),
    );
    // 3,538,944 bytes is 3.375 MiB, the most that fits in pi's 4.5 MiB of base64.
    expect(imageInputs["glm-5.3-flash"]).toEqual({ maxBytes: 3_538_944 });
    expect(imageInputs["glm-5.3"]).toBeNull();

    expect(listChoiceValues(findModelOption(probed.models, "glm-5.3", "thinking"))).toEqual([
      "low",
      "high",
      "max",
    ]);
    expect(listChoiceValues(findModelOption(probed.models, "glm-5.3-flash", "thinking"))).toEqual([
      "low",
      "high",
      "max",
    ]);
    expect(listChoiceValues(findModelOption(probed.models, "glm-5.2", "thinking"))).toEqual([
      "off",
      "high",
      "max",
    ]);
    expect(findModelOption(probed.models, "glm-4.7", "thinking")).toBeUndefined();
  });

  it("checks the provider the account's model argument names, and lists only its models", async () => {
    const { seam, runs } = buildFakePiSeam({});
    const ctx = { ...buildContext(createPiHome()), modelArgument: "openrouter/{model}" };

    const probed = await Effect.runPromise(makePiAdapter(seam).probe(ctx, { readUsage: false }));

    expect(runs.map((run) => run.command.slice(1))).toContainEqual([
      "auth",
      "check",
      "--provider",
      "openrouter",
      "--json",
    ]);
    // The fake pi lists Z.ai models and one from another provider, none from openrouter.
    expect(probed.models).toEqual([]);
  });

  it("reports error or unauthenticated when provider is missing, key is absent, pi is uninstalled, or command fails", async () => {
    const { seam, runs } = buildFakePiSeam({});
    const noProvider = await Effect.runPromise(
      makePiAdapter(seam).probe(
        { ...buildContext(createPiHome()), modelArgument: "{model}" },
        { readUsage: false },
      ),
    );
    expect(noProvider.auth.status, "no provider").toBe("error");
    expect(noProvider.auth.message, "no provider").toContain("<provider>/{model}");
    expect(runs, "no provider").toEqual([]);

    const noKey = await runProbe({}, null).result;
    expect(noKey.auth.status, "no key").toBe("unauthenticated");
    expect(noKey.auth.identity, "no key").toBeUndefined();

    const noBinary = await runProbe({}, TEST_CREDENTIAL, undefined).result;
    expect(noBinary.auth.status, "no binary").toBe("error");
    expect(noBinary.auth.message ?? "", "no binary").not.toBe("");

    const failedCmd = await runProbe({
      ran: () => ({ code: 127, stdout: "", stderr: "pi: command not found" }),
    }).result;
    expect(failedCmd.auth.status, "failed command").toBe("error");
    expect(failedCmd.auth.message, "failed command").toContain("command not found");
  });

  describe("listing the models in a scratch agent directory", () => {
    /** What the scratch agent directory held when pi was spawned. */
    interface SeenAtSpawn {
      readonly directory: string | undefined;
      readonly files: ReadonlyArray<string>;
      readonly store: string | undefined;
    }

    const probeWithHome = async (prepareHome: (home: string) => void) => {
      const home = createPiHome();
      prepareHome(home);
      let seen: SeenAtSpawn = { directory: undefined, files: [], store: undefined };
      const { seam, spawns, runs } = buildFakePiSeam({
        atSpawn: (env) => {
          const directory = env["PI_CODING_AGENT_DIR"];
          seen = {
            directory,
            files: directory === undefined ? [] : readdirSync(directory).sort(),
            store:
              directory !== undefined && existsSync(join(directory, "models-store.json"))
                ? readFileSync(join(directory, "models-store.json"), "utf8")
                : undefined,
          };
        },
      });
      const probed = await Effect.runPromise(
        makePiAdapter(seam).probe(buildContext(home), { readUsage: false }),
      );
      return { home, seen, probed, spawns, runs };
    };

    it("isolates listing and refresh in a cleaned-up scratch dir copying only models-store.json while keeping auth check in home", async () => {
      const store = '{"models":["a-model-newer-than-pi"]}';
      const withStore = await probeWithHome((prepared) => {
        writeFileSync(join(prepared, "models-store.json"), store);
        writeFileSync(
          join(prepared, "models.json"),
          JSON.stringify({ providers: { zai: { models: [{ id: "declared-by-hercule" }] } } }),
        );
      });

      expect(withStore.seen.directory).not.toBe(withStore.home);
      expect(withStore.seen.files).toEqual(["models-store.json"]);
      expect(withStore.seen.store).toBe(store);
      expect(withStore.probed.models.length).toBeGreaterThan(0);
      expect(existsSync(withStore.seen.directory!)).toBe(false);
      expect(readdirSync(withStore.home).sort()).toEqual(["models-store.json", "models.json"]);

      const empty = await probeWithHome(() => undefined);
      expect(empty.seen.files).toEqual([]);
      const directoryOf = (word: string) =>
        empty.runs.find((run) => run.command.includes(word))?.env["PI_CODING_AGENT_DIR"];
      expect(directoryOf("check")).toBe(empty.home);
      expect(directoryOf("update")).not.toBe(empty.home);
    });

    it("reports every model pi lists, as pi 0.85.1 lists 366 for OpenRouter", async () => {
      const models = Array.from({ length: 366 }, (_, index) => ({
        id: `vendor/model-${String(index)}`,
        name: `Model ${String(index)}`,
        provider: "zai",
        input: ["text"],
      }));
      const { seam } = buildFakePiSeam({
        answers: { get_available_models: () => ({ success: true, data: { models } }) },
      });

      const probed = await Effect.runPromise(
        makePiAdapter(seam).probe(buildContext(createPiHome()), { readUsage: false }),
      );

      expect(probed.models).toHaveLength(366);
    });
  });

  describe("refreshing the model list", () => {
    const FAILED = { code: 1, stdout: "", stderr: "Error: could not reach pi.dev" };

    /**
     * Runs an effect on a test clock and collects the warnings written while it
     * runs. A detached refresh keeps the logger it was started with, so its
     * late warnings are collected too. A test that reads the warnings while the
     * effect runs passes a function, which receives the list.
     */
    const runOnClock = <A>(
      build: Effect.Effect<A> | ((warnings: ReadonlyArray<string>) => Effect.Effect<A>),
    ) => {
      const warnings: Array<string> = [];
      const collecting = Logger.make<unknown, void>(({ logLevel, message }) => {
        if (logLevel === "Warn") warnings.push(String(message));
      });
      const effect = typeof build === "function" ? build(warnings) : build;
      const result = Effect.runPromise(
        effect.pipe(Effect.provide(TestClock.layer()), Effect.provide(Logger.layer([collecting]))),
      );
      return { result, warnings };
    };

    /** Returns a `refresh` behaviour that ends only when the test lets it end. */
    const buildControlledRefresh = (ending: typeof MODEL_STORE_REFRESHED) => {
      const gate = Deferred.makeUnsafe<void>();
      let interrupted = false;
      return {
        refresh: Deferred.await(gate).pipe(
          Effect.onInterrupt(() => Effect.sync(() => void (interrupted = true))),
          Effect.as(ending),
        ),
        finish: Deferred.succeed(gate, undefined),
        wasInterrupted: () => interrupted,
      };
    };

    const countRefreshes = (runs: ReadonlyArray<{ readonly command: ReadonlyArray<string> }>) =>
      runs.filter((run) => run.command[1] === "update").length;

    // Past the refresh's wait of 8 seconds, short of the probe's own deadline of 15.
    const PAST_WAIT = Duration.seconds(10);

    it("refreshes online with only the variables pi needs, before the offline read", async () => {
      const { seam, runs, spawns } = buildFakePiSeam({
        refresh: Effect.sleep(Duration.millis(20)).pipe(Effect.as(MODEL_STORE_REFRESHED)),
      });
      const home = createPiHome();
      const ctx = {
        ...buildContext(home),
        env: {
          PATH: "/usr/bin",
          HTTPS_PROXY: "http://proxy.example:3128",
          PI_OFFLINE: "1",
          OPENROUTER_API_KEY: "another-providers-key",
          AWS_ACCESS_KEY_ID: "another-providers-key-id",
        },
      };

      const { result } = runOnClock(
        Effect.gen(function* () {
          const probing = yield* Effect.forkChild(
            makePiAdapter(seam).probe(ctx, { readUsage: false }),
          );
          yield* TestClock.adjust(0);
          // The refresh has started and is not over, so the read has not started.
          expect(countRefreshes(runs)).toBe(1);
          expect(spawns).toHaveLength(0);
          yield* TestClock.adjust(Duration.millis(20));
          return yield* Fiber.join(probing);
        }),
      );

      const probed = await result;
      const refresh = runs.find((run) => run.command[1] === "update");
      expect(refresh?.command).toEqual(["/usr/local/bin/pi", "update", "--models"]);
      // Another provider's credentials would send them to that provider, and
      // `PI_OFFLINE` set to any value turns the network off.
      expect(Object.keys(refresh?.env ?? {}).sort()).toEqual([
        "HTTPS_PROXY",
        "PATH",
        "PI_CODING_AGENT_DIR",
        "PI_SKIP_VERSION_CHECK",
        "ZAI_API_KEY",
      ]);
      // The refresh runs in a scratch directory (see "storing the refreshed list").
      expect(refresh?.env["PI_CODING_AGENT_DIR"]).not.toBe(home);
      expect(refresh?.env["ZAI_API_KEY"]).toBe(TEST_ZAI_KEY);
      expect(spawns).toHaveLength(1);
      expect(spawns[0]?.command).toContain("--offline");
      expect(probed.models.length).toBeGreaterThan(0);
    });

    it("still reports the catalog when the refresh fails, and warns with pi's error", async () => {
      const { seam } = buildFakePiSeam({ refresh: Effect.succeed(FAILED) });
      const ctx = buildContext(createPiHome());

      const { result, warnings } = runOnClock(makePiAdapter(seam).probe(ctx, { readUsage: false }));

      const probed = await result;
      expect(probed.auth.status).toBe("ok");
      expect(probed.models.map((model) => model.slug)).toContain("glm-5.3");
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(ctx.home);
      expect(warnings[0]).toContain("Error: could not reach pi.dev");
    });

    it("goes on without waiting past the budget, and reports a late failure after the probe returned", async () => {
      const controlled = buildControlledRefresh(FAILED);
      const { seam } = buildFakePiSeam({ refresh: controlled.refresh });
      const ctx = buildContext(createPiHome());

      const { result, warnings } = runOnClock((collected) =>
        Effect.gen(function* () {
          const probing = yield* Effect.forkChild(
            makePiAdapter(seam).probe(ctx, { readUsage: false }),
          );
          yield* TestClock.adjust(0);
          yield* TestClock.adjust(PAST_WAIT);
          const probed = yield* Fiber.join(probing);
          const warningsAtReturn = [...collected];
          yield* controlled.finish;
          yield* TestClock.adjust(0);
          return { probed, warningsAtReturn };
        }),
      );

      const { probed, warningsAtReturn } = await result;
      expect(probed.auth.status).toBe("ok");
      expect(probed.models.map((model) => model.slug)).toContain("glm-5.3");
      expect(controlled.wasInterrupted()).toBe(false);
      expect(warningsAtReturn).toHaveLength(1);
      expect(warningsAtReturn[0]).toContain(ctx.home);
      expect(warningsAtReturn[0]).toContain("has not refreshed");
      expect(warnings).toHaveLength(2);
      expect(warnings[1]).toContain(ctx.home);
      expect(warnings[1]).toContain("Error: could not reach pi.dev");
    });

    it("lets a probe start its own refresh while another of the same home is still running", async () => {
      const controlled = buildControlledRefresh(MODEL_STORE_REFRESHED);
      const { seam, runs } = buildFakePiSeam({ refresh: controlled.refresh });
      const adapter = makePiAdapter(seam);
      const ctx = buildContext(createPiHome());

      const { result } = runOnClock(
        Effect.gen(function* () {
          const probings = yield* Effect.forEach([1, 2], () =>
            Effect.forkChild(adapter.probe(ctx, { readUsage: false })),
          );
          yield* TestClock.adjust(0);
          yield* TestClock.adjust(PAST_WAIT);
          yield* Effect.forEach(probings, Fiber.join);
          yield* controlled.finish;
        }),
      );

      await result;
      // pi's lock makes the two refreshes' writes take turns, so overlap is safe.
      expect(countRefreshes(runs)).toBe(2);
    });

    it("signals a refresh that outlasts Hercule's own limit, and frees its home", async () => {
      const { seam, runs } = buildFakePiSeam({ refresh: Effect.never });
      const adapter = makePiAdapter(seam);
      const ctx = buildContext(createPiHome());

      const { result, warnings } = runOnClock(
        Effect.gen(function* () {
          const probing = yield* Effect.forkChild(adapter.probe(ctx, { readUsage: false }));
          yield* TestClock.adjust(0);
          yield* TestClock.adjust(PAST_WAIT);
          yield* Fiber.join(probing);
          yield* TestClock.adjust(Duration.seconds(25));
          const second = yield* Effect.forkChild(adapter.probe(ctx, { readUsage: false }));
          yield* TestClock.adjust(0);
          yield* TestClock.adjust(PAST_WAIT);
          yield* Fiber.join(second);
        }),
      );

      await result;
      expect(countRefreshes(runs)).toBe(2);
      expect(warnings.some((line) => line.includes("sent it a stop signal"))).toBe(true);
    });

    it("runs no refresh when no key is set", async () => {
      const { result, runs } = runProbe({}, null);

      await result;
      expect(countRefreshes(runs)).toBe(0);
    });

    describe("storing the refreshed model list in the home", () => {
      const OLD_STORE = '{"stored":"before the refresh"}';
      const NEW_STORE = '{"stored":"by the refresh"}';

      /**
       * Builds a fake pi whose `update --models` writes `refreshed` into the
       * agent directory it was given, as the real command does, and records what
       * that directory held when the command started.
       */
      const buildRefreshingPi = (refreshed: string, behaviour: FakePiBehaviour = {}) => {
        const seen: { directory?: string; store?: string } = {};
        const fake = buildFakePiSeam({
          ...behaviour,
          ran: (command, env) => {
            if (command[1] !== "update") return undefined;
            const directory = env["PI_CODING_AGENT_DIR"]!;
            const path = join(directory, "models-store.json");
            seen.directory = directory;
            if (existsSync(path)) seen.store = readFileSync(path, "utf8");
            writeFileSync(path, refreshed);
            return behaviour.refresh === undefined ? MODEL_STORE_REFRESHED : undefined;
          },
        });
        return { ...fake, seen };
      };

      const readStore = (home: string) => readFileSync(join(home, "models-store.json"), "utf8");

      it("starts the refresh from a copy of the home's store, and copies the result back whole", async () => {
        const home = createPiHome();
        writeFileSync(join(home, "models-store.json"), OLD_STORE);
        const { seam, seen } = buildRefreshingPi(NEW_STORE);

        const probed = await Effect.runPromise(
          makePiAdapter(seam).probe(buildContext(home), { readUsage: false }),
        );

        expect(seen.store).toBe(OLD_STORE);
        expect(readStore(home)).toBe(NEW_STORE);
        // No temporary file is left beside the store, and the scratch directory is gone.
        expect(readdirSync(home)).toEqual(["models-store.json"]);
        expect(existsSync(seen.directory!)).toBe(false);
        expect(probed.models.length).toBeGreaterThan(0);
      });

      it("leaves the home's store untouched while the refresh runs", async () => {
        const home = createPiHome();
        writeFileSync(join(home, "models-store.json"), OLD_STORE);
        const gate = Deferred.makeUnsafe<void>();
        const { seam } = buildRefreshingPi(NEW_STORE, {
          refresh: Deferred.await(gate).pipe(Effect.as(MODEL_STORE_REFRESHED)),
        });
        let storeWhileRunning: string | undefined;

        const { result } = runOnClock(
          Effect.gen(function* () {
            const probing = yield* Effect.forkChild(
              makePiAdapter(seam).probe(buildContext(home), { readUsage: false }),
            );
            yield* TestClock.adjust(0);
            storeWhileRunning = readStore(home);
            yield* Deferred.succeed(gate, undefined);
            yield* TestClock.adjust(0);
            yield* Fiber.join(probing);
          }),
        );

        await result;
        expect(storeWhileRunning).toBe(OLD_STORE);
        expect(readStore(home)).toBe(NEW_STORE);
      });

      it("leaves the home's store untouched on failure and writes nothing when refresh produces no store", async () => {
        const home = createPiHome();
        writeFileSync(join(home, "models-store.json"), OLD_STORE);
        const { seam } = buildRefreshingPi("half a fil", {
          refresh: Effect.succeed({ code: 1, stdout: "", stderr: "Error: could not reach pi.dev" }),
        });

        await runOnClock(makePiAdapter(seam).probe(buildContext(home), { readUsage: false }))
          .result;

        expect(readStore(home)).toBe(OLD_STORE);
        expect(readdirSync(home)).toEqual(["models-store.json"]);

        const emptyHome = createPiHome();
        const { seam: emptySeam } = buildFakePiSeam({});
        await runOnClock(
          makePiAdapter(emptySeam).probe(buildContext(emptyHome), { readUsage: false }),
        ).result;

        expect(readdirSync(emptyHome)).toEqual([]);
      });
    });
  });
});

describe("reading the catalog from a pi that is still loading", () => {
  it("waits for the first answer of a pi that takes longer than a running pi would", async () => {
    // A cold pi on a loaded machine can take many seconds to answer its first
    // command. `RPC_DEADLINE` is for a pi that already runs.
    const { seam, spawns } = buildFakePiSeam({
      answers: { get_available_models: () => undefined },
    });

    const models = await Effect.runPromise(
      Effect.gen(function* () {
        const reading = yield* Effect.forkChild(
          fetchCatalog(seam.spawn, "/usr/local/bin/pi", undefined, {}, "zai"),
        );
        yield* Effect.promise(() =>
          waitUntil(
            "asked for the models",
            () => spawns[0]?.sent.some((one) => one.type === "get_available_models") === true,
          ),
        );
        yield* TestClock.adjust(Duration.seconds(6));
        const asked = spawns[0]!.sent.find((one) => one.type === "get_available_models")!;
        spawns[0]!.push({
          type: "response",
          command: "get_available_models",
          id: asked.command["id"],
          success: true,
          data: { models: [{ id: "glm-5.3", name: "GLM-5.3", provider: "zai", input: ["text"] }] },
        });
        return yield* Fiber.join(reading);
      }).pipe(Effect.provide(TestClock.layer())),
    );

    expect(models.map((model) => model.slug)).toEqual(["glm-5.3"]);
  });
});
