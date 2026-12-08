import { execFileSync } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { MAX_SKILL_BYTES } from "@hercule/contract";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildSkillFolderArchive, findSkillFolders } from "./skill-folder";

interface ArchivedFile {
  readonly path: string;
  readonly mode: string;
  readonly text: string;
}

const listArchive = (archive: Uint8Array): Array<ArchivedFile> => {
  const decoder = new TextDecoder();
  const readText = (start: number, length: number) =>
    decoder.decode(archive.subarray(start, start + length)).replace(/\0.*$/s, "");
  const files: Array<ArchivedFile> = [];
  let offset = 0;
  while (offset + 512 <= archive.length && archive[offset] !== 0) {
    const name = readText(offset, 100);
    const prefix = readText(offset + 345, 155);
    const size = Number.parseInt(readText(offset + 124, 12).trim(), 8);
    const mode = Number.parseInt(readText(offset + 100, 8).trim(), 8)
      .toString(8)
      .padStart(3, "0");
    const content = archive.subarray(offset + 512, offset + 512 + size);
    files.push({ path: prefix ? `${prefix}/${name}` : name, mode, text: decoder.decode(content) });
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
};

const writeTestFile = async (file: string, content: string) => {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
};

const readArchive = async (folder: string) =>
  listArchive(await Effect.runPromise(buildSkillFolderArchive(folder)));

const readRefusal = (folder: string) =>
  Effect.runPromise(Effect.flip(buildSkillFolderArchive(folder)));

let root: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "skill-folder-")));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("findSkillFolders", () => {
  it("finds single skills, multi-skill folders, symlinked skills, home ~ paths, and refuses missing or non-folder paths", async () => {
    // Single skill folder ignores nested SKILL.md
    await writeTestFile(path.join(root, "single/grilling/SKILL.md"), "# Grilling");
    await writeTestFile(path.join(root, "single/grilling/sub/SKILL.md"), "# Nested");
    const single = await Effect.runPromise(findSkillFolders(path.join(root, "single/grilling")));
    expect(single.folder).toBe(path.join(root, "single/grilling"));
    expect(single.isSkill).toBe(true);
    expect(single.skills).toEqual([
      { name: "grilling", folder: path.join(root, "single/grilling"), source: null },
    ]);

    // Multi-skill folder sorted by name
    await writeTestFile(path.join(root, "multi/zeta/SKILL.md"), "z");
    await writeTestFile(path.join(root, "multi/alpha/SKILL.md"), "a");
    await writeTestFile(path.join(root, "multi/notes/README.md"), "not a skill");
    await writeTestFile(path.join(root, "multi/SKILL.txt"), "a file");
    const multi = await Effect.runPromise(findSkillFolders(path.join(root, "multi")));
    expect(multi.isSkill).toBe(false);
    expect(multi.skills.map((skill) => skill.name)).toEqual(["alpha", "zeta"]);
    expect(multi.skills[0]?.folder).toBe(path.join(root, "multi/alpha"));
    expect(multi.displayPath).toBe(path.join(root, "multi"));

    // Symlinked skill + lock file from link's side
    await writeTestFile(path.join(root, "store/grilling/SKILL.md"), "# Grilling");
    await mkdir(path.join(root, "agents/skills"), { recursive: true });
    await symlink(path.join(root, "store/grilling"), path.join(root, "agents/skills/grill"));
    await writeTestFile(
      path.join(root, "agents/.skill-lock.json"),
      JSON.stringify({
        skills: {
          grill: { source: "acme/skills", sourceType: "github", skillPath: "grill/SKILL.md" },
        },
      }),
    );
    const ofFolder = await Effect.runPromise(findSkillFolders(path.join(root, "agents/skills")));
    const ofLink = await Effect.runPromise(
      findSkillFolders(path.join(root, "agents/skills/grill")),
    );
    expect(ofFolder.skills).toEqual([
      {
        name: "grill",
        folder: path.join(root, "agents/skills/grill"),
        source: { repo: "acme/skills", path: "grill" },
      },
    ]);
    expect(ofLink.folder).toBe(path.join(root, "store/grilling"));
    expect(ofLink.skills).toEqual(ofFolder.skills);

    // Refuses missing path, non-folder file, and abbreviates home dir with ~
    await writeTestFile(path.join(root, "file.md"), "x");
    const missing = await Effect.runPromise(
      Effect.flip(findSkillFolders(path.join(root, "missing"))),
    );
    const file = await Effect.runPromise(Effect.flip(findSkillFolders(path.join(root, "file.md"))));
    expect(missing.reason).toBe(
      `\`${path.join(root, "missing")}\` cannot be read: it does not exist.`,
    );
    expect(file.reason).toBe(`\`${path.join(root, "file.md")}\` is not a folder.`);

    const missingUnderHome = `hercule-test-missing-${path.basename(root)}`;
    const homeRefusal = await Effect.runPromise(
      Effect.flip(findSkillFolders(path.join(homedir(), missingUnderHome, "skills"))),
    );
    expect(homeRefusal.reason).toBe(
      `\`~/${missingUnderHome}/skills\` cannot be read: it does not exist.`,
    );
  });

  it("reads valid, nearest, and symlinked lock files and ignores invalid, malformed, oversized, or FIFO lock files", async () => {
    const makeEnv = async (name: string) => {
      const base = path.join(root, name);
      await writeTestFile(path.join(base, "agents/skills/grilling/SKILL.md"), "g");
      await writeTestFile(path.join(base, "agents/skills/local/SKILL.md"), "l");
      return {
        skillsDir: path.join(base, "agents/skills"),
        lockPath: path.join(base, "agents/.skill-lock.json"),
      };
    };

    // No lock file
    const none = await makeEnv("none");
    const noneFound = await Effect.runPromise(findSkillFolders(none.skillsDir));
    expect(noneFound.lockFileProblem).toBeNull();
    expect(noneFound.skills.map((skill) => skill.source)).toEqual([null, null]);

    // Valid lock file (github vs local)
    const valid = await makeEnv("valid");
    await writeTestFile(
      valid.lockPath,
      JSON.stringify({
        version: 3,
        skills: {
          grilling: {
            source: "mattpocock/skills",
            sourceType: "github",
            sourceUrl: "https://github.com/mattpocock/skills.git",
            skillPath: "skills/engineering/grilling/SKILL.md",
            skillFolderHash: "344e3efc88ee60663b2e989555c2efdb548fbd42",
          },
          local: { source: "/somewhere", sourceType: "local", skillPath: "local/SKILL.md" },
        },
      }),
    );
    const validFolder = await Effect.runPromise(findSkillFolders(valid.skillsDir));
    const validSingle = await Effect.runPromise(
      findSkillFolders(path.join(valid.skillsDir, "grilling")),
    );
    expect(validFolder.lockFileProblem).toBeNull();
    expect(validFolder.skills.map((skill) => skill.source)).toEqual([
      { repo: "mattpocock/skills", path: "skills/engineering/grilling" },
      null,
    ]);
    expect(validSingle.skills[0]?.source).toEqual({
      repo: "mattpocock/skills",
      path: "skills/engineering/grilling",
    });

    // Invalid github source entry
    const badEntry = await makeEnv("bad-entry");
    await writeTestFile(
      badEntry.lockPath,
      JSON.stringify({
        skills: {
          grilling: {
            source: "https://github.com/mattpocock/skills",
            sourceType: "github",
            skillPath: "skills/grilling/SKILL.md",
          },
          local: {
            source: "mattpocock/skills",
            sourceType: "github",
            skillPath: "local/SKILL.md",
          },
        },
      }),
    );
    const badEntryFound = await Effect.runPromise(findSkillFolders(badEntry.skillsDir));
    expect(badEntryFound.skills.map((skill) => skill.source)).toEqual([
      null,
      { repo: "mattpocock/skills", path: "local" },
    ]);
    expect(badEntryFound.lockFileProblem).toBe(
      `Ignored the entries for \`grilling\` in \`${badEntry.lockPath}\` because their GitHub source is not a repository and folder Hercule accepts, so those skills get no GitHub source.`,
    );

    // Nearest lock file wins
    const nearest = await makeEnv("nearest");
    await writeTestFile(nearest.lockPath, JSON.stringify({ skills: {} }));
    await writeTestFile(
      path.join(nearest.skillsDir, ".skill-lock.json"),
      JSON.stringify({
        skills: { local: { source: "acme/local", sourceType: "github", skillPath: "SKILL.md" } },
      }),
    );
    expect(
      (await Effect.runPromise(findSkillFolders(nearest.skillsDir))).skills.map((s) => s.source),
    ).toEqual([null, { repo: "acme/local", path: "" }]);

    // Invalid JSON
    const badJson = await makeEnv("bad-json");
    await writeTestFile(badJson.lockPath, "{ not json");
    const badJsonFound = await Effect.runPromise(findSkillFolders(badJson.skillsDir));
    expect(badJsonFound.lockFileProblem).toBe(
      `Ignored \`${badJson.lockPath}\` because it is not valid JSON, so no skill gets a GitHub source from it.`,
    );
    expect(badJsonFound.skills.map((skill) => skill.source)).toEqual([null, null]);

    // Wrong shape
    const badShape = await makeEnv("bad-shape");
    await writeTestFile(badShape.lockPath, JSON.stringify({ skills: [1, 2] }));
    expect(
      (await Effect.runPromise(findSkillFolders(badShape.skillsDir))).lockFileProblem,
    ).toContain("does not hold a `skills` list");

    // Named pipe
    const fifo = await makeEnv("fifo");
    execFileSync("mkfifo", [fifo.lockPath]);
    expect((await Effect.runPromise(findSkillFolders(fifo.skillsDir))).lockFileProblem).toBe(
      `Ignored \`${fifo.lockPath}\` because it is a named pipe, not a file, so no skill gets a GitHub source from it.`,
    );

    // Over 1 MiB
    const huge = await makeEnv("huge");
    await writeTestFile(huge.lockPath, "");
    await truncate(huge.lockPath, 1024 * 1024 + 1);
    expect((await Effect.runPromise(findSkillFolders(huge.skillsDir))).lockFileProblem).toBe(
      `Ignored \`${huge.lockPath}\` because it is over 1 MiB, far larger than a lock file the \`skills\` tool writes, so no skill gets a GitHub source from it.`,
    );

    // Symlinked lock file
    const linked = await makeEnv("linked");
    const target = path.join(root, "dotfiles/skill-lock.json");
    await writeTestFile(
      target,
      JSON.stringify({
        skills: { local: { source: "acme/local", sourceType: "github", skillPath: "SKILL.md" } },
      }),
    );
    await symlink(target, linked.lockPath);
    const linkedFound = await Effect.runPromise(findSkillFolders(linked.skillsDir));
    expect(linkedFound.lockFileProblem).toBeNull();
    expect(linkedFound.skills[1]?.source).toEqual({ repo: "acme/local", path: "" });
  });

  it.skipIf(process.getuid?.() === 0)("ignores a lock file it cannot read", async () => {
    await writeTestFile(path.join(root, "agents/skills/grilling/SKILL.md"), "g");
    const lockPath = path.join(root, "agents/.skill-lock.json");
    await writeTestFile(lockPath, "{}");
    await chmod(lockPath, 0o000);

    const found = await Effect.runPromise(findSkillFolders(path.join(root, "agents/skills")));

    expect(found.lockFileProblem).toBe(
      `Ignored \`${lockPath}\` because it cannot be read: permission was denied, so no skill gets a GitHub source from it.`,
    );
  });
});

describe("buildSkillFolderArchive", () => {
  it("archives files with modes, skips junk/empty dirs, and follows safe symlinks including linked root folders", async () => {
    // Junk & empty folders skipped
    const basic = path.join(root, "basic/grilling");
    await writeTestFile(path.join(basic, "SKILL.md"), "# Grilling");
    await writeTestFile(path.join(basic, "teach/notes.md"), "notes");
    await writeTestFile(path.join(basic, ".DS_Store"), "junk");
    await writeTestFile(path.join(basic, "teach/Thumbs.db"), "junk");
    await writeTestFile(path.join(basic, ".git/config"), "junk");
    await writeTestFile(path.join(basic, "teach/.git"), "gitdir: elsewhere");
    await mkdir(path.join(basic, "empty/deeper"), { recursive: true });
    expect(await readArchive(basic)).toEqual([
      { path: "SKILL.md", mode: "644", text: "# Grilling" },
      { path: "teach/notes.md", mode: "644", text: "notes" },
    ]);

    // Owner execute bit -> 755
    const modes = path.join(root, "modes/grilling");
    await writeTestFile(path.join(modes, "SKILL.md"), "x");
    await writeTestFile(path.join(modes, "run.sh"), "#!/bin/sh");
    await chmod(path.join(modes, "run.sh"), 0o744);
    await chmod(path.join(modes, "SKILL.md"), 0o611);
    expect((await readArchive(modes)).map(({ path: p, mode }) => ({ path: p, mode }))).toEqual([
      { path: "SKILL.md", mode: "644" },
      { path: "run.sh", mode: "755" },
    ]);

    // Skill folder that is itself a symlink
    await writeTestFile(path.join(root, "store/grilling/SKILL.md"), "# Grilling");
    await symlink(path.join(root, "store/grilling"), path.join(root, "linked-root"));
    expect(await readArchive(path.join(root, "linked-root"))).toEqual([
      { path: "SKILL.md", mode: "644", text: "# Grilling" },
    ]);

    // Internal symlinks archived under link path
    const internal = path.join(root, "internal/grilling");
    await writeTestFile(path.join(internal, "SKILL.md"), "# Grilling");
    await writeTestFile(path.join(internal, "teach/notes.md"), "notes");
    await symlink("teach", path.join(internal, "alias"));
    await symlink("../SKILL.md", path.join(internal, "teach/readme.md"));
    expect(await readArchive(internal)).toEqual([
      { path: "SKILL.md", mode: "644", text: "# Grilling" },
      { path: "alias/notes.md", mode: "644", text: "notes" },
      { path: "alias/readme.md", mode: "644", text: "# Grilling" },
      { path: "teach/notes.md", mode: "644", text: "notes" },
      { path: "teach/readme.md", mode: "644", text: "# Grilling" },
    ]);

    // DAG of symlinks to empty dirs is visited once (O(depth), not O(2^24))
    const dag = path.join(root, "dag/grilling");
    await writeTestFile(path.join(dag, "SKILL.md"), "x");
    let level = dag;
    for (let depth = 0; depth < 24; depth += 1) {
      await mkdir(path.join(level, "a"));
      await symlink("a", path.join(level, "b"));
      level = path.join(level, "a");
    }
    expect(await readArchive(dag)).toEqual([{ path: "SKILL.md", mode: "644", text: "x" }]);
  });

  it("refuses escaping symlinks, symlink cycles, dangling symlinks, sockets, and overly long paths", async () => {
    await writeTestFile(path.join(root, "secret"), "a key");

    // Linked skill folder names escaping files by link name
    await writeTestFile(path.join(root, "store/grilling-abc/SKILL.md"), "x");
    await symlink(path.join(root, "secret"), path.join(root, "store/grilling-abc/shared"));
    await symlink(path.join(root, "store/grilling-abc"), path.join(root, "grilling"));
    const linkedEscape = await readRefusal(path.join(root, "grilling"));
    expect("reason" in linkedEscape ? linkedEscape.reason : linkedEscape._tag).toMatch(
      /^`grilling\/shared` points outside/,
    );

    // Direct escaping symlink
    const escape = path.join(root, "escape/grilling");
    await writeTestFile(path.join(escape, "SKILL.md"), "x");
    await mkdir(path.join(escape, "teach"));
    await symlink(path.join(root, "secret"), path.join(escape, "teach/shared"));
    expect(await readRefusal(escape)).toMatchObject({
      _tag: "SkillFolderUnreadable",
      reason:
        "`grilling/teach/shared` points outside the skill's folder. A skill holds only its own files; copy what it needs into its folder.",
    });

    // Ancestor cycle
    const ancestor = path.join(root, "ancestor/grilling");
    await writeTestFile(path.join(ancestor, "SKILL.md"), "x");
    await mkdir(path.join(ancestor, "teach"));
    await symlink("..", path.join(ancestor, "teach/loop"));
    expect(await readRefusal(ancestor)).toMatchObject({
      reason:
        "`grilling/teach/loop` points to a folder that contains it, which makes a cycle of links. Remove the link from the skill's folder.",
    });

    // Mutual symlink cycle
    const mutual = path.join(root, "mutual/grilling");
    await writeTestFile(path.join(mutual, "SKILL.md"), "x");
    await symlink("b", path.join(mutual, "a"));
    await symlink("a", path.join(mutual, "b"));
    const mutualRefusal = await readRefusal(mutual);
    expect("reason" in mutualRefusal ? mutualRefusal.reason : mutualRefusal._tag).toMatch(
      /^`grilling\/[ab]` is part of a cycle of symbolic links\. Remove the link from the skill's folder\.$/,
    );

    // Dangling symlink
    const dangling = path.join(root, "dangling/grilling");
    await writeTestFile(path.join(dangling, "SKILL.md"), "x");
    await symlink("gone.md", path.join(dangling, "notes.md"));
    expect(await readRefusal(dangling)).toMatchObject({
      reason:
        "`grilling/notes.md` is a symbolic link to a file that does not exist. Remove the link, or copy the file it should point to into the skill's folder.",
    });

    // Socket
    const sock = path.join(root, "sock/grilling");
    await writeTestFile(path.join(sock, "SKILL.md"), "x");
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(path.join(sock, "agent.sock"), resolve));
    try {
      expect(await readRefusal(sock)).toMatchObject({
        reason:
          "`grilling/agent.sock` is a socket, not a file. A skill holds only files and folders; remove it from the skill's folder.",
      });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }

    // Path too long for tar
    const longPath = path.join(root, "long/grilling");
    await writeTestFile(path.join(longPath, "SKILL.md"), "x");
    const longName = `${"n".repeat(101)}.md`;
    await writeTestFile(path.join(longPath, longName), "x");
    expect(await readRefusal(longPath)).toMatchObject({
      reason: `\`grilling/${longName}\` is too long for a tar archive. Shorten its folder names or its file name.`,
    });
  });

  it("enforces file count limits (direct and via symlinks) and byte limits (actual and sparse)", async () => {
    // >1,000 files via symlink fan-out
    const dagFiles = path.join(root, "dag-files/grilling");
    await writeTestFile(path.join(dagFiles, "SKILL.md"), "x");
    let level = dagFiles;
    for (let depth = 0; depth < 10; depth += 1) {
      await mkdir(path.join(level, "a"));
      await symlink("a", path.join(level, "b"));
      level = path.join(level, "a");
    }
    await writeFile(path.join(level, "notes.md"), "notes");
    expect(await readRefusal(dagFiles)).toMatchObject({
      reason:
        "`grilling` has more than 1,000 files. A skill holds at most 1,000; remove the files it does not need.",
    });

    // >1,000 regular files
    const many = path.join(root, "many/grilling");
    await writeTestFile(path.join(many, "SKILL.md"), "x");
    await Promise.all(
      Array.from({ length: 1000 }, (_, index) =>
        writeFile(path.join(many, `f${String(index)}.md`), ""),
      ),
    );
    expect(await readRefusal(many)).toMatchObject({
      reason:
        "`grilling` has more than 1,000 files. A skill holds at most 1,000; remove the files it does not need.",
    });

    // Archive headers push exact MAX_SKILL_BYTES file over limit
    const big = path.join(root, "big/grilling");
    await writeTestFile(path.join(big, "SKILL.md"), "x");
    await writeFile(path.join(big, "big.bin"), new Uint8Array(MAX_SKILL_BYTES));
    expect(await readRefusal(big)).toMatchObject({ _tag: "SkillTooLarge", name: "grilling" });

    // Sparse 1 GiB file rejected before reading
    const sparse = path.join(root, "sparse/grilling");
    await writeTestFile(path.join(sparse, "SKILL.md"), "x");
    await writeFile(path.join(sparse, "huge.bin"), "");
    await truncate(path.join(sparse, "huge.bin"), 1024 ** 3);
    expect(await readRefusal(sparse)).toMatchObject({ _tag: "SkillTooLarge", name: "grilling" });
  });
});
