/**
 * The floor is the oldest version a runner may run. For Claude Code it is the
 * CLI version the compiled-in SDK was built against, and it is also the newest
 * version anybody tested. pi has a tested maximum above its floor.
 */
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ANTIGRAVITY_VERSION,
  CLAUDE_CODE_VERSION,
  CODEX_VERSION,
  PI_TESTED_VERSION,
  PI_VERSION,
} from "@hercule/home/version";
import { computeHarnessVersionVerdict, computeVersionVerdict, readHarnessFloor } from "./version";

const root = fileURLToPath(new URL("../../../../", import.meta.url));

describe("harness version verdicts", () => {
  it("computes unknown, below-floor, ok, and above-tested-max across semver boundaries", () => {
    expect(computeVersionVerdict(null, "2.1.263", "2.1.263")).toBe("unknown");
    expect(computeVersionVerdict("1.2.3", null, null)).toBe("unknown");
    expect(computeVersionVerdict(null, null, null)).toBe("unknown");
    expect(computeVersionVerdict("nightly", "2.1.263", "2.1.263")).toBe("unknown");
    expect(computeVersionVerdict("2.1", "2.1.263", "2.1.263")).toBe("unknown");
    expect(computeVersionVerdict("1.4.0", "1.3.0", "latest")).toBe("unknown");

    expect(computeVersionVerdict("2.1.262", "2.1.263", "2.1.263")).toBe("below-floor");
    expect(computeVersionVerdict("2.0.999", "2.1.263", "2.1.263")).toBe("below-floor");
    expect(computeVersionVerdict("1.9.9", "2.1.263", "2.1.263")).toBe("below-floor");
    expect(computeVersionVerdict("2.1.9", "2.1.10", "2.1.10")).toBe("below-floor");
    expect(computeVersionVerdict("2.1.263", "2.1.263", "2.1.263")).toBe("ok");
    expect(computeVersionVerdict("2.1.264", "2.1.263", "2.1.263")).toBe("above-tested-max");
    expect(computeVersionVerdict("2.2.0", "2.1.263", "2.1.263")).toBe("above-tested-max");
    expect(computeVersionVerdict("3.0.0", "2.1.263", "2.1.263")).toBe("above-tested-max");
    expect(computeVersionVerdict("2.10.0", "2.9.0", "2.9.0")).toBe("above-tested-max");

    expect(computeVersionVerdict("1.2.9", "1.3.0", "1.6.0")).toBe("below-floor");
    expect(computeVersionVerdict("1.3.0", "1.3.0", "1.6.0")).toBe("ok");
    expect(computeVersionVerdict("1.5.2", "1.3.0", "1.6.0")).toBe("ok");
    expect(computeVersionVerdict("1.6.0", "1.3.0", "1.6.0")).toBe("ok");
    expect(computeVersionVerdict("1.6.1", "1.3.0", "1.6.0")).toBe("above-tested-max");
    expect(computeVersionVerdict("1.10.0", "1.3.0", "1.6.0")).toBe("above-tested-max");
  });

  it("maps each pinned harness floor and verdict, and returns unknown for unpinned or missing versions", () => {
    expect(readHarnessFloor("claude-code/claude-code")).toBe(CLAUDE_CODE_VERSION);
    expect(readHarnessFloor("codex/codex")).toBe(CODEX_VERSION);
    expect(readHarnessFloor("pi/pi")).toBe(PI_VERSION);
    expect(readHarnessFloor("antigravity/antigravity")).toBe(ANTIGRAVITY_VERSION);
    expect(readHarnessFloor("nobody-pinned-this")).toBeUndefined();

    expect(PI_VERSION).toBe("1.7.0");
    expect(PI_TESTED_VERSION).toBe("1.7.0");
    expect(computeHarnessVersionVerdict("pi/pi", "1.6.0")).toBe("below-floor");
    expect(computeHarnessVersionVerdict("pi/pi", "1.7.0")).toBe("ok");
    expect(computeHarnessVersionVerdict("pi/pi", "1.7.1")).toBe("above-tested-max");

    for (const [id, pinned] of [
      ["claude-code/claude-code", CLAUDE_CODE_VERSION],
      ["codex/codex", CODEX_VERSION],
      ["antigravity/antigravity", ANTIGRAVITY_VERSION],
    ] as const) {
      expect(computeHarnessVersionVerdict(id, pinned), id).toBe("ok");
      expect(computeHarnessVersionVerdict(id, "0.1.0"), id).toBe("below-floor");
      expect(computeHarnessVersionVerdict(id, "99.0.0"), id).toBe("above-tested-max");
    }

    expect(computeHarnessVersionVerdict("nobody-pinned-this", "1.0.0")).toBe("unknown");
    expect(computeHarnessVersionVerdict("pi/pi", null)).toBe("unknown");
  });

  it("keeps Claude Code and Codex pinned versions confined to generated version.ts", () => {
    const claudeFound = Bun.spawnSync({
      cmd: [
        "bash",
        "-c",
        'grep -rn "2\\.1\\.[0-9]" apps packages plugins scripts --include=*.ts' +
          ' | grep -v "/version\\.ts:" | grep -vE "\\.(test|testing)\\.ts:" || true',
      ],
      cwd: root,
    }).stdout.toString();
    expect(claudeFound.trim()).toBe("");

    const [major, minor] = CODEX_VERSION.split(".");
    const codexFound = Bun.spawnSync({
      cmd: [
        "bash",
        "-c",
        `grep -rn "${major ?? ""}\\.${minor ?? ""}\\.[0-9]" apps packages plugins scripts --include=*.ts || true`,
      ],
      cwd: root,
    })
      .stdout.toString()
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => line.slice(0, line.indexOf(":")))
      .filter((path) => !/(\.(test|testing)|\/testing)\.ts$/.test(path));
    expect([...new Set(codexFound)].sort()).toEqual([
      "packages/home/src/version.ts",
      "scripts/gen-version.ts",
    ]);
  });
});
