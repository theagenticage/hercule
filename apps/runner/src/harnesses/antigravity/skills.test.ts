/**
 * Tests staging the skills of an Antigravity Thread, on real temporary folders
 * laid out the way the runner lays out a session skills folder.
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { cleanupHomes, createScratchHome } from "../testing";
import { stageAgySkills } from "./skills";

/** The runner context fields that say which skills a session has. */
type SkillsContext = Parameters<typeof stageAgySkills>[0];

afterEach(cleanupHomes);

/**
 * Lays out a session skills folder with library skills in `skills/<name>` and
 * each repository's skills as links in `repositories/<checkout>/skills` to
 * folders of a checkout, as the runner does.
 */
const createSession = (options: {
  readonly library?: ReadonlyArray<string>;
  readonly repositories?: ReadonlyArray<{ checkout: string; skills: ReadonlyArray<string> }>;
}): SkillsContext => {
  const root = createScratchHome("antigravity-skills");
  const sessionSkillsFolder = join(root, "session-skills", "s1");
  mkdirSync(sessionSkillsFolder, { recursive: true });
  for (const name of options.library ?? []) {
    mkdirSync(join(sessionSkillsFolder, "skills", name), { recursive: true });
    writeFileSync(join(sessionSkillsFolder, "skills", name, "SKILL.md"), `library ${name}\n`);
  }
  const repositorySkillsFolders: Array<string> = [];
  for (const { checkout, skills } of options.repositories ?? []) {
    const staged = join(sessionSkillsFolder, "repositories", checkout);
    mkdirSync(join(staged, "skills"), { recursive: true });
    for (const name of skills) {
      const real = join(root, "checkouts", checkout, ".agents", "skills", name);
      mkdirSync(real, { recursive: true });
      writeFileSync(join(real, "SKILL.md"), `${checkout} ${name}\n`);
      symlinkSync(real, join(staged, "skills", name), "dir");
    }
    repositorySkillsFolders.push(staged);
  }
  return {
    sessionSkillsFolder,
    ...(options.library === undefined ? {} : { librarySkillsFolder: sessionSkillsFolder }),
    ...(repositorySkillsFolders.length === 0 ? {} : { repositorySkillsFolders }),
  };
};

const stage = (ctx: SkillsContext) => Effect.runPromise(stageAgySkills(ctx));

/** Returns the names linked in the folder `agy` reads, sorted. */
const listLinked = (ctx: SkillsContext): ReadonlyArray<string> =>
  readdirSync(join(ctx.sessionSkillsFolder!, ".agents", "skills")).sort();

const readLinkedSkill = (ctx: SkillsContext, name: string): string =>
  readFileSync(join(ctx.sessionSkillsFolder!, ".agents", "skills", name, "SKILL.md"), "utf8");

describe("stageAgySkills", () => {
  it("links library and repository skills with relative symlinks, resolves linked session folders, and writes an empty .git boundary", async () => {
    const lib = createSession({ library: ["review", "release"] });
    expect((await stage(lib))?.folder).toBe(lib.sessionSkillsFolder);
    expect(listLinked(lib)).toEqual(["release", "review"]);
    expect(readLinkedSkill(lib, "review")).toBe("library review\n");
    const boundary = join(lib.sessionSkillsFolder!, ".git");
    expect(lstatSync(boundary).isFile()).toBe(true);
    expect(readFileSync(boundary, "utf8")).toBe("");

    const real = createSession({ library: ["review"] });
    const linked = join(createScratchHome("antigravity-skills-link"), "linked");
    symlinkSync(real.sessionSkillsFolder!, linked);
    const linkedCtx = { sessionSkillsFolder: linked, librarySkillsFolder: linked };
    expect((await stage(linkedCtx))?.folder).toBe(realpathSync(real.sessionSkillsFolder!));
    expect(listLinked(real)).toEqual(["review"]);
    expect(readLinkedSkill(real, "review")).toBe("library review\n");
    expect(lstatSync(join(real.sessionSkillsFolder!, ".git")).isFile()).toBe(true);

    const both = createSession({
      library: ["review"],
      repositories: [
        { checkout: "webshop", skills: ["deploy"] },
        { checkout: "api", skills: ["migrate"] },
      ],
    });
    const stagedBoth = await stage(both);
    expect(stagedBoth?.shadowed).toEqual([]);
    expect(listLinked(both)).toEqual(["deploy", "migrate", "review"]);
    expect(readLinkedSkill(both, "deploy")).toBe("webshop deploy\n");
    expect(readLinkedSkill(both, "migrate")).toBe("api migrate\n");
    const linkFolder = join(both.sessionSkillsFolder!, ".agents", "skills");
    expect(readlinkSync(join(linkFolder, "review"))).toBe(join("..", "..", "skills", "review"));
    expect(readlinkSync(join(linkFolder, "deploy"))).toBe(
      join("..", "..", "repositories", "webshop", "skills", "deploy"),
    );
  });

  it("resolves shadowing precedence (library then repositories in order)", async () => {
    const ctx = createSession({
      library: ["release"],
      repositories: [
        { checkout: "webshop", skills: ["release", "deploy"] },
        { checkout: "api", skills: ["deploy"] },
      ],
    });
    const staged = await stage(ctx);
    expect(listLinked(ctx)).toEqual(["deploy", "release"]);
    expect(readLinkedSkill(ctx, "release")).toBe("library release\n");
    expect(readLinkedSkill(ctx, "deploy")).toBe("webshop deploy\n");
    expect(staged?.shadowed).toEqual([
      { reference: "webshop:release", heldBy: "release" },
      { reference: "api:deploy", heldBy: "webshop:deploy" },
    ]);
  });

  it("returns undefined when no skills exist and fails without leaking paths when .agents already exists", async () => {
    expect(await stage({})).toBeUndefined();
    for (const ctx of [
      createSession({}),
      createSession({ library: [], repositories: [{ checkout: "x", skills: [] }] }),
    ]) {
      expect(await stage(ctx)).toBeUndefined();
      expect(existsSync(join(ctx.sessionSkillsFolder!, ".agents"))).toBe(false);
      expect(existsSync(join(ctx.sessionSkillsFolder!, ".git"))).toBe(false);
    }

    const blocked = createSession({ library: ["review"] });
    mkdirSync(join(blocked.sessionSkillsFolder!, ".agents"));
    const failure = await Effect.runPromise(Effect.flip(stageAgySkills(blocked)));
    expect(failure.message).toMatch(
      /^The runner could not prepare the session's skills folder: [^/]+\. The Thread did not start\.$/,
    );
    expect(lstatSync(join(blocked.sessionSkillsFolder!, ".agents")).isDirectory()).toBe(true);
  });
});
