/**
 * Tests the session's own agent's page as the app opens it: the transcript
 * drawn from the stubbed controller's records, with the messages on their way
 * into the session at its end, the live changes pushed over the stubbed live
 * connection, and the work dividers that expand.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { buildThreadBlocks, queryKeys } from "@hercule/client-core";
import { buildSessionStreamTopic, buildSessionTapTopic } from "@hercule/contract";
import type { Session, TapItem } from "@hercule/contract";
import {
  buildErrorBody,
  buildNextRows,
  buildSidebarHandlers,
  buildThreadHandlers,
  buildTranscript,
  CONTROLLER_URL,
  createFakeBridge,
  FIXTURE_ACCOUNT,
  FIXTURE_SUBAGENT,
  holdAnswer,
  renderApp,
  RUNNING_ITEM_ID,
  SIDEBAR_FIXTURE,
  stubApi,
  stubElementSize,
  THREAD_FIXTURES,
  type Call,
  type Handler,
  type ThreadRecords,
} from "../../app/testing";
import { holdAnimationFrames, type HeldFrames } from "./testing";

// A spy that calls the real `buildThreadBlocks` counts the builds of the
// thread's blocks. Query builds them again when the page's `select` changes.
vi.mock("@hercule/client-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@hercule/client-core")>();
  return { ...actual, buildThreadBlocks: vi.fn(actual.buildThreadBlocks) };
});

/** The time the tests run at: 25 minutes after the finished thread started. */
const NOW = new Date("2026-09-10T09:25:00.000Z");

/** The animation frames, held until a test runs them. The paragraph being written is painted in one. */
let frames: HeldFrames;

beforeEach(() => {
  // Times are drawn in the system time zone, which differs between machines.
  vi.stubEnv("TZ", "Europe/Amsterdam");
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  frames = holdAnimationFrames();
  stubElementSize(800, 800);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/**
 * Opens the app signed in at `thread`, with the sidebar fixture and the
 * Provider Account, once the thread is subscribed to its live topics and its
 * stream has sent an empty replay, so the rows a test pushes are live rows.
 * `handlers` add or replace the stubbed controller's answers.
 */
const openThread = async (
  thread: ThreadRecords,
  handlers: Readonly<Record<string, Handler>> = {},
) => {
  const calls = stubApi({
    ...buildSidebarHandlers({ ...SIDEBAR_FIXTURE, accounts: [FIXTURE_ACCOUNT] }),
    ...buildThreadHandlers(thread),
    ...handlers,
  });
  const app = await renderApp(
    createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" }),
    { path: `/threads/${thread.session.id}` },
  );
  await waitFor(() => {
    expect(app.live.readTopics()).toEqual(
      expect.arrayContaining([
        buildSessionStreamTopic(thread.session.id),
        buildSessionTapTopic(thread.session.id),
      ]),
    );
  });
  act(() => {
    app.live.pushEmptyReplay(thread.session.id);
  });
  return { ...app, calls };
};

/** Returns the transcript region. */
const findTranscript = (): HTMLElement => screen.getByRole("region", { name: "Transcript" });

/**
 * Returns the text of each block the transcript draws, in order. A message's
 * block is its row's text: the "Writing…" line that stands in for an open
 * message with no text is checked on its own, because jsdom does not apply
 * the stylesheet that hides one of the two.
 */
const readBlocks = (): string[] =>
  [...findTranscript().querySelectorAll(".tx-item")].map(
    (item) => (item.querySelector(".msg") ?? item).textContent,
  );

/** The message the running thread's agent starts once the thread is open, whose taps are painted. */
const NEXT_ITEM_ID = "turn-1-fix";

/**
 * Returns the rows the running thread's agent writes once the thread is open,
 * in the three steps the tests push them in:
 *
 * - `start` finishes the message that was open when the thread subscribed and
 *   starts the next one, `NEXT_ITEM_ID`;
 * - `text` stores `text` as the next message's words;
 * - `end` finishes the next message and ends the turn.
 *
 * The taps of a message already open when the thread subscribes are never
 * painted, because the taps it missed cannot be placed, so the tests stream
 * into a message that starts later.
 */
const buildNextMessageRows = (thread: ThreadRecords, text: string) => {
  const [finishOpen, startNext, storedText, finishNext, endTurn] = buildNextRows(
    thread.session.id,
    thread.transcript,
    {
      _tag: "item.completed",
      turnId: "turn-1",
      itemId: RUNNING_ITEM_ID,
      kind: "assistant_message",
      status: "completed",
    },
    { _tag: "item.started", turnId: "turn-1", itemId: NEXT_ITEM_ID, kind: "assistant_message" },
    {
      _tag: "content.delta",
      turnId: "turn-1",
      itemId: NEXT_ITEM_ID,
      streamKind: "assistant_text",
      delta: text,
    },
    {
      _tag: "item.completed",
      turnId: "turn-1",
      itemId: NEXT_ITEM_ID,
      kind: "assistant_message",
      status: "completed",
    },
    { _tag: "turn.completed", turnId: "turn-1", state: "completed" },
  );
  return { start: [finishOpen!, startNext!], text: storedText!, end: [finishNext!, endTurn!] };
};

/** Returns the taps of `NEXT_ITEM_ID`, one per delta. */
const buildTaps = (...deltas: readonly string[]): TapItem[] =>
  deltas.map((delta) => ({
    turnId: "turn-1",
    itemId: NEXT_ITEM_ID,
    streamKind: "assistant_text",
    delta,
  }));

/** Returns the paragraph the agent is writing. Fails when the transcript shows none. */
const findOpenParagraph = (): Element => {
  const paragraph = findTranscript().querySelector(".streaming");
  if (paragraph === null) throw new Error("the transcript shows no paragraph being written");
  return paragraph;
};

/**
 * Waits until the paragraph being written shows `text`, running the animation
 * frames it is painted in. The live connection hands a delivery on a little
 * after the push, so the frame that paints it is not requested at once.
 */
const expectOpenParagraphToShow = (text: string): Promise<void> =>
  waitFor(() => {
    frames.run();
    expect(findOpenParagraph().textContent).toBe(text);
  });

describe("the thread screen", () => {
  it("draws blocks with markdown/times/meta lines and expands/collapses work dividers preserving open groups", async () => {
    await openThread(THREAD_FIXTURES.finished);
    expect(readBlocks()).toEqual([
      "Bump the Bun pin to 1.3.2 and make sure CI still passes.11:00",
      "Worked for 9s ›ran 2 commands",
      "Anthropic · Claude Sonnet 5 · 11:00The pin lives in .bun-version and in two workflows. I'll update all three.",
      "Worked for 1m 57s ›edited 3 filesran 2 commands",
      "Anthropic · Claude Sonnet 5 · 11:02Done. The pin is now 1.3.2 in:.bun-version.github/workflows/ci.yml.github/workflows/release.ymlbun install and bun test pass.",
    ]);

    const transcript = findTranscript();
    expect(transcript.getAttribute("aria-live")).toBeNull();
    expect(within(transcript).getByText("1.3.2").tagName).toBe("STRONG");
    expect(
      within(transcript)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual([".bun-version", ".github/workflows/ci.yml", ".github/workflows/release.yml"]);
    const faces = [...transcript.querySelectorAll(".cr")];
    expect(faces).toHaveLength(2);
    for (const face of faces) {
      expect(face.getAttribute("aria-hidden")).toBe("true");
    }

    const divider = within(transcript).getByRole("button", {
      name: "Worked for 1m 57s, edited 3 files, ran 2 commands",
    });
    expect(divider.getAttribute("aria-expanded")).toBe("false");

    await userEvent.click(divider);
    expect(divider.getAttribute("aria-expanded")).toBe("true");
    const list = divider.nextElementSibling as HTMLElement;
    const groups = within(list).getAllByRole("button");
    expect(groups.map((row) => row.getAttribute("aria-label"))).toEqual([
      "Edited 3 files",
      "Ran 2 commands",
    ]);

    await userEvent.click(groups[0]!);
    expect(groups[0]!.getAttribute("aria-expanded")).toBe("true");
    const steps = within(groups[0]!.parentElement!).getAllByRole("listitem");
    expect(steps.map((step) => step.textContent)).toEqual([
      "Edited .bun-version11:00",
      "Edited .github/workflows/ci.yml11:00",
      "Edited .github/workflows/release.yml11:00",
    ]);

    await userEvent.click(divider);
    expect(divider.getAttribute("aria-expanded")).toBe("false");
    expect(divider.nextElementSibling).toBeNull();
    // Re-expanding preserves the open group.
    await userEvent.click(divider);
    expect(
      within(transcript)
        .getAllByRole("button", { expanded: true })
        .map((row) => row.getAttribute("aria-label")),
    ).toEqual([divider.getAttribute("aria-label"), "Edited 3 files"]);
  });

  it("draws user and agent-sent resuming messages as sending, not queued", async () => {
    const { finished, queued } = THREAD_FIXTURES;
    const sender = SIDEBAR_FIXTURE.threads[0]!;
    await openThread(
      {
        ...finished,
        session: { ...finished.session, status: "starting" },
        inputs: [
          {
            ...queued.inputs[0]!,
            sessionId: finished.session.id,
            text: "please rebase the pr on main",
            sentAt: "2026-09-10T09:24:59.000Z",
          },
          {
            ...queued.inputs[1]!,
            sessionId: finished.session.id,
            actor: `session:${sender.id}`,
            text: "also run lint",
            sentAt: "2026-09-10T09:24:59.500Z",
          },
        ],
      },
      { [`GET /api/v1/sessions/${sender.id}`]: { body: sender } },
    );

    await waitFor(() => {
      expect(readBlocks().at(-2)).toBe("please rebase the pr on mainSending…");
    });
    const message = await screen.findByRole("group", { name: `Message from ${sender.title}` });
    expect(within(message).getByText("also run lint")).toBeTruthy();
    expect(within(message).getByText("Sending…")).toBeTruthy();
    expect(document.querySelector(".queued")).toBeNull();
  });

  describe("a message on its way that reaches the transcript", () => {
    // The inputs read always answers the input as queued and handed to the
    // runner: it is held, as when the transcript's row arrives before the
    // next read of the inputs. Only the row can end the "Sending…" line.
    const { finished, queued } = THREAD_FIXTURES;
    const sessionId = finished.session.id;
    const text = "Bump the Bun pin to 1.3.2 and make sure CI still passes.";
    const sent = { ...queued.inputs[0]!, sessionId, text, sentAt: "2026-09-10T09:24:59.000Z" };

    /** Opens the finished thread with `sent` on its way, and pushes the turn it opens, its message's detail extended by `detail`. */
    const openAndPush = async (detail: Readonly<Record<string, unknown>>) => {
      const { live } = await openThread({ ...finished, inputs: [sent] });
      // The thread's first message has the same words, and does not stand in for this one.
      await waitFor(() => {
        expect(readBlocks().at(-1)).toBe(`${text}Sending…`);
      });
      const message = { turnId: "turn-2", itemId: "turn-2-user", kind: "user_message" } as const;
      act(() => {
        live.pushStreamRows(
          sessionId,
          buildNextRows(
            sessionId,
            finished.transcript,
            { _tag: "turn.started", turnId: "turn-2", model: "claude-sonnet-5" },
            { _tag: "item.started", ...message, detail: { text, ...detail } },
            {
              _tag: "item.completed",
              ...message,
              status: "completed",
              detail: { text, ...detail },
            },
          ),
        );
      });
    };

    /** Returns the blocks that hold the message's words. */
    const readMessageBlocks = (): string[] => readBlocks().filter((block) => block.includes(text));

    it("draws the message once, from the transcript, as soon as its row names the input", async () => {
      await openAndPush({ inputId: sent.id });

      await waitFor(() => {
        expect(readBlocks().some((block) => block.endsWith("Sending…"))).toBe(false);
      });
      // The thread's first message and the one just delivered, each once.
      expect(readMessageBlocks()).toHaveLength(2);
    });

    it("keeps the line while the inputs read it queued when the row names no input, as an older runner writes it", async () => {
      await openAndPush({});

      await waitFor(() => {
        expect(readMessageBlocks()).toHaveLength(3);
      });
      expect(readMessageBlocks().at(-1)).toBe(`${text}Sending…`);
    });
  });

  describe("a thread whose workspace could not be made", () => {
    const { finished, queued } = THREAD_FIXTURES;
    const sessionId = finished.session.id;
    const inputsPath = `/api/v1/sessions/${sessionId}/inputs`;
    const failure = "git clone failed: Connection refused";
    const failed: ThreadRecords = {
      ...finished,
      session: { ...finished.session, status: "exited", resumable: false, nativeSessionId: null },
      transcript: buildTranscript(sessionId, "2026-09-10T09:00:00.000Z", [
        [5, { _tag: "session.exited", reason: "workspace_failed", message: failure }],
      ]),
      inputs: [
        {
          ...queued.inputs[0]!,
          sessionId,
          text: "bump bun to 1.3.2",
          status: "cancelled",
          reason: failure,
        },
        {
          ...queued.inputs[1]!,
          sessionId,
          text: "never mind, cancelled by hand",
          status: "cancelled",
        },
      ],
    };
    /** The thread's inputs read for its unsent messages: oldest first, where the queue's is newest first. */
    const isUnsentRead = (call: Call): boolean =>
      call.method === "GET" && call.path === inputsPath && call.search.includes("asc");
    /** The line that says why, with the time the thread exited. */
    const reason = `The thread's workspace could not be made: ${failure}11:00`;

    it("shows the prompt it never sent, copyable, and why, leaving out an input cancelled by hand", async () => {
      const { calls } = await openThread(failed, {
        [`GET ${inputsPath}`]: (call) => ({
          body: { items: isUnsentRead(call) ? failed.inputs : [...failed.inputs].reverse() },
        }),
      });

      await waitFor(() => {
        expect(readBlocks().slice(-2)).toEqual(["bump bun to 1.3.2Not sent", reason]);
      });
      expect(within(findTranscript()).queryByText(/never mind/)).toBeNull();
      expect(within(findTranscript()).getByRole("button", { name: "Copy message" })).toBeTruthy();
      expect(calls.filter(isUnsentRead)).toHaveLength(1);
    });

    it("shows why alone while its inputs are read, and when that read fails", async () => {
      const held = holdAnswer();
      await openThread(failed, {
        [`GET ${inputsPath}`]: (call) =>
          isUnsentRead(call) ? held.handler() : { body: { items: [] } },
      });

      await waitFor(() => {
        expect(readBlocks().at(-1)).toBe(reason);
      });
      expect(readBlocks().some((block) => block.includes("Not sent"))).toBe(false);

      held.answer({ status: 500, body: buildErrorBody("internal", "boom") });
      await waitFor(() => {
        expect(readBlocks().at(-1)).toBe(reason);
      });
      expect(readBlocks().some((block) => block.includes("Not sent"))).toBe(false);
    });

    it("reads nothing more, and shows nothing unsent, once a message reached the agent", async () => {
      const { calls } = await openThread({
        ...finished,
        session: { ...finished.session, status: "exited" },
        transcript: [
          ...finished.transcript,
          ...buildNextRows(sessionId, finished.transcript, {
            _tag: "session.exited",
            reason: "workspace_failed",
            message: failure,
          }),
        ],
        inputs: failed.inputs,
      });

      await waitFor(() => {
        expect(readBlocks().length).toBeGreaterThan(0);
      });
      expect(readBlocks().some((block) => block.includes("Not sent"))).toBe(false);
      expect(calls.filter(isUnsentRead)).toHaveLength(0);
    });
  });

  it("rests the face while the thread waits on the user, and says since when", async () => {
    await openThread(THREAD_FIXTURES.waiting);
    const transcript = findTranscript();
    expect(transcript.querySelector(".cr--animated")).toBeNull();
    expect(readBlocks().at(-1)).toBe("Waiting on you since 10:55 · 29m");
  });

  it("paints live taps, draws finished paragraphs as markdown, and closes the message when the turn ends", async () => {
    const thread = THREAD_FIXTURES.running;
    const sessionId = thread.session.id;
    const rows = buildNextMessageRows(
      thread,
      "It is a race in the **retry** queue.\n\nThe fix is to lock it.",
    );
    const { live } = await openThread(thread);
    // Initial running message has the one animated face.
    const initialAnimated = [...findTranscript().querySelectorAll(".cr--animated")];
    expect(initialAnimated).toHaveLength(1);
    expect(initialAnimated[0]!.closest(".msg")?.textContent).toBe(
      "Anthropic · Claude Sonnet 5 · 11:03The three failures share one cause: ",
    );

    act(() => {
      live.pushStreamRows(sessionId, rows.start);
    });
    await waitFor(() => {
      expect(readBlocks().at(-1)).toBe("Anthropic · Claude Sonnet 5 · 11:03");
    });
    const animated = [...findTranscript().querySelectorAll(".cr--animated")];
    expect(animated.map((face) => face.closest(".tx-item"))).toEqual([
      findOpenParagraph().closest(".tx-item"),
    ]);
    const item = findOpenParagraph().closest<HTMLElement>(".tx-item")!;
    expect(within(item).getByRole("status", { hidden: true }).textContent).toBe("Writing…Writing");

    act(() => {
      live.pushTaps(sessionId, buildTaps("It is a race ", "in the **retry** queue.\n\nThe fix "));
    });
    await expectOpenParagraphToShow("The fix ");
    expect(within(findTranscript()).getByText("retry").tagName).toBe("STRONG");

    act(() => {
      live.pushTaps(sessionId, buildTaps("is to lock it."));
    });
    await expectOpenParagraphToShow("The fix is to lock it.");

    act(() => {
      live.pushStreamRows(sessionId, [rows.text]);
    });
    await expectOpenParagraphToShow("The fix is to lock it.");
    expect(readBlocks().at(-1)).toBe(
      "Anthropic · Claude Sonnet 5 · 11:03It is a race in the retry queue.The fix is to lock it.",
    );

    act(() => {
      live.pushStreamRows(sessionId, rows.end);
    });
    await waitFor(() => {
      expect(findTranscript().querySelector(".streaming")).toBeNull();
    });
    expect(within(findTranscript()).getByText("retry").tagName).toBe("STRONG");
    expect(findTranscript().querySelector(".cr--animated")).toBeNull();
  });

  it("reads the transcript again when the stream is reset, and stops painting the taps of the message it was writing", async () => {
    const thread = THREAD_FIXTURES.running;
    const sessionId = thread.session.id;
    // The controller's log, which the reset replaces with one that holds the
    // text the taps had shown.
    let held = thread.transcript;
    const transcriptPath = `/api/v1/sessions/${sessionId}/transcript`;
    const { live, calls } = await openThread(thread, {
      [`GET ${transcriptPath}`]: () => ({ body: { items: held } }),
    });
    const rows = buildNextMessageRows(thread, "It is a race ");
    act(() => {
      live.pushStreamRows(sessionId, rows.start);
    });
    act(() => {
      live.pushTaps(sessionId, buildTaps("It is a race "));
    });
    await expectOpenParagraphToShow("It is a race ");

    held = [...thread.transcript, ...rows.start, rows.text];
    act(() => {
      live.resetStream(sessionId);
    });
    await waitFor(() => {
      expect(readBlocks().at(-1)).toBe("Anthropic · Claude Sonnet 5 · 11:03It is a race ");
    });
    expect(calls.filter((call) => call.path === transcriptPath)).toHaveLength(2);
    // Taps may have been missed while the stream was lost, so the message's
    // later taps can no longer be placed: its text shows only as its rows land.
    frames.run();
    act(() => {
      live.pushTaps(sessionId, buildTaps("in the retry queue."));
    });
    // The tap has reached the thread once it asks for a frame to paint in.
    await waitFor(() => {
      expect(frames.countWaiting()).toBe(1);
    });
    frames.run();
    expect(findOpenParagraph().textContent).toBe("It is a race ");
  });

  it("closes the transcript with one error when the controller sent a row the app cannot read, and keeps the rows drawn", async () => {
    const thread = THREAD_FIXTURES.finished;
    const sessionId = thread.session.id;
    const { live } = await openThread(thread);
    const drawn = readBlocks();

    act(() => {
      live.pushUnreadableStreamMessage(sessionId);
    });

    // The note ends with the time the stream became unreadable, like any other note.
    await waitFor(() => {
      expect(readBlocks().at(-1)).toMatch(
        /^The rest of this thread can't be shown because this app is out of date\. Update the app to see it\.\d{2}:\d{2}$/,
      );
    });
    expect(readBlocks().slice(0, -1)).toEqual(drawn);
    expect(within(findTranscript()).getAllByRole("img", { name: "Error" })).toHaveLength(1);
    // The stream is not subscribed again, because it would stop at the same row.
    // The tap is not either, because no row will ever match what it delivers.
    // The live connection ends a subscription in a task of its own, so the
    // topics may be joined a moment after the note shows.
    await waitFor(() => {
      expect(live.readTopics()).not.toContain(buildSessionStreamTopic(sessionId));
      expect(live.readTopics()).not.toContain(buildSessionTapTopic(sessionId));
    });
  });

  it("keeps the blocks it built when a session update changes nothing the agent state holds", async () => {
    const thread = THREAD_FIXTURES.running;
    const sessionId = thread.session.id;
    let held: Session = thread.session;
    const { live, calls, context } = await openThread(thread, {
      [`GET /api/v1/sessions/${sessionId}`]: () => ({ body: held }),
    });
    const sessionReads = () =>
      calls.filter((call) => call.method === "GET" && call.path === `/api/v1/sessions/${sessionId}`)
        .length;
    const readsBefore = sessionReads();
    const buildsBefore = vi.mocked(buildThreadBlocks).mock.calls.length;

    // What the controller nudges about once a second during a turn.
    held = {
      ...held,
      toolCalls: held.toolCalls + 1,
      usage: { inputTokens: 1200, outputTokens: 300 },
    };
    act(() => {
      live.pushInvalidation("session", [sessionId]);
    });
    await waitFor(() => {
      expect(sessionReads()).toBe(readsBefore + 1);
    });
    // The re-read has reached the page once the cache holds its record.
    await waitFor(() => {
      expect(context.queryClient.getQueryData<Session>(queryKeys.session(sessionId))).toEqual(held);
    });
    await act(async () => {});
    expect(vi.mocked(buildThreadBlocks).mock.calls.length).toBe(buildsBefore);

    // A change of status is something the agent state holds.
    held = { ...held, status: "idle" };
    act(() => {
      live.pushInvalidation("session", [sessionId]);
    });
    await waitFor(() => {
      expect(vi.mocked(buildThreadBlocks).mock.calls.length).toBeGreaterThan(buildsBefore);
    });
  });

  it("shrinks the composer while the transcript is away from its bottom and the composer has no focus", async () => {
    const user = userEvent.setup();
    // jsdom reports no focus in the document while an element loses it,
    // where a browser reports whether the window has it.
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    await openThread(THREAD_FIXTURES.finished);
    // jsdom lays nothing out, so the transcript is given a size: 2000px of
    // content in 800px, whose bottom is at 1200.
    const transcript = findTranscript();
    let scrollTop = 1200;
    Object.defineProperties(transcript, {
      scrollHeight: { configurable: true, get: () => 2000 },
      clientHeight: { configurable: true, get: () => 800 },
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = Math.min(value, 1200);
        },
      },
    });
    const composer = document.querySelector(".composer")!;
    const field = screen.getByRole("textbox", { name: "Message" });
    /** Scrolls the transcript to `top`, as the user would. */
    const scrollTo = (top: number): void => {
      scrollTop = top;
      fireEvent.scroll(transcript);
    };

    scrollTo(1190);
    expect(composer.className).toBe("composer");
    scrollTo(1100);
    expect(composer.className).toBe("composer is-scrolled");
    act(() => {
      field.focus();
    });
    expect(composer.className).toBe("composer");
    act(() => {
      field.blur();
    });
    expect(composer.className).toBe("composer is-scrolled");

    // A click on the shrunk composer brings the reader back to the bottom.
    await user.click(field);
    expect(scrollTop).toBe(1200);
    act(() => {
      field.blur();
    });
    expect(composer.className).toBe("composer");
  });
});

describe("a subagent's question on the main agent's page", () => {
  it("docks while the main agent is idle, and opens the subagent's page in one click", async () => {
    const user = userEvent.setup();
    const finished = THREAD_FIXTURES.finished;
    const subagent = { ...FIXTURE_SUBAGENT, sessionId: finished.session.id };
    const { router } = await openThread({
      ...finished,
      session: {
        ...finished.session,
        openRequests: [
          {
            requestId: "req-sub",
            itemId: "agent-1-tool-1",
            kind: "command_approval",
            decisions: ["allow", "deny"],
            detail: { command: "bun test test/webhooks" },
            subagentId: subagent.id,
          },
        ],
      },
      subagents: [subagent],
      subagentTranscripts: THREAD_FIXTURES.delegating.subagentTranscripts,
    });

    const pager = document.querySelector(".request-pager")!;
    expect(pager.textContent).toContain("Find the flaky webhook test asks");
    expect(screen.getByRole("group", { name: "Run this command?" }).textContent).toContain(
      "bun test test/webhooks",
    );

    await user.click(within(pager as HTMLElement).getByRole("link", { name: "Open subagent" }));

    await waitFor(() => {
      expect(router.state.location.pathname).toBe(
        `/threads/${finished.session.id}/subagents/${subagent.id}`,
      );
    });
  });
});
