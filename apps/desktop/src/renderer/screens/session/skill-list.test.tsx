/**
 * Tests the `$` and `/` skill list: row semantics and ARIA attributes,
 * empty/loading/error states, pointer/click interactions, and virtualization
 * with active-row scrolling.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEvent, fireEvent, render, screen } from "@testing-library/react";
import type { SessionSkill } from "@hercule/contract";
import { buildSkillOptionId, SkillList } from "./skill-list";

const SKILLS = [
  { source: "library", name: "implement", description: "Implement a locked SPEC" },
  { source: "library", name: "review", description: "Review a diff" },
  {
    source: "repository",
    name: "webshop:release",
    description: "Walk the release checklist",
    path: "webshop/.claude/skills/release",
  },
] as unknown as ReadonlyArray<SessionSkill>;

const renderList = (over: Partial<React.ComponentProps<typeof SkillList>> = {}) => {
  const props = {
    kind: "skills" as const,
    skills: SKILLS,
    query: "",
    activeIndex: 0,
    onActiveIndexChange: vi.fn<(index: number) => void>(),
    onPick: vi.fn<(skill: SessionSkill) => void>(),
    id: "skills-list",
    ...over,
  };
  const view = render(<SkillList {...props} />);
  return { ...props, ...view };
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("SkillList", () => {
  it("renders skills and commands rows with ARIA ids, selection, posinset/setsize, non-focusable options, and match marks", () => {
    const first = renderList({ activeIndex: 1 });
    expect(screen.getByRole("listbox", { name: "Skills" })).toBeTruthy();
    const options = screen.getAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual([
      "implementImplement a locked SPECLibrary",
      "reviewReview a diffLibrary",
      "webshop:releaseWalk the release checklistRepository",
    ]);
    expect(options.map((o) => o.id)).toEqual(["skills-list-0", "skills-list-1", "skills-list-2"]);
    expect(buildSkillOptionId("skills-list", 2)).toBe("skills-list-2");
    expect(options.map((o) => o.getAttribute("aria-selected"))).toEqual(["false", "true", "false"]);
    expect(
      options.map((o) => [o.getAttribute("aria-posinset"), o.getAttribute("aria-setsize")]),
    ).toEqual([
      ["1", "3"],
      ["2", "3"],
      ["3", "3"],
    ]);
    for (const option of options) expect(option.hasAttribute("tabindex")).toBe(false);
    first.unmount();

    const second = renderList({ query: "diff", skills: [SKILLS[1]!] });
    expect(screen.getByRole("option").querySelector("mark")?.textContent).toBe("diff");
    second.unmount();

    renderList({ kind: "commands" });
    expect(screen.getByRole("listbox", { name: "Commands" })).toBeTruthy();
    expect(screen.getAllByRole("option").map((o) => o.textContent?.split(/(?=[A-Z])/)[0])).toEqual([
      "/skill:implement",
      "/skill:review",
      "/skill:webshop:release",
    ]);
  });

  it("renders empty, reading, and failure notices when empty, and prefers rows over failure when rows exist", () => {
    const noMatch = renderList({ skills: [], query: "zzz" });
    expect(screen.queryAllByRole("option")).toEqual([]);
    expect(screen.getByText("No skill matches “zzz”")).toBeTruthy();
    expect(screen.getByText(/Skills come from the Skill Library/)).toBeTruthy();
    noMatch.unmount();

    const noCommands = renderList({ skills: [], kind: "commands" });
    expect(screen.getByText("This thread has no commands")).toBeTruthy();
    noCommands.unmount();

    const reading = renderList({ skills: [], unavailable: { status: "reading" } });
    expect(screen.getByText("Reading skills…")).toBeTruthy();
    expect(screen.queryByText("This thread has no skills")).toBeNull();
    reading.unmount();

    const failed = renderList({
      skills: [],
      kind: "commands",
      unavailable: { status: "failed", message: "The runner is offline." },
    });
    expect(screen.getByText("Couldn't read this thread's skills")).toBeTruthy();
    expect(screen.getByText("The runner is offline.")).toBeTruthy();
    expect(screen.queryByText("This thread has no commands")).toBeNull();
    failed.unmount();

    renderList({ unavailable: { status: "failed", message: "The runner is offline." } });
    expect(screen.getAllByRole("option")).toHaveLength(3);
    expect(screen.queryByText("Couldn't read this thread's skills")).toBeNull();
  });

  it("picks on click, updates active index on pointer move to another row, and prevents mousedown focus steal", () => {
    const { onPick, onActiveIndexChange } = renderList();
    const options = screen.getAllByRole("option");

    fireEvent.pointerMove(options[0]!);
    expect(onActiveIndexChange).not.toHaveBeenCalled();
    fireEvent.pointerMove(options[2]!);
    expect(onActiveIndexChange).toHaveBeenCalledExactlyOnceWith(2);

    fireEvent.click(screen.getByRole("option", { name: /webshop:release/ }));
    expect(onPick).toHaveBeenCalledExactlyOnceWith(SKILLS[2]);

    for (const target of [options[1]!, screen.getByText("Skills")]) {
      const event = createEvent.mouseDown(target);
      fireEvent(target, event);
      expect(event.defaultPrevented).toBe(true);
    }
  });

  it("virtualizes long lists with spacer heights and scrolls the active row into view", () => {
    const MANY = Array.from({ length: 120 }, (_, index) => ({
      source: "library",
      name: `skill-${String(index)}`,
      description: `Does thing ${String(index)}`,
    })) as unknown as ReadonlyArray<SessionSkill>;

    const top = renderList({ skills: MANY, id: "many", activeIndex: 0 });
    const options = screen.getAllByRole("option");
    expect(options.map((o) => o.id)).toEqual(
      Array.from({ length: 12 }, (_, index) => `many-${String(index)}`),
    );
    expect(screen.getByRole("listbox").firstElementChild).toHaveProperty("style.height", "3840px");
    expect(options[11]!.getAttribute("aria-setsize")).toBe("120");
    expect(options[11]!.getAttribute("aria-posinset")).toBe("12");
    top.unmount();

    const jumped = renderList({ skills: MANY, id: "many", activeIndex: 100 });
    const active = screen.getByRole("option", { selected: true });
    expect(active.id).toBe("many-100");
    expect(active.previousElementSibling).toHaveProperty("style.height", `${String(88 * 32)}px`);
    expect(screen.queryByText("Does thing 50")).toBeNull();
    jumped.unmount();

    // Scrolling active row into view (viewport 245px, row 32px, edge padding 6px).
    const VIEWPORT = 245;
    const ROW = 32;
    const EDGE = 6;
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(VIEWPORT);

    const cases: ReadonlyArray<readonly [number, number, number]> = [
      [0, 500, 0],
      [10, 0, EDGE + 11 * ROW + EDGE - VIEWPORT],
      [20, 3000, 20 * ROW],
      [3, 40, 40],
      [119, 0, EDGE + 120 * ROW + EDGE - VIEWPORT],
    ];
    for (const [activeIndex, scrollTop, expected] of cases) {
      const startRow = activeIndex === 0 ? 5 : 0;
      const view = renderList({ skills: MANY, id: "many", activeIndex: startRow });
      const listbox = screen.getByRole("listbox");
      listbox.scrollTop = scrollTop;
      view.rerender(
        <SkillList
          kind="skills"
          skills={MANY}
          query=""
          activeIndex={activeIndex}
          onActiveIndexChange={vi.fn()}
          onPick={vi.fn()}
          id="many"
        />,
      );
      expect(listbox.scrollTop).toBe(expected);
      view.unmount();
    }
  });
});
