/**
 * Tests what a Thread sees of the user's own material. Every test builds a
 * fake user home in a temporary directory; none reads the real one. Besides
 * what each harness gets, the tests guard two things the spec names:
 *
 * - Codex and pi never get anything written into their Harness Home, which
 *   every session of the account shares;
 * - Claude Code's links never destroy a real file, and never dangle.
 */
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Effect, Logger } from "effect";
import { ANTIGRAVITY, CLAUDE_CODE, CODEX, PI } from "../harnesses";
import { cleanupHomes, createScratchHome, NO_USER_MATERIAL } from "../harnesses/testing";
import { provisionUserMaterial } from "./index";

afterAll(cleanupHomes);

/** Writes a file, creating its parent directories, and returns its path. */
const writeFile = (path: string, content = "content"): string => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
};

/**
 * Writes a file nobody but root may read, and returns its path. Root reads it
 * anyway, so a test that needs a read to fail is skipped when run as root.
 */
const writeUnreadableFile = (path: string): string => {
  writeFile(path, "instructions nobody may read");
  chmodSync(path, 0o000);
  return path;
};

const RUNS_AS_ROOT = process.getuid?.() === 0;

/** Creates an empty fake user home and an empty Harness Home. */
const createHomes = (): { readonly home: string; readonly harnessHome: string } => ({
  home: createScratchHome("user"),
  harnessHome: createScratchHome("harness-home"),
});

/**
 * Provisions the user's material for one Thread and returns the material and
 * every warning logged while doing so.
 */
const provisionCapturingWarnings = (
  harnessId: string,
  harnessHome: string,
  env: Record<string, string>,
) => {
  const warnings: Array<string> = [];
  const collecting = Logger.make<unknown, void>(({ logLevel, message }) => {
    if (logLevel === "Warn") warnings.push(String(message));
  });
  const material = Effect.runSync(
    Effect.provide(provisionUserMaterial(harnessId, harnessHome, env), Logger.layer([collecting])),
  );
  return { material, warnings };
};

/** Provisions the user's material for one Thread and returns the material. */
const provision = (harnessId: string, harnessHome: string, env: Record<string, string>) =>
  provisionCapturingWarnings(harnessId, harnessHome, env).material;

describe("Claude Code's material", () => {
  it("links existing .claude entries, resolves relative links, updates stale links, and removes dangling links", () => {
    const { home, harnessHome } = createHomes();
    const claudeMd = writeFile(join(home, ".claude", "CLAUDE.md"), "be terse");
    writeFile(join(home, "dotfiles", "agents", "reviewer.md"), "# reviewer");
    mkdirSync(join(home, ".claude", "agents"), { recursive: true });
    symlinkSync(
      "../../dotfiles/agents/reviewer.md",
      join(home, ".claude", "agents", "reviewer.md"),
    );
    // Pre-existing stale link gets repointed.
    symlinkSync(writeFile(join(home, "elsewhere.md"), "stale"), join(harnessHome, "CLAUDE.md"));

    const material = provision(CLAUDE_CODE, harnessHome, { HOME: home });
    expect(material).toEqual(NO_USER_MATERIAL);
    expect(readdirSync(harnessHome).sort()).toEqual(["CLAUDE.md", "agents"]);
    expect(readlinkSync(join(harnessHome, "CLAUDE.md"))).toBe(claudeMd);
    expect(readFileSync(join(harnessHome, "CLAUDE.md"), "utf8")).toBe("be terse");
    expect(readFileSync(join(harnessHome, "agents", "reviewer.md"), "utf8")).toBe("# reviewer");

    // Idempotent second run leaves no temp links.
    provision(CLAUDE_CODE, harnessHome, { HOME: home });
    expect(readdirSync(harnessHome).sort()).toEqual(["CLAUDE.md", "agents"]);

    // Removed source removes the link so it does not dangle.
    rmSync(claudeMd);
    provision(CLAUDE_CODE, harnessHome, { HOME: home });
    expect(readdirSync(harnessHome)).toEqual(["agents"]);
  });

  it("never overwrites real files or dirs, warns on link failure, and does nothing without HOME", () => {
    // 1. Real files/dirs in Harness Home are preserved with warnings.
    {
      const { home, harnessHome } = createHomes();
      writeFile(join(home, ".claude", "CLAUDE.md"), "the user's");
      mkdirSync(join(home, ".claude", "agents"), { recursive: true });
      writeFile(join(harnessHome, "CLAUDE.md"), "already here");
      writeFile(join(harnessHome, "agents", "own.md"), "already here");

      const { material, warnings } = provisionCapturingWarnings(CLAUDE_CODE, harnessHome, {
        HOME: home,
      });
      expect(material).toEqual({ ...NO_USER_MATERIAL, warnings });
      expect(warnings).toEqual([
        expect.stringContaining(
          `${join(harnessHome, "agents")} already exists and is not a symlink`,
        ),
        expect.stringContaining(
          `${join(harnessHome, "CLAUDE.md")} already exists and is not a symlink`,
        ),
      ]);
      expect(lstatSync(join(harnessHome, "CLAUDE.md")).isSymbolicLink()).toBe(false);
      expect(readFileSync(join(harnessHome, "CLAUDE.md"), "utf8")).toBe("already here");
      expect(lstatSync(join(harnessHome, "agents")).isSymbolicLink()).toBe(false);
      expect(readdirSync(join(harnessHome, "agents"))).toEqual(["own.md"]);
    }

    // 2. Link creation error (ENOTDIR) warns without failing.
    {
      const { home } = createHomes();
      const source = writeFile(join(home, ".claude", "CLAUDE.md"));
      const notADirectory = writeFile(join(home, "not-a-directory"), "untouched");

      const { material, warnings } = provisionCapturingWarnings(CLAUDE_CODE, notADirectory, {
        HOME: home,
      });
      expect(material).toEqual({ ...NO_USER_MATERIAL, warnings });
      expect(readFileSync(notADirectory, "utf8")).toBe("untouched");
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(`Did not link ${source} into the Thread: `);
      expect(warnings[0]).toContain("ENOTDIR");
    }

    // 3. No HOME -> links nothing.
    {
      const { harnessHome } = createHomes();
      expect(provision(CLAUDE_CODE, harnessHome, {})).toEqual(NO_USER_MATERIAL);
      expect(readdirSync(harnessHome)).toEqual([]);
    }
  });

  it("does not link user skills, removes legacy runner skills links, and preserves real or custom skills entries", () => {
    // 1. Does not link user's skills, and removes legacy link pointing to user's skills.
    {
      const { home, harnessHome } = createHomes();
      mkdirSync(join(home, ".claude", "skills", "implement"), { recursive: true });
      provision(CLAUDE_CODE, harnessHome, { HOME: home });
      expect(readdirSync(harnessHome)).toEqual([]);

      symlinkSync(join(home, ".claude", "skills"), join(harnessHome, "skills"));
      provision(CLAUDE_CODE, harnessHome, { HOME: home });
      expect(readdirSync(harnessHome)).toEqual([]);
      expect(readdirSync(join(home, ".claude", "skills"))).toEqual(["implement"]);
    }

    // 2. Preserves real skills directory or symlink pointing elsewhere.
    {
      const { home, harnessHome } = createHomes();
      mkdirSync(join(home, ".claude", "skills"), { recursive: true });
      writeFile(join(harnessHome, "skills", "own", "SKILL.md"), "already here");
      const other = createHomes();
      const elsewhere = join(home, "elsewhere-skills");
      mkdirSync(elsewhere, { recursive: true });
      symlinkSync(elsewhere, join(other.harnessHome, "skills"));

      provision(CLAUDE_CODE, harnessHome, { HOME: home });
      provision(CLAUDE_CODE, other.harnessHome, { HOME: home });

      expect(lstatSync(join(harnessHome, "skills")).isSymbolicLink()).toBe(false);
      expect(readdirSync(join(harnessHome, "skills"))).toEqual(["own"]);
      expect(readlinkSync(join(other.harnessHome, "skills"))).toBe(elsewhere);
    }
  });
});

describe("Codex's material", () => {
  it("resolves AGENTS.override.md > AGENTS.md, honours CODEX_HOME, skips whitespace/dirs/fifos, and writes nothing", () => {
    const { home, harnessHome } = createHomes();
    expect(provisionCapturingWarnings(CODEX, harnessHome, { HOME: home })).toEqual({
      material: NO_USER_MATERIAL,
      warnings: [],
    });

    writeFile(join(home, ".codex", "AGENTS.md"), "The agents file.");
    expect(provision(CODEX, harnessHome, { HOME: home }).instructions).toBe("The agents file.");

    // Override takes precedence.
    const override = writeFile(join(home, ".codex", "AGENTS.override.md"), "The override.");
    expect(provision(CODEX, harnessHome, { HOME: home })).toEqual({
      ...NO_USER_MATERIAL,
      instructions: "The override.",
    });
    expect(readdirSync(harnessHome)).toEqual([]);

    // Empty, whitespace-only, directory, or FIFO override falls through to AGENTS.md.
    writeFileSync(override, "");
    expect(provision(CODEX, harnessHome, { HOME: home }).instructions).toBe("The agents file.");
    writeFileSync(override, "  \n\n");
    expect(provision(CODEX, harnessHome, { HOME: home }).instructions).toBe("The agents file.");
    rmSync(override);
    mkdirSync(override);
    expect(provision(CODEX, harnessHome, { HOME: home }).instructions).toBe("The agents file.");
    rmSync(override, { recursive: true });
    Bun.spawnSync(["mkfifo", override]);
    expect(provisionCapturingWarnings(CODEX, harnessHome, { HOME: home })).toEqual({
      material: { ...NO_USER_MATERIAL, instructions: "The agents file." },
      warnings: [],
    });

    // CODEX_HOME overrides HOME/.codex when non-empty; empty CODEX_HOME falls back to HOME.
    const elsewhere = createScratchHome("codex-home");
    writeFile(join(elsewhere, "AGENTS.md"), "Under CODEX_HOME.");
    expect(provision(CODEX, harnessHome, { HOME: home, CODEX_HOME: elsewhere }).instructions).toBe(
      "Under CODEX_HOME.",
    );
    expect(provision(CODEX, harnessHome, { HOME: home, CODEX_HOME: "" }).instructions).toBe(
      "The agents file.",
    );
    expect(readdirSync(harnessHome)).toEqual([]);
  });

  it.skipIf(RUNS_AS_ROOT)(
    "falls through a file it cannot read, as Codex does, and logs a warning for it",
    () => {
      const { home, harnessHome } = createHomes();
      const agents = writeFile(join(home, ".codex", "AGENTS.md"), "be terse");
      const override = writeUnreadableFile(join(home, ".codex", "AGENTS.override.md"));

      const fellThrough = provisionCapturingWarnings(CODEX, harnessHome, { HOME: home });

      expect(fellThrough.material.instructions).toBe("be terse");
      expect(fellThrough.warnings).toHaveLength(1);
      expect(fellThrough.warnings[0]).toContain(
        `Did not read ${override} into the Thread's instructions: `,
      );
      expect(fellThrough.warnings[0]).toContain("EACCES");

      chmodSync(agents, 0o000);
      const neither = provisionCapturingWarnings(CODEX, harnessHome, { HOME: home });

      expect(neither.material).toEqual({ ...NO_USER_MATERIAL, warnings: neither.warnings });
      expect(neither.warnings).toHaveLength(2);
      expect(neither.warnings[1]).toContain(
        `Did not read ${agents} into the Thread's instructions: `,
      );
    },
  );

  it("caps files at 64 KiB with a warning and escapes control characters in warning paths", () => {
    const { home, harnessHome } = createHomes();
    const agents = writeFile(
      join(home, ".codex", "AGENTS.md"),
      `${"a".repeat(64 * 1024)}${"b".repeat(1000)}`,
    );

    const { material, warnings } = provisionCapturingWarnings(CODEX, harnessHome, { HOME: home });
    expect(material.instructions).toBe("a".repeat(64 * 1024));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`Cut ${agents} `);
    expect(warnings[0]).toContain("left out the last 1000 of its 66536 bytes");
    expect(material.warnings).toEqual(warnings);

    const codexHome = join(home, "forged\nWARN fake line");
    mkdirSync(codexHome);
    symlinkSync(join(codexHome, "AGENTS.md"), join(codexHome, "AGENTS.md"));
    const escaped = provisionCapturingWarnings(CODEX, harnessHome, {
      HOME: home,
      CODEX_HOME: codexHome,
    });
    expect(escaped.warnings).toHaveLength(1);
    expect(escaped.warnings[0]).not.toContain("\n");
    expect(escaped.warnings[0]).toContain("forged\\u{a}WARN fake line");
  });
});

describe("pi's material", () => {
  it("lists prompts without skills, follows instructions precedence, accepts empty files, and skips dirs/fifos", () => {
    const { home, harnessHome } = createHomes();
    mkdirSync(join(home, ".agents", "skills"), { recursive: true });
    mkdirSync(join(home, ".pi", "agent", "skills"), { recursive: true });
    mkdirSync(join(home, ".pi", "agent", "prompts"), { recursive: true });
    const agentDir = join(home, ".pi", "agent");

    expect(provision(PI, harnessHome, { HOME: home })).toEqual({
      ...NO_USER_MATERIAL,
      promptTemplateDirs: [join(agentDir, "prompts")],
    });
    expect(readdirSync(harnessHome)).toEqual([]);

    const claude = writeFile(join(agentDir, "CLAUDE.md"), "be terse");
    expect(provisionCapturingWarnings(PI, harnessHome, { HOME: home })).toEqual({
      material: {
        ...NO_USER_MATERIAL,
        promptTemplateDirs: [join(agentDir, "prompts")],
        instructionsFile: claude,
      },
      warnings: [],
    });

    // Empty AGENTS.md still takes precedence over CLAUDE.md.
    const agents = writeFile(join(agentDir, "AGENTS.md"), "");
    expect(provision(PI, harnessHome, { HOME: home }).instructionsFile).toBe(agents);

    // Non-regular directory or FIFO at AGENTS.override.md is skipped.
    mkdirSync(join(agentDir, "AGENTS.override.md"), { recursive: true });
    expect(provision(PI, harnessHome, { HOME: home }).instructionsFile).toBe(agents);
    rmSync(join(agentDir, "AGENTS.override.md"), { recursive: true });
    Bun.spawnSync(["mkfifo", join(agentDir, "AGENTS.override.md")]);
    expect(provision(PI, harnessHome, { HOME: home }).instructionsFile).toBe(agents);

    // Regular AGENTS.override.md wins.
    rmSync(join(agentDir, "AGENTS.override.md"));
    const override = writeFile(join(agentDir, "AGENTS.override.md"), "override");
    expect(provision(PI, harnessHome, { HOME: home }).instructionsFile).toBe(override);
  });

  it.skipIf(RUNS_AS_ROOT)(
    "falls through a file it cannot read, as pi does, and logs a warning for it",
    () => {
      const { home, harnessHome } = createHomes();
      const agentDir = join(home, ".pi", "agent");
      const agents = writeUnreadableFile(join(agentDir, "AGENTS.md"));
      const claude = writeFile(join(agentDir, "CLAUDE.md"), "be terse");

      const { material, warnings } = provisionCapturingWarnings(PI, harnessHome, { HOME: home });

      expect(material.instructionsFile).toBe(claude);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(`Did not read ${agents} into the Thread's instructions: `);
      expect(warnings[0]).toContain("EACCES");
    },
  );
});

describe("Antigravity's material", () => {
  const ALWAYS_ON = "---\ntrigger: always_on\n---\nAlways follow this.\n";

  it("concatenates instructions in Antigravity's order, deduplicates symlinks, skips whitespace/fifos, and writes nothing", () => {
    // 1. Empty home -> no instructions, no warnings.
    {
      const { home, harnessHome } = createHomes();
      expect(provisionCapturingWarnings(ANTIGRAVITY, harnessHome, { HOME: home })).toEqual({
        material: NO_USER_MATERIAL,
        warnings: [],
      });
    }

    // 2. Full ordering + ignoring antigravity-acp/ + writing nothing into harnessHome.
    {
      const { home, harnessHome } = createHomes();
      const gemini = join(home, ".gemini");
      writeFile(join(gemini, "config", "rules", "style.md"), ALWAYS_ON);
      writeFile(join(gemini, "config", "AGENTS.md"), "config agents");
      writeFile(join(gemini, "AGENTS.md"), "agents");
      writeFile(join(gemini, "config", "GEMINI.md"), "config gemini");
      writeFile(join(gemini, "GEMINI.md"), "gemini");
      writeFile(join(gemini, "antigravity-acp", "GEMINI.md"), "not read");

      const material = provision(ANTIGRAVITY, harnessHome, { HOME: home });
      expect(material).toEqual({
        ...NO_USER_MATERIAL,
        instructions: "agents\n\ngemini\n\nconfig agents\n\nconfig gemini\n\nAlways follow this.\n",
      });
      expect(readdirSync(harnessHome)).toEqual([]);
    }

    // 3. Deduplicates symlinks at first position, skips whitespace-only and FIFO files.
    {
      const { home, harnessHome } = createHomes();
      const gemini = join(home, ".gemini");
      const agentsFile = writeFile(join(gemini, "AGENTS.md"), "agents");
      symlinkSync(agentsFile, join(gemini, "GEMINI.md"));
      const configAgents = writeFile(join(gemini, "config", "AGENTS.md"), "config agents");
      writeFile(join(gemini, "config", "GEMINI.md"), "  \n");
      const rules = join(gemini, "config", "rules");
      mkdirSync(rules, { recursive: true });
      symlinkSync(configAgents, join(rules, "linked.md"));
      writeFile(join(rules, "own.md"), ALWAYS_ON);
      Bun.spawnSync(["mkfifo", join(rules, "pipe.md")]);

      expect(provisionCapturingWarnings(ANTIGRAVITY, harnessHome, { HOME: home })).toEqual({
        material: {
          ...NO_USER_MATERIAL,
          instructions: "agents\n\nconfig agents\n\nAlways follow this.\n",
        },
        warnings: [],
      });
    }

    // 4. Unknown harness gets no material and writes nothing.
    {
      const { home, harnessHome } = createHomes();
      writeFile(join(home, ".claude", "CLAUDE.md"));
      expect(provision("some-other-harness", harnessHome, { HOME: home })).toEqual(
        NO_USER_MATERIAL,
      );
      expect(readdirSync(harnessHome)).toEqual([]);
    }
  });

  it("keeps only always_on rules sorted by byte order without frontmatter", () => {
    const { home, harnessHome } = createHomes();
    const rules = join(home, ".gemini", "config", "rules");
    writeFile(join(rules, "b-rule.md"), "---\ntrigger: always_on\n---\nSecond.\n");
    writeFile(join(rules, "B-first.md"), "---\ntrigger: always_on\n---\nFirst.\n");
    writeFile(join(rules, "manual.md"), "---\ntrigger: manual\n---\nOnly when asked.\n");
    writeFile(join(rules, "plain.md"), "No frontmatter here.\n");
    writeFile(join(rules, "broken.md"), "---\ntrigger: [always_on\n---\nBroken.\n");
    writeFile(join(rules, "quoted.md"), '---\ntrigger: "always_on"\n---\nQuoted.\n');
    writeFile(join(rules, "unclosed.md"), "---\ntrigger: always_on\nUnclosed.\n");
    writeFile(join(rules, "notes.txt"), ALWAYS_ON);
    writeFile(join(rules, "empty.md"), "---\ntrigger: always_on\n---\n");
    mkdirSync(join(rules, "folder.md"), { recursive: true });

    const { material, warnings } = provisionCapturingWarnings(ANTIGRAVITY, harnessHome, {
      HOME: home,
    });

    expect(material.instructions).toBe("First.\n\n\nSecond.\n\n\nQuoted.\n");
    expect(warnings).toEqual([]);
  });

  it("enforces 64 KiB per-file/frontmatter cap, 100-rule cap, and 256 KiB total cap with warnings", () => {
    // 1. 64 KiB rule + frontmatter cap.
    {
      const { home, harnessHome } = createHomes();
      const rules = join(home, ".gemini", "config", "rules");
      const file = join(rules, "small.md");
      writeFile(file, `---\ntrigger: always_on\n---\n${"x".repeat(200_000)}`);
      writeFile(
        join(rules, "wide.md"),
        `---\nnotes: ${"x".repeat(70_000)}\ntrigger: always_on\n---\nWide.\n`,
      );
      const { material, warnings } = provisionCapturingWarnings(ANTIGRAVITY, harnessHome, {
        HOME: home,
      });
      expect(material.instructions).toBe("x".repeat(64 * 1024 - 27));
      expect(warnings).toEqual([expect.stringContaining(`Cut ${file} `)]);
    }

    // 2. 100 rule files cap.
    {
      const { home, harnessHome } = createHomes();
      const rules = join(home, ".gemini", "config", "rules");
      for (let index = 0; index < 101; index += 1) {
        const name = `rule-${String(index).padStart(3, "0")}`;
        writeFile(join(rules, `${name}.md`), `---\ntrigger: always_on\n---\n${name}\n`);
      }
      const { material, warnings } = provisionCapturingWarnings(ANTIGRAVITY, harnessHome, {
        HOME: home,
      });
      expect(material.instructions?.match(/rule-\d{3}/g)).toHaveLength(100);
      expect(material.instructions).not.toContain("rule-100");
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("101 entries");
    }

    // 3. 64 KiB fixed-file cap.
    {
      const { home, harnessHome } = createHomes();
      const geminiFile = writeFile(
        join(home, ".gemini", "GEMINI.md"),
        `${"a".repeat(64 * 1024)}${"b".repeat(1000)}`,
      );
      const { material, warnings } = provisionCapturingWarnings(ANTIGRAVITY, harnessHome, {
        HOME: home,
      });
      expect(material.instructions).toBe("a".repeat(64 * 1024));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(`Cut ${geminiFile} `);
      expect(warnings[0]).toContain("left out the last 1000 of its 66536 bytes");
      expect(material.warnings).toEqual(warnings);
    }

    // 4. 256 KiB total cap leaves out overflow rules.
    {
      const { home, harnessHome } = createHomes();
      const gemini = join(home, ".gemini");
      writeFile(join(gemini, "GEMINI.md"), "g".repeat(64 * 1024));
      writeFile(join(gemini, "AGENTS.md"), "a".repeat(64 * 1024));
      writeFile(join(gemini, "config", "GEMINI.md"), "c".repeat(64 * 1024));
      writeFile(join(gemini, "config", "AGENTS.md"), "d".repeat(64 * 1024));
      const rule = writeFile(join(gemini, "config", "rules", "late.md"), ALWAYS_ON);
      writeFile(join(gemini, "config", "rules", "manual.md"), "---\ntrigger: manual\n---\nNo.\n");

      const { material, warnings } = provisionCapturingWarnings(ANTIGRAVITY, harnessHome, {
        HOME: home,
      });
      expect(material.instructions).toBe(
        ["a", "g", "d", "c"].map((letter) => letter.repeat(64 * 1024)).join("\n\n"),
      );
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(`Left ${rule} out of the Thread's instructions`);
    }
  });

  it.skipIf(RUNS_AS_ROOT)(
    "skips a file it cannot read and logs a warning, for a rule and for a fixed file alike",
    () => {
      const { home, harnessHome } = createHomes();
      const gemini = join(home, ".gemini");
      const unreadable = writeUnreadableFile(join(gemini, "GEMINI.md"));
      writeFile(join(gemini, "AGENTS.md"), "agents");
      const rule = join(gemini, "config", "rules", "locked.md");
      writeUnreadableFile(rule);

      const { material, warnings } = provisionCapturingWarnings(ANTIGRAVITY, harnessHome, {
        HOME: home,
      });

      expect(material.instructions).toBe("agents");
      expect(warnings).toHaveLength(2);
      expect(warnings[0]).toContain(`Did not read ${unreadable} into the Thread's instructions: `);
      expect(warnings[1]).toContain(`Did not read ${rule} into the Thread's instructions: `);
    },
  );

  it("warns on stat errors while keeping other files, and escapes control characters in warnings", () => {
    const { home, harnessHome } = createHomes();
    const gemini = join(home, ".gemini");
    const rules = join(gemini, "config", "rules");
    mkdirSync(rules, { recursive: true });
    symlinkSync(join(gemini, "GEMINI.md"), join(gemini, "GEMINI.md"));
    symlinkSync(join(rules, "loop.md"), join(rules, "loop.md"));
    const forged = join(rules, "forged\nWARN fake line.md");
    symlinkSync(forged, forged);
    writeFile(join(gemini, "AGENTS.md"), "agents");
    writeFile(join(rules, "ok.md"), ALWAYS_ON);

    const { material, warnings } = provisionCapturingWarnings(ANTIGRAVITY, harnessHome, {
      HOME: home,
    });

    expect(material.instructions).toBe("agents\n\nAlways follow this.\n");
    expect(warnings).toHaveLength(3);
    expect(warnings[0]).toContain(`Did not read ${join(gemini, "GEMINI.md")} into the Thread's`);
    expect(warnings[0]).toContain("ELOOP");
    expect(
      warnings.some((w) => w.includes("forged\\u{a}WARN fake line.md") && !w.includes("\n")),
    ).toBe(true);
    expect(warnings.some((w) => w.includes(`Did not read ${join(rules, "loop.md")}`))).toBe(true);
  });
});
