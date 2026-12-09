import { createRef, useState, type JSX } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { InboxClause } from "@hercule/contract";
import {
  EMPTY_INBOX_SEARCH,
  type InboxField,
  type InboxSearch,
  type InboxSearchContext,
} from "@hercule/client-core/inbox";
import { InboxSearchField, type InboxSearchHandle } from "./inbox-search";

const FIELDS: InboxField[] = [
  { key: "team", label: "Team", type: "enum", source: "linear" },
  { key: "project", label: "Project", type: "text", source: "linear" },
  { key: "events", label: "Events", type: "number", source: "sentry" },
  { key: "waiting", label: "Waiting", type: "age" },
  { key: "from", label: "From", type: "person" },
];

const CONTEXT: InboxSearchContext = {
  fields: FIELDS,
  suggestedValues: {
    team: [
      { value: "Payments", count: 3 },
      { value: "Checkout", count: 9 },
    ],
    project: [{ value: "Checkout revamp", count: 4 }],
  },
};

const is = (key: string, value: string): InboxClause => ({ key, op: "is", value });

const renderField = (
  options: {
    readonly start?: InboxSearch;
    readonly scopeIsEverything?: boolean;
  } = {},
) => {
  const calls = {
    onWiden: vi.fn<() => void>(),
    onLeaveToResults: vi.fn<() => void>(),
    onLeave: vi.fn<() => void>(),
    onOpenClauseChange: vi.fn<(key: string | null, typed: string) => void>(),
    latest: { current: options.start ?? EMPTY_INBOX_SEARCH },
  };
  const handle = createRef<InboxSearchHandle>();
  function Harness(): JSX.Element {
    const [search, setSearch] = useState(options.start ?? EMPTY_INBOX_SEARCH);
    return (
      <InboxSearchField
        ref={handle}
        search={search}
        context={CONTEXT}
        scopeTitle="Someone waits on me"
        scopeIsEverything={options.scopeIsEverything ?? false}
        plugins={[]}
        resultsText="3 things match in Someone waits on me."
        onChange={(next) => {
          calls.latest.current = next;
          setSearch(next);
        }}
        onOpenClauseChange={calls.onOpenClauseChange}
        onWiden={calls.onWiden}
        onLeaveToResults={calls.onLeaveToResults}
        onLeave={calls.onLeave}
      />
    );
  }
  const view = render(<Harness />);
  return {
    ...calls,
    handle,
    unmount: view.unmount,
    input: screen.getByRole("combobox", { name: "Search the Inbox" }),
  };
};

describe("InboxSearchField", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("tokenizes clauses (including spaced values), deletes only tokens on Backspace, and wires scope widen", async () => {
    const user = userEvent.setup();
    const first = renderField();
    expect(screen.queryByText("Someone waits on me")).toBeNull();

    await user.type(first.input, "team:Payments project:Checkout revamp ");
    expect(screen.getByRole("button", { name: "Remove team:Payments" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove project:Checkout revamp" })).toBeTruthy();
    expect(first.latest.current.clauses).toEqual([
      is("team", "Payments"),
      is("project", "Checkout revamp"),
    ]);

    await user.keyboard("{Backspace}{Backspace}{Backspace}");
    expect(screen.queryByRole("button", { name: /Remove/ })).toBeNull();
    expect(screen.getByText("Someone waits on me")).toBeTruthy();
    expect(first.onWiden).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Search Everything instead" }));
    expect(first.onWiden).toHaveBeenCalledOnce();
    first.unmount();

    const everything = renderField({ scopeIsEverything: true });
    await user.click(everything.input);
    expect(screen.queryByText("Someone waits on me")).toBeNull();
  });

  it("folds overflowing tokens into +N, picks fitting placeholder, exposes ref.focus, and announces results", () => {
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(250);
    vi.spyOn(Element.prototype, "scrollWidth", "get").mockImplementation(function (this: Element) {
      return [...this.children].filter((child) => !(child as HTMLElement).hidden).length * 100;
    });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.classList.contains("ib-sx-probe") ? (this.textContent ?? "").length * 8 : 0;
    });

    const { input, handle } = renderField({
      scopeIsEverything: true,
      start: {
        ...EMPTY_INBOX_SEARCH,
        clauses: [is("team", "A"), is("team", "B"), is("team", "C")],
      },
    });
    expect(screen.getByText("+2").getAttribute("title")).toBe("team:A, team:B");
    expect(screen.queryByRole("button", { name: "Remove team:A" })).toBeNull();
    expect(screen.getByRole("button", { name: "Remove team:C" })).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("3 things match in Someone waits on me.");

    handle.current!.focus();
    expect(document.activeElement).toBe(input);
  });

  it("manages combobox ARIA (none highlighted when empty, first highlighted when typing) and reports open clause", async () => {
    const user = userEvent.setup();
    const { input, onOpenClauseChange } = renderField();
    expect(input.getAttribute("aria-expanded")).toBe("false");

    await user.click(input);
    expect(input.getAttribute("aria-activedescendant")).toBeNull();
    for (const option of screen.getAllByRole("option", { hidden: true })) {
      expect(option.getAttribute("aria-selected")).toBe("false");
    }

    await user.type(input, "team:Pa");
    expect(input.getAttribute("aria-expanded")).toBe("true");
    const options = screen.getAllByRole("option", { hidden: true });
    expect(options[0]!.getAttribute("aria-selected")).toBe("true");
    expect(input.getAttribute("aria-activedescendant")).toBe(options[0]!.id);
    expect(onOpenClauseChange).toHaveBeenLastCalledWith("team", "Pa");
  });

  it("commits suggestions on Enter/Tab/blur, leaves to results on ArrowDown/Enter free text, and leaves on Esc keeping text", async () => {
    const user = userEvent.setup();
    const { input, latest, onLeaveToResults, onLeave } = renderField();

    await user.type(input, "team:{Enter}");
    expect(latest.current.clauses).toEqual([is("team", "Checkout")]);
    expect(onLeaveToResults).not.toHaveBeenCalled();

    await user.type(input, "team:Pay");
    await user.tab();
    expect(latest.current.clauses).toEqual([is("team", "Checkout"), is("team", "Payments")]);

    await user.click(input);
    await user.type(input, "login");
    await user.keyboard("{ArrowDown}");
    expect(onLeaveToResults).toHaveBeenCalledTimes(1);

    await user.click(input);
    await user.keyboard("{Enter}");
    expect(onLeaveToResults).toHaveBeenCalledTimes(2);

    await user.click(input);
    await user.keyboard("{Escape}");
    expect(onLeave).toHaveBeenCalledOnce();
    expect(latest.current.text).toBe("login");
    expect(input.getAttribute("aria-expanded")).toBe("false");
  });
});
