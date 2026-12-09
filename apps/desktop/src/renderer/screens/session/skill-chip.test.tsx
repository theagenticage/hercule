/**
 * Tests the skill chip: React/ProseMirror markup parity, icon and CSP safety,
 * name splitting, and the hover card popover anchoring.
 */
import { DOMSerializer } from "@tiptap/pm/model";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { SessionSkill } from "@hercule/contract";
import { SkillIcon } from "../../icons/skill";
import { HoverableSkillChip, SkillChip } from "./skill-chip";
import { buildSkillChipSpec, splitSkillName } from "./skill-chip-markup";

const drawEditorChip = (
  name: string,
  options?: Parameters<typeof buildSkillChipSpec>[1],
): HTMLElement => DOMSerializer.renderSpec(document, buildSkillChipSpec(name, options)).dom;

const LIBRARY_SKILL = {
  source: "library",
  name: "review",
  description: "Review a diff with independent reviewers",
} as unknown as SessionSkill;
const REPOSITORY_SKILL = {
  source: "repository",
  name: "webshop:release",
  description: "Walk the release checklist",
  path: "webshop/.claude/skills/release",
} as unknown as SessionSkill;

const readCard = (): HTMLElement => screen.getByRole("tooltip", { hidden: true });
const queryCard = (): HTMLElement | null => screen.queryByRole("tooltip", { hidden: true });

describe("SkillChip", () => {
  it("matches ProseMirror editor markup across placements, uses SkillIcon, carries data-skill, and sets no inline style", () => {
    const cases: ReadonlyArray<readonly [string, Parameters<typeof buildSkillChipSpec>[1]]> = [
      ["review", undefined],
      ["webshop:release", undefined],
      ["review", { placement: "message" }],
    ];
    for (const [name, options] of cases) {
      const { container, unmount } = render(<SkillChip name={name} {...options} />);
      expect(container.innerHTML).toBe(drawEditorChip(name, options).outerHTML);
      unmount();
    }

    const libChip = drawEditorChip("review");
    expect(libChip.querySelector("svg")!.outerHTML).toBe(renderToStaticMarkup(<SkillIcon />));
    expect(libChip.outerHTML).not.toContain("style=");
    expect(libChip.textContent).toBe("review");

    const repoChip = drawEditorChip("webshop:release");
    expect(repoChip.dataset["skill"]).toBe("webshop:release");
    expect(repoChip.textContent).toBe("webshop:release");

    const msgChip = drawEditorChip("webshop:release", { placement: "message" });
    expect(msgChip.textContent).toBe("$webshop:release");

    expect(splitSkillName("review")).toEqual({ checkout: "", skill: "review" });
    expect(splitSkillName("webshop:release")).toEqual({ checkout: "webshop:", skill: "release" });
  });

  it("shows anchored hover card for known library/repository skills and none for unknown skills", () => {
    const first = render(<HoverableSkillChip name="review" skill={LIBRARY_SKILL} />);
    expect(queryCard()).toBeNull();
    const chip = first.container.querySelector<HTMLElement>("[data-skill='review']")!;
    fireEvent.pointerEnter(chip);
    const libCard = readCard();
    expect(libCard.textContent).toContain("review");
    expect(libCard.textContent).toContain("Library");
    expect(libCard.textContent).toContain("Review a diff with independent reviewers");
    expect(libCard.querySelector("code")).toBeNull();
    const anchorName = chip.style.getPropertyValue("anchor-name");
    expect(anchorName).toMatch(/^--skill-hover-/);
    expect(libCard.style.getPropertyValue("position-anchor")).toBe(anchorName);

    act(() => {
      fireEvent.pointerLeave(chip);
    });
    expect(queryCard()).toBeNull();
    expect(chip.style.getPropertyValue("anchor-name")).toBe("");
    first.unmount();

    const second = render(<HoverableSkillChip name="webshop:release" skill={REPOSITORY_SKILL} />);
    fireEvent.pointerEnter(second.container.querySelector("[data-skill='webshop:release']")!);
    const repoCard = readCard();
    expect(repoCard.textContent).toContain("webshop:release");
    expect(repoCard.textContent).toContain("Repository");
    expect(repoCard.querySelector("code")?.textContent).toBe("webshop/.claude/skills/release");
    second.unmount();

    const third = render(<HoverableSkillChip name="gone" skill={undefined} />);
    fireEvent.pointerEnter(third.container.querySelector("[data-skill='gone']")!);
    expect(queryCard()).toBeNull();
  });
});
