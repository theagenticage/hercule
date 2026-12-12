import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { partitionOffers } from "@hercule/client-core/inbox";
import { buildInboxAsk, buildWorkflowOffer } from "@hercule/client-core/inbox/testing";
import type { ActingConnection } from "@hercule/contract";
import { HandToMenu } from "./hand-to-menu";

const THING = {
  asks: [
    buildInboxAsk("a1", "Mei", { kind: "github/review-requested" }),
    buildInboxAsk("a2", "Omar", { kind: "github/mention", noun: "mention" }),
  ],
  askCount: 2,
  askKinds: ["github/review-requested", "github/mention"],
  openKinds: ["github/review-requested", "github/mention"],
};

const review = buildWorkflowOffer("Agent review", ["github/review-requested"]);
const repair = buildWorkflowOffer("Repair the build", ["github/checks-failed"]);
const draft = buildWorkflowOffer("Draft a change", ["github/review-requested"]);
const shipIt = buildWorkflowOffer("Ship it", [], {
  reason: "repository",
  message: "Ship it works on acme/web only",
});
const BOT: ActingConnection = { id: "conn-bot", label: "northwind-bot" };
const AVA: ActingConnection = { id: "conn-ava", label: "ava-northwind" };

/**
 * The elements the current test appended to the page, removed after it. The
 * renderer's tests share one page per worker, so one left behind is in the
 * next file's page.
 */
const appended: HTMLElement[] = [];

/** Appends `element` to the page until the current test ends. */
const appendToPage = (element: HTMLElement): void => {
  document.body.append(element);
  appended.push(element);
};

const renderMenu = (
  options: {
    readonly offers?: ReturnType<typeof partitionOffers>;
    readonly accounts?: readonly ActingConnection[];
    readonly chosenConnectionId?: string;
    readonly anchor?: HTMLElement;
  } = {},
) => {
  const onHand = vi.fn<(workflowId: string) => void>();
  const onChooseConnection = vi.fn<(connectionId: string) => void>();
  const onClose = vi.fn<() => void>();
  const outside = options.anchor ?? document.createElement("div");
  if (!options.anchor) {
    outside.setAttribute("data-card-id", "card-1");
    appendToPage(outside);
  }
  const view = render(
    <HandToMenu
      offers={options.offers ?? partitionOffers([review, repair, draft, shipIt])}
      thing={THING}
      actingConnections={options.accounts ?? [BOT]}
      chosenConnectionId={options.chosenConnectionId}
      onChooseConnection={onChooseConnection}
      onHand={onHand}
      onClose={onClose}
      anchor={outside}
    />,
  );
  return { onHand, onChooseConnection, onClose, unmount: view.unmount };
};

describe("HandToMenu", () => {
  afterEach(() => {
    for (const element of appended.splice(0)) element.remove();
  });

  it("ranks workflows by fit, marks ineligible ones disabled, hands via number/arrow/click, and closes on Esc without leaking keys", async () => {
    const { onHand, onClose } = renderMenu();
    const user = userEvent.setup();

    const items = screen.getAllByRole("menuitem", { hidden: true });
    expect(items.map((item) => within(item).getByText(/./, { selector: "b" }).textContent)).toEqual(
      ["Agent review", "Draft a change", "Repair the build", "Ship it"],
    );
    expect(items[3]!.getAttribute("aria-disabled")).toBe("true");
    expect(within(items[3]!).getByText("Ship it works on acme/web only")).toBeTruthy();

    await user.keyboard("2");
    await user.keyboard("{ArrowDown}{ArrowDown}{Enter}");
    await user.click(screen.getByRole("menuitem", { name: /Repair the build/, hidden: true }));
    expect(onHand.mock.calls.map(([id]) => id)).toEqual([
      draft.workflowId,
      repair.workflowId,
      repair.workflowId,
    ]);

    const reachedPage = vi.fn();
    window.addEventListener("keydown", reachedPage);
    await user.keyboard("t{Escape}");
    window.removeEventListener("keydown", reachedPage);
    expect(onClose).toHaveBeenCalledOnce();
    expect(reachedPage).not.toHaveBeenCalled();
  });

  it("shows account picker only for multiple accounts, handles selection, and flags unavailable chosen account", async () => {
    const single = renderMenu({ accounts: [BOT] });
    expect(screen.queryByRole("combobox", { hidden: true })).toBeNull();
    single.unmount();

    const multi = renderMenu({ accounts: [BOT, AVA] });
    const account = screen.getByRole<HTMLSelectElement>("combobox", {
      name: "Account to act as",
      hidden: true,
    });
    expect(account.selectedOptions[0]?.textContent).toBe("northwind-bot");
    await userEvent.selectOptions(account, "conn-ava");
    expect(multi.onChooseConnection).toHaveBeenCalledExactlyOnceWith("conn-ava");
    multi.unmount();

    renderMenu({ accounts: [BOT], chosenConnectionId: "conn-ava" });
    expect(
      screen.getByRole<HTMLSelectElement>("combobox", {
        name: "Account to act as",
        hidden: true,
      }).selectedOptions[0]?.textContent,
    ).toBe("This account can no longer act");
  });

  it("anchors below the given element aligned to its right edge", () => {
    const row = document.createElement("div");
    const card = document.createElement("div");
    card.setAttribute("data-card-id", "card-1");
    card.append(row);
    appendToPage(card);
    row.getBoundingClientRect = () => new DOMRect(100, 40, 400, 52);

    renderMenu({ offers: partitionOffers([review]), anchor: row });
    const menu = document.querySelector<HTMLElement>(".hand-menu")!;
    expect(menu.style.left).toBe("500px");
    expect(menu.style.top).toBe("98px");
  });

  it("adds a focused find field from 6 workflows, allows digits when empty, filters by name/effect/disabled, and shows empty state", async () => {
    const many = [
      buildWorkflowOffer("Review PR", ["github/review-requested"]),
      buildWorkflowOffer("Answer a code question", ["github/mention"]),
      buildWorkflowOffer("Security review", ["github/review-requested"]),
      ...["Fix a failing check", "Split the pull request", "Write the release note"].map((name) =>
        buildWorkflowOffer(name, []),
      ),
    ];

    const five = renderMenu({ offers: partitionOffers(many.slice(0, 5)) });
    expect(screen.queryByRole("combobox", { name: "Hand to", hidden: true })).toBeNull();
    five.unmount();

    const user = userEvent.setup();
    const { onHand } = renderMenu({ offers: partitionOffers([...many, shipIt]) });
    const field = screen.getByRole<HTMLInputElement>("combobox", {
      name: "Hand to",
      hidden: true,
    });
    expect(document.activeElement).toBe(field);

    await user.keyboard("2");
    expect(onHand).toHaveBeenLastCalledWith(many[0]!.workflowId);

    await user.type(field, "rev");
    expect(
      screen.getAllByRole("option", { hidden: true }).map((o) => o.querySelector("b")?.textContent),
    ).toEqual(["Review PR", "Security review"]);
    await user.keyboard("{ArrowDown}{Enter}");
    expect(onHand).toHaveBeenLastCalledWith(many[2]!.workflowId);

    await user.clear(field);
    await user.type(field, "ends omar");
    expect(
      screen.getAllByRole("option", { hidden: true }).map((o) => o.querySelector("b")?.textContent),
    ).toEqual(["Answer a code question"]);

    await user.clear(field);
    await user.type(field, "ship");
    const [only] = screen.getAllByRole("option", { hidden: true });
    expect(only?.getAttribute("aria-disabled")).toBe("true");

    await user.clear(field);
    onHand.mockClear();
    await user.type(field, "x2");
    expect(field.value).toBe("x2");
    expect(screen.getByText("No workflow by that name. Esc closes.")).toBeTruthy();
    expect(onHand).not.toHaveBeenCalled();
  });
});
