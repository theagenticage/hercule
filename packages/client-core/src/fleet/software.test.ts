import { Struct } from "effect";
import { describe, expect, it } from "vitest";
import type { Harness, HarnessOnRunner, Runner } from "@hercule/contract";
import { PROBED_TOOLCHAINS } from "@hercule/contract";
import { BARE, HARNESSES } from "../providers.testing";
import {
  describeFleetSoftware,
  describeFleetUpdates,
  listMachineTools,
  type FleetSoftware,
  type SoftwareCell,
  type SoftwareRow,
} from "./software";

/**
 * The facts of a runner built before the probed list was reported: it sends
 * no `probedToolchains`, and looked for `git` and `gh` only.
 */
const OLD_FACTS = Struct.omit(BARE.facts!, ["probedToolchains"]);

const TIMEZONE = "UTC";
const TODAY = new Date("2026-11-02T14:00:00.000Z");
const CONTROLLER = "0.4.2";
const CLAUDE = "claude-code/claude-code";

const ATLAS = {
  ...BARE,
  id: "01a06d02-0001-7000-8000-000000000001",
  name: "atlas",
  version: "0.4.2",
};
const MOSS = {
  ...BARE,
  id: "01a06d02-0002-7000-8000-000000000002",
  name: "moss",
  version: "0.4.2",
};

const buildRunner = (base: Runner, overrides: Partial<Runner> = {}): Runner => ({
  ...base,
  ...overrides,
});

const onMachine = (runner: Runner, overrides: Partial<HarnessOnRunner> = {}): HarnessOnRunner => ({
  runnerId: runner.id,
  installed: true,
  version: "2.1.90",
  versionVerdict: "ok",
  ...overrides,
});

/** Returns the shipped harnesses with Claude Code changed by `overrides`. */
const withClaude = (overrides: Partial<Harness>): readonly Harness[] =>
  HARNESSES.map((harness) => (harness.id === CLAUDE ? { ...harness, ...overrides } : harness));

const describeGrid = (
  runners: readonly Runner[],
  harnesses: readonly Harness[] = HARNESSES,
  controllerVersion = CONTROLLER,
): FleetSoftware => describeFleetSoftware(runners, harnesses, controllerVersion, TIMEZONE, TODAY);

const findRow = (grid: FleetSoftware, key: string): SoftwareRow => {
  const row = grid.groups.flatMap((group) => group.rows).find((candidate) => candidate.key === key);
  if (row === undefined) throw new Error(`no row ${key}`);
  return row;
};

const kindsOf = (row: SoftwareRow): readonly SoftwareCell["kind"][] =>
  row.cells.map((cell) => cell.kind);

type LatestRelease = Harness["latestRelease"];

/** A harness whose latest release has not been read yet. */
const NOT_READ: LatestRelease = { lastGoodRead: null, error: null };

/** Builds a latest release whose last good read was at 09:00, with the error of a later failed read if any. */
const buildRelease = (version: string, error: string | null = null): LatestRelease => ({
  lastGoodRead: { version, checkedAt: "2026-11-02T09:00:00.000Z" },
  error,
});

const successfulRelease = buildRelease("2.1.90");

describe("describeFleetSoftware columns, groups, and Latest", () => {
  it("builds columns in fleet order without retired machines, lists runner/harnesses/toolchains, and handles empty fleets", () => {
    const retired = buildRunner(MOSS, { lifecycle: "retired" });
    const away = buildRunner(ATLAS, { connectivity: "unreachable" });
    const later = buildRunner(MOSS, { id: "01a06d02-0003-7000-8000-000000000003", name: "later" });

    expect(describeGrid([later, retired, away]).columns).toEqual([
      { runnerId: away.id, name: "atlas", isAway: true },
      { runnerId: later.id, name: "later", isAway: false },
    ]);

    const { groups } = describeGrid([ATLAS]);
    expect(groups.map((group) => group.name)).toEqual(["Harnesses", "Toolchains"]);
    expect(groups[0]!.rows.map((row) => row.key)).toEqual([
      "runner",
      ...HARNESSES.map((harness) => harness.id),
    ]);
    expect(groups[0]!.rows[0]!.name).toBe("Hercule runner");
    expect(groups[1]!.rows.map((row) => row.key)).toEqual([...PROBED_TOOLCHAINS]);

    const empty = describeGrid([]);
    expect(empty.columns).toEqual([]);
    expect(findRow(empty, "runner").cells).toEqual([]);
  });

  it("formats Latest column for unchecked, successful, failed-with-last-good, failed-only, runner, and toolchain rows", () => {
    const latestOf = (release: LatestRelease) =>
      findRow(describeGrid([ATLAS], withClaude({ latestRelease: release })), CLAUDE).latest;

    expect(latestOf(NOT_READ)).toEqual({
      text: "Not checked yet",
      tone: "muted",
      note: null,
      tooltip: null,
    });
    expect(latestOf(successfulRelease)).toEqual({
      text: "2.1.90",
      tone: "ink",
      note: null,
      tooltip: null,
    });
    expect(latestOf(buildRelease("2.1.90", "GitHub answered 503"))).toEqual({
      text: "2.1.90",
      tone: "ink",
      note: "checked 09:00",
      tooltip: "The last check for a newer release failed. GitHub answered 503.",
    });
    expect(latestOf({ ...successfulRelease, error: "Timed out." }).tooltip).toBe(
      "The last check for a newer release failed. Timed out.",
    );
    expect(latestOf({ lastGoodRead: null, error: "No network" })).toEqual({
      text: "Not checked yet",
      tone: "muted",
      note: null,
      tooltip: "No release read yet: the last check failed. No network.",
    });
    expect(findRow(describeGrid([ATLAS]), "runner").latest).toEqual({
      text: CONTROLLER,
      tone: "ink",
      note: null,
      tooltip: null,
    });
    expect(findRow(describeGrid([ATLAS]), "git").latest).toEqual({
      text: "Not tracked",
      tone: "faint",
      note: null,
      tooltip: "Hercule does not follow this tool's releases yet.",
    });
  });
});

describe("describeFleetSoftware cells", () => {
  const cellsOf = (
    entries: readonly (HarnessOnRunner | undefined)[],
    latest: string | null = "2.1.90",
  ): readonly SoftwareCell[] => {
    const runners = [ATLAS, MOSS];
    const harnesses = withClaude({
      runners: entries.filter((entry) => entry !== undefined),
      latestRelease: latest === null ? NOT_READ : buildRelease(latest),
    });
    return findRow(describeGrid(runners, harnesses), CLAUDE).cells;
  };

  it("classifies harness cells across latest/older, numeric semver, below-floor, install state, unordered versions, failed reads, and away", () => {
    const compared = cellsOf([
      onMachine(ATLAS, { version: "2.1.90" }),
      onMachine(MOSS, { version: "2.1.89" }),
    ]);
    expect(compared.map((cell) => cell.kind)).toEqual(["latest", "older"]);
    expect(compared.map((cell) => cell.text)).toEqual(["2.1.90", "2.1.89"]);
    expect(cellsOf([onMachine(ATLAS, { version: "2.2.0" })])[0]!.kind).toBe("latest");
    expect(cellsOf([onMachine(ATLAS, { version: "2.1.9" })], "2.1.10")[0]!.kind).toBe("older");

    const [atlas, moss] = cellsOf(
      [
        onMachine(ATLAS, { version: "1.0.0", versionVerdict: "below-floor" }),
        onMachine(MOSS, { version: "9.0.0", versionVerdict: "below-floor" }),
      ],
      "2.1.90",
    );
    expect(atlas).toMatchObject({
      kind: "below-floor",
      text: "1.0.0",
      tooltip: "Too old for this Hercule: update it",
    });
    expect(moss!.kind).toBe("below-floor");

    const missing = cellsOf([onMachine(ATLAS, { installed: false, version: null })]);
    expect(missing.map((cell) => cell.kind)).toEqual(["not-installed", "not-installed"]);
    expect(missing[0]!.text).toBe("Not installed");

    expect(cellsOf([onMachine(ATLAS, { version: null })])[0]).toMatchObject({
      kind: "unknown-version",
      text: "Installed",
      tooltip: "The version of this tool is not known yet.",
    });

    expect(cellsOf([onMachine(ATLAS)], null)[0]!.kind).toBe("version");
    expect(cellsOf([onMachine(ATLAS)], "edge")[0]!.kind).toBe("version");
    expect(cellsOf([onMachine(ATLAS, { version: "2.43" })])[0]!.kind).toBe("version");

    const failedRead = withClaude({
      runners: [onMachine(ATLAS, { version: "2.1.80" })],
      latestRelease: buildRelease("2.1.90", "offline"),
    });
    expect(kindsOf(findRow(describeGrid([ATLAS], failedRead), CLAUDE))).toEqual(["older"]);

    const away = buildRunner(MOSS, { connectivity: "offline" });
    const withAway = withClaude({ runners: [onMachine(ATLAS), onMachine(away)] });
    expect(
      findRow(describeGrid([ATLAS, away], withAway), CLAUDE).cells.map((c) => c.isAway),
    ).toEqual([false, true]);
  });

  it("classifies runner cells against the controller version including prereleases, unknown, and unordered versions", () => {
    const kinds = (versions: readonly (string | null)[], controller = CONTROLLER) => {
      const runners = versions.map((version, index) =>
        buildRunner(ATLAS, { id: `01a06d02-000${String(index)}-7000-8000-000000000001`, version }),
      );
      return kindsOf(findRow(describeGrid(runners, [], controller), "runner"));
    };

    expect(kinds(["0.4.2", "0.4.1", "0.5.0", "0.10.0"], "0.4.2")).toEqual([
      "latest",
      "older",
      "latest",
      "latest",
    ]);
    expect(kinds(["0.4.2-rc.1"])).toEqual(["older"]);
    expect(kinds([null, "dev"])).toEqual(["unknown-version", "version"]);
    expect(kinds(["0.4.2"], "edge")).toEqual(["version"]);
  });

  it("classifies toolchain cells for current runners, old runners without probedToolchains, missing tools, and missing facts", () => {
    const withTools = (base: Runner, tools: readonly { name: string; version: string }[]): Runner =>
      buildRunner(base, {
        facts: { ...BARE.facts!, toolchains: tools.map((tool) => ({ ...tool, path: "/bin/x" })) },
      });

    const grid = describeGrid([
      withTools(ATLAS, [{ name: "node", version: "24.1.0" }]),
      withTools(MOSS, [{ name: "node", version: "18.0.0" }]),
    ]);
    expect(findRow(grid, "node").cells.map((cell) => [cell.kind, cell.text])).toEqual([
      ["version", "24.1.0"],
      ["version", "18.0.0"],
    ]);
    for (const row of grid.groups[1]!.rows) {
      for (const cell of row.cells) expect(["older", "latest"]).not.toContain(cell.kind);
    }

    const OLD = buildRunner(ATLAS, {
      facts: {
        ...OLD_FACTS,
        toolchains: [{ name: "git", version: "2.51.0", path: "/bin/git" }],
      },
    });
    const OLD_FOUND_BOTH = buildRunner(ATLAS, {
      facts: {
        ...OLD_FACTS,
        toolchains: [
          { name: "git", version: "2.51.0", path: "/bin/git" },
          { name: "gh", version: "2.80.0", path: "/bin/gh" },
        ],
      },
    });

    const oldGrid = describeGrid([OLD_FOUND_BOTH]);
    const others = PROBED_TOOLCHAINS.filter((name) => name !== "git" && name !== "gh");
    expect(kindsOf(findRow(oldGrid, "git"))).toEqual(["version"]);
    expect(kindsOf(findRow(oldGrid, "gh"))).toEqual(["version"]);
    for (const name of others) expect(kindsOf(findRow(oldGrid, name))).toEqual(["not-probed"]);
    expect(others).toHaveLength(10);
    expect(findRow(oldGrid, "node").cells[0]).toEqual({
      kind: "not-probed",
      text: "Unknown",
      tooltip: "This machine's runner is too old to look for node. Update it to see it.",
      isAway: false,
    });

    expect(kindsOf(findRow(describeGrid([OLD]), "gh"))).toEqual(["not-installed"]);

    const oldFoundNode = describeGrid([
      buildRunner(ATLAS, {
        facts: {
          ...OLD_FACTS,
          toolchains: [{ name: "node", version: "24.1.0", path: "/bin/node" }],
        },
      }),
    ]);
    expect(findRow(oldFoundNode, "node").cells[0]).toMatchObject({
      kind: "version",
      text: "24.1.0",
    });

    const mixedGrid = describeGrid([OLD, withTools(MOSS, [{ name: "node", version: "24.1.0" }])]);
    const ZED = withTools(
      buildRunner(MOSS, { id: "01a06d02-0003-7000-8000-000000000003", name: "zed" }),
      [],
    );
    expect(findRow(mixedGrid, "node").detail.versions).toEqual([
      { text: "24.1.0", machines: ["moss"] },
      { text: "Not looked for", machines: ["atlas"] },
    ]);
    expect(findRow(describeGrid([OLD, MOSS, ZED]), "node").detail.versions).toEqual([
      { text: "Not looked for", machines: ["atlas"] },
      { text: "Not installed", machines: ["moss", "zed"] },
    ]);

    const lacking = describeGrid([withTools(ATLAS, [{ name: "git", version: "2.51.0" }]), MOSS]);
    expect(kindsOf(findRow(lacking, "git"))).toEqual(["version", "not-installed"]);
    expect(kindsOf(findRow(lacking, "gh"))).toEqual(["not-installed", "not-installed"]);

    const noFacts = describeGrid([buildRunner(ATLAS, { facts: null })]);
    expect(kindsOf(findRow(noFacts, "git"))).toEqual(["not-probed"]);
    expect(findRow(noFacts, "git").cells[0]).toMatchObject({
      text: "Unknown",
      tooltip: "This machine has not reported its tools yet.",
    });
    expect(findRow(noFacts, "git").detail.versions).toEqual([
      { text: "Not looked for", machines: ["atlas"] },
    ]);
  });
});

describe("describeFleetSoftware detail", () => {
  it("formats descriptions, latest release lines, and grouped machine versions", () => {
    const stranger: Harness = { ...HARNESSES[0]!, id: "acme/acme", displayName: "Acme" };
    const antigravity: Harness = {
      ...HARNESSES[0]!,
      id: "antigravity/antigravity",
      displayName: "Antigravity",
    };
    const descGrid = describeGrid([ATLAS], [...HARNESSES, stranger, antigravity]);
    expect(findRow(descGrid, CLAUDE).detail.description).toBe("Runs Claude models.");
    expect(findRow(descGrid, "antigravity/antigravity").detail.description).toBe(
      "Runs the models of a Google subscription.",
    );
    expect(findRow(descGrid, "runner").detail.description).toBe("Hosts the sessions on a machine.");
    expect(findRow(descGrid, "git").detail.description).toBe("Every workspace is a git checkout.");
    expect(findRow(descGrid, "acme/acme").detail.description).toBeNull();

    const line = (release: LatestRelease) =>
      findRow(describeGrid([ATLAS], withClaude({ latestRelease: release })), CLAUDE).detail
        .latestLine;
    expect(line(successfulRelease)).toBe("Latest release 2.1.90, checked 09:00.");
    expect(line(NOT_READ)).toBe("Not checked yet.");
    expect(line(buildRelease("2.1.90", "offline"))).toBe(
      "Latest release 2.1.90, checked 09:00. The last check for a newer release failed. offline.",
    );
    expect(line({ lastGoodRead: null, error: "Could not reach the npm registry." })).toBe(
      "No release read yet: the last check failed. Could not reach the npm registry.",
    );
    const baseGrid = describeGrid([ATLAS]);
    expect(findRow(baseGrid, "runner").detail.latestLine).toBe(
      "Latest release 0.4.2, this controller's version: a runner updates to its controller's version.",
    );
    expect(findRow(baseGrid, "git").detail.latestLine).toBe(
      "Hercule does not follow this tool's releases yet.",
    );

    const names = ["a", "b", "c", "d", "e", "f"];
    const runners = names.map((name, index) =>
      buildRunner(ATLAS, { id: `01a06d02-000${String(index)}-7000-8000-000000000001`, name }),
    );
    const versions = ["2.1.9", "2.1.10", "2.1.9", "weird", null, null];
    const harnesses = withClaude({
      runners: runners.map((runner, index) =>
        onMachine(runner, {
          installed: index !== 5,
          version: versions[index] ?? null,
        }),
      ),
    });
    expect(findRow(describeGrid(runners, harnesses), CLAUDE).detail.versions).toEqual([
      { text: "2.1.10", machines: ["b"] },
      { text: "2.1.9", machines: ["a", "c"] },
      { text: "weird", machines: ["d"] },
      { text: "Installed", machines: ["e"] },
      { text: "Not installed", machines: ["f"] },
    ]);
    expect(findRow(describeGrid([]), CLAUDE).detail.versions).toEqual([]);
  });
});

describe("describeFleetUpdates", () => {
  const harnessesFor = (runner: Runner, entry: Partial<HarnessOnRunner>): readonly Harness[] =>
    withClaude({
      runners: [onMachine(runner, entry)],
      latestRelease: successfulRelease,
    });

  const updatesOf = (runner: Runner, harnesses: readonly Harness[]): string | undefined =>
    describeFleetUpdates([runner], harnesses, CONTROLLER)[runner.id];

  it("counts older runner and harnesses, matches grid, ignores toolchains/unknown/uninstalled/retired", () => {
    const old = buildRunner(ATLAS, { version: "0.4.1" });
    const oldHarnesses = harnessesFor(old, { version: "2.1.89" });

    expect(updatesOf(old, oldHarnesses)).toBe("2 updates");
    expect(updatesOf(old, harnessesFor(old, { version: "2.1.90" }))).toBe("1 update");
    expect(updatesOf(ATLAS, harnessesFor(ATLAS, { version: "2.1.89" }))).toBe("1 update");
    expect(updatesOf(ATLAS, harnessesFor(ATLAS, { version: "2.2.0" }))).toBeUndefined();
    expect(updatesOf(ATLAS, HARNESSES)).toBeUndefined();
    expect(
      updatesOf(ATLAS, harnessesFor(ATLAS, { version: "1.0.0", versionVerdict: "below-floor" })),
    ).toBe("1 update");

    const unknown = buildRunner(ATLAS, {
      version: null,
      facts: { ...BARE.facts!, toolchains: [{ name: "git", version: "1.0.0", path: "/bin/git" }] },
    });
    expect(updatesOf(unknown, harnessesFor(unknown, { version: null }))).toBeUndefined();
    expect(updatesOf(unknown, harnessesFor(unknown, { version: "2.43" }))).toBeUndefined();
    expect(
      updatesOf(unknown, harnessesFor(unknown, { installed: false, version: null })),
    ).toBeUndefined();

    const grid = describeGrid([old], oldHarnesses);
    const olderRows = grid.groups
      .flatMap((group) => group.rows)
      .filter((row) => row.cells[0]!.kind === "older");
    expect(updatesOf(old, oldHarnesses)).toBe(`${String(olderRows.length)} updates`);

    const retired = buildRunner(MOSS, { version: "0.4.1", lifecycle: "retired" });
    const current = buildRunner(MOSS, {
      id: "01a06d02-0003-7000-8000-000000000003",
      name: "current",
    });
    const fleetHarnesses = withClaude({
      runners: [onMachine(old, { version: "2.1.89" }), onMachine(current), onMachine(retired)],
      latestRelease: successfulRelease,
    });
    expect(describeFleetUpdates([old, retired, current], fleetHarnesses, CONTROLLER)).toEqual({
      [old.id]: "2 updates",
    });
  });
});

describe("listMachineTools", () => {
  const withTools = (names: readonly string[]): Runner =>
    buildRunner(ATLAS, {
      facts: {
        ...BARE.facts!,
        toolchains: names.map((name) => ({ name, version: `${name}-1`, path: `/bin/${name}` })),
      },
    });

  it("lists reported tools in order, names missing probed tools, handles old runners and missing facts", () => {
    const partial = listMachineTools(
      withTools(PROBED_TOOLCHAINS.filter((name) => name !== "terraform" && name !== "dotnet")),
    );
    expect(partial.tools.map((tool) => tool.name)).toEqual(
      PROBED_TOOLCHAINS.filter((name) => name !== "terraform" && name !== "dotnet"),
    );
    expect(partial.tools[0]).toEqual({ name: "git", version: "git-1" });
    expect(partial.notInstalledText).toBe("Not installed: terraform, dotnet");
    expect(partial.notProbedText).toBeNull();

    expect(
      listMachineTools(withTools(["zig", "node", "deno", "git"])).tools.map((tool) => tool.name),
    ).toEqual(["zig", "node", "deno", "git"]);
    expect(listMachineTools(withTools(PROBED_TOOLCHAINS)).notInstalledText).toBeNull();

    const old = buildRunner(ATLAS, {
      facts: {
        ...OLD_FACTS,
        toolchains: [
          { name: "git", version: "2.51.0", path: "/bin/git" },
          { name: "gh", version: "2.80.0", path: "/bin/gh" },
        ],
      },
    });
    expect(listMachineTools(old)).toEqual({
      tools: [
        { name: "git", version: "2.51.0" },
        { name: "gh", version: "2.80.0" },
      ],
      notInstalledText: null,
      notProbedText:
        "This runner is too old to look for node, pnpm, bun, go, rustc, python3, uv, docker, terraform, dotnet: update it to see them.",
    });

    expect(listMachineTools(buildRunner(ATLAS, { facts: null }))).toEqual({
      tools: [],
      notInstalledText: null,
      notProbedText: null,
    });
  });
});
