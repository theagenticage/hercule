/**
 * Tests the bubble of a message another session's agent sent into a thread,
 * against the stubbed controller: the chip that names the agent, what the
 * chip links to, and the bubble of an owner's steered message beside it.
 */
import type { JSX } from "react";
import { describe, expect, it } from "vitest";
import { act, cleanup, screen, within } from "@testing-library/react";
import type { Session } from "@hercule/contract";
import {
  buildErrorBody,
  buildFixtureAssistant,
  buildFixtureAssistantSession,
  SIDEBAR_FIXTURE,
  THREAD_FIXTURES,
} from "../../app/testing";
import { threadAndAgentSessionsQuery } from "../../app/queries";
import { UserMessage } from "../session/messages";
import { AgentSentMessage } from "./agent-sent-message";
import { renderThreadPart } from "./testing";

const THREAD = THREAD_FIXTURES.finished;
const SENT_AT = "2026-09-10T09:14:00.000Z";
/** Noon on the day the message was sent, so its time is printed without a date. */
const TODAY = Date.parse("2026-09-10T12:00:00.000Z");

/** "Write the retry runbook", a thread the user can read. */
const RUNBOOK = SIDEBAR_FIXTURE.threads[0]!;
const ADA = buildFixtureAssistant({
  id: "01a06d02-a000-7000-8000-000000000005",
  name: "Ada",
  mainConversationId: "01a06d02-c000-7000-8000-000000000005",
});
const ADA_SESSION = buildFixtureAssistantSession(ADA, {
  id: "01a06d02-7400-7000-8000-0000000000a5",
});
/**
 * A thread the sidebar's lists do not hold, as an archived one is, so naming
 * its agent takes a read of its own.
 */
const ARCHIVED: Session = {
  ...RUNBOOK,
  id: "01a06d02-7400-7000-8000-0000000000b1",
  title: "Archive the old runbook",
};
/** A session the controller no longer holds. */
const GONE_ID = "01a06d02-7400-7000-8000-0000000000ff";

/** Returns a part that draws one message the agent of `senderSessionId` sent. */
const drawAgentMessage =
  (senderSessionId: string, text = "Rebase onto main first.") =>
  (): JSX.Element => (
    <AgentSentMessage
      senderSessionId={senderSessionId}
      text={text}
      attachments={[]}
      at={SENT_AT}
      timezone="UTC"
      today={TODAY}
      steered
      sending={false}
      skills={[]}
      sessionId={THREAD.session.id}
    />
  );

describe("a message another session's agent sent", () => {
  it("names a sidebar thread's agent without refetching, renders HTML, and follows title updates", async () => {
    const { calls, queryClient, client } = await renderThreadPart(
      drawAgentMessage(RUNBOOK.id, "Merge <b>now</b>"),
      { thread: THREAD },
    );

    const message = await screen.findByRole("group", { name: `Message from ${RUNBOOK.title}` });
    const chip = within(message).getByRole("link", { name: RUNBOOK.title });
    expect(chip.getAttribute("href")).toBe(`/threads/${RUNBOOK.id}`);
    expect(within(message).getByText("now").tagName).toBe("STRONG");
    expect(within(message).getByText("Steered · 09:14")).toBeTruthy();
    expect(calls.filter((call) => call.path === `/api/v1/sessions/${RUNBOOK.id}`)).toHaveLength(0);

    const key = threadAndAgentSessionsQuery(client).queryKey;
    const threads = queryClient.getQueryData<readonly Session[]>(key)!;
    act(() => {
      queryClient.setQueryData(
        key,
        threads.map((each) =>
          each.id === RUNBOOK.id ? { ...each, title: "Ship the runbook" } : each,
        ),
      );
    });

    const updated = await screen.findByRole("group", { name: "Message from Ship the runbook" });
    expect(within(updated).getByRole("link", { name: "Ship the runbook" })).toBeTruthy();
  });

  it("reads an unlisted thread once and links an assistant session to its assistant page", async () => {
    const { calls } = await renderThreadPart(drawAgentMessage(ARCHIVED.id), {
      thread: THREAD,
      handlers: { [`GET /api/v1/sessions/${ARCHIVED.id}`]: { body: ARCHIVED } },
    });

    const archived = await screen.findByRole("group", { name: `Message from ${ARCHIVED.title}` });
    expect(within(archived).getByRole("link", { name: ARCHIVED.title }).getAttribute("href")).toBe(
      `/threads/${ARCHIVED.id}`,
    );
    expect(calls.filter((call) => call.path === `/api/v1/sessions/${ARCHIVED.id}`)).toHaveLength(1);
    cleanup();

    await renderThreadPart(drawAgentMessage(ADA_SESSION.id), {
      thread: THREAD,
      handlers: {
        "GET /api/v1/assistants": { body: { items: [ADA] } },
        [`GET /api/v1/sessions/${ADA_SESSION.id}`]: { body: ADA_SESSION },
      },
    });
    const ada = await screen.findByRole("group", { name: "Message from Ada" });
    expect(within(ada).getByRole("link", { name: "Ada" }).getAttribute("href")).toBe(
      `/assistants/${ADA.id}`,
    );
  });

  it('calls an unreadable agent (404 or 403) "Another agent" with no link', async () => {
    for (const [id, status, code] of [
      [GONE_ID, 404, "not_found"],
      [ARCHIVED.id, 403, "forbidden"],
    ] as const) {
      await renderThreadPart(drawAgentMessage(id), {
        thread: THREAD,
        handlers: {
          [`GET /api/v1/sessions/${id}`]: {
            status,
            body: buildErrorBody(code, "Unavailable."),
          },
        },
      });
      const message = await screen.findByRole("group", { name: "Message from another agent" });
      expect(within(message).getByText("Another agent")).toBeTruthy();
      expect(screen.queryByRole("link")).toBeNull();
      cleanup();
    }
  });
});

describe("a message the owner steered into a turn", () => {
  it("names no sender and says it was steered", async () => {
    await renderThreadPart(
      () => (
        <UserMessage
          text="Rebase onto main first."
          attachments={[]}
          at={SENT_AT}
          timezone="UTC"
          today={TODAY}
          steered
          sending={false}
        />
      ),
      { thread: THREAD },
    );

    expect(screen.getByText("Rebase onto main first.")).toBeTruthy();
    expect(screen.getByText("Steered · 09:14")).toBeTruthy();
    expect(screen.queryByRole("group")).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByText("Another agent")).toBeNull();
  });
});
