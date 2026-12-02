import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { AppLink } from "@hercule/client-core";
import { AppLinkNavigationProvider } from "./app-link-navigation";
import { Markdown } from "./markdown";

const SESSION_ID = "0193c4a2-7b1e-7000-8000-000000000001";
const DISCUSSION_ID = "0193c4a2-7b1e-7000-8000-000000000002";

describe("Web AppLinkChip in Markdown", () => {
  it("renders routable links as buttons and unroutable links as spans without hercule:// hrefs", () => {
    const onOpen = vi.fn<(link: AppLink) => void>();
    const { container } = render(
      <AppLinkNavigationProvider onOpen={onOpen}>
        <Markdown
          text={`Open [Auth race](hercule://session/${SESSION_ID}) and [Overlap](hercule://discussion/${DISCUSSION_ID}).`}
        />
      </AppLinkNavigationProvider>,
    );

    expect(container.querySelector("a[href^='hercule:']")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Auth race/ }));
    expect(onOpen).toHaveBeenCalledWith({ kind: "session", target: SESSION_ID });

    const discussionChip = container.querySelector("[data-app-link-kind='discussion']");
    expect(discussionChip?.tagName).toBe("SPAN");
    expect(discussionChip?.textContent).toContain("Overlap");
  });
});
