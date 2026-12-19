/**
 * Tests the queued inputs against the stubbed controller: one row per waiting
 * input, which one runs next, Steer and Cancel and when each is offered, what
 * a row shows when one of them fails, and the row of an input another
 * session's agent queued.
 */
import { describe, expect, it } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Input, ReviewComment } from "@hercule/contract";
import {
  buildErrorBody,
  FIXTURE_THREAD_IDS,
  SIDEBAR_FIXTURE,
  THREAD_FIXTURES,
} from "../../app/testing";
import { reviewCommentsQuery } from "../../app/queries";
import { QueuedInputs } from "./queued-inputs";
import { renderThreadPart } from "./testing";

const { queued } = THREAD_FIXTURES;
const OLDER = queued.inputs[0]!;
const NEWER = queued.inputs[1]!;

/** The path of the session's inputs, and of each input under it. */
const INPUTS = `/api/v1/sessions/${FIXTURE_THREAD_IDS.flaky}/inputs`;

/** Returns the row that shows `input`. */
const readRow = (input: Input): HTMLElement => screen.getByText(input.text).closest(".queued")!;

/** Returns the text of every row, in order. */
const readRows = (): readonly (string | null)[] =>
  [...document.querySelectorAll(".queued-text")].map((text) => text.textContent);

/**
 * Renders the queued fixture thread. The controller lists the inputs in
 * `remaining`, newest first as it does, so a test that steers or cancels one
 * can take it out of the list.
 */
const renderQueue = (
  handlers: Parameters<typeof renderThreadPart>[1]["handlers"] = {},
  remaining: Input[] = [OLDER, NEWER],
) =>
  renderThreadPart(QueuedInputs, {
    thread: queued,
    handlers: {
      [`GET ${INPUTS}`]: () => ({ body: { items: [...remaining].reverse() } }),
      ...handlers,
    },
  });

describe("the queued inputs", () => {
  it("lists unsent inputs oldest-first with delivery failure reason, excludes sent inputs, and gates Steer/Cancel by session state", async () => {
    await renderQueue({}, [
      { ...OLDER, reason: "The runner went offline." },
      NEWER,
      {
        ...OLDER,
        id: "01a06d02-7700-7000-8000-000000000099",
        text: "Already handed",
        sentAt: "2026-09-10T09:03:51.000Z",
      },
    ]);

    expect(readRows()).toEqual([OLDER.text, NEWER.text]);
    expect(within(readRow(OLDER)).getByText("queued · runs next")).toBeTruthy();
    expect(within(readRow(OLDER)).getByText("The runner went offline.")).toBeTruthy();
    expect(within(readRow(NEWER)).getByText("queued")).toBeTruthy();
    cleanup();

    // Idle thread offers Cancel but no Steer.
    await renderThreadPart(QueuedInputs, {
      thread: { ...queued, session: { ...queued.session, status: "idle" } },
      handlers: { [`GET ${INPUTS}`]: () => ({ body: { items: [NEWER, OLDER] } }) },
    });
    expect(within(readRow(OLDER)).queryByRole("button", { name: "Steer" })).toBeNull();
    expect(within(readRow(OLDER)).getByRole("button", { name: "Cancel" })).toBeTruthy();
    cleanup();

    // Assistant conversation offers neither Steer nor Cancel.
    await renderThreadPart(QueuedInputs, {
      thread: {
        ...queued,
        session: {
          ...queued.session,
          kind: "assistant",
          agentId: "01a06d02-7b00-7000-8000-000000000001",
          conversationId: "01a06d02-7800-7000-8000-000000000001",
        },
      },
    });
    expect(readRows()).toEqual([OLDER.text, NEWER.text]);
    expect(screen.queryAllByRole("button")).toEqual([]);
  });

  it("asks for the queued inputs alone in one page, and keeps the queued ones when an older controller ignores the filter", async () => {
    const searches: string[] = [];
    const delivered: Input = {
      ...OLDER,
      id: "01a06d02-7700-7000-8000-000000000098",
      text: "Delivered long ago",
      status: "delivered",
      deliveredAt: "2026-09-10T09:00:00.000Z",
    };
    // A controller older than the `status` filter answers with the newest
    // inputs of any status, as this handler does.
    await renderQueue({
      [`GET ${INPUTS}`]: (call) => {
        searches.push(call.search);
        return { body: { items: [NEWER, OLDER, delivered] } };
      },
    });

    expect(readRows()).toEqual([OLDER.text, NEWER.text]);
    expect(searches).toHaveLength(1);
    const query = new URLSearchParams(searches[0]);
    expect(query.get("status")).toBe("queued");
    expect(query.get("limit")).toBe("500");
  });

  it("draws an input's images as tiles read from the controller", async () => {
    const image = {
      id: "01a06d02-7700-7000-8000-0000000000a1",
      name: "screen.png",
      mimeType: "image/png",
      sizeBytes: 4,
    } as const;
    const { calls } = await renderQueue({}, [{ ...OLDER, attachments: [image] }, NEWER]);

    expect(within(readRow(OLDER)).getByTitle("screen.png")).toBeTruthy();
    expect(within(readRow(NEWER)).queryByTitle("screen.png")).toBeNull();
    await waitFor(() => {
      expect(calls.map((call) => call.path)).toContain(`/api/v1/attachments/${image.id}/content`);
    });
  });

  it("steers and cancels inputs, re-reading the queue and promoting the next input", async () => {
    const user = userEvent.setup();
    const remaining = [OLDER, NEWER];
    const { calls } = await renderQueue(
      {
        [`POST ${INPUTS}/${OLDER.id}/steer`]: () => {
          remaining.shift();
          return { body: { inputId: OLDER.id, result: "steered" } };
        },
        [`DELETE ${INPUTS}/${NEWER.id}`]: () => {
          remaining.pop();
          return { body: { ...NEWER, status: "cancelled" } };
        },
      },
      remaining,
    );

    await user.click(within(readRow(OLDER)).getByRole("button", { name: "Steer" }));
    await waitFor(() => {
      expect(readRows()).toEqual([NEWER.text]);
    });
    expect(calls.filter((call) => call.path === INPUTS).map((call) => call.method)).toEqual([
      "GET",
      "GET",
    ]);
    expect(within(readRow(NEWER)).getByText("queued · runs next")).toBeTruthy();

    await user.click(within(readRow(NEWER)).getByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(readRows()).toEqual([]);
    });
  });

  it("shows Steer refusal in the row without duplicating an identical delivery reason", async () => {
    const user = userEvent.setup();
    const refusal = "Not steered: Claude Code can't start a skill in the middle of a turn.";
    await renderQueue(
      {
        [`POST ${INPUTS}/${OLDER.id}/steer`]: {
          status: 409,
          body: buildErrorBody("invalid_state", refusal),
        },
      },
      [{ ...OLDER, reason: refusal }, NEWER],
    );

    await user.click(within(readRow(OLDER)).getByRole("button", { name: "Steer" }));

    expect((await within(readRow(OLDER)).findByRole("alert")).textContent).toBe(refusal);
    expect(within(readRow(OLDER)).getAllByText(refusal)).toHaveLength(1);
    expect(readRows()).toEqual([OLDER.text, NEWER.text]);
  });
});

describe("an input another session's agent queued", () => {
  /** "Write the retry runbook", whose agent queued the input. */
  const RUNBOOK = SIDEBAR_FIXTURE.threads[0]!;
  const FROM_RUNBOOK: Input = {
    ...OLDER,
    actor: `session:${RUNBOOK.id}`,
    reason: "The runner went offline.",
  };

  it("names the agent linked to its thread, shows delivery reason, and supports Steer and Cancel", async () => {
    const user = userEvent.setup();
    const remaining = [FROM_RUNBOOK, NEWER];
    const { calls } = await renderQueue(
      {
        [`GET /api/v1/sessions/${RUNBOOK.id}`]: { body: RUNBOOK },
        [`POST ${INPUTS}/${OLDER.id}/steer`]: () => {
          remaining.shift();
          return { body: { inputId: OLDER.id, result: "steered" } };
        },
      },
      remaining,
    );

    const row = await screen.findByRole("group", {
      name: `Queued message from ${RUNBOOK.title}`,
    });
    expect(within(row).getByRole("link", { name: RUNBOOK.title }).getAttribute("href")).toBe(
      `/threads/${RUNBOOK.id}`,
    );
    expect(within(row).getByText("The runner went offline.")).toBeTruthy();
    expect(screen.getAllByRole("group")).toEqual([row]);
    expect(within(readRow(NEWER)).queryByRole("link")).toBeNull();
    expect(within(row).getByRole("button", { name: "Cancel" })).toBeTruthy();

    await user.click(within(row).getByRole("button", { name: "Steer" }));
    await waitFor(() => {
      expect(readRows()).toEqual([NEWER.text]);
    });
    expect(calls.map((call) => `${call.method} ${call.path}`)).toContain(
      `POST ${INPUTS}/${OLDER.id}/steer`,
    );
  });
});

describe("the skills in a queued input", () => {
  const SKILLS = `/api/v1/sessions/${FIXTURE_THREAD_IDS.flaky}/skills`;
  const REVIEW = { source: "library", name: "review", description: "Review a diff" };

  it("chips known skills, keeps unknown names as text, and skips fetching skills when none are named", async () => {
    const { calls } = await renderQueue(
      { [`GET ${SKILLS}`]: () => ({ body: { items: [REVIEW], skipped: [] } }) },
      [{ ...OLDER, text: "Then review the diff" }],
    );
    await screen.findByText("Then review the diff");
    expect(calls.filter((call) => call.path === SKILLS)).toHaveLength(0);
    cleanup();

    await renderQueue({ [`GET ${SKILLS}`]: () => ({ body: { items: [REVIEW], skipped: [] } }) }, [
      { ...OLDER, text: "Then $review the diff, not $reveiw or $20" },
    ]);
    await waitFor(() => {
      expect(document.querySelectorAll(".queued-text .skill-chip")).toHaveLength(1);
    });
    expect(document.querySelector(".queued-text .skill-chip")?.textContent).toBe("$review");
    expect(readRows()).toEqual(["Then $review the diff, not $reveiw or $20"]);
  });
});

describe("a queued input's Review Comments", () => {
  it("shows chips for carried review comments and does not observe comments when none are carried", async () => {
    const { queryClient, client } = await renderQueue();
    expect(readRows()).toEqual([OLDER.text, NEWER.text]);
    expect(
      queryClient
        .getQueryCache()
        .find({ queryKey: reviewCommentsQuery(client, FIXTURE_THREAD_IDS.flaky).queryKey })
        ?.getObserversCount() ?? 0,
    ).toBe(0);
    cleanup();

    const carried: ReviewComment = {
      id: "01a23c00-0000-7000-8000-0000000000d1",
      sessionId: FIXTURE_THREAD_IDS.flaky,
      anchor: {
        kind: "workspaceDiff",
        checkoutId: "01a06d02-7300-7000-8000-0000000000c1",
        path: "src/webhooks/retry.ts",
        side: "new",
        startLine: 12,
        endLine: 14,
        excerpt: "retry();\nretry();\nretry();",
      },
      body: "Back off between retries.",
      state: "sent",
      sentInputId: NEWER.id,
      sentBy: "user",
      createdAt: "2026-09-10T09:03:00.000Z",
      createdBy: "user",
      updatedAt: "2026-09-10T09:03:58.000Z",
    };
    const withComment: Input = {
      ...NEWER,
      context: [{ kind: "reviewComment", commentId: carried.id }],
    };
    await renderThreadPart(QueuedInputs, {
      thread: { ...queued, reviewComments: [carried] },
      handlers: {
        [`GET ${INPUTS}`]: () => ({ body: { items: [withComment, OLDER] } }),
      },
    });

    const chips = await within(readRow(NEWER)).findByRole("group", {
      name: "Review comments it carries",
    });
    expect(chips.textContent).toBe("retry.ts:12–14");
    expect(within(readRow(OLDER)).queryByRole("group")).toBeNull();
  });

  it("shows paused status and Resume in place of Steer for a paused row, and calls input.update on Resume", async () => {
    const user = userEvent.setup();
    let paused = true;
    const { calls } = await renderQueue(
      {
        [`GET ${INPUTS}`]: () => ({
          body: { items: [NEWER, { ...OLDER, paused }] },
        }),
        [`PATCH ${INPUTS}/${OLDER.id}`]: (call) => {
          paused = false;
          expect(call.body).toEqual({ paused: false });
          return { body: { ...OLDER, paused: false } };
        },
      },
      [{ ...OLDER, paused: true }, NEWER],
    );

    const row = readRow(OLDER);
    expect(within(row).getByText("paused")).toBeTruthy();
    expect(within(row).queryByRole("button", { name: "Steer" })).toBeNull();
    await user.click(within(row).getByRole("button", { name: "Resume" }));

    await waitFor(() => {
      expect(within(readRow(OLDER)).getByText("queued · runs next")).toBeTruthy();
    });
    expect(
      calls.some((call) => call.method === "PATCH" && call.path === `${INPUTS}/${OLDER.id}`),
    ).toBe(true);
  });
});
