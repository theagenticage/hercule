import { createRef } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { AppLink } from "@hercule/client-core";
import type { SessionSkill } from "@hercule/contract";
import { AppLinkNavigationProvider } from "../app-link-navigation";
import { Markdown } from "./markdown";
import { MessageField } from "./message-field";

const SESSION_ID = "0193c4a2-7b1e-7000-8000-000000000001";
const PROJECT_ID = "0193c4a2-7b1e-7000-8000-000000000002";

const REVIEW_SKILL: SessionSkill = {
  source: "library",
  name: "review",
  description: "Review changes",
};

describe("Desktop AppLinkChip in Markdown", () => {
  it("renders routable links as buttons that navigate in-app and never emits <a href='hercule://'>", () => {
    const onOpen = vi.fn<(link: AppLink) => void>();
    const { container } = render(
      <AppLinkNavigationProvider onOpen={onOpen}>
        <Markdown
          text={`See [Auth race](hercule://session/${SESSION_ID}) and [Core](hercule://project/${PROJECT_ID}) and [PR #42](hercule://inbox/github:pr:owner/repo#42).`}
        />
      </AppLinkNavigationProvider>,
    );

    expect(container.querySelector("a[href^='hercule:']")).toBeNull();

    const sessionButton = screen.getByRole("button", { name: "Auth race" });
    fireEvent.click(sessionButton);
    expect(onOpen).toHaveBeenCalledWith({ kind: "session", target: SESSION_ID });

    const inboxButton = screen.getByRole("button", { name: "PR #42" });
    fireEvent.click(inboxButton);
    expect(onOpen).toHaveBeenCalledWith({ kind: "inbox", target: "github:pr:owner/repo#42" });

    // `project` has no detail page yet: renders as a recognizable non-clickable span.
    const projectChip = container.querySelector("[data-app-link-kind='project']");
    expect(projectChip?.tagName).toBe("SPAN");
    expect(projectChip?.textContent).toBe("Core");
  });
});

describe("Desktop AppLinkChip in MessageField", () => {
  it("converts pasted links into chips, coexists with skill chips, preserves raw text, and opens on click", () => {
    const onTextChange = vi.fn<(text: string) => void>();
    const onOpen = vi.fn<(link: AppLink) => void>();
    const ref = createRef<HTMLElement>();
    const initial = `Run $review on [Auth race](hercule://session/${SESSION_ID})`;

    const { container } = render(
      <AppLinkNavigationProvider onOpen={onOpen}>
        <MessageField
          ref={ref}
          text={initial}
          onTextChange={onTextChange}
          placeholder="Message"
          readOnly={false}
          onSend={() => {}}
          skills={{ skills: [REVIEW_SKILL], failure: undefined, refreshIfStale: () => {} }}
        />
      </AppLinkNavigationProvider>,
    );

    // Both chips render side by side without corrupting each other.
    expect(container.querySelector("[data-skill='review']")).not.toBeNull();
    const linkChip = container.querySelector<HTMLElement>(
      `[data-app-link-kind='session'][data-app-link-target='${SESSION_ID}']`,
    );
    expect(linkChip).not.toBeNull();
    expect(linkChip?.textContent).toBe("Auth race");

    // Clicking the chip inside the composer opens it in-app.
    fireEvent.click(linkChip!);
    expect(onOpen).toHaveBeenCalledWith({ kind: "session", target: SESSION_ID });

    // Pasting a second link appends a second chip and reports exact raw text.
    const pasted = ` and <hercule://inbox/github:pr:o/r#7>`;
    act(() => {
      const event = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
      Object.defineProperty(event, "clipboardData", {
        value: {
          files: [],
          getData: (type: string) => (type === "text/plain" ? pasted : ""),
        },
      });
      ref.current!.dispatchEvent(event);
    });

    expect(onTextChange).toHaveBeenLastCalledWith(`${initial}${pasted}`);
    expect(container.querySelector("[data-app-link-kind='inbox']")).not.toBeNull();
    expect(container.querySelector("[data-skill='review']")).not.toBeNull();
  });
});
