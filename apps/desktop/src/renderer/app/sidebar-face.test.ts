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
  it("maps threads routes, orchestration routes, and neutral routes (null)", () => {
    for (const pathname of [
      "/",
      "/threads/ses_1",
      "/threads/ses_1/subagents/sub_1",
      "/assistants/asst_1",
    ]) {
      expect(decideScreenFace(pathname), pathname).toBe("threads");
    }
    for (const pathname of [
      "/work",
      "/inbox",
      "/workflows",
      "/workflows/wf_1",
      "/runs/run_1",
      "/discussions",
      "/discussions/dis_1",
      "/wiki",
      "/wiki/getting-started",
      "/fleet",
      "/fleet/run_1",
      "/fleet/run_1/activity",
    ]) {
      expect(decideScreenFace(pathname), pathname).toBe("orchestration");
    }
    for (const pathname of ["/office", "/settings", "/settings/appearance"]) {
      expect(decideScreenFace(pathname), pathname).toBeNull();
    }
  });
});

describe("useSidebarFace", () => {
  beforeEach(() => {
    goTo("/");
    showSidebarFace("threads");
  });

  it("initializes from route, follows navigations (including search changes), preserves face on neutral routes and manual switches", () => {
    goTo("/inbox");
    const launched = renderHook(() => useSidebarFace());
    expect(launched.result.current).toBe("orchestration");
    launched.unmount();

    goTo("/");
    showSidebarFace("threads");
    const { result, rerender } = renderHook(() => useSidebarFace());
    act(() => showSidebarFace("orchestration"));
    rerender();
    expect(result.current).toBe("orchestration");

    goTo("/", "?project=prj_1");
    rerender();
    expect(result.current).toBe("threads");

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
});
