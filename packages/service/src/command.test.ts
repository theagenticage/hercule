/**
 * `runServiceCommand` against a fake Supervisor: the help, the command line,
 * the refusals before anything reaches the Supervisor, and what each verb
 * prints.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Effect, Layer } from "effect";
import { locateRunnerDir, locateRunnerFile } from "@hercule/home";
import {
  describeStatus,
  runServiceCommand,
  SERVICE_VERBS,
  type ServiceCommandDependencies,
  type ServiceCommandRequest,
} from "./command";
import { ServiceError, Supervisor, type ServiceStatus } from "./supervisor";
import type { ServiceUnit } from "./unit";

const UNIT_FILE = "/Users/ada/Library/LaunchAgents/sh.hercule.service.plist";
const PROGRAM = "/Users/ada/.local/bin/hercule";

let home: string;
let installed: ServiceStatus;
let actions: Array<string>;
let installedUnits: Array<ServiceUnit>;
let out: Array<string>;
let err: Array<string>;
/** Whether the fake `uninstall` leaves a running service whose unit file is gone, as systemd does. */
let uninstallLeavesOrphanRunning: boolean;

const NOT_INSTALLED: Omit<ServiceStatus, "unitFile"> = {
  installed: false,
  running: false,
  pid: null,
  role: null,
  home: null,
};

const FakeSupervisor = Layer.sync(Supervisor, () =>
  Supervisor.of({
    uninstallNote: "A note about what uninstall leaves.",
    prepare: () =>
      Effect.sync(() => {
        actions.push("prepare");
      }),
    install: (unit) =>
      Effect.sync(() => {
        actions.push("install");
        installedUnits.push(unit);
        installed = {
          installed: true,
          running: true,
          pid: 42,
          role: unit.role,
          home: unit.home,
          unitFile: UNIT_FILE,
        };
        return installed;
      }),
    uninstall: Effect.sync(() => {
      actions.push("uninstall");
      if (installed.installed || !uninstallLeavesOrphanRunning) {
        installed = { ...NOT_INSTALLED, unitFile: UNIT_FILE };
      }
      return installed;
    }),
    start: Effect.sync(() => {
      actions.push("start");
      return installed;
    }),
    stop: Effect.sync(() => {
      actions.push("stop");
      return installed;
    }),
    restart: Effect.sync(() => {
      actions.push("restart");
      return installed;
    }),
    readStatus: Effect.sync(() => installed),
  }),
);

const run = (
  args: ReadonlyArray<string>,
  request: Partial<ServiceCommandRequest> = {},
  dependencies: Partial<ServiceCommandDependencies> = {},
): Promise<number> =>
  runServiceCommand(
    {
      args,
      homeOption: home,
      overrides: [],
      env: { PATH: "/usr/bin" },
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      ...request,
    },
    { supervisor: FakeSupervisor, program: PROGRAM, ...dependencies },
  );

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "hercule-service-command-"));
  installed = { ...NOT_INSTALLED, unitFile: UNIT_FILE };
  actions = [];
  installedUnits = [];
  out = [];
  err = [];
  uninstallLeavesOrphanRunning = false;
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("the command line", () => {
  it("prints the help with one line per verb", async () => {
    expect(await run(["--help"])).toBe(0);
    expect(out[0]).toBe("usage: hercule service <verb> [--json]");
    for (const verb of SERVICE_VERBS) {
      expect(
        out.filter((line) => new RegExp(`^  ${verb}\\s`).test(line)),
        `${verb} has one line`,
      ).toHaveLength(1);
    }
    expect(err).toEqual([]);
  });

  it("prints the same help after a verb, and with -h", async () => {
    await run(["--help"]);
    const help = out;
    out = [];
    expect(await run(["install", "--help"])).toBe(0);
    expect(out).toEqual(help);
    out = [];
    expect(await run(["-h"])).toBe(0);
    expect(out).toEqual(help);
    expect(actions).toEqual([]);
  });

  it("exits 2 on missing verb, unknown verb, or unknown flag before reaching the Supervisor", async () => {
    expect(await run([])).toBe(2);
    expect(err).toEqual([
      "hercule: service needs a verb: install, uninstall, start, stop, restart, status",
      "run `hercule service --help`",
    ]);

    err = [];
    expect(await run(["reload"])).toBe(2);
    expect(err[0]).toBe(
      "hercule: unknown command `reload`; the service verbs are install, uninstall, start, stop, restart, status",
    );

    err = [];
    expect(await run(["install", "--force"])).toBe(2);
    expect(err).toEqual([
      "hercule: service install takes no `--force`",
      "run `hercule service --help`",
    ]);
    expect(actions).toEqual([]);
  });

  it("inside a session, prints the help but refuses a verb when no Home is named", async () => {
    // The status verb is used because it is harmless if the refusal ever breaks:
    // the Supervisor here is a fake, and status writes nothing.
    const inSession = { homeOption: undefined, env: { PATH: "/usr/bin", HERCULE_SESSION: "1" } };

    expect(await run(["--help"], inSession)).toBe(0);
    expect(await run(["status"], inSession)).toBe(2);
    // One line, with no pointer to the help, which cannot name the missing Home.
    expect(err).toHaveLength(1);
    expect(err[0]).toMatch(/^hercule: --home: this command runs inside a Hercule session/);
    expect(actions).toEqual([]);
  });

  it("refuses a -c flag on verbs that the unit would not see", async () => {
    for (const verb of ["install", "restart", "status"]) {
      actions = [];
      err = [];
      expect(await run([verb], { overrides: [["bind.port", "5000"]] }), verb).toBe(1);
      expect(err, verb).toEqual([
        `hercule: -c bind.port=5000 applies only to this command, and the service reads only ${join(home, "config.toml")}. Put bind.port in that file instead, then run this again without -c.`,
      ]);
      expect(actions, verb).toEqual([]);
    }
  });
});

describe("install", () => {
  it("says which role it installs and why, then prints the status", async () => {
    mkdirSync(locateRunnerDir(home), { recursive: true });
    writeFileSync(locateRunnerFile(home), "{}");
    expect(await run(["install"])).toBe(0);
    expect(out).toEqual([
      "Installing the unit for `hercule runner`: this Home holds a runner.json and no controller database.",
      `The Hercule service runs \`hercule runner\` for the Hercule Home ${home}, as pid 42.`,
    ]);
    expect(installedUnits).toEqual([
      {
        role: "runner",
        program: PROGRAM,
        home,
        path: "/usr/bin",
        stderrLog: join(home, "logs", "runner.stderr.log"),
      },
    ]);
  });

  it("prints only the status JSON on stdout with --json", async () => {
    expect(await run(["install", "--json"])).toBe(0);
    expect(JSON.parse(out.join("\n"))).toEqual({
      installed: true,
      running: true,
      pid: 42,
      role: "serve",
      home,
      unitFile: UNIT_FILE,
      controllerUrl: "http://127.0.0.1:4937",
      logsDir: join(home, "logs"),
    });
    expect(err).toEqual([
      "Installing the unit for `hercule serve`: this Home holds no runner.json.",
    ]);
  });

  it("refuses to install from a source checkout", async () => {
    expect(await run(["install"], {}, { program: undefined })).toBe(1);
    expect(err).toEqual([
      "hercule: A service runs the compiled hercule binary, and this Hercule runs from a source checkout. Build the binary with `pnpm build:binary` and run `./hercule service install`.",
    ]);
    // The role line comes first on purpose: it says what install was about to do.
    expect(out).toEqual([
      "Installing the unit for `hercule serve`: this Home holds no runner.json.",
    ]);
    expect(actions).toEqual([]);
  });

  it("refuses a PATH folder every user can write to", async () => {
    const shared = join(home, "shared-bin");
    mkdirSync(shared);
    chmodSync(shared, 0o777);
    expect(await run(["install"], { env: { PATH: `/usr/bin:${shared}` } })).toBe(1);
    expect(err).toEqual([
      `hercule: ${shared} is on the PATH the service runs with, and every user on this machine can write to it, so anyone could put a program there that the service runs. Remove ${shared} from PATH, or run \`chmod o-w ${shared}\`, then run this again.`,
    ]);
    expect(actions).toEqual([]);
  });

  it("refuses a Hercule Home with a line break in its path", async () => {
    const odd = join(home, "odd\nExecStartPre=/bin/sh");
    mkdirSync(odd, { recursive: true });
    expect(await run(["install"], { homeOption: odd })).toBe(1);
    expect(err).toEqual([
      `hercule: The Hercule Home ${JSON.stringify(odd)} has a control character, which a unit file cannot hold. Use a path without one.`,
    ]);
    expect(actions).toEqual([]);
  });

  it("exits 1 with the Supervisor's message when the verb fails", async () => {
    const failing = Layer.succeed(
      Supervisor,
      Supervisor.of({
        uninstallNote: undefined,
        prepare: () => Effect.fail(new ServiceError({ message: "launchd said no." })),
        install: () => Effect.fail(new ServiceError({ message: "launchd said no." })),
        uninstall: Effect.fail(new ServiceError({ message: "launchd said no." })),
        start: Effect.fail(new ServiceError({ message: "launchd said no." })),
        stop: Effect.fail(new ServiceError({ message: "launchd said no." })),
        restart: Effect.fail(new ServiceError({ message: "launchd said no." })),
        readStatus: Effect.fail(new ServiceError({ message: "launchd said no." })),
      }),
    );
    expect(await run(["start"], {}, { supervisor: failing })).toBe(1);
    expect(err).toEqual(["hercule: launchd said no."]);
    expect(out).toEqual([]);
  });

  it("refuses HERCULE_* and non-empty OTEL_EXPORTER_OTLP_ENDPOINT bootstrap variables, allowing empty OTLP", async () => {
    expect(
      await run(["install"], { env: { HERCULE_HOME: home, HERCULE_LOG_LEVEL: "debug" } }),
    ).toBe(1);
    expect(err).toEqual([
      `hercule: HERCULE_LOG_LEVEL is set, and the service reads only ${join(home, "config.toml")}. Put log.level in that file instead, then unset HERCULE_LOG_LEVEL and run this again.`,
    ]);
    expect(actions).toEqual([]);

    err = [];
    expect(
      await run(["install"], {
        env: { HERCULE_HOME: home, OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318" },
      }),
    ).toBe(1);
    expect(err).toEqual([
      `hercule: OTEL_EXPORTER_OTLP_ENDPOINT is set, and the service reads only ${join(home, "config.toml")}. Put telemetry.otlp_endpoint in that file instead, then unset OTEL_EXPORTER_OTLP_ENDPOINT and run this again.`,
    ]);
    expect(actions).toEqual([]);

    err = [];
    expect(
      await run(["install"], { env: { HERCULE_HOME: home, OTEL_EXPORTER_OTLP_ENDPOINT: "" } }),
    ).toBe(0);
    expect(err).toEqual([]);
  });

  it("refuses unparseable or invalid config.toml before reaching the Supervisor", async () => {
    writeFileSync(join(home, "config.toml"), "[data\n");
    expect(await run(["install", "--json"])).toBe(1);
    expect(err).toEqual([
      expect.stringMatching(new RegExp(`^hercule: ${join(home, "config.toml")} `)),
    ]);
    expect(out).toEqual([]);
    expect(actions).toEqual([]);

    err = [];
    writeFileSync(join(home, "config.toml"), 'bind.host = "http://example.com"\n');
    expect(await run(["install"])).toBe(1);
    expect(err[0]).toMatch(new RegExp(`^hercule: bind.host in ${join(home, "config.toml")} `));
    expect(actions).toEqual([]);
  });
});

describe("uninstall", () => {
  it("reports uninstalled unit, absent unit, stopped orphan, and still-running orphan", async () => {
    installed = {
      installed: true,
      running: true,
      pid: 42,
      role: "serve",
      home,
      unitFile: UNIT_FILE,
    };
    expect(await run(["uninstall"])).toBe(0);
    expect(out).toEqual([
      `Uninstalled the Hercule service and deleted ${UNIT_FILE}.`,
      `The logs in ${join(home, "logs")} stay.`,
      "A note about what uninstall leaves.",
    ]);

    out = [];
    actions = [];
    installed = { ...NOT_INSTALLED, unitFile: UNIT_FILE };
    expect(await run(["uninstall"])).toBe(0);
    expect(out).toEqual(["No Hercule service is installed on this machine."]);
    expect(actions).toEqual(["uninstall"]);

    out = [];
    installed = { ...NOT_INSTALLED, running: true, pid: 4242, unitFile: UNIT_FILE };
    expect(await run(["uninstall"])).toBe(0);
    expect(out).toEqual([
      "No Hercule unit file was installed, but a Hercule service was running as pid 4242. It is stopped now.",
    ]);

    out = [];
    installed = { ...NOT_INSTALLED, running: true, pid: 4242, unitFile: UNIT_FILE };
    uninstallLeavesOrphanRunning = true;
    expect(await run(["uninstall"])).toBe(0);
    expect(out).toEqual([
      "No Hercule unit file is installed, but a Hercule service still runs as pid 4242.",
    ]);
  });
});

describe("the other verbs", () => {
  it("runs start, stop, and restart on the Supervisor and prints the status", async () => {
    for (const verb of ["start", "stop", "restart"]) {
      actions = [];
      out = [];
      installed = {
        installed: true,
        running: false,
        pid: null,
        role: "serve",
        home,
        unitFile: UNIT_FILE,
      };
      expect(await run([verb]), verb).toBe(0);
      expect(actions, verb).toEqual([verb]);
      expect(out, verb).toEqual([
        `The Hercule service is installed to run \`hercule serve\` for the Hercule Home ${home}, and is not running.`,
      ]);
    }
  });

  it("status prints the status", async () => {
    expect(await run(["status"])).toBe(0);
    expect(out).toEqual(["No Hercule service is installed on this machine."]);
  });
});

describe("a verb that acts on the unit, inside a session", () => {
  const SESSION_ENV = { PATH: "/usr/bin", HERCULE_SESSION: "1" };
  const ACTING_VERBS = ["start", "stop", "restart", "uninstall"] as const;

  /** Installs the fake unit for the Hercule Home `unitHome`. */
  const installUnitFor = (unitHome: string | null): void => {
    installed = {
      installed: true,
      running: true,
      pid: 42,
      role: "serve",
      home: unitHome,
      unitFile: UNIT_FILE,
    };
  };

  it("refuses acting verbs inside a session when the unit runs another Home or names no Home", async () => {
    for (const verb of ACTING_VERBS) {
      actions = [];
      err = [];
      installUnitFor("/live");
      expect(await run([verb], { homeOption: home, env: SESSION_ENV }), `${verb} other home`).toBe(
        1,
      );
      expect(actions, `${verb} other home`).toEqual([]);
      expect(err, `${verb} other home`).toEqual([
        `hercule: The Hercule service on this machine runs the Hercule Home /live, not ${home}. Inside a session, \`hercule service ${verb}\` may only act on a service whose unit file names the Home it was given, because any other may be the user's live Hercule. Run it outside the session.`,
      ]);

      actions = [];
      err = [];
      installUnitFor(null);
      expect(await run([verb], { homeOption: home, env: SESSION_ENV }), `${verb} no home`).toBe(1);
      expect(actions, `${verb} no home`).toEqual([]);
      expect(err[0], `${verb} no home`).toContain(
        "runs a Hercule Home its unit file does not name",
      );
    }
  });

  it("runs acting verbs inside a session when the unit matches, and outside a session for any Home", async () => {
    for (const verb of ACTING_VERBS) {
      actions = [];
      err = [];
      installUnitFor(home);
      expect(await run([verb], { homeOption: home, env: SESSION_ENV }), `${verb} matching`).toBe(0);
      expect(actions, `${verb} matching`).toEqual([verb]);
      expect(err, `${verb} matching`).toEqual([]);

      actions = [];
      err = [];
      installUnitFor("/live");
      expect(await run([verb], { homeOption: home }), `${verb} outside session`).toBe(0);
      expect(actions, `${verb} outside session`).toEqual([verb]);
    }
  });

  // A missing unit file does not prove that nothing runs: launchd keeps a job
  // whose plist was deleted, and restarts it when it exits, with or without a
  // pid at this moment.
  it("refuses acting verbs inside a session when no unit file is installed, with or without a pid", async () => {
    for (const verb of ACTING_VERBS) {
      actions = [];
      err = [];
      installed = { ...NOT_INSTALLED, running: true, pid: 4242, unitFile: UNIT_FILE };
      expect(await run([verb], { homeOption: home, env: SESSION_ENV }), `${verb} running`).toBe(1);
      expect(actions, `${verb} running`).toEqual([]);
      expect(err[0], `${verb} running`).toContain(
        "No Hercule unit file is installed on this machine, but a Hercule service runs as pid 4242, for a Home that cannot be read.",
      );

      actions = [];
      err = [];
      installed = { ...NOT_INSTALLED, unitFile: UNIT_FILE };
      expect(await run([verb], { homeOption: home, env: SESSION_ENV }), `${verb} stopped`).toBe(1);
      expect(actions, `${verb} stopped`).toEqual([]);
      expect(err, `${verb} stopped`).toEqual([
        `hercule: No Hercule unit file is installed on this machine. Inside a session, \`hercule service ${verb}\` may only act on a service whose unit file names the Home it was given, because any other may be the user's live Hercule. Run it outside the session.`,
      ]);
    }
  });

  it("still reports the status of another Home's unit", async () => {
    installUnitFor("/live");

    expect(await run(["status"], { homeOption: home, env: SESSION_ENV })).toBe(0);
    expect(out).toEqual([
      "The Hercule service runs `hercule serve` for the Hercule Home /live, as pid 42.",
    ]);
  });
});

describe("the --json report", () => {
  /** Runs a verb with `--json`, checks that it succeeded, and returns the parsed JSON. */
  const runForReport = async (
    verb: string,
    request: Partial<ServiceCommandRequest> = {},
  ): Promise<Record<string, unknown>> => {
    expect(await run([verb, "--json"], request)).toBe(0);
    return JSON.parse(out.join("\n")) as Record<string, unknown>;
  };

  // The desktop app reads these fields without importing this package, so a
  // rename must fail here first, and be made in spec 15 section 4 too.
  it("prints exactly the fields spec 15 section 4 lists for every verb", async () => {
    for (const verb of SERVICE_VERBS) {
      out = [];
      err = [];
      const report = await runForReport(verb);
      expect(Object.keys(report).sort(), verb).toEqual([
        "controllerUrl",
        "home",
        "installed",
        "logsDir",
        "pid",
        "role",
        "running",
        "unitFile",
      ]);
    }
  });

  it("resolves controllerUrl and logsDir from unit Home, command Home, wildcard host, env, or bad config", async () => {
    const unitHome = mkdtempSync(join(tmpdir(), "hercule-service-unit-home-"));
    try {
      writeFileSync(join(unitHome, "config.toml"), "bind.port = 5050\n");
      installed = {
        installed: true,
        running: true,
        pid: 42,
        role: "serve",
        home: unitHome,
        unitFile: UNIT_FILE,
      };
      const fromUnit = await runForReport("status");
      expect(fromUnit.home).toBe(unitHome);
      expect(fromUnit.logsDir).toBe(join(unitHome, "logs"));
      expect(fromUnit.controllerUrl).toBe("http://127.0.0.1:5050");
    } finally {
      rmSync(unitHome, { recursive: true, force: true });
    }

    out = [];
    installed = { ...NOT_INSTALLED, unitFile: UNIT_FILE };
    writeFileSync(join(home, "config.toml"), "bind.port = 6060\n");
    const noUnit = await runForReport("status");
    expect(noUnit.home).toBeNull();
    expect(noUnit.logsDir).toBe(join(home, "logs"));
    expect(noUnit.controllerUrl).toBe("http://127.0.0.1:6060");

    out = [];
    rmSync(join(home, "config.toml"));
    installed = {
      installed: true,
      running: false,
      pid: null,
      role: null,
      home: null,
      unitFile: UNIT_FILE,
    };
    const unnamedHome = await runForReport("status");
    expect(unnamedHome.logsDir).toBe(join(home, "logs"));
    expect(unnamedHome.controllerUrl).toBe("http://127.0.0.1:4937");

    out = [];
    installed = { ...NOT_INSTALLED, unitFile: UNIT_FILE };
    writeFileSync(join(home, "config.toml"), 'bind.host = "0.0.0.0"\nbind.port = 8080\n');
    expect((await runForReport("status")).controllerUrl).toBe("http://127.0.0.1:8080");

    out = [];
    rmSync(join(home, "config.toml"));
    const ignoredEnv = await runForReport("status", {
      env: { HERCULE_BIND_HOST: "100.64.0.1", HERCULE_BIND_PORT: "5000" },
    });
    expect(ignoredEnv.controllerUrl).toBe("http://127.0.0.1:4937");

    out = [];
    writeFileSync(join(home, "config.toml"), "[data\n");
    const badConfig = await runForReport("status");
    expect(badConfig.controllerUrl).toBeNull();
    expect(badConfig.logsDir).toBe(join(home, "logs"));
  });
});

describe("describeStatus", () => {
  it("names Hercule when the unit names no role or Home", () => {
    expect(
      describeStatus({
        installed: true,
        running: true,
        pid: 7,
        role: null,
        home: null,
        unitFile: UNIT_FILE,
      }),
    ).toBe("The Hercule service runs Hercule, as pid 7.");
  });
});
