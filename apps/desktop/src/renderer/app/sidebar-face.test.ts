import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { decideScreenFace, showSidebarFace, useSidebarFace } from "./sidebar-face";

// The address the hook reads, which a test moves as a navigation would.
const location = { pathname: "/", href: "/" };
vi.mock("@tanstack/react-router", () => ({ useLocation: () => location }));

const goTo = (pathname: string, search = ""): void => {
  location.pathname = pathname;
  location.href = `${pathname}${search}`;
};

describe("decideScreenFace", () => {
  it.each([
    ["the new-thread screen", "/"],
    ["a thread", "/threads/ses_1"],
    ["a subagent of a thread", "/threads/ses_1/subagents/sub_1"],
    ["an assistant's Conversation", "/assistants/asst_1"],
  ])("shows the threads face on %s", (_, pathname) => {
    expect(decideScreenFace(pathname)).toBe("threads");
  });

  it("shows the orchestration face on Work, the Inbox, Workflows, a run's page, Discussions, the Wiki and Fleet", () => {
    expect(decideScreenFace("/work")).toBe("orchestration");
    expect(decideScreenFace("/inbox")).toBe("orchestration");
    expect(decideScreenFace("/workflows")).toBe("orchestration");
    expect(decideScreenFace("/workflows/wf_1")).toBe("orchestration");
    expect(decideScreenFace("/runs/run_1")).toBe("orchestration");
    expect(decideScreenFace("/discussions")).toBe("orchestration");
    expect(decideScreenFace("/discussions/dis_1")).toBe("orchestration");
    expect(decideScreenFace("/wiki")).toBe("orchestration");
    expect(decideScreenFace("/wiki/getting-started")).toBe("orchestration");
    expect(decideScreenFace("/fleet")).toBe("orchestration");
    expect(decideScreenFace("/fleet/run_1")).toBe("orchestration");
    expect(decideScreenFace("/fleet/run_1/activity")).toBe("orchestration");
  });

  it.each([
    ["the Office", "/office"],
    ["Settings", "/settings"],
    ["a section of Settings", "/settings/appearance"],
  ])("keeps the face that was showing on %s", (_, pathname) => {
    expect(decideScreenFace(pathname)).toBeNull();
  });
});

describe("useSidebarFace", () => {
  beforeEach(() => {
    goTo("/");
    showSidebarFace("threads");
  });

  it("shows the face that showSidebarFace was given", () => {
    const { result } = renderHook(() => useSidebarFace());

    act(() => {
      showSidebarFace("orchestration");
    });

    expect(result.current).toBe("orchestration");
  });

  it("follows the screen when the address changes, and keeps the face on a screen without one", () => {
    const { result, rerender } = renderHook(() => useSidebarFace());

    goTo("/inbox");
    rerender();
    expect(result.current).toBe("orchestration");

    goTo("/office");
    rerender();
    expect(result.current).toBe("orchestration");

    goTo("/threads/ses_1");
    rerender();
    expect(result.current).toBe("threads");
  });

  it("shows the screen's face at launch", () => {
    goTo("/inbox");

    const { result } = renderHook(() => useSidebarFace());

    expect(result.current).toBe("orchestration");
  });

  it("does not undo the user's choice while the address stays", () => {
    const { result, rerender } = renderHook(() => useSidebarFace());

    act(() => {
      showSidebarFace("orchestration");
    });
    rerender();

    expect(result.current).toBe("orchestration");
  });

  it("follows a new Draft Thread, which opens at the same path with other search parameters", () => {
    const { result, rerender } = renderHook(() => useSidebarFace());
    act(() => {
      showSidebarFace("orchestration");
    });

    goTo("/", "?project=prj_1");
    rerender();

    expect(result.current).toBe("threads");
  });
});
