import { describe, expect, it } from "vitest";
import type { Harness, Runner, RunnerFacts } from "@hercule/contract";
import {
  ANTHROPIC_IDENTITY,
  BARE,
  HARNESSES,
  OPENAI_IDENTITY,
  PROVIDERS,
  WITH_CLAUDE,
  ZAI_IDENTITY,
  buildProviderAccount,
  buildSnapshot,
} from "../providers.testing";
import {
  changeRunnerLabels,
  describeMachinePage,
  formatDiskLimit,
  listMachineAccounts,
  listMachineHarnesses,
  parseDiskLimit,
  parseSessionCap,
  validateRunnerLabel,
  type MachinePage,
  type OfflineBanner,
} from "./machine-page";
import type { SessionCountsByRunner } from "./fleet";

const GIB = 1024 ** 3;
const TIMEZONE = "UTC";
const TODAY = new Date("2026-11-02T14:00:00.000Z");

const buildFacts = (over: Partial<RunnerFacts> = {}): RunnerFacts => ({
  ...BARE.facts!,
  os: "darwin",
  arch: "arm64",
  totalMemoryBytes: 64 * GIB,
  ...over,
});

/** Describes the page of `BARE` with the changes `overrides` make, as the controller of `controllerVersion` shows it. */
const describePage = (
  overrides: Partial<Runner> = {},
  counts: Partial<SessionCountsByRunner[string]> = {},
  controllerVersion = BARE.version ?? "0.4.2",
  localRunnerId: string | null = null,
): MachinePage => {
  const runner = { ...BARE, name: "atlas", ...overrides };
  return describeMachinePage(
    runner,
    { [runner.id]: { running: 0, waiting: 0, waitingThreads: 0, openThreads: 0, ...counts } },
    controllerVersion,
    localRunnerId,
    TIMEZONE,
    TODAY,
  );
};

/** Names what the page draws between its head and its instruments, in order, where it draws it. */
const placeItems = ({ beforeCapacity, capacityTop }: MachinePage) => ({
  beforeCapacity: beforeCapacity.map((item) => item.kind),
  capacityTop: capacityTop.map((item) => item.kind),
});

const readText = (parts: readonly { readonly text: string }[]): string =>
  parts.map((part) => part.text).join("");

describe("describeMachinePage head", () => {
  it("formats machine identity, OS names (including Object prototype keys), memory, disk, and missing facts", () => {
    expect(describePage().head).toMatchObject({
      name: "atlas",
      kind: "desktop",
      status: { tone: "online", label: "Online" },
    });

    expect(describePage().head.facts).toEqual(["macOS", "arm64", "64 GB memory"]);
    expect(
      describePage({
        facts: buildFacts({ os: "linux", arch: "x64", totalMemoryBytes: 32 * GIB }),
      }).head.facts,
    ).toEqual(["Linux", "x64", "32 GB memory"]);
    expect(describePage({ facts: buildFacts({ os: "win32" }) }).head.facts[0]).toBe("Windows");
    for (const os of ["freebsd", "__proto__", "constructor", "toString", "hasOwnProperty"]) {
      expect(describePage({ facts: buildFacts({ os }) }).head.facts[0], os).toBe(os);
    }

    expect(
      describePage({ facts: buildFacts({ totalMemoryBytes: 15.6 * GIB }) }).head.facts[2],
    ).toBe("16 GB memory");
    expect(describePage({ facts: buildFacts({ diskTotalBytes: 1000e9 }) }).head.facts).toEqual([
      "macOS",
      "arm64",
      "64 GB memory",
      "1,000 GB disk",
    ]);
    expect(describePage({ facts: buildFacts({ diskTotalBytes: 245.4e9 }) }).head.facts[3]).toBe(
      "245 GB disk",
    );
    expect(describePage({ facts: buildFacts({ diskTotalBytes: 64.2e9 }) }).head.facts[3]).toBe(
      "64.2 GB disk",
    );
    expect(describePage({ facts: null }).head.facts).toEqual([]);
  });

  it("formats runner version and update availability across semver, build metadata, prereleases, and unordered versions", () => {
    const updateText = (runner: string, controller: string) =>
      describePage({ version: runner }, {}, controller).head.runner?.updateText;

    expect(describePage({ version: "0.4.1" }, {}, "0.4.1").head.runner).toEqual({
      text: "Runner 0.4.1",
      updateText: null,
    });
    expect(describePage({ version: null }).head.runner).toBeNull();

    for (const controller of ["0.9.4", "0.10.0", "1.0.0"]) {
      expect(updateText("0.9.3", controller), controller).toBe("update available");
    }
    expect(updateText("0.10.0", "0.9.3")).toBeNull();
    expect(updateText("0.9.3", "0.9.3")).toBeNull();
    expect(updateText("0.9.4", "0.9.3")).toBeNull();
    expect(updateText("0.1.0+aaaaaaaaa", "0.1.0+bbbbbbbbb")).toBeNull();
    expect(updateText("0.1.0+aaaaaaaaa", "0.1.1+bbbbbbbbb")).toBe("update available");
    expect(updateText("0.9.3-rc.1", "0.9.3")).toBe("update available");
    expect(updateText("0.9.3", "0.9.3-rc.1")).toBeNull();
    expect(updateText("0.9.3-rc.1", "0.9.3-rc.2")).toBe("update available");
    expect(updateText("0.9.2", "edge")).toBeNull();
    expect(updateText("edge", "0.9.2")).toBeNull();
  });
});

describe("describeMachinePage top", () => {
  const line = (overrides: Partial<Runner> = {}, counts = {}) => {
    const [item] = describePage(overrides, counts).capacityTop;
    if (item?.kind !== "room") throw new Error("expected a room line");
    return item.line;
  };
  const banner = (overrides: Partial<Runner> = {}, openThreads = 0) => {
    const [item] = describePage(
      { connectivity: "offline", lastSeenAt: "2026-11-02T09:12:00.000Z", ...overrides },
      { openThreads },
    ).beforeCapacity;
    if (item?.kind !== "banner") throw new Error("expected a banner");
    return item.banner;
  };
  const readBanner = (offline: OfflineBanner) => `${offline.headline} ${readText(offline.detail)}`;

  it("formats room line across available capacity, full cap, waiting sessions, low disk, and draining", () => {
    expect(line({ maxConcurrentSessions: 16 }, { running: 12 })).toEqual([
      { text: "Room for ", kind: "plain" },
      { text: "4", kind: "number" },
      { text: " more, under its cap of 16", kind: "plain" },
    ]);
    expect(readText(line({ maxConcurrentSessions: 16 }, { running: 16 }))).toBe(
      "No room: it runs its cap of 16 sessions",
    );
    expect(readText(line({ maxConcurrentSessions: 1 }, { running: 1 }))).toBe(
      "No room: it runs its cap of 1 session",
    );
    expect(readText(line({ maxConcurrentSessions: 16 }, { running: 10, waiting: 2 }))).toBe(
      "Room for 4 more, under its cap of 16",
    );
    expect(readText(line({ maxConcurrentSessions: 16 }, { running: 12, waiting: 5 }))).toBe(
      "No room: 12 running and 5 waiting sessions take its cap of 16",
    );
    expect(readText(line({ maxConcurrentSessions: 1 }, { running: 0, waiting: 1 }))).toBe(
      "No room: 0 running and 1 waiting session take its cap of 1",
    );

    const lowDisk = { diskFreeBytes: 5 * GIB, availableMemoryBytes: 8 * GIB };
    expect(readText(line({ metrics: lowDisk }))).toBe(
      "No room: its disk is below its limit, so it takes no new sessions",
    );
    expect(readText(line({ lifecycle: "draining" }))).toBe("No room: it takes no new sessions");
    expect(readText(line({ lifecycle: "draining", metrics: lowDisk }))).toBe(
      "No room: its disk is below its limit, so it takes no new sessions",
    );
  });

  it("places offline banners, exited problems, and folder problems in the right slots", () => {
    for (const connectivity of ["offline", "unreachable"] as const) {
      expect(placeItems(describePage({ connectivity })), connectivity).toEqual({
        beforeCapacity: ["banner"],
        capacityTop: [],
      });
    }

    const EXITED: Runner["problems"] = [
      {
        kind: "exited",
        since: "2026-11-02T09:12:00.000Z",
        error: "Could not listen on port 4939.",
      },
    ];
    expect(placeItems(describePage({ connectivity: "offline", problems: EXITED }))).toEqual({
      beforeCapacity: ["problems"],
      capacityTop: [],
    });

    const exitedText = (localRunnerId: string | null) => {
      const [item] = describePage(
        { connectivity: "offline", problems: EXITED },
        {},
        "0.4.2",
        localRunnerId,
      ).beforeCapacity;
      if (item?.kind !== "problems") throw new Error("expected the problem blocks");
      return item.blocks[0]?.kind === "exited" ? item.blocks[0].text : "";
    };
    expect(exitedText(BARE.id)).toContain("Hercule keeps starting it again.");
    expect(exitedText(null)).not.toContain("keeps starting");

    const FOLDER: Runner["problems"] = [
      {
        kind: "folderNotRemoved",
        since: "2026-11-02T09:00:00.000Z",
        path: "/home/mara/.hercule/runner/scratch/01a1c4f9",
        reason: "It holds folders owned by root, such as bin/Debug.",
        fix: null,
      },
    ];
    expect(placeItems(describePage({ connectivity: "offline", problems: FOLDER }))).toEqual({
      beforeCapacity: ["problems", "banner"],
      capacityTop: [],
    });
    expect(placeItems(describePage({ problems: FOLDER }))).toEqual({
      beforeCapacity: [],
      capacityTop: ["room", "problems"],
    });
    expect(placeItems(describePage())).toEqual({
      beforeCapacity: [],
      capacityTop: ["room"],
    });
  });

  it("formats the offline banner with thread counts, code span, and missing lastSeenAt", () => {
    expect(readBanner(banner({}, 3))).toBe(
      "atlas has not been heard from since 09:12. It may be asleep, off the network, or without power. Its 3 threads can carry on once it is back, and work waiting for it starts then. If it does not come back by itself, start Hercule on it again: hercule service start. What you see below is from 09:12.",
    );
    expect(banner({}, 3).detail.filter((part) => part.kind === "code")).toEqual([
      { text: "hercule service start", kind: "code" },
    ]);
    expect(readBanner(banner({}, 1))).toContain("Its 1 thread can carry on");

    const zeroText = readBanner(banner({}, 0));
    expect(zeroText).not.toContain("thread");
    expect(zeroText).toContain("without power. If it does not come back by itself");

    expect(readBanner(banner({ lastSeenAt: null }))).toBe(
      "atlas has not been heard from. It may be asleep, off the network, or without power. If it does not come back by itself, start Hercule on it again: hercule service start.",
    );
  });
});

describe("listMachineHarnesses", () => {
  const withRunners = (runners: Harness["runners"]): Harness[] => [
    { ...HARNESSES[0]!, runners },
    { ...HARNESSES[1]!, runners: [] },
  ];
  const entry = (overrides: Partial<Harness["runners"][number]>): Harness["runners"][number] => ({
    runnerId: BARE.id,
    installed: true,
    version: "2.1.0",
    versionVerdict: "ok",
    ...overrides,
  });

  it("lists machine harnesses with version, install state, runner filtering, and version verdict notes", () => {
    const rows = listMachineHarnesses(withRunners([entry({})]), BARE.id);
    expect(
      rows.map(({ name, versionText, isInstalled }) => [name, versionText, isInstalled]),
    ).toEqual([
      ["Claude Code", "2.1.0", true],
      ["Codex", "Not installed", false],
    ]);

    expect(
      listMachineHarnesses(withRunners([entry({ version: null })]), BARE.id)[0]?.versionText,
    ).toBe("Installed");
    expect(
      listMachineHarnesses(
        withRunners([entry({ runnerId: "other", version: "9.9.9" })]),
        BARE.id,
      )[0],
    ).toMatchObject({ isInstalled: false, versionText: "Not installed" });

    const below = listMachineHarnesses(
      withRunners([entry({ versionVerdict: "below-floor" })]),
      BARE.id,
    )[0];
    const above = listMachineHarnesses(
      withRunners([entry({ versionVerdict: "above-tested-max" })]),
      BARE.id,
    )[0];
    const ok = listMachineHarnesses(withRunners([entry({})]), BARE.id)[0];
    const unknown = listMachineHarnesses(
      withRunners([entry({ versionVerdict: "unknown" })]),
      BARE.id,
    )[0];
    const missing = listMachineHarnesses(
      withRunners([entry({ installed: false, version: null, versionVerdict: "below-floor" })]),
      BARE.id,
    )[0];

    expect(below?.note).toEqual({ text: "Too old for this Hercule: update it", tone: "fail" });
    expect(above?.note).toEqual({
      text: "Newer than this Hercule was tested with",
      tone: "muted",
    });
    expect([ok?.note, unknown?.note, missing?.note]).toEqual([null, null, null]);
  });
});

describe("listMachineAccounts", () => {
  const list = (runner: Runner, accounts: ReturnType<typeof buildProviderAccount>[]) =>
    listMachineAccounts(runner, accounts, PROVIDERS, HARNESSES);

  it("reports sign-in state, harness availability, adapter support, offline state, and account filtering", () => {
    expect(list(WITH_CLAUDE, [buildProviderAccount(ANTHROPIC_IDENTITY)])[0]).toMatchObject({
      name: "Anthropic",
      harnessName: "Claude Code",
      text: "Not signed in",
      tone: "you",
      canSignIn: true,
    });

    expect(
      list(WITH_CLAUDE, [
        buildProviderAccount(
          ANTHROPIC_IDENTITY,
          [buildSnapshot({ runnerId: WITH_CLAUDE.id })],
          [{ runnerId: WITH_CLAUDE.id }],
        ),
      ])[0],
    ).toMatchObject({
      text: "Signed in as rogier@example.com",
      tone: "muted",
      canSignIn: false,
    });

    expect(list(BARE, [buildProviderAccount(ANTHROPIC_IDENTITY)])[0]).toMatchObject({
      text: "Needs Claude Code on this machine",
      tone: "faint",
      canSignIn: false,
    });

    expect(
      list(WITH_CLAUDE, [
        buildProviderAccount(
          ANTHROPIC_IDENTITY,
          [buildSnapshot({ runnerId: WITH_CLAUDE.id, harnessVersion: "2.0.1" })],
          [{ runnerId: WITH_CLAUDE.id, state: "harness-too-old" }],
        ),
      ])[0],
    ).toMatchObject({
      text: "Claude Code 2.0.1 is too old",
      tone: "faint",
      canSignIn: false,
    });

    const noAdapter = { ...WITH_CLAUDE, facts: { ...WITH_CLAUDE.facts!, adapters: [] } };
    expect(list(noAdapter, [buildProviderAccount(ANTHROPIC_IDENTITY)])[0]).toMatchObject({
      text: "moss runs a Hercule build that cannot run Claude Code.",
      canSignIn: false,
    });

    expect(
      list({ ...WITH_CLAUDE, connectivity: "offline" }, [
        buildProviderAccount(ANTHROPIC_IDENTITY),
      ])[0],
    ).toMatchObject({ text: "Not signed in", tone: "faint", canSignIn: false });

    const filtered = list(WITH_CLAUDE, [
      buildProviderAccount(OPENAI_IDENTITY),
      buildProviderAccount(ZAI_IDENTITY),
      buildProviderAccount(ANTHROPIC_IDENTITY),
    ]);
    expect(filtered.map((row) => row.name)).toEqual(["OpenAI", "Anthropic"]);
  });
});

describe("machine page parsers and label helpers", () => {
  it("parses and validates session caps", () => {
    expect(parseSessionCap("8")).toEqual({ value: 8 });
    expect(parseSessionCap(" 16 ")).toEqual({ value: 16 });
    for (const text of ["0", "", "many", "2.5", "-3", "1e3", "99999999999999999999"]) {
      expect(parseSessionCap(text), text).toEqual({
        refusal: "The session cap must be a whole number of 1 or more, such as 8.",
      });
    }
  });

  it("parses and formats disk limits", () => {
    expect(parseDiskLimit("10")).toEqual({ value: 10_000_000_000 });
    expect(parseDiskLimit("12.5")).toEqual({ value: 12_500_000_000 });
    expect(parseDiskLimit(" 0.1 ")).toEqual({ value: 100_000_000 });
    for (const text of ["0", "0.0", "", "lots", "1.25", "1,5", "-2", "+2", "1e3"]) {
      expect(parseDiskLimit(text), text).toHaveProperty("refusal");
    }

    expect(formatDiskLimit(10 * GIB)).toBe("10.7");
    expect(formatDiskLimit(50_000_000_000)).toBe("50");
    expect(formatDiskLimit(12_500_000_000)).toBe("12.5");
    expect(parseDiskLimit(formatDiskLimit(12_500_000_000))).toEqual({ value: 12_500_000_000 });
    expect(parseDiskLimit(formatDiskLimit(10 * GIB))).not.toEqual({ value: 10 * GIB });
  });

  it("adds, removes, and validates runner labels", () => {
    expect(changeRunnerLabels(["gpu"], { kind: "add", label: "fast" })).toEqual(["gpu", "fast"]);
    expect(changeRunnerLabels(["gpu", "fast"], { kind: "remove", label: "gpu" })).toEqual(["fast"]);
    const labels = ["gpu"];
    expect(changeRunnerLabels(labels, { kind: "add", label: "gpu" })).toBe(labels);

    expect(validateRunnerLabel("  gpu ", [])).toEqual({ value: "gpu" });
    expect(validateRunnerLabel("   ", [])).toBeUndefined();
    expect(validateRunnerLabel("a".repeat(65), [])).toHaveProperty("refusal");
    expect(validateRunnerLabel("a".repeat(64), [])).toEqual({ value: "a".repeat(64) });
    expect(validateRunnerLabel("gpu", ["gpu"])).toEqual({
      refusal: 'This machine already has the label "gpu".',
    });
    const maxLabels = Array.from({ length: 64 }, (_, index) => `label-${String(index)}`);
    expect(validateRunnerLabel("one more", maxLabels)).toHaveProperty("refusal");
  });
});

describe("describeMachinePage instruments", () => {
  const instruments = (
    overrides: Partial<Runner> = {},
    counts: Partial<SessionCountsByRunner[string]> = {},
  ) => describePage(overrides, counts).instruments;

  const metrics = (over: Partial<NonNullable<Runner["metrics"]>> = {}) => ({
    diskFreeBytes: 120e9,
    availableMemoryBytes: 17.6 * GIB,
    ...over,
  });

  it("formats sessions instrument across running, waiting, away states, and drawing", () => {
    expect(instruments({ maxConcurrentSessions: 16 }, { running: 12 }).sessions).toMatchObject({
      value: "12",
      unit: " of 16",
      level: "normal",
      note: "None waiting",
    });
    expect(instruments({}, { running: 4 }).sessions).not.toHaveProperty("share");
    expect(instruments({}, { running: 4, waiting: 3 }).sessions).toMatchObject({
      level: "you",
      note: "3 waiting",
    });
    expect(instruments({ maxConcurrentSessions: 16 }, { waiting: 1 }).sessions.note).toBe(
      "1 waiting",
    );

    for (const connectivity of ["offline", "unreachable"] as const) {
      expect(
        instruments({ connectivity, maxConcurrentSessions: 16 }, { running: 4, waiting: 3 })
          .sessions,
        connectivity,
      ).toMatchObject({ value: "–", unit: " of 16", level: "normal", note: "3 waiting" });
    }

    const drawing = instruments({ maxConcurrentSessions: 17 }, { running: 12, waiting: 3 }).sessions
      .drawing;
    expect(drawing).toMatchObject({ cellWidth: 5, cap: 17, running: 12, waiting: 3 });
  });

  it("formats CPU and memory instruments across unreported, active, full-load, old-runner, and away states", () => {
    const unreported = instruments({ metrics: null });
    for (const instrument of [unreported.cpu, unreported.memory]) {
      expect(instrument).toEqual({
        value: "–",
        unit: "",
        level: "normal",
        share: null,
        note: "Not reported yet",
      });
    }

    expect(
      instruments({ metrics: metrics({ cpu: { averagePercent: 23.9, peakPercent: 61.9 } }) }).cpu,
    ).toEqual({
      value: "23",
      unit: "%",
      level: "normal",
      share: 0.239,
      note: "Peak 61% in the last minute",
    });
    expect(
      instruments({ metrics: metrics({ cpu: { averagePercent: 100, peakPercent: 100 } }) }).cpu,
    ).toMatchObject({ value: "100", level: "normal", share: 1 });
    expect(instruments({ metrics: metrics({ cpu: null }) }).cpu).toEqual({
      value: "–",
      unit: "",
      level: "normal",
      share: null,
      note: "First reading within a minute",
    });
    expect(instruments({ metrics: metrics() }).cpu).toEqual({
      value: "–",
      unit: "",
      level: "normal",
      share: null,
      note: "This machine's runner is too old to report CPU. Update it.",
    });

    expect(instruments({ metrics: metrics() }).memory).toMatchObject({
      value: "72",
      unit: "%",
      level: "normal",
      note: "17.6 GB free of 64 GB",
    });
    expect(
      instruments({
        facts: buildFacts({ totalMemoryBytes: 256 * GIB }),
        metrics: metrics({ availableMemoryBytes: 120.4 * GIB }),
      }).memory.note,
    ).toBe("120 GB free of 256 GB");
    expect(instruments({ facts: null, metrics: metrics() }).memory.note).toBe("Not reported yet");
    expect(instruments({ connectivity: "offline", metrics: metrics() }).memory).toMatchObject({
      value: "72",
      note: "17.6 GB free of 64 GB",
    });
  });
});
