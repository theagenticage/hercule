import { beforeEach, describe, expect, it, vi } from "vitest";
import { dispatch, VERSION } from "./index";

const run = vi.hoisted(() => ({
  controller: vi.fn(),
  promote: vi.fn(),
  runner: vi.fn(),
  gitCredential: vi.fn(),
  service: vi.fn(),
  cli: vi.fn(),
}));
vi.mock("@hercule/controller", () => ({ run: run.controller }));
vi.mock("@hercule/controller/promote", () => ({ run: run.promote }));
vi.mock("@hercule/runner", () => ({ run: run.runner }));
vi.mock("@hercule/runner/git-credential", () => ({ runCredentialAction: run.gitCredential }));
vi.mock("@hercule/service", () => ({ run: run.service }));
vi.mock("@hercule/cli", () => ({ run: run.cli }));

beforeEach(() => {
  vi.clearAllMocks();
});

describe("dispatch", () => {
  it("prints the version and starts no role", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await dispatch(["--version"]);
    expect(log).toHaveBeenCalledWith(VERSION);
    log.mockRestore();
    expect(run.controller).not.toHaveBeenCalled();
    expect(run.runner).not.toHaveBeenCalled();
    expect(run.cli).not.toHaveBeenCalled();
  });

  it("sends serve to the controller", async () => {
    await dispatch(["serve"]);
    expect(run.controller).toHaveBeenCalledWith([]);
  });

  // `promote` writes this machine's Home, so it is not the CLI, and it must
  // not boot a controller, so it is not `serve` either.
  it("sends promote to the promote role", async () => {
    await dispatch(["--home", "/tmp/h", "promote", "--from", "http://a.test", "--token", "t"]);
    expect(run.promote).toHaveBeenCalledWith([
      "--home",
      "/tmp/h",
      "--from",
      "http://a.test",
      "--token",
      "t",
    ]);
    expect(run.controller).not.toHaveBeenCalled();
    expect(run.cli).not.toHaveBeenCalled();
  });

  // `service` acts on this machine's supervisor, not on the controller, so
  // it is a role of its own and its help comes from that role too.
  it("sends service to the service role, its help included", async () => {
    await dispatch(["--home", "/tmp/h", "service", "install", "--json"]);
    expect(run.service).toHaveBeenCalledWith(["--home", "/tmp/h", "install", "--json"]);
    await dispatch(["service", "--help"]);
    expect(run.service).toHaveBeenCalledWith(["--help"]);
    expect(run.cli).not.toHaveBeenCalled();
  });

  it("sends the runner daemon forms to the runner", async () => {
    await dispatch(["runner"]);
    expect(run.runner).toHaveBeenCalledWith([]);
    await dispatch(["runner", "--local"]);
    expect(run.runner).toHaveBeenCalledWith(["--local"]);
  });

  it("sends runner join-token create to the CLI", async () => {
    await dispatch(["runner", "join-token", "create"]);
    expect(run.cli).toHaveBeenCalledWith(["runner", "join-token", "create"]);
    expect(run.runner).not.toHaveBeenCalled();
  });

  // `runner --help` is the one flag-shaped subcommand the runner role does not
  // own: what it documents is the CLI's noun as much as the daemon.
  it("sends runner --help and runner -h to the CLI", async () => {
    await dispatch(["runner", "--help"]);
    expect(run.cli).toHaveBeenCalledWith(["runner", "--help"]);
    expect(run.runner).not.toHaveBeenCalled();

    await dispatch(["runner", "-h"]);
    expect(run.cli).toHaveBeenCalledWith(["runner", "-h"]);
    expect(run.runner).not.toHaveBeenCalled();
  });

  it("sends runner set-controller to the runner, and still sends join-token create to the CLI", async () => {
    // `set-controller` rewrites the runner's own file rather than calling an
    // operation, so it belongs to the runner role beside `join`.
    await dispatch(["runner", "set-controller", "https://controller.example:8443"]);
    expect(run.runner).toHaveBeenCalledWith(["set-controller", "https://controller.example:8443"]);
    expect(run.cli).not.toHaveBeenCalled();

    await dispatch(["runner", "join-token", "create"]);
    expect(run.cli).toHaveBeenCalledWith(["runner", "join-token", "create"]);
    expect(run.runner).toHaveBeenCalledTimes(1);
  });

  it("skips leading global options before matching the verb", async () => {
    await dispatch(["--home", "/tmp/h", "serve"]);
    expect(run.controller).toHaveBeenCalledWith(["--home", "/tmp/h"]);
    await dispatch(["--home", "/tmp/h", "--version"]);
    expect(run.cli).not.toHaveBeenCalled();
  });

  it("skips the glued form of --home too", async () => {
    await dispatch(["--home=/tmp/h", "serve"]);
    expect(run.controller).toHaveBeenCalledWith(["--home=/tmp/h"]);
    await dispatch(["-c", "bind.port=1", "--home=/tmp/h", "-c", "log.level=debug", "serve"]);
    expect(run.controller).toHaveBeenCalledWith([
      "-c",
      "bind.port=1",
      "--home=/tmp/h",
      "-c",
      "log.level=debug",
    ]);
    await dispatch(["--home=/tmp/h", "--version"]);
    expect(run.cli).not.toHaveBeenCalled();
  });

  // The git credential helper talks to the runner daemon's socket, not to the
  // public API, and git runs it for each request, so the dispatcher loads the
  // helper alone and never the runner daemon.
  it("sends the words after git-credential to the credential helper alone", async () => {
    await dispatch(["git-credential", "get"]);
    expect(run.gitCredential).toHaveBeenCalledWith(["get"]);
    expect(run.runner).not.toHaveBeenCalled();
    expect(run.cli).not.toHaveBeenCalled();
  });

  // The helper reads no Home, so global options are removed wherever they
  // stand, in each of their spellings, as the runner role removed them before.
  it.each([
    [["--home=/tmp/h", "git-credential", "store"], ["store"]],
    [["--home", "/tmp/h", "git-credential", "get"], ["get"]],
    [["git-credential", "--home", "/tmp/h", "get"], ["get"]],
    [
      ["-c", "log.level=debug", "git-credential", "get", "--help"],
      ["get", "--help"],
    ],
  ])("removes the global options from %j before the helper reads it", async (argv, words) => {
    await dispatch(argv);
    expect(run.gitCredential).toHaveBeenCalledWith(words);
    expect(run.runner).not.toHaveBeenCalled();
  });

  // A flag after `git-credential` must not read as `hercule runner <flag>`, and
  // neither must nothing at all: either would start a daemon. The helper
  // refuses both itself.
  it("sends git-credential to the helper, never the runner, when a flag or nothing follows it", async () => {
    for (const rest of [[], ["--local"]]) {
      run.gitCredential.mockClear();
      await dispatch(["git-credential", ...rest]);
      expect(run.gitCredential).toHaveBeenCalledWith(rest);
      expect(run.runner).not.toHaveBeenCalled();
      expect(run.cli).not.toHaveBeenCalled();
    }
  });

  it("loads no helper when a global option after git-credential is malformed", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await dispatch(["git-credential", "get", "--home"]);
    expect(String(error.mock.calls[0]?.[0])).toContain("directory");
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
    error.mockRestore();
    expect(run.gitCredential).not.toHaveBeenCalled();
    expect(run.runner).not.toHaveBeenCalled();
  });

  it("sends everything else to the CLI", async () => {
    await dispatch(["task", "list"]);
    expect(run.cli).toHaveBeenCalledWith(["task", "list"]);
  });

  it("starts no role when a global option is malformed", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await dispatch(["serve", "--home"]);
    expect(String(error.mock.calls[0]?.[0])).toContain("directory");
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
    error.mockRestore();
    expect(run.controller).not.toHaveBeenCalled();
    expect(run.cli).not.toHaveBeenCalled();
  });

  it("propagates a rejection from the role it started", async () => {
    run.cli.mockRejectedValueOnce(new Error("boom"));
    await expect(dispatch(["task", "list"])).rejects.toThrow("boom");
  });
});
