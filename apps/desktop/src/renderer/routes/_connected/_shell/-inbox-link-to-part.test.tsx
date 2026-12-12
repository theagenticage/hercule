/** Tests that "Link to..." shows what the Inbox offers, reads again only for typed text, says when a read fails, and reports a pick. */
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { queryKeys, type HerculeClient } from "@hercule/client-core";
import { buildInboxThing } from "@hercule/client-core/inbox/testing";
import { InboxLinkToPart } from "./-inbox-link-to-part";

afterEach(() => {
  vi.useRealTimers();
});

type Thing = ReturnType<typeof buildInboxThing>;

/** One reply of the controller: the things of a page. */
interface Page {
  readonly things: ReadonlyArray<Thing>;
}

/** Renders the part over a row, with a controller that answers `pages` in turn, one to each read; an `Error` fails that read. */
const renderPart = (list: ReadonlyArray<Page | Error>) => {
  let next = 0;
  const queryInbox = vi.fn<
    (query: { payload: { mode: string; text?: string } }, options: unknown) => Promise<unknown>
  >((query) => {
    const page = list[Math.min(next, list.length - 1)]!;
    next += 1;
    if (page instanceof Error) return Promise.reject(page);
    return Promise.resolve({
      mode: query.payload.mode,
      things: page.things,
      groups: [],
      offerSets: {},
      total: page.things.length,
    });
  });
  const client = {
    externalEntity: { queryInbox },
    plugin: { query: () => Promise.resolve([]) },
  } as unknown as HerculeClient;
  const onLink = vi.fn<(fromRef: string, to: { ref: string }) => void>();
  const onClose = vi.fn<() => void>();
  const row = document.createElement("div");
  document.body.append(row);
  const queryClient = new QueryClient();
  render(
    <QueryClientProvider client={queryClient}>
      <InboxLinkToPart
        client={client}
        anchor={row}
        fromRef="acme:ticket:from"
        fromLabel="ACME-from"
        excludedRefs={["acme:ticket:member"]}
        onLink={onLink}
        onClose={onClose}
      />
    </QueryClientProvider>,
  );
  return { queryInbox, onLink, onClose, queryClient };
};

describe("InboxLinkToPart", () => {
  it("shows what Everything offers, without the thing and its group", async () => {
    renderPart([
      {
        things: [
          buildInboxThing("from", { ref: "acme:ticket:from" }),
          buildInboxThing("member", { ref: "acme:ticket:member" }),
          buildInboxThing("1"),
          buildInboxThing("2"),
        ],
      },
    ]);
    await waitFor(() => {
      expect(screen.getAllByRole("option", { hidden: true })).toHaveLength(2);
    });
    expect(screen.getByText("Ticket 1")).toBeTruthy();
    expect(screen.queryByText("Ticket from")).toBeNull();
    expect(screen.queryByText("Ticket member")).toBeNull();
  });

  it("does not read again when the Inbox changes while the popover is open", async () => {
    const { queryInbox, queryClient } = renderPart([{ things: [buildInboxThing("1")] }]);
    await screen.findByRole("option", { hidden: true });

    await act(() => queryClient.invalidateQueries({ queryKey: queryKeys.inbox() }));

    expect(queryInbox).toHaveBeenCalledTimes(1);
  });

  it("reads again with the typed text after a quiet, not on every key", async () => {
    const { queryInbox } = renderPart([{ things: [buildInboxThing("1")] }]);
    await screen.findByRole("option", { hidden: true });
    await userEvent.keyboard("ab");
    await waitFor(() => {
      expect(queryInbox).toHaveBeenCalledTimes(2);
    });
    expect(queryInbox.mock.calls[1]?.[0].payload.text).toBe("ab");
  });

  it("links from the thing to the picked one, then closes", async () => {
    const { onLink, onClose } = renderPart([
      { things: [buildInboxThing("1"), buildInboxThing("2")] },
    ]);
    await screen.findAllByRole("option", { hidden: true });
    await userEvent.keyboard("{ArrowDown}{Enter}");
    expect(onLink).toHaveBeenCalledWith(
      "acme:ticket:from",
      expect.objectContaining({ ref: "acme:ticket:2" }),
    );
    expect(onClose).toHaveBeenCalled();
  });

  it("says a failed read failed instead of Nothing matches, and Try again reads it again", async () => {
    const { queryInbox } = renderPart([new Error("Unknown mode find."), { things: [] }]);
    const alert = await screen.findByRole("alert", { hidden: true });
    expect(alert.textContent).toContain("Could not search the Inbox: Unknown mode find.");
    expect(screen.queryByText("Nothing matches.")).toBeNull();
    expect(screen.getByRole("status", { hidden: true }).textContent).toBe("");

    await userEvent.click(screen.getByRole("button", { name: "Try again", hidden: true }));

    await waitFor(() => {
      expect(screen.getByRole("status", { hidden: true }).textContent).toBe("Nothing matches.");
    });
    expect(screen.getByText("Nothing matches.", { selector: "p" })).toBeTruthy();
    expect(screen.queryByRole("alert", { hidden: true })).toBeNull();
    expect(queryInbox).toHaveBeenCalledTimes(2);
  });

  it("lists nothing of an earlier answer when reading the same text again fails, so Return picks nothing", async () => {
    const { onLink } = renderPart([
      { things: [buildInboxThing("1")] },
      { things: [buildInboxThing("2")] },
      new Error("Offline."),
    ]);
    await screen.findByText("Ticket 1");
    await userEvent.keyboard("ab");
    await screen.findByText("Ticket 2");
    // Back to no text, whose answer is cached: it is read again, and that read fails.
    await userEvent.keyboard("{Backspace}{Backspace}");
    await screen.findByRole("alert", { hidden: true });
    expect(screen.queryAllByRole("option", { hidden: true })).toHaveLength(0);
    await userEvent.keyboard("{Enter}");
    expect(onLink).not.toHaveBeenCalled();
  });

  it("does no work while nothing is typed: no second read, however long it waits", async () => {
    vi.useFakeTimers();
    const { queryInbox } = renderPart([{ things: [buildInboxThing("1")] }]);
    await act(() => vi.advanceTimersByTimeAsync(0));
    const timers = vi.getTimerCount();
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(queryInbox).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBeLessThanOrEqual(timers);
  });
});
