import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { InboxPaneThing } from "./inbox-pane-thing";
import { TEST_PLUGINS } from "./inbox-row.testing";

const renderThing = (props: Partial<Parameters<typeof InboxPaneThing>[0]> = {}) => {
  const onViewTask = vi.fn();
  const onGoTo = vi.fn();
  const onUnlink = vi.fn();
  const view = render(
    <InboxPaneThing
      title="Fix the checkout total"
      identifier="#482"
      meta={[{ kind: "words", words: "Mei opened it 2d ago" }]}
      asks={null}
      blocks={{ state: "ready", content: null }}
      links={[]}
      history={[]}
      plugins={TEST_PLUGINS}
      onViewTask={onViewTask}
      onGoTo={onGoTo}
      onUnlink={onUnlink}
      {...props}
    />,
  );
  return { onViewTask, onGoTo, onUnlink, unmount: view.unmount };
};

describe("InboxPaneThing", () => {
  it("renders title, failed blocks, history in order, and omits empty Task and blocks sections", () => {
    const empty = renderThing();
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe(
      "Fix the checkout total #482",
    );
    expect(screen.queryByRole("button", { name: /View task/ })).toBeNull();
    expect(document.querySelector(".ib-pane-blocks")).toBeNull();
    empty.unmount();

    renderThing({
      blocks: { state: "failed", words: "GitHub couldn't be read just now." },
      history: [
        { when: "1h", sentence: "Mei asked for your review" },
        { when: "2d", sentence: "Opened by Mei" },
      ],
    });
    expect(screen.getByText("GitHub couldn't be read just now.")).toBeTruthy();
    const rows = within(screen.getByRole("heading", { name: "What happened" }).parentElement!)
      .getAllByRole("listitem")
      .map((row) => row.textContent);
    expect(rows).toEqual(["1hMei asked for your review", "2dOpened by Mei"]);
  });

  it("wires onViewTask on the Task strip and onGoTo on linked things", async () => {
    const { onViewTask, onGoTo } = renderThing({
      task: {
        title: "Review the checkout fix",
        activity: "Review PR running",
        faceSeed: "review-pr",
      },
      links: [
        {
          ref: "linear:ENG-9",
          pluginId: "linear",
          title: "Checkout total is off",
          identifier: "ENG-9",
          claim: "Linear reports this",
        },
      ],
    });

    await userEvent.click(screen.getByRole("button", { name: /View task/ }));
    expect(onViewTask).toHaveBeenCalledOnce();

    expect(screen.queryByRole("button", { name: /Unlink/ })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Checkout total is off" }));
    expect(onGoTo).toHaveBeenCalledWith("linear:ENG-9");
  });

  it("offers Unlink for the user's link and Not related for an agent's, and none for a source's", async () => {
    const yours = {
      ref: "linear:ENG-7",
      pluginId: "linear",
      title: "Basket rounds down",
      identifier: "ENG-7",
      claim: "You linked this",
      unlink: "Unlink",
    } as const;
    const agents = {
      ref: "linear:ENG-8",
      pluginId: "linear",
      title: "Slots time out",
      identifier: "ENG-8",
      claim: "Triage linked this",
      unlink: "Not related",
    } as const;
    const { onUnlink } = renderThing({
      links: [
        yours,
        agents,
        {
          ref: "linear:ENG-9",
          pluginId: "linear",
          title: "Checkout total is off",
          identifier: "ENG-9",
          claim: "Linear reports this",
        },
      ],
    });

    await userEvent.click(screen.getByRole("button", { name: "Unlink ENG-7" }));
    expect(onUnlink).toHaveBeenLastCalledWith(yours);
    await userEvent.click(screen.getByRole("button", { name: "ENG-8 is not related" }));
    expect(onUnlink).toHaveBeenLastCalledWith(agents);
    expect(screen.queryByRole("button", { name: /ENG-9/ })).toBeNull();
  });
});
