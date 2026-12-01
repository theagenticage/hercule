/**
 * Tests the `hercule runner` command line entry. These tests check that:
 *
 * - when the daemon fails to start, the reason is written to the runner's own
 *   log, `<home>/logs/runner.log`, and not only to standard error;
 * - the same holds when plain code on the start path throws, which is not a
 *   typed failure;
 * - a stop on SIGTERM writes no error line to the log;
 * - a local runner that fails with one of its typed start failures writes the
 *   message as a `failed` line on stdout, cut to 1,000 characters, without a
 *   password or token from the controller URL;
 * - a defect, and a configuration that cannot be read, leave a fixed sentence;
 * - a runner that was not started with `--local` writes nothing.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { locateRunnerDir } from "@hercule/home";
import { run } from "./index";

const homes: Array<string> = [];

afterEach(() => {
  process.exitCode = 0;
  vi.restoreAllMocks();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/** Collects what the code under test writes to stdout. */
const captureStdout = (): ReadonlyArray<string> => {
  const written: Array<string> = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    written.push(String(chunk));
    return true;
  });
  return written;
};

/** Makes a Home whose `runner.json` exists but cannot be decoded, so the runner fails with a typed failure. */
const createHomeWithBrokenRunnerFile = (parent = tmpdir()): string => {
  const home = mkdtempSync(join(parent, "hercule-runner-entry-"));
  homes.push(home);
  mkdirSync(locateRunnerDir(home), { recursive: true });
  writeFileSync(join(locateRunnerDir(home), "runner.json"), "{}");
  return home;
};

describe("hercule runner", () => {
  it("writes why the daemon could not start to the runner's log", async () => {
    // A Home that never joined: the daemon fails at once on the missing runner.json.
    const home = mkdtempSync(join(tmpdir(), "hercule-runner-entry-"));
    homes.push(home);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    await run(["--home", home]);

    expect(process.exitCode).toBe(1);
    const logPath = join(home, "logs", "runner.log");
    expect(existsSync(logPath)).toBe(true);
    const log = readFileSync(logPath, "utf8");
    expect(log).toContain("the runner stopped");
    expect(log).toContain("runner.json");
  });

  it("writes an exception thrown on the start path to the runner's log", async () => {
    const home = mkdtempSync(join(tmpdir(), "hercule-runner-entry-"));
    homes.push(home);
    mkdirSync(locateRunnerDir(home), { recursive: true });
    writeFileSync(
      join(locateRunnerDir(home), "runner.json"),
      JSON.stringify({
        runnerId: "0199e0e7-0000-7000-8000-000000000000",
        credential: "x",
        controllerUrl: "http://127.0.0.1:9",
        controllerIdentityId: "0199e0e7-1111-7000-8000-000000000000",
        controllerPublicKey: "AAAA",
        storageDirectory: "deadbeefdeadbeef",
      }),
    );
    // A file where the storage folder belongs: creating the folder throws EEXIST.
    writeFileSync(join(locateRunnerDir(home), "deadbeefdeadbeef"), "");
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    await run(["--home", home]).catch(() => undefined);

    const log = readFileSync(join(home, "logs", "runner.log"), "utf8");
    expect(log).toContain("the runner stopped");
    expect(log).toContain("EEXIST");
  });

  it("writes no error line when the runner is stopped on SIGTERM", async () => {
    const seen: Array<string> = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        seen.push(new URL(request.url).pathname);
        return new Response("no", { status: 401 });
      },
    });
    try {
      const home = mkdtempSync(join(tmpdir(), "hercule-runner-entry-"));
      homes.push(home);
      mkdirSync(locateRunnerDir(home), { recursive: true });
      writeFileSync(
        join(locateRunnerDir(home), "runner.json"),
        JSON.stringify({
          runnerId: "0199e0e7-0000-7000-8000-000000000000",
          credential: "x",
          controllerUrl: `http://127.0.0.1:${String(server.port)}`,
          controllerIdentityId: "0199e0e7-1111-7000-8000-000000000000",
          controllerPublicKey: "AAAA",
          storageDirectory: "deadbeefdeadbeef",
        }),
      );
      // The earlier cases leave exit code 1 behind; start this one clean.
      process.exitCode = 0;
      const running = run(["--home", home]);
      for (let attempt = 0; attempt < 1000 && seen.length === 0; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(seen.length).toBeGreaterThan(0);

      process.emit("SIGTERM");
      await running;

      expect(process.exitCode).toBe(0);
      expect(readFileSync(join(home, "logs", "runner.log"), "utf8")).not.toContain("level=ERROR");
    } finally {
      await server.stop(true);
    }
  });

  it("tells its controller why a local runner failed, on a last stdout line", async () => {
    const home = createHomeWithBrokenRunnerFile();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const written = captureStdout();

    await run(["--local", "--home", home]);

    expect(process.exitCode).toBe(1);
    expect(written).toHaveLength(1);
    const line = JSON.parse(written[0]!) as { failed: string };
    expect(line.failed).toContain("is not a valid runner configuration");
    expect(written[0]!.endsWith("\n")).toBe(true);
  });

  it("cuts the failure it tells its controller to 1,000 characters", async () => {
    // The message names the runner.json path, so a deep Home makes it long.
    let parent = mkdtempSync(join(tmpdir(), "hercule-runner-deep-"));
    homes.push(parent);
    for (let level = 0; level < 5; level++) {
      parent = join(parent, "d".repeat(240));
      mkdirSync(parent);
    }
    const home = createHomeWithBrokenRunnerFile(parent);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const written = captureStdout();

    await run(["--local", "--home", home]);

    expect((JSON.parse(written[0]!) as { failed: string }).failed).toHaveLength(1000);
  });

  it("writes no failed line for a runner that was not started with --local", async () => {
    const home = createHomeWithBrokenRunnerFile();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const written = captureStdout();

    await run(["--home", home]);

    expect(process.exitCode).toBe(1);
    expect(written).toEqual([]);
  });

  it("leaves a fixed sentence for a defect, whose text Hercule did not build", async () => {
    const home = mkdtempSync(join(tmpdir(), "hercule-runner-entry-"));
    homes.push(home);
    mkdirSync(locateRunnerDir(home), { recursive: true });
    writeFileSync(
      join(locateRunnerDir(home), "runner.json"),
      JSON.stringify({
        runnerId: "0199e0e7-0000-7000-8000-000000000000",
        credential: "x",
        controllerUrl: "http://127.0.0.1:9",
        controllerIdentityId: "0199e0e7-1111-7000-8000-000000000000",
        controllerPublicKey: "AAAA",
        storageDirectory: "deadbeefdeadbeef",
      }),
    );
    // A file where the storage folder belongs: creating the folder throws EEXIST.
    writeFileSync(join(locateRunnerDir(home), "deadbeefdeadbeef"), "");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const written = captureStdout();

    await run(["--local", "--home", home]).catch(() => undefined);

    // The runner id announcement, then the fixed sentence: never the exception's text.
    const failed = written.map((line) => (JSON.parse(line) as { failed?: string }).failed);
    expect(failed.at(-1)).toBe("It stopped with an error. Its log has more.");
    expect(written.join("")).not.toContain("EEXIST");
  });

  it("never lets a password or token in the stored controller URL reach the line", async () => {
    const home = mkdtempSync(join(tmpdir(), "hercule-runner-entry-"));
    homes.push(home);
    mkdirSync(locateRunnerDir(home), { recursive: true });
    writeFileSync(
      join(locateRunnerDir(home), "runner.json"),
      JSON.stringify({
        runnerId: "0199e0e7-0000-7000-8000-000000000000",
        credential: "x",
        controllerUrl: "ftp://user:s3cret@controller.example/?token=s3cret",
        controllerIdentityId: "0199e0e7-1111-7000-8000-000000000000",
        controllerPublicKey: "AAAA",
        storageDirectory: "deadbeefdeadbeef",
      }),
    );
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const written = captureStdout();

    await run(["--local", "--home", home]);

    const failed = written.map((line) => (JSON.parse(line) as { failed?: string }).failed);
    expect(failed.at(-1)).toContain("is not http or https");
    expect(written.join("")).not.toContain("s3cret");
  });

  it("leaves a fixed sentence for a refused join, whose message can carry the controller's reply", async () => {
    // No runner.json, so the runner asks to join and reads the request from
    // stdin, which closes at once: a `JoinError`, whose message names stdin.
    const home = mkdtempSync(join(tmpdir(), "hercule-runner-entry-"));
    homes.push(home);
    vi.spyOn(Bun.stdin, "stream").mockReturnValue(
      new ReadableStream({ start: (controller) => controller.close() }) as never,
    );
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const written = captureStdout();

    await run(["--local", "--home", home]);

    const failed = written.map((line) => (JSON.parse(line) as { failed?: string }).failed);
    expect(failed.at(-1)).toBe("It stopped with an error. Its log has more.");
    expect(written.join("")).not.toContain("stdin");
  });

  it("leaves a line, too, when the configuration cannot be read", async () => {
    const home = mkdtempSync(join(tmpdir(), "hercule-runner-entry-"));
    homes.push(home);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const written = captureStdout();

    await run(["--local", "--home", home, "-c", "log.level=not-a-level"]);

    expect(process.exitCode).toBe(1);
    expect(written).toHaveLength(1);
    expect((JSON.parse(written[0]!) as { failed: string }).failed).toContain("configuration");
    expect(written[0]).not.toContain("not-a-level");
  });
});
