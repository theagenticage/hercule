/**
 * Tests what hangs under a user message that carried context: live entity cards
 * read in a single batch, fallback/restricted/inaccessible states, error
 * handling, the collapsible context fold, and memo equality.
 */
import { describe, expect, it } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import {
  appendPromptContext,
  type Attachment,
  splitPromptContext,
  type EntityCard,
  type PromptContextBlock,
} from "@hercule/contract";
import type { Call } from "@hercule/client-core/testing";
import { THREAD_FIXTURES } from "../../app/testing";
import { entityCardsQuery } from "../../app/queries";
import { AgentSentMessage } from "../thread/agent-sent-message";
import { renderThreadPart } from "../thread/testing";
import { hasSameMessageProps, UserMessage } from "./messages";

const THREAD = THREAD_FIXTURES.finished;
const IMAGE: Attachment = {
  id: "01a06d02-9000-7000-8000-0000000000a1",
  name: "shot.png",
  mimeType: "image/png",
  sizeBytes: 10,
};
const ISSUE_ID = "01a06d02-9000-7000-8000-000000000001";
const ERROR_ID = "01a06d02-9000-7000-8000-000000000002";
const ISSUE_REF = "linear:issue:northwind/SHOP-142";
const ERROR_REF = "sentry:error:storefront-1z9";

const ISSUE: EntityCard = {
  id: ISSUE_ID,
  ref: ISSUE_REF,
  kind: "linear/issue",
  noun: "Issue",
  identifier: "SHOP-142",
  title: "Show the delivery cost",
  face: null,
  restricted: false,
};
const ERROR: EntityCard = {
  id: ERROR_ID,
  ref: ERROR_REF,
  kind: "sentry/error",
  noun: "Error",
  identifier: "STOREFRONT-1Z9",
  title: "TypeError: Cannot read properties of undefined",
  status: { shape: "alert", tone: "bad", label: "Escalating" },
  face: { fact: { key: "events", type: "number", label: "Events", number: 1211 } },
  restricted: false,
};
const CARDS_PATH = "POST /api/v1/external-entities/cards";

const CONTEXT_TEXT = appendPromptContext("", {
  origin: { kind: "selection" },
  things: [
    { entityId: ISSUE_ID, ref: ISSUE_REF, title: "Show the delivery cost", fields: [] },
    { entityId: ERROR_ID, ref: ERROR_REF, title: "TypeError · kept in the block", fields: [] },
  ],
});
const CONTEXT = splitPromptContext(`Look into these.\n\n${CONTEXT_TEXT}`).context!;

const renderMessage = (
  answer: (ids: readonly string[]) => readonly EntityCard[] = (ids) =>
    [ISSUE, ERROR].filter((card) => ids.includes(card.id)),
  failing?: { now: boolean },
) =>
  renderThreadPart(
    () => (
      <UserMessage
        text="Look into these."
        context={CONTEXT}
        attachments={[]}
        at="2026-11-13T09:41:00.000Z"
        timezone="UTC"
        today={Date.parse("2026-11-13T12:00:00.000Z")}
      />
    ),
    {
      thread: THREAD,
      handlers: {
        [CARDS_PATH]: (call) =>
          failing?.now === true
            ? {
                status: 403,
                body: {
                  error: { code: "forbidden", message: "No.", details: { grant: "task.read" } },
                },
              }
            : { body: { cards: answer((call.body as { ids: string[] }).ids) } },
      },
    },
  );

const cardCalls = (calls: readonly Call[]) =>
  calls.filter((call) => `${call.method} ${call.path}` === CARDS_PATH);

describe("message context cards and fold", () => {
  it("batches live entity card reads in block order, renders cards under UserMessage and AgentSentMessage, and omits context when absent", async () => {
    const first = await renderMessage();
    const error = (await screen.findByText("STOREFRONT-1Z9")).closest("li")!;
    expect(within(error).getByText("TypeError: Cannot read properties of undefined")).toBeTruthy();
    expect(within(error).getByText("sentry · Error")).toBeTruthy();
    expect(within(error).getByText("Escalating")).toBeTruthy();
    expect(within(error).getByText("1,211 events")).toBeTruthy();
    const issue = screen.getByText("SHOP-142").closest("li")!;
    expect(within(issue).getByText("Show the delivery cost")).toBeTruthy();
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    expect(cardCalls(first.calls).map((call) => call.body)).toEqual([
      { ids: [ISSUE_ID, ERROR_ID] },
    ]);
    // Bubble text stays separate from context block.
    expect(screen.getByText("Look into these.").closest(".bubble")!.textContent).toBe(
      "Look into these.",
    );
    cleanup();

    // AgentSentMessage also renders context cards and fold.
    await renderThreadPart(
      () => (
        <AgentSentMessage
          senderSessionId="01a06d02-9000-7000-8000-0000000000b1"
          text="Look into these."
          context={CONTEXT}
          attachments={[]}
          at="2026-11-13T09:41:00.000Z"
          timezone="UTC"
          today={Date.parse("2026-11-13T12:00:00.000Z")}
          steered={false}
          sending={false}
          skills={[]}
          sessionId={THREAD.session.id}
        />
      ),
      {
        thread: THREAD,
        handlers: { [CARDS_PATH]: () => ({ body: { cards: [ISSUE, ERROR] } }) },
      },
    );
    expect(await screen.findByText("STOREFRONT-1Z9")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Context sent with it/ })).toBeTruthy();
    cleanup();

    // Message without context renders no fold button.
    await renderThreadPart(
      () => (
        <UserMessage
          text="Just words."
          attachments={[]}
          at="2026-11-13T09:41:00.000Z"
          timezone="UTC"
          today={Date.parse("2026-11-13T12:00:00.000Z")}
        />
      ),
      { thread: THREAD },
    );
    await screen.findByText("Just words.");
    expect(screen.queryByRole("button", { name: /Context sent with it/ })).toBeNull();
  });

  it("renders fallback title for omitted cards, locked placeholder for restricted cards, and last-known notice for inaccessible cards", async () => {
    // Omitted card falls back to block title without identifier/status.
    await renderMessage((ids) => (ISSUE.id === ids[0] ? [ISSUE] : []));
    await screen.findByText("SHOP-142");
    const fallbackCard = screen.getByText("TypeError · kept in the block").closest("li")!;
    expect(within(fallbackCard).queryByText("STOREFRONT-1Z9")).toBeNull();
    expect(within(fallbackCard).queryByText("Escalating")).toBeNull();
    cleanup();

    // Restricted card hides title and identifier.
    await renderMessage(() => [
      ISSUE,
      {
        id: ERROR_ID,
        ref: ERROR_REF,
        kind: "sentry/error",
        noun: "Error",
        face: null,
        restricted: true,
      },
    ]);
    await screen.findByText("SHOP-142");
    expect(screen.getByText("An error you cannot open")).toBeTruthy();
    expect(screen.queryByText("STOREFRONT-1Z9")).toBeNull();
    expect(screen.queryByText("TypeError · kept in the block")).toBeNull();
    cleanup();

    // Inaccessible card retains last-known facts with notice.
    await renderMessage(() => [ISSUE, { ...ERROR, access: "inaccessible" }]);
    const error = (await screen.findByText("STOREFRONT-1Z9")).closest("li")!;
    expect(within(error).getByText("Escalating")).toBeTruthy();
    expect(within(error).getByText("Last known state - you can no longer open it")).toBeTruthy();
    expect(
      within(screen.getByText("SHOP-142").closest("li")!).queryByText(/Last known state/),
    ).toBeNull();
  });

  it("does not retry 403 refusals, keeps last good cards on refresh failure, and updates only changed cards", async () => {
    // Initial 403 asks once and falls back to block title.
    const refused = await renderMessage(undefined, { now: true });
    await waitFor(() => {
      expect(
        refused.queryClient.getQueryState(
          entityCardsQuery(refused.client, [ISSUE_ID, ERROR_ID]).queryKey,
        )?.status,
      ).toBe("error");
    });
    expect(cardCalls(refused.calls)).toHaveLength(1);
    expect(screen.getByText("TypeError · kept in the block")).toBeTruthy();
    cleanup();

    // Successful read followed by cache update and failed refresh.
    const failing = { now: false };
    const { queryClient, client } = await renderMessage(undefined, failing);
    const error = (await screen.findByText("1,211 events")).closest("li")!;
    const issue = screen.getByText("SHOP-142").closest("li")!;

    act(() => {
      queryClient.setQueryData(entityCardsQuery(client, [ISSUE_ID, ERROR_ID]).queryKey, {
        cards: [
          ISSUE,
          {
            ...ERROR,
            face: { fact: { key: "events", type: "number", label: "Events", number: 1212 } },
          },
        ],
      });
    });
    expect(await within(error).findByText("1,212 events")).toBeTruthy();
    expect(screen.getByText("SHOP-142").closest("li")).toBe(issue);

    failing.now = true;
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: entityCardsQuery(client, [ISSUE_ID, ERROR_ID]).queryKey,
      });
    });
    await waitFor(() => {
      expect(
        queryClient.getQueryState(entityCardsQuery(client, [ISSUE_ID, ERROR_ID]).queryKey)
          ?.fetchStatus,
      ).toBe("idle");
    });
    expect(
      within(screen.getByText("STOREFRONT-1Z9").closest("li")!).getByText("1,212 events"),
    ).toBeTruthy();
  });

  it("toggles the context fold open and closed with aria-expanded and line count", async () => {
    await renderMessage();

    const button = await screen.findByRole("button", { name: /Context sent with it/ });
    expect(button.textContent).toContain(`${String(CONTEXT.lineCount)} lines`);
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText(CONTEXT.text, { normalizer: (text) => text })).toBeNull();

    fireEvent.click(button);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText(CONTEXT.text, { normalizer: (text) => text })).toBeTruthy();

    fireEvent.click(button);
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText(CONTEXT.text, { normalizer: (text) => text })).toBeNull();
  });

  it("hasSameMessageProps compares context, attachments, text, and steered structurally", () => {
    const props: {
      text: string;
      context: PromptContextBlock | undefined;
      attachments: Attachment[];
      steered: boolean;
    } = {
      text: "Hello",
      context: CONTEXT,
      attachments: [IMAGE],
      steered: false,
    };

    const reparsed = splitPromptContext(`Look into these.\n\n${CONTEXT_TEXT}`).context!;
    expect(reparsed).not.toBe(CONTEXT);
    expect(hasSameMessageProps(props, { ...props, context: reparsed })).toBe(true);
    expect(hasSameMessageProps(props, { ...props, attachments: [{ ...IMAGE }] })).toBe(true);
    expect(hasSameMessageProps(props, { ...props, attachments: [] })).toBe(false);
    expect(
      hasSameMessageProps(props, {
        ...props,
        attachments: [{ ...IMAGE, id: "01a06d02-9000-7000-8000-0000000000aa" }],
      }),
    ).toBe(false);
    expect(hasSameMessageProps(props, { ...props, text: "Hello!" })).toBe(false);
    expect(hasSameMessageProps(props, { ...props, steered: true })).toBe(false);
    expect(hasSameMessageProps(props, { ...props, context: undefined })).toBe(false);
  });
});
