/**
 * Tests the queued inputs against the stubbed controller: one row per waiting
 * input, which one runs next, Steer and Cancel and when each is offered, what
 * a row shows when one of them fails, and the row of an input another
 * session's agent queued.
 */
import { describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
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
  it("draws one row per input, oldest first, and says the first runs next", async () => {
    await renderQueue();

    expect(readRows()).toEqual([OLDER.text, NEWER.text]);
    expect(within(readRow(OLDER)).getByText("queued · runs next")).toBeTruthy();
    expect(within(readRow(NEWER)).getByText("queued")).toBeTruthy();
  });

  it("leaves out an input the runner was handed, which the transcript shows as sending", async () => {
    await renderQueue({}, [{ ...OLDER, sentAt: "2026-09-10T09:03:51.000Z" }, NEWER]);

    expect(readRows()).toEqual([NEWER.text]);
    expect(within(readRow(NEWER)).getByText("queued · runs next")).toBeTruthy();
  });

  it("offers Cancel but no Steer while no turn runs", async () => {
    await renderThreadPart(QueuedInputs, {
      thread: { ...queued, session: { ...queued.session, status: "idle" } },
      handlers: { [`GET ${INPUTS}`]: () => ({ body: { items: [NEWER, OLDER] } }) },
    });

    expect(readRows()).toEqual([OLDER.text, NEWER.text]);
    expect(within(readRow(OLDER)).queryByRole("button", { name: "Steer" })).toBeNull();
    expect(within(readRow(OLDER)).getByRole("button", { name: "Cancel" })).toBeTruthy();
  });

  it("draws an input's images as small tiles before its text, read from the controller", async () => {
    const image = {
      id: "01a06d02-7700-7000-8000-0000000000a1",
      name: "screen.png",
      mimeType: "image/png",
      sizeBytes: 4,
    } as const;
    const { calls } = await renderQueue({}, [{ ...OLDER, attachments: [image] }, NEWER]);

    const tile = within(readRow(OLDER)).getByTitle("screen.png");
    expect(tile.className).toBe("queued-image");
    expect(within(readRow(NEWER)).queryByTitle("screen.png")).toBeNull();
    await waitFor(() => {
      expect(calls.map((call) => call.path)).toContain(`/api/v1/attachments/${image.id}/content`);
    });
  });

  it("steers an input into the running turn, then reads the queue again", async () => {
    const user = userEvent.setup();
    const remaining = [OLDER, NEWER];
    const { calls } = await renderQueue(
      {
        [`POST ${INPUTS}/${OLDER.id}/steer`]: () => {
          remaining.shift();
          return { body: { inputId: OLDER.id, result: "steered" } };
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
    // The input that runs next is now the one that was second.
    expect(within(readRow(NEWER)).getByText("queued · runs next")).toBeTruthy();
  });

  it("cancels an input, then reads the queue again", async () => {
    const user = userEvent.setup();
    const remaining = [OLDER, NEWER];
    await renderQueue(
      {
        [`DELETE ${INPUTS}/${NEWER.id}`]: () => {
          remaining.pop();
          return { body: { ...NEWER, status: "cancelled" } };
        },
      },
      remaining,
    );

    await user.click(within(readRow(NEWER)).getByRole("button", { name: "Cancel" }));

    await waitFor(() => {
      expect(readRows()).toEqual([OLDER.text]);
    });
  });

  it("shows in the row why Steer failed, and keeps the input", async () => {
    const user = userEvent.setup();
    await renderQueue({
      [`POST ${INPUTS}/${OLDER.id}/steer`]: {
        status: 409,
        body: buildErrorBody("invalid_state", "The turn has already finished."),
      },
    });

    await user.click(within(readRow(OLDER)).getByRole("button", { name: "Steer" }));

    expect((await within(readRow(OLDER)).findByRole("alert")).textContent).toBe(
      "The turn has already finished.",
    );
    expect(readRows()).toEqual([OLDER.text, NEWER.text]);
  });

  it("shows a refused Steer once, in the failure line, when the input's reason is the same text", async () => {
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
  });

  it("shows why an input's last delivery failed", async () => {
    await renderQueue({}, [{ ...OLDER, reason: "The runner went offline." }, NEWER]);

    expect(within(readRow(OLDER)).getByText("The runner went offline.")).toBeTruthy();
  });

  it("offers no Steer or Cancel for an assistant's conversation", async () => {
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
});

describe("an input another session's agent queued", () => {
  /** "Write the retry runbook", whose agent queued the input. */
  const RUNBOOK = SIDEBAR_FIXTURE.threads[0]!;
  const FROM_RUNBOOK: Input = {
    ...OLDER,
    actor: `session:${RUNBOOK.id}`,
    reason: "The runner went offline.",
  };

  /** Renders the queue with the runbook's input first, and the runbook readable. */
  const renderAgentQueue = (
    handlers: Parameters<typeof renderThreadPart>[1]["handlers"] = {},
    remaining: Input[] = [FROM_RUNBOOK, NEWER],
  ) =>
    renderQueue(
      { [`GET /api/v1/sessions/${RUNBOOK.id}`]: { body: RUNBOOK }, ...handlers },
      remaining,
    );

  it("names the agent in place of the clock, linked to its thread", async () => {
    await renderAgentQueue();

    const row = await screen.findByRole("group", {
      name: `Queued message from ${RUNBOOK.title}`,
    });
    const chip = within(row).getByRole("link", { name: RUNBOOK.title });
    expect(chip.getAttribute("href")).toBe(`/threads/${RUNBOOK.id}`);
    expect(within(row).getByText(FROM_RUNBOOK.text)).toBeTruthy();
    // The owner's row names no sender and is no group.
    expect(screen.getAllByRole("group")).toEqual([row]);
    expect(within(readRow(NEWER)).queryByRole("link")).toBeNull();
  });

  it("shows why the agent's input was not delivered, in the agent's row", async () => {
    await renderAgentQueue();

    const row = await screen.findByRole("group", {
      name: `Queued message from ${RUNBOOK.title}`,
    });
    expect(within(row).getByText("The runner went offline.")).toBeTruthy();
  });

  it("offers Steer and Cancel on the agent's input, and steers it into the running turn", async () => {
    const user = userEvent.setup();
    const remaining = [FROM_RUNBOOK, NEWER];
    const { calls } = await renderAgentQueue(
      {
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

    expect(within(row).getByRole("button", { name: "Cancel" })).toBeTruthy();
    await user.click(within(row).getByRole("button", { name: "Steer" }));

    await waitFor(() => {
      expect(readRows()).toEqual([NEWER.text]);
    });
    expect(calls.map((call) => `${call.method} ${call.path}`)).toContain(
      `POST ${INPUTS}/${OLDER.id}/steer`,
    );
  });

  it("cancels the agent's input", async () => {
    const user = userEvent.setup();
    const remaining = [FROM_RUNBOOK, NEWER];
    await renderAgentQueue(
      {
        [`DELETE ${INPUTS}/${OLDER.id}`]: () => {
          remaining.shift();
          return { body: { ...FROM_RUNBOOK, status: "cancelled" } };
        },
      },
      remaining,
    );
    const row = await screen.findByRole("group", {
      name: `Queued message from ${RUNBOOK.title}`,
    });

    await user.click(within(row).getByRole("button", { name: "Cancel" }));

    await waitFor(() => {
      expect(readRows()).toEqual([NEWER.text]);
    });
  });
});

describe("the skills in a queued input", () => {
  const SKILLS = `/api/v1/sessions/${FIXTURE_THREAD_IDS.flaky}/skills`;
  const REVIEW = { source: "library", name: "review", description: "Review a diff" };

  /** Renders the queue with one input of `text`, for a session whose skills are `items`. */
  const renderQueueWithSkills = (text: string, items: readonly object[]) =>
    renderQueue({ [`GET ${SKILLS}`]: () => ({ body: { items, skipped: [] } }) }, [
      { ...OLDER, text },
    ]);

  it("draws a chip for a name the session has, in the one line of the row", async () => {
    await renderQueueWithSkills("Then $review the diff", [REVIEW]);

    await waitFor(() => {
      expect(document.querySelector(".queued-text .skill-chip")?.textContent).toBe("$review");
    });
    expect(readRows()).toEqual(["Then $review the diff"]);
  });

  it("keeps a name the session does not have as text", async () => {
    await renderQueueWithSkills("Then $reveiw the diff, or $20", [REVIEW]);

    await screen.findByText("Then $reveiw the diff, or $20");
    expect(document.querySelector(".skill-chip")).toBeNull();
  });

  it("asks for no skills when the text names none", async () => {
    const { calls } = await renderQueueWithSkills("Then review the diff", [REVIEW]);

    await screen.findByText("Then review the diff");
    expect(calls.filter((call) => call.path === SKILLS)).toHaveLength(0);
  });
});

describe("a queued input's Review Comments", () => {
  it("shows a chip for each comment the input carries, on a line under its row", async () => {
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

  it("reads no comments for a row that carries none", async () => {
    const { queryClient, client } = await renderQueue();

    expect(readRows()).toEqual([OLDER.text, NEWER.text]);
    expect(
      queryClient
        .getQueryCache()
        .find({ queryKey: reviewCommentsQuery(client, FIXTURE_THREAD_IDS.flaky).queryKey })
        ?.getObserversCount() ?? 0,
    ).toBe(0);
  });
});
