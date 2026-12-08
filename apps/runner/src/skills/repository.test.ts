/**
 * Tests that the runner lists the repository skills of a workspace from the
 * folders of its checkouts, on a temporary directory.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import {
  MAX_FACT_LENGTH,
  MAX_REPOSITORY_SKILLS,
  MAX_SKIPPED_REASON_LENGTH,
} from "@hercule/protocol";
import { MAX_LISTING_ENTRIES } from "./files";
import { listRepositorySkills, listWorkspaceRepositorySkills } from "./repository";

const roots: Array<string> = [];

afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Makes a link at `linkPath` to `target` that is written as a relative path, as a repository commits it. */
const linkTo = (target: string, linkPath: string): void =>
  symlinkSync(relative(dirname(linkPath), target), linkPath);

const makeRoot = (): string => {
  // Resolved, because macOS keeps temporary files under `/var`, a link to `/private/var`.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hercule-repository-skills-")));
  roots.push(root);
  return root;
};

/** Writes `<checkout>/<folder>/<name>/SKILL.md` with the given frontmatter lines. */
const writeSkill = (checkout: string, folder: string, name: string, frontmatter: string): void => {
  const file = join(checkout, folder, name, "SKILL.md");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `---\n${frontmatter}\n---\n\n# ${name}\n`);
};

/** Builds a checkout the way the registry records it, in `subdirectory` of `root` or at the root. */
const checkoutIn = (root: string, subdirectory: string | null, remote: string) => ({
  remote,
  path: subdirectory === null ? root : join(root, subdirectory),
});

const list = (workspace: Parameters<typeof listWorkspaceRepositorySkills>[0]) =>
  Effect.runPromise(listWorkspaceRepositorySkills(workspace));

describe("listRepositorySkills", () => {
  it("names skills and skipped folders by checkout, root remote, and real workspace root", async () => {
    // 1. Multi-checkout naming avoids clashes and prefixes skipped paths.
    {
      const root = makeRoot();
      writeSkill(join(root, "api"), ".agents/skills", "release", "description: Ships the API");
      writeSkill(join(root, "web"), ".claude/skills", "release", "description: Ships the web app");
      writeSkill(join(root, "web"), ".agents/skills", "My_Skill", "description: Bad name");

      const { skills, skipped } = await list({
        root,
        checkouts: [
          checkoutIn(root, "api", "github.com/acme/api"),
          checkoutIn(root, "web", "github.com/acme/web"),
        ],
      });

      expect(
        skills.map(({ checkoutName, name, path, absolutePath, description }) => ({
          checkoutName,
          name,
          path,
          absolutePath,
          description,
        })),
      ).toEqual([
        {
          checkoutName: "api",
          name: "release",
          path: "api/.agents/skills/release",
          absolutePath: join(root, "api/.agents/skills/release"),
          description: "Ships the API",
        },
        {
          checkoutName: "web",
          name: "release",
          path: "web/.claude/skills/release",
          absolutePath: join(root, "web/.claude/skills/release"),
          description: "Ships the web app",
        },
      ]);
      expect(skipped).toHaveLength(1);
      expect(skipped[0]?.path).toBe("web/.agents/skills/My_Skill");
      expect(skipped[0]?.reason).toMatch(
        /^`web\/\.agents\/skills\/My_Skill` is not a valid skill name/,
      );
    }

    // 2. Root checkout uses repo name from remote.
    {
      const root = makeRoot();
      writeSkill(root, ".agents/skills", "release", "description: Ships it");
      const { skills } = await list({
        root,
        checkouts: [checkoutIn(root, null, "https://github.com/theagenticage/hercule.git")],
      });
      expect(skills.map((skill) => `${skill.checkoutName}:${skill.name}`)).toEqual([
        "hercule:release",
      ]);
    }

    // 3. Symlinked workspace root still reports paths relative to the real root.
    {
      const real = makeRoot();
      writeSkill(join(real, "web"), ".agents/skills", "release", "description: Ships");
      const alias = join(makeRoot(), "alias");
      symlinkSync(real, alias);
      const { skills } = await list({
        root: alias,
        checkouts: [checkoutIn(real, "web", "github.com/acme/web")],
      });
      expect(skills.map((skill) => skill.path)).toEqual(["web/.agents/skills/release"]);
    }
  });

  it("prefers .agents/skills over .claude/skills and deduplicates linked skill folders or entries", async () => {
    // 1. Same name in both folders: .agents/skills wins, .claude/skills entry is skipped.
    {
      const root = makeRoot();
      writeSkill(root, ".claude/skills", "release", "description: From claude");
      writeSkill(root, ".claude/skills", "build", "description: Builds");
      writeSkill(root, ".agents/skills", "release", "description: From agents");

      const { skills, skipped } = await list({
        root,
        checkouts: [checkoutIn(root, null, "github.com/acme/app")],
      });

      expect(skills.map((skill) => [skill.name, skill.path, skill.description])).toEqual([
        ["build", ".claude/skills/build", "Builds"],
        ["release", ".agents/skills/release", "From agents"],
      ]);
      expect(skipped).toEqual([
        {
          path: ".claude/skills/release",
          reason: "`.agents/skills/release` has the same name",
        },
      ]);
    }

    // 2. .claude/skills linking to .agents/skills (relative or single-skill link) lists once with no skip.
    {
      const root = makeRoot();
      writeSkill(root, ".agents/skills", "release", "description: Ships it");
      writeSkill(root, ".agents/skills", "build", "description: Builds");
      mkdirSync(join(root, ".claude"));
      symlinkSync("../.agents/skills", join(root, ".claude/skills"));

      const other = makeRoot();
      writeSkill(other, ".agents/skills", "release", "description: Ships it");
      mkdirSync(join(other, ".claude/skills"), { recursive: true });
      symlinkSync("../../.agents/skills/release", join(other, ".claude/skills/release"));

      for (const checkoutRoot of [root, other]) {
        const { skills, skipped } = await list({
          root: checkoutRoot,
          checkouts: [checkoutIn(checkoutRoot, null, "github.com/acme/app")],
        });
        expect(
          skills.map((skill) => skill.path).filter((path) => path.includes("release")),
        ).toEqual([".agents/skills/release"]);
        expect(skipped).toEqual([]);
      }
    }
  });

  it("skips invalid skill folders and mismatched frontmatter names with reasons", async () => {
    const root = makeRoot();
    const folder = ".agents/skills";
    writeSkill(root, folder, "Bad_Name", "description: Not a valid name");
    writeSkill(root, folder, "no-description", "name: no-description");
    writeSkill(root, folder, "too-long", `description: ${"x".repeat(1025)}`);
    writeSkill(root, folder, "broken-yaml", "description: [unclosed");
    mkdirSync(join(root, folder, "no-file"), { recursive: true });
    writeSkill(root, folder, "renamed", "name: other-name\ndescription: Differs");
    writeSkill(root, folder, "matching", "name: matching\ndescription: Same name");
    writeSkill(root, folder, "unnamed", "description: No name");

    const { skills, skipped } = await list({
      root,
      checkouts: [checkoutIn(root, null, "github.com/acme/app")],
    });

    expect(skills.map((skill) => skill.name)).toEqual(["matching", "unnamed"]);
    const reasons = Object.fromEntries(skipped.map((entry) => [entry.path, entry.reason]));
    expect(Object.keys(reasons).sort()).toEqual([
      ".agents/skills/Bad_Name",
      ".agents/skills/broken-yaml",
      ".agents/skills/no-description",
      ".agents/skills/no-file",
      ".agents/skills/renamed",
      ".agents/skills/too-long",
    ]);
    expect(reasons[".agents/skills/Bad_Name"]).toContain("not a valid skill name");
    expect(reasons[".agents/skills/broken-yaml"]).toContain("not valid YAML");
    expect(reasons[".agents/skills/no-description"]).toContain("no description");
    expect(reasons[".agents/skills/no-file"]).toContain("has no SKILL.md");
    expect(reasons[".agents/skills/too-long"]).toContain("1025 characters");
    expect(reasons[".agents/skills/renamed"]).toBe(
      "`.agents/skills/renamed`: its frontmatter name `other-name` differs from its folder name `renamed`; the Agent Skills format requires them to match",
    );
  });

  it("skips duplicate checkout prefixes and truncates/sanitizes huge or control-char names", async () => {
    // 1. Duplicate checkout prefix.
    {
      const root = makeRoot();
      writeSkill(join(root, "foo.js"), ".agents/skills", "release", "description: First");
      writeSkill(join(root, "foo-js"), ".agents/skills", "release", "description: Second");

      const { skills, skipped } = await list({
        root,
        checkouts: [
          checkoutIn(root, "foo.js", "github.com/acme/foo.js"),
          checkoutIn(root, "foo-js", "github.com/acme/foo-js"),
        ],
      });

      expect(skills.map((skill) => [skill.checkoutName, skill.description])).toEqual([
        ["foo-js", "First"],
      ]);
      expect(skipped).toEqual([
        {
          path: "foo-js/.agents/skills/release",
          reason:
            "checkout `foo-js` has the same skill prefix as another checkout in this workspace",
        },
      ]);
    }

    // 2. Huge frontmatter name and control chars in folder name.
    {
      const root = makeRoot();
      writeSkill(
        root,
        ".agents/skills",
        "big",
        `name: "${"x".repeat(5000)}\\nsecond line"\ndescription: Too big`,
      );
      mkdirSync(join(root, ".agents/skills", `Bad\nName${"y".repeat(200)}`), { recursive: true });

      const { skills, skipped } = await list({
        root,
        checkouts: [checkoutIn(root, null, "github.com/acme/app")],
      });

      expect(skills).toEqual([]);
      expect(skipped).toHaveLength(2);
      for (const entry of skipped) {
        expect(entry.reason.length).toBeLessThanOrEqual(MAX_SKIPPED_REASON_LENGTH);
        expect(entry.path.length).toBeLessThanOrEqual(MAX_FACT_LENGTH);
        expect(entry.reason + entry.path).not.toMatch(/\p{Cc}/u);
      }
      expect(skipped.find((entry) => entry.path.includes("big"))?.reason).toContain(
        `${"x".repeat(64)}...`,
      );
      expect(skipped.find((entry) => entry.path.includes("Bad"))?.path).toContain("Bad\\u{a}Name");
    }
  });

  it("enforces checkout containment for symlinked skill dirs/files, rejects pipes, and still lists valid targets of rejected links", async () => {
    // 1. .agents symlinked outside checkout.
    {
      const root = makeRoot();
      const outside = makeRoot();
      writeSkill(outside, "skills", "private", "description: The user's own skill");
      linkTo(outside, join(root, ".agents"));
      writeSkill(root, ".claude/skills", "kept", "description: Inside the checkout");

      const { skills, skipped } = await list({
        root,
        checkouts: [checkoutIn(root, null, "github.com/acme/app")],
      });
      expect(skills.map((skill) => skill.name)).toEqual(["kept"]);
      expect(skipped).toEqual([
        { path: ".agents/skills", reason: "`.agents/skills` leads outside its checkout" },
      ]);
      expect(JSON.stringify(skipped)).not.toContain(outside);
    }

    // 2. Skill folder linking outside checkout or to a plain file.
    {
      const root = makeRoot();
      const outside = makeRoot();
      writeSkill(outside, "", "evil", "description: Not in the checkout");
      mkdirSync(join(root, ".agents/skills"), { recursive: true });
      linkTo(join(outside, "evil"), join(root, ".agents/skills/evil"));
      writeFileSync(join(root, "README.md"), "not a skill");
      symlinkSync("../../README.md", join(root, ".agents/skills/readme"));
      writeSkill(root, ".agents/skills", "good", "description: Works");

      const { skills, skipped } = await list({
        root,
        checkouts: [checkoutIn(root, null, "github.com/acme/app")],
      });
      expect(skills.map((skill) => skill.name)).toEqual(["good"]);
      expect(skipped).toEqual([
        { path: ".agents/skills/evil", reason: "`.agents/skills/evil` leads outside its checkout" },
        {
          path: ".agents/skills/readme",
          reason: "`.agents/skills/readme` is a link to a file, not to a folder",
        },
      ]);
    }

    // 3. SKILL.md linking outside checkout or being a FIFO pipe.
    {
      const root = makeRoot();
      const outside = makeRoot();
      writeFileSync(join(outside, "SKILL.md"), "---\ndescription: Elsewhere\n---\n");
      mkdirSync(join(root, ".agents/skills/linked"), { recursive: true });
      linkTo(join(outside, "SKILL.md"), join(root, ".agents/skills/linked/SKILL.md"));
      mkdirSync(join(root, ".agents/skills/piped"), { recursive: true });
      Bun.spawnSync(["mkfifo", join(root, ".agents/skills/piped/SKILL.md")]);

      const { skills, skipped } = await list({
        root,
        checkouts: [checkoutIn(root, null, "github.com/acme/app")],
      });
      expect(skills).toEqual([]);
      expect(skipped).toEqual([
        {
          path: ".agents/skills/linked",
          reason: "`.agents/skills/linked`: its SKILL.md leads outside its checkout",
        },
        {
          path: ".agents/skills/piped",
          reason: "`.agents/skills/piped`: its SKILL.md is not a regular file",
        },
      ]);
    }

    // 4. Valid target skill is still listed when symlinks with rejected names point at it.
    {
      const root = makeRoot();
      writeSkill(root, ".agents/skills", "zzz", "name: zzz\ndescription: The real one");
      symlinkSync("zzz", join(root, ".agents/skills/Aaa"));
      symlinkSync("zzz", join(root, ".agents/skills/bbb"));

      const { skills, skipped } = await list({
        root,
        checkouts: [checkoutIn(root, null, "github.com/acme/app")],
      });
      expect(skills.map((skill) => skill.name)).toEqual(["zzz"]);
      expect(skipped.map((entry) => entry.path)).toEqual([
        ".agents/skills/Aaa",
        ".agents/skills/bbb",
      ]);
      expect(skipped[0]?.reason).toContain("not a valid skill name");
      expect(skipped[1]?.reason).toContain("differs from its folder name");
    }
  });

  it("caps skills and skipped folders at 256 and sets truncated only when entries are dropped", async () => {
    const listCheckoutWith = async (skillCount: number, skippedCount: number) => {
      const root = makeRoot();
      for (let index = 0; index < skillCount; index++) {
        writeSkill(
          root,
          ".agents/skills",
          `skill-${String(index).padStart(3, "0")}`,
          "description: A",
        );
      }
      for (let index = 0; index < skippedCount; index++) {
        mkdirSync(join(root, ".claude/skills", `Bad_${String(index)}`), { recursive: true });
      }
      return list({ root, checkouts: [checkoutIn(root, null, "github.com/acme/app")] });
    };

    const single = await listCheckoutWith(1, 0);
    expect(single.truncated, "single skill").toBe(false);

    const fullSkills = await listCheckoutWith(MAX_REPOSITORY_SKILLS, 0);
    expect(fullSkills.skills).toHaveLength(MAX_REPOSITORY_SKILLS);
    expect(fullSkills.truncated, "exact skill cap").toBe(false);

    // The 257th skill is shown as a skipped folder, so nothing is left out.
    const oneSkillTooMany = await listCheckoutWith(MAX_REPOSITORY_SKILLS + 1, 0);
    expect(oneSkillTooMany.skills).toHaveLength(MAX_REPOSITORY_SKILLS);
    expect(oneSkillTooMany.skipped.map((entry) => entry.reason)).toEqual([
      "this workspace already offers 256 skills",
    ]);
    expect(oneSkillTooMany.truncated, "257th skill recorded as skipped").toBe(false);

    const overflow = await listCheckoutWith(300, 400);
    expect(overflow.skills).toHaveLength(MAX_REPOSITORY_SKILLS);
    expect(overflow.skipped).toHaveLength(MAX_REPOSITORY_SKILLS);
    expect(overflow.skipped[0]?.reason).toBe("this workspace already offers 256 skills");
    expect(overflow.truncated, "overflow").toBe(true);

    const fullSkipped = await listCheckoutWith(0, MAX_REPOSITORY_SKILLS);
    expect(fullSkipped.skipped).toHaveLength(MAX_REPOSITORY_SKILLS);
    expect(fullSkipped.truncated, "exact skipped cap").toBe(false);

    const tooManySkipped = await listCheckoutWith(0, MAX_REPOSITORY_SKILLS + 1);
    expect(tooManySkipped.skipped).toHaveLength(MAX_REPOSITORY_SKILLS);
    expect(tooManySkipped.truncated, "skipped overflow").toBe(true);

    // Full lists followed by an empty checkout are not truncated.
    const root = makeRoot();
    for (let index = 0; index < MAX_REPOSITORY_SKILLS; index++) {
      writeSkill(
        join(root, "api"),
        ".agents/skills",
        `skill-${String(index).padStart(3, "0")}`,
        "description: A",
      );
      mkdirSync(join(root, "api", ".claude/skills", `Bad_${String(index)}`), { recursive: true });
    }
    mkdirSync(join(root, "web"));
    const withEmptyPeer = await list({
      root,
      checkouts: [
        checkoutIn(root, "api", "github.com/acme/api"),
        checkoutIn(root, "web", "github.com/acme/web"),
      ],
    });
    expect(withEmptyPeer.skills).toHaveLength(MAX_REPOSITORY_SKILLS);
    expect(withEmptyPeer.skipped).toHaveLength(MAX_REPOSITORY_SKILLS);
    expect(withEmptyPeer.truncated, "full + empty peer").toBe(false);
  });

  it("fails only when the workspace directory itself cannot be read", async () => {
    const root = makeRoot();
    const missing = join(root, "gone");

    const failure = await Effect.runPromise(
      Effect.flip(
        listWorkspaceRepositorySkills({
          root: missing,
          checkouts: [checkoutIn(missing, null, "github.com/acme/app")],
        }),
      ),
    );
    expect(failure).toMatch(/^the workspace folder cannot be read: ENOENT/);
    expect(failure).not.toContain(root);
    await expect(
      list({ root, checkouts: [checkoutIn(root, null, "github.com/acme/app")] }),
    ).resolves.toEqual({ skills: [], skipped: [], truncated: false });
  });
});

describe("listRepositorySkills frontmatter", () => {
  const listOne = async (frontmatter: string) => {
    const root = makeRoot();
    writeSkill(root, ".agents/skills", "app", frontmatter);
    return list({ root, checkouts: [checkoutIn(root, null, "github.com/acme/app")] });
  };

  it("validates frontmatter name types, empty names, control characters, and multiline descriptions", async () => {
    for (const [frontmatter, kind] of [
      ["name: 123\ndescription: A", "a number"],
      ["name: true\ndescription: A", "true or false"],
      ["name: [a, b]\ndescription: A", "a list"],
      ["name: {a: b}\ndescription: A", "a mapping"],
    ] as const) {
      const { skills, skipped } = await listOne(frontmatter);
      expect(skills, kind).toEqual([]);
      expect(skipped, kind).toEqual([
        {
          path: ".agents/skills/app",
          reason: `\`.agents/skills/app\`: its frontmatter name is ${kind}, not text; write it as text`,
        },
      ]);
    }

    for (const nameLine of ["name:", 'name: ""', "name: ~"]) {
      const { skills, skipped } = await listOne(`${nameLine}\ndescription: A`);
      expect(skipped, nameLine).toEqual([]);
      expect(
        skills.map((skill) => skill.name),
        nameLine,
      ).toEqual(["app"]);
    }

    for (const bad of ["a\\u0001b", "a\\u0085b", "a\\u202Eb", "a\\u007Fb"]) {
      const { skills, skipped } = await listOne(`description: "${bad}"`);
      expect(skills, bad).toEqual([]);
      expect(skipped[0]?.reason, bad).toBe(
        "`.agents/skills/app`: its description has a control character",
      );
    }

    const { skills, skipped } = await listOne("description: |\n  Line one\n  Line two\tend");
    expect(skipped).toEqual([]);
    expect(skills.map((skill) => skill.description)).toEqual(["Line one\nLine two\tend"]);
  });

  it("distinguishes frontmatter longer than 64 KiB from missing frontmatter", async () => {
    const { skipped: tooLong } = await listOne(`description: A\npadding: ${"x".repeat(70 * 1024)}`);
    expect(tooLong).toEqual([
      {
        path: ".agents/skills/app",
        reason: "`.agents/skills/app`: its frontmatter is longer than 64 KiB",
      },
    ]);

    const root = makeRoot();
    mkdirSync(join(root, ".agents/skills/app"), { recursive: true });
    writeFileSync(join(root, ".agents/skills/app/SKILL.md"), "# no frontmatter\n");
    const { skipped: missing } = await list({
      root,
      checkouts: [checkoutIn(root, null, "github.com/acme/app")],
    });
    expect(missing[0]?.reason).toContain("no frontmatter between two `---` lines");
  });
});

describe("listRepositorySkills reports a folder once", () => {
  it("deduplicates broken skills across linked folders/entries and ignores plain files", async () => {
    // 1. Folder symlink (.claude/skills -> .agents/skills).
    {
      const root = makeRoot();
      writeSkill(root, ".agents/skills", "broken", "name: broken");
      mkdirSync(join(root, ".agents/skills/Bad_Name"), { recursive: true });
      mkdirSync(join(root, ".claude"));
      symlinkSync("../.agents/skills", join(root, ".claude/skills"));

      const { skills, skipped } = await list({
        root,
        checkouts: [checkoutIn(root, null, "github.com/acme/app")],
      });
      expect(skills).toEqual([]);
      expect(skipped.map((entry) => entry.path)).toEqual([
        ".agents/skills/Bad_Name",
        ".agents/skills/broken",
      ]);
    }

    // 2. Single-skill symlink.
    {
      const root = makeRoot();
      writeSkill(root, ".agents/skills", "broken", "name: broken");
      mkdirSync(join(root, ".claude/skills"), { recursive: true });
      symlinkSync("../../.agents/skills/broken", join(root, ".claude/skills/broken"));

      const { skipped } = await list({
        root,
        checkouts: [checkoutIn(root, null, "github.com/acme/app")],
      });
      expect(skipped.map((entry) => entry.path)).toEqual([".agents/skills/broken"]);
    }

    // 3. Plain files and links to files with non-skill names are ignored.
    {
      const root = makeRoot();
      mkdirSync(join(root, ".agents/skills"), { recursive: true });
      writeFileSync(join(root, ".agents/skills/README.md"), "not a skill");
      symlinkSync("../../README.md", join(root, ".agents/skills/Notes.md"));
      writeFileSync(join(root, "README.md"), "x");

      const { skills, skipped } = await list({
        root,
        checkouts: [checkoutIn(root, null, "github.com/acme/app")],
      });
      expect({ skills, skipped }).toEqual({ skills: [], skipped: [] });
    }
  });
});

describe("listRepositorySkills inside a skill folder", () => {
  const listApp = async (root: string) => {
    return list({ root, checkouts: [checkoutIn(root, null, "github.com/acme/app")] });
  };

  it("refuses escaping or dangling links inside a skill folder while surviving link loops", async () => {
    const root = makeRoot();
    const outside = makeRoot();
    writeSkill(
      join(outside, ".claude"),
      "skills",
      "user-secret-skill",
      "description: The user's own",
    );
    writeSkill(root, ".agents/skills", "deploy", "description: Deploys");
    linkTo(join(outside, ".claude/skills"), join(root, ".agents/skills/deploy/refs"));
    writeSkill(root, ".agents/skills", "dangling", "description: D");
    symlinkSync("gone", join(root, ".agents/skills/dangling/ref"));
    writeSkill(root, ".agents/skills", "looping", "description: L");
    symlinkSync(".", join(root, ".agents/skills/looping/self"));
    writeSkill(root, ".agents/skills", "kept", "description: Fine");

    const { skills, skipped } = await listApp(root);

    expect(skills.map((skill) => skill.name)).toEqual(["kept", "looping"]);
    expect(skipped.map((entry) => entry.path)).toEqual([
      ".agents/skills/dangling",
      ".agents/skills/deploy",
    ]);
    expect(skipped[0]?.reason).toMatch(
      /^`\.agents\/skills\/dangling`: its folder holds the link `ref`, which cannot be followed: ENOENT/,
    );
    expect(skipped[1]?.reason).toBe(
      "`.agents/skills/deploy`: its folder holds the link `refs`, which leads outside its checkout",
    );
    expect(JSON.stringify(skipped)).not.toContain(outside);
  });

  it("refuses nested skills at any depth and follows internal symlinks to detect them", async () => {
    // 1. Nested SKILL.md (case-insensitive) at depth.
    {
      const root = makeRoot();
      writeSkill(root, ".agents/skills", "deploy", "description: Deploys");
      writeSkill(
        join(root, ".agents/skills/deploy/x"),
        "hidden",
        "hidden-nested",
        "description: H",
      );
      writeSkill(root, ".agents/skills", "other", "description: Other");
      mkdirSync(join(root, ".agents/skills/other/docs"));
      writeFileSync(join(root, ".agents/skills/other/docs/Skill.MD"), "x");

      const { skills, skipped } = await listApp(root);
      expect(skills).toEqual([]);
      expect(skipped.map((entry) => [entry.path, entry.reason])).toEqual([
        [
          ".agents/skills/deploy",
          "`.agents/skills/deploy`: its folder holds a second skill, `x/hidden/hidden-nested/SKILL.md`",
        ],
        [
          ".agents/skills/other",
          "`.agents/skills/other`: its folder holds a second skill, `docs/Skill.MD`",
        ],
      ]);
    }

    // 2. Internal symlink to a sibling skill is refused; internal symlink to a shared file is allowed.
    {
      const root = makeRoot();
      writeSkill(root, ".agents/skills", "deploy", "description: Deploys");
      writeSkill(root, ".agents/skills", "sibling", "description: Sibling");
      symlinkSync("../sibling", join(root, ".agents/skills/deploy/more"));
      writeFileSync(join(root, "shared.md"), "shared");
      symlinkSync("../../../shared.md", join(root, ".agents/skills/sibling/shared.md"));

      const { skills, skipped } = await listApp(root);
      expect(skills.map((skill) => skill.name)).toEqual(["sibling"]);
      expect(skipped.map((entry) => entry.reason)).toEqual([
        "`.agents/skills/deploy`: its folder holds a second skill, `more/SKILL.md`",
      ]);
    }
  });
});

const NO_MAIN_WORKSPACE_API =
  "the repo `api` has no ready main workspace on this runner; provision or attach its main workspace on this runner";
const NO_MAIN_WORKSPACE_APP =
  "the repo `app` has no ready main workspace on this runner; provision or attach its main workspace on this runner";

describe("listRepositorySkills checkouts", () => {
  const run = (checkouts: Parameters<typeof listRepositorySkills>[0]) =>
    Effect.runPromise(listRepositorySkills(checkouts));

  it("lists checkout skills by subdirectory, reports missing/unreadable checkouts while reserving prefixes, and counts them against the skipped limit", async () => {
    const folder = makeRoot();
    writeSkill(folder, ".claude/skills", "release", "description: Ships it");
    const single = await run([
      { remote: "github.com/acme/api", subdirectory: "api", path: folder },
    ]);
    expect({ skipped: single.skipped, truncated: single.truncated }).toEqual({
      skipped: [],
      truncated: false,
    });
    expect(single.skills.map((skill) => [skill.checkoutName, skill.path])).toEqual([
      ["api", "api/.claude/skills/release"],
    ]);

    const present = makeRoot();
    writeSkill(present, ".agents/skills", "release", "description: Ships it");
    const gone = join(makeRoot(), "gone");
    const missing = await run([
      { remote: "github.com/acme/api", subdirectory: "api", path: null },
      { remote: "github.com/acme/web", subdirectory: "web", path: gone },
      { remote: "github.com/acme/api", subdirectory: "api", path: present },
      { remote: "github.com/acme/app", subdirectory: null, path: null },
    ]);
    expect(missing.skills).toEqual([]);
    expect(missing.skipped.map((entry) => [entry.path, entry.reason])).toEqual([
      ["api", NO_MAIN_WORKSPACE_API],
      ["web", expect.stringMatching(/^the checkout folder cannot be read: ENOENT/)],
      [
        "api/.agents/skills/release",
        "checkout `api` has the same skill prefix as another checkout in this workspace",
      ],
      [".", NO_MAIN_WORKSPACE_APP],
    ]);
    expect(JSON.stringify(missing.skipped)).not.toContain(gone);

    const overflow = await run(
      Array.from({ length: MAX_REPOSITORY_SKILLS + 1 }, (_, index) => ({
        remote: `github.com/acme/repo-${String(index)}`,
        subdirectory: `repo-${String(index)}`,
        path: null,
      })),
    );
    expect(overflow.skipped).toHaveLength(MAX_REPOSITORY_SKILLS);
    expect(overflow.truncated).toBe(true);
  });
});

describe("listRepositorySkills reads a link as text before it follows it", () => {
  // The targets below do not exist. A listing that followed them would report
  // "cannot be read" or "cannot be followed" with an ENOENT, not the reason asserted.
  const listApp = (root: string) =>
    list({ root, checkouts: [checkoutIn(root, null, "github.com/acme/app")] });

  it("refuses absolute targets, escaping relative targets, and escaping link chains without following them", async () => {
    // 1. Absolute targets on skills folder, skill folder, and SKILL.md.
    {
      const root = makeRoot();
      mkdirSync(join(root, ".agents/skills/linked-markdown"), { recursive: true });
      symlinkSync("/hercule-test-never-created/a", join(root, ".agents/skills/evil"));
      symlinkSync(
        "/hercule-test-never-created/b",
        join(root, ".agents/skills/linked-markdown/SKILL.md"),
      );
      symlinkSync("/hercule-test-never-created/c", join(root, ".claude"));

      const { skills, skipped } = await listApp(root);
      expect(skills).toEqual([]);
      const absolute = "goes through a link with an absolute target; use a relative link";
      expect(skipped.map((entry) => [entry.path, entry.reason])).toEqual([
        [".agents/skills/evil", `\`.agents/skills/evil\` ${absolute}`],
        [
          ".agents/skills/linked-markdown",
          `\`.agents/skills/linked-markdown\`: its SKILL.md ${absolute}`,
        ],
        [".claude/skills", `\`.claude/skills\` ${absolute}`],
      ]);
    }

    // 2. Escaping relative link (and ignoring non-skill names) + absolute link inside skill folder.
    {
      const root = makeRoot();
      mkdirSync(join(root, ".agents/skills"), { recursive: true });
      symlinkSync("../../../hercule-test-never-created", join(root, ".agents/skills/evil"));
      symlinkSync("../../../hercule-test-never-created", join(root, ".agents/skills/Not_A_Name"));
      writeSkill(root, ".agents/skills", "deploy", "description: Deploys");
      symlinkSync("/hercule-test-never-created", join(root, ".agents/skills/deploy/refs"));

      const { skills, skipped } = await listApp(root);
      expect(skills).toEqual([]);
      expect(skipped).toEqual([
        {
          path: ".agents/skills/deploy",
          reason:
            "`.agents/skills/deploy`: its folder holds the link `refs`, which goes through a link with an absolute target; use a relative link",
        },
        {
          path: ".agents/skills/evil",
          reason: "`.agents/skills/evil` leads outside its checkout",
        },
      ]);
    }

    // 3. Chain of links inside checkout ending outside it.
    {
      const root = makeRoot();
      const outside = makeRoot();
      writeSkill(outside, "", "private", "description: The user's own");
      mkdirSync(join(root, ".agents/skills"), { recursive: true });
      linkTo(join(outside, "private"), join(root, "hop"));
      symlinkSync("../../hop", join(root, ".agents/skills/chained"));

      const { skills, skipped } = await listApp(root);
      expect(skills).toEqual([]);
      expect(skipped).toEqual([
        {
          path: ".agents/skills/chained",
          reason: "`.agents/skills/chained` leads outside its checkout",
        },
      ]);
    }
  });
});

describe("listRepositorySkills bounds the whole listing", () => {
  it("stops when the skill folders hold too many files and folders in all, and says so", async () => {
    const root = makeRoot();
    // Every skill links to the same folder of 400 subfolders, so each walk reads 400 more
    // entries. 60 skills would read 24,000 entries; the listing allows 10,000.
    const big = join(root, "big");
    for (let index = 0; index < 400; index++) {
      mkdirSync(join(big, `d${String(index).padStart(4, "0")}`), { recursive: true });
    }
    for (let index = 0; index < 60; index++) {
      const name = `skill-${String(index).padStart(2, "0")}`;
      writeSkill(root, ".agents/skills", name, "description: A");
      symlinkSync("../../../big", join(root, ".agents/skills", name, "a"));
      symlinkSync("/hercule-test-never-created", join(root, ".agents/skills", name, "zz"));
    }

    const { skills, skipped, truncated } = await list({
      root,
      checkouts: [checkoutIn(root, null, "github.com/acme/app")],
    });

    // `zz` makes every skill refused, after its walk read `big` once.
    expect(skills).toEqual([]);
    expect(truncated).toBe(true);
    expect(skipped.at(-1)?.reason).toContain(
      `the listing looks at ${String(MAX_LISTING_ENTRIES)} files and folders at most`,
    );
    expect(skipped.length).toBeLessThan(60);
  });

  it("stops looking at folders once both lists are full and one entry was left out", async () => {
    const root = makeRoot();
    for (let index = 0; index < MAX_REPOSITORY_SKILLS; index++) {
      writeSkill(
        root,
        ".agents/skills",
        `skill-${String(index).padStart(3, "0")}`,
        "description: A",
      );
    }
    for (let index = 0; index < MAX_REPOSITORY_SKILLS + 1; index++) {
      mkdirSync(join(root, ".claude/skills", `Bad_${String(index)}`), { recursive: true });
    }
    // Thousands of links after the cut: none of them can change the answer.
    mkdirSync(join(root, "target"));
    for (let index = 0; index < 3000; index++) {
      symlinkSync("../../target", join(root, ".agents/skills", `zz-${String(index)}`));
    }

    const { skills, skipped, truncated } = await list({
      root,
      checkouts: [checkoutIn(root, null, "github.com/acme/app")],
    });

    expect(skills).toHaveLength(MAX_REPOSITORY_SKILLS);
    expect(skipped).toHaveLength(MAX_REPOSITORY_SKILLS);
    expect(truncated).toBe(true);
  });
});

describe("listRepositorySkills charges every entry as it reads it", () => {
  it("stops a skills folder of plain files at the budget instead of reading it to the end", async () => {
    const root = makeRoot();
    mkdirSync(join(root, ".agents/skills"), { recursive: true });
    for (let index = 0; index < MAX_LISTING_ENTRIES + 500; index++) {
      writeFileSync(join(root, ".agents/skills", `file-${String(index)}`), "");
    }

    const { skills, skipped, truncated } = await list({
      root,
      checkouts: [checkoutIn(root, null, "github.com/acme/app")],
    });

    expect(skills).toEqual([]);
    expect(truncated).toBe(true);
    expect(skipped).toEqual([
      {
        path: ".agents/skills",
        reason: `the listing looks at ${String(MAX_LISTING_ENTRIES)} files and folders at most; this folder and everything after it were not read`,
      },
    ]);
  });
});

describe("listRepositorySkills refuses a SKILL.md path the file system cannot open", () => {
  it("refuses a link that goes back past a file, and one with a trailing slash on a file", async () => {
    const root = makeRoot();
    writeSkill(root, ".agents/skills", "dotted", "description: Dotted");
    writeSkill(root, ".agents/skills", "slashed", "description: Slashed");
    for (const name of ["dotted", "slashed"]) {
      const folder = join(root, ".agents/skills", name);
      writeFileSync(join(folder, "actual.md"), "---\ndescription: Elsewhere\n---\n");
      writeFileSync(join(folder, "plain"), "x");
      rmSync(join(folder, "SKILL.md"));
    }
    symlinkSync("plain/../actual.md", join(root, ".agents/skills/dotted/SKILL.md"));
    symlinkSync("actual.md/", join(root, ".agents/skills/slashed/SKILL.md"));

    const { skills, skipped } = await list({
      root,
      checkouts: [checkoutIn(root, null, "github.com/acme/app")],
    });

    expect(skills).toEqual([]);
    expect(skipped).toEqual([
      {
        path: ".agents/skills/dotted",
        reason: "`.agents/skills/dotted`: its SKILL.md goes through `plain`, which is not a folder",
      },
      {
        path: ".agents/skills/slashed",
        reason:
          "`.agents/skills/slashed`: its SKILL.md goes through `actual.md`, which is not a folder",
      },
    ]);
  });
});

/** Returns true when the temporary directory's file system treats `a` and `A` as one name. */
const ignoresLetterCase = (): boolean => {
  const probe = makeRoot();
  writeFileSync(join(probe, "a"), "");
  return existsSync(join(probe, "A"));
};

describe.skipIf(!ignoresLetterCase())(
  "listRepositorySkills on a file system that ignores letter case",
  () => {
    it("deduplicates self-links and differently cased links to the same skill folder", async () => {
      {
        const root = makeRoot();
        writeSkill(root, ".agents/skills", "demo", "description: Works");
        symlinkSync("../DEMO", join(root, ".agents/skills/demo/refs"));
        const { skills, skipped } = await list({
          root,
          checkouts: [checkoutIn(root, null, "github.com/acme/app")],
        });
        expect(skipped).toEqual([]);
        expect(skills.map((skill) => skill.name)).toEqual(["demo"]);
      }

      {
        const root = makeRoot();
        writeSkill(root, "Store", "one", "description: Works");
        mkdirSync(join(root, ".agents/skills"), { recursive: true });
        symlinkSync("../../Store/one", join(root, ".agents/skills/one"));
        symlinkSync("../../STORE/one", join(root, ".agents/skills/two"));
        const { skills, skipped } = await list({
          root,
          checkouts: [checkoutIn(root, null, "github.com/acme/app")],
        });
        expect(skipped).toEqual([]);
        expect(skills.map((skill) => skill.name)).toEqual(["one"]);
      }
    });
  },
);
