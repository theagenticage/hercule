/**
 * Tests the prompt text `agy` gets for an input with Skill References, on real
 * skill folders.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildLoadedSkills, resolveSkillReferences } from "../../skills";
import type { AdapterTurnInput } from "../index";
import { buildHarnessPrompt } from "../prompt";
import { cleanupHomes, createScratchHome, writeTestImage } from "../testing";
import { buildAgyPrompt } from "./skill-prompt";

afterEach(cleanupHomes);

const SENDER = "0199e0e7-0000-7000-8000-0000000000e1";

/** Creates a skill folder, with a `SKILL.md` unless `withFile` is false. */
const createSkillFolder = (folder: string, withFile = true): string => {
  mkdirSync(folder, { recursive: true });
  if (withFile) writeFileSync(join(folder, "SKILL.md"), "# skill\n");
  return folder;
};

/** Returns a builder of inputs whose references name the given skills. */
const createSkills = (options: {
  readonly library: ReadonlyArray<string>;
  readonly repository?: ReadonlyArray<string>;
  readonly missingFile?: ReadonlyArray<string>;
  readonly root?: string;
}) => {
  const root = options.root ?? createScratchHome("antigravity-skill-prompt");
  const libraryFolder = join(root, "session-skills");
  for (const name of options.library) {
    createSkillFolder(join(libraryFolder, "skills", name), !options.missingFile?.includes(name));
  }
  const repositorySkills = (options.repository ?? []).map((name) => ({
    checkoutName: "webshop",
    name,
    absolutePath: createSkillFolder(join(root, "checkout", ".agents", "skills", name)),
  }));
  const loaded = buildLoadedSkills({
    libraryFolder,
    libraryNames: options.library,
    repositorySkills,
  });
  return {
    libraryFolder,
    repositorySkills,
    buildInput: (text: string, rest: Partial<AdapterTurnInput> = {}): AdapterTurnInput => ({
      text,
      skillReferences: resolveSkillReferences(text, loaded),
      ...rest,
    }),
  };
};

describe("buildAgyPrompt", () => {
  it("appends JSON-quoted pointer lines for library and repository skills after headers/images, keeping prompt prefix intact", () => {
    const skills = createSkills({ library: ["review"], repository: ["deploy"] });
    const image = writeTestImage();
    for (const input of [
      skills.buildInput("plain text"),
      skills.buildInput("not a skill: $unknown", { senderSessionId: SENDER, attachments: [image] }),
    ]) {
      expect(buildAgyPrompt(input)).toEqual({
        text: buildHarnessPrompt(input),
        skillReferences: [],
        skipped: [],
      });
    }

    const libPath = join(skills.libraryFolder, "skills", "review", "SKILL.md");
    const libInput = skills.buildInput("please $review this");
    expect(buildAgyPrompt(libInput)).toEqual({
      text: `please $review this\n\n[Skill "$review": read and use the skill at ${JSON.stringify(libPath)}.]`,
      skillReferences: libInput.skillReferences,
      skipped: [],
    });

    const repoPath = join(skills.repositorySkills[0]!.absolutePath, "SKILL.md");
    expect(buildAgyPrompt(skills.buildInput("$webshop:deploy")).text).toBe(
      `$webshop:deploy\n\n[Skill "$webshop:deploy": read and use the skill at ${JSON.stringify(repoPath)}.]`,
    );

    const withMeta = skills.buildInput("$review", {
      senderSessionId: SENDER,
      attachments: [image],
    });
    const basePrompt = buildHarnessPrompt(withMeta);
    expect(basePrompt).toContain(SENDER);
    expect(basePrompt).toContain("[Attached image");
    expect(buildAgyPrompt(withMeta).text.startsWith(`${basePrompt}\n\n[Skill "$review"`)).toBe(
      true,
    );

    expect(buildAgyPrompt({ ...libInput, text: "" }).text).toBe(
      `[Skill "$review": read and use the skill at ${JSON.stringify(libPath)}.]`,
    );

    const slashInput = skills.buildInput("/compact $review");
    expect(buildAgyPrompt(slashInput).text.startsWith('/compact $review\n\n[Skill "$review"')).toBe(
      true,
    );
    expect(
      buildAgyPrompt(skills.buildInput("/tmp/build.log fails, $review it")).text.startsWith(
        '/tmp/build.log fails, $review it\n\n[Skill "$review"',
      ),
    ).toBe(true);
  });

  it("JSON-escapes odd paths and skips skills whose SKILL.md is missing", () => {
    const root = createScratchHome("antigravity-skill-prompt");
    const oddSkills = createSkills({ library: ["review"], root: join(root, 'odd "dir"\nname') });
    const line = buildAgyPrompt(oddSkills.buildInput("$review")).text.split("\n\n")[1]!;
    expect(line.split("\n")).toHaveLength(1);
    expect(line).toContain(
      JSON.stringify(join(oddSkills.libraryFolder, "skills", "review", "SKILL.md")),
    );

    const mixed = createSkills({ library: ["review", "gone"], missingFile: ["gone"] });
    const partial = buildAgyPrompt(mixed.buildInput("$gone and $review"));
    expect(partial.text).not.toContain('"$gone"');
    expect(partial.text).toContain('"$review"');
    expect(partial.skillReferences.map((r) => r.referenceName)).toEqual(["review"]);
    expect(partial.skipped).toEqual(["gone"]);

    const allGone = createSkills({ library: ["gone"], missingFile: ["gone"] });
    expect(buildAgyPrompt(allGone.buildInput("run $gone"))).toEqual({
      text: "run $gone",
      skillReferences: [],
      skipped: ["gone"],
    });
  });
});
