/**
 * Tests an assistant's Conversation as the app opens it: the messages read a
 * page at a time from the stubbed controller, the reply being written that
 * the current session streams, the hand-over to the stored reply, the
 * composer's send and Stop, the dock, and the pushes on the `conversation`
 * topic.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { QueryClient } from "@tanstack/react-query";
import { flattenMessagePages, queryKeys, type MessagePages } from "@hercule/client-core";
import {
  buildSessionStreamTopic,
  buildSessionTapTopic,
  type Assistant,
  type ConversationMessage,
  type OpenRequest,
  type Session,
  type TapItem,
  type TranscriptRow,
} from "@hercule/contract";
import {
  buildConversationHandlers,
  buildErrorBody,
  buildFixtureAssistant,
  buildFixtureAssistantSession,
  buildFixtureMessage,
  buildNextRows,
  buildSidebarHandlers,
  buildThreadHandlers,
  buildTranscript,
  CONTROLLER_URL,
  createFakeBridge,
  holdAnswer,
  NO_SIDEBAR_RECORDS,
  readFieldPlaceholder,
  readFieldText,
  renderApp,
  stubApi,
  stubBlockSize,
  stubElementSize,
  THREAD_FIXTURES,
  type Call,
  type EventBody,
  type Handler,
} from "../../app/testing";
import { buildAssistantDraftKey } from "../../app/pending-submissions";
import { holdAnimationFrames, type HeldFrames } from "../thread/testing";

/** The time the tests run at: 11:25 in Amsterdam on 10 September 2026. */
const NOW = new Date("2026-09-10T09:25:00.000Z");

const ADA = buildFixtureAssistant({
  id: "01a06d02-a000-7000-8000-000000000003",
  name: "Ada",
  mainConversationId: "01a06d02-c000-7000-8000-000000000003",
});

const SESSION_ID = "01a06d02-a100-7000-8000-000000000003";

/** The path of Ada's messages, which both the read and the send go to. */
const MESSAGES_PATH = `/api/v1/conversations/${ADA.mainConversationId}/messages`;

/** Returns the current session of Ada's main conversation, busy unless `over` says otherwise. */
const buildAdaSession = (over: Partial<Session> = {}): Session =>
  buildFixtureAssistantSession(ADA, { id: SESSION_ID, status: "busy", ...over });

/** The owner's first message, at 11:01 today. */
const QUESTION = buildFixtureMessage(ADA, { position: 1, text: "How did last night's backup go?" });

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

/** What `openConversation` starts the app with. */
interface ConversationSetup {
  readonly assistant?: Assistant;
  /** The current session, as each read finds it. `null` when none has started. */
  readonly readSession?: () => Session | null;
  /** The messages, oldest first. The stubbed send adds to the end. */
  readonly messages?: ConversationMessage[];
  /** The current session's transcript, oldest first. */
  readonly transcript?: readonly TranscriptRow[];
  readonly handlers?: Readonly<Record<string, Handler>>;
}

/**
 * Opens the app signed in at the assistant's page, and waits until the page
 * is subscribed to the `conversation` topic and, when a session has started,
 * to its stream, which then sends an empty replay, so the rows a test pushes
 * are live rows.
 */
const openConversation = async ({
  assistant = ADA,
  readSession = () => null,
  messages = [],
  transcript = [],
  handlers = {},
}: ConversationSetup = {}) => {
  const session = readSession();
  const calls = stubApi({
    ...buildSidebarHandlers({ ...NO_SIDEBAR_RECORDS, assistants: [{ assistant, session }] }),
    // Answers the read of the current session with the session as it is at
    // each read, so a test can change it, and the thread list with none.
    "GET /api/v1/sessions": (call) => {
      const current = readSession();
      return {
        body: { items: call.search.includes("conversationId") && current ? [current] : [] },
      };
    },
    ...buildConversationHandlers({ assistant, session, messages, transcript }),
    ...handlers,
  });
  const app = await renderApp(
    createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" }),
    { path: `/assistants/${assistant.id}` },
  );
  await waitFor(() => {
    expect(app.live.readTopics()).toContain("conversation");
  });
  // The controller's first push on the subscription says every conversation
  // may have changed, so the page reads the newest messages a second time.
  await waitFor(() => {
    expect(findPageReads(calls)).toHaveLength(2);
  });
  if (session !== null) {
    await waitFor(() => {
      expect(app.live.readTopics()).toContain(buildSessionStreamTopic(session.id));
    });
    act(() => {
      app.live.pushEmptyReplay(session.id);
    });
  }
  return { ...app, calls };
};

/** Returns the Conversation's region. */
const findConversation = (): HTMLElement => screen.getByRole("region", { name: "Conversation" });

/** Returns the text of each block the Conversation draws, in order. */
const readBlocks = (): string[] =>
  [...findConversation().querySelectorAll(".atx-item")].map((item) => item.textContent);

/** Returns the reads of a page of Ada's messages, oldest first. */
const findPageReads = (calls: readonly Call[]): readonly Call[] =>
  calls.filter((call) => call.method === "GET" && call.path === MESSAGES_PATH);

/** Returns the paragraph the assistant is writing. Fails when the Conversation shows none. */
const findOpenParagraph = (): Element => {
  const paragraph = findConversation().querySelector(".streaming");
  if (paragraph === null) throw new Error("the Conversation shows no paragraph being written");
  return paragraph;
};

/**
 * Waits until the paragraph being written shows `text`, running the animation
 * frames it is painted in.
 */
const expectOpenParagraphToShow = (text: string): Promise<void> =>
  waitFor(() => {
    frames.run();
    expect(findOpenParagraph().textContent).toBe(text);
  });

/** Returns the transcript rows of `bodies` for Ada's session, from 11:20, one second apart. */
const buildAdaTranscript = (...bodies: readonly EventBody[]): TranscriptRow[] =>
  buildTranscript(
    SESSION_ID,
    "2026-09-10T09:20:00.000Z",
    bodies.map((body, index) => [index, body] as const),
  );

const TURN_STARTED: EventBody = {
  _tag: "turn.started",
  turnId: "turn-1",
  model: "claude-sonnet-5",
};

/** Returns the events of the assistant message `itemId`: its start, and its text when given. */
const buildAnswerStartEvents = (itemId: string, text?: string): EventBody[] => [
  { _tag: "item.started", turnId: "turn-1", itemId, kind: "assistant_message" },
  ...(text === undefined
    ? []
    : [
        {
          _tag: "content.delta",
          turnId: "turn-1",
          itemId,
          streamKind: "assistant_text",
          delta: text,
        } as const,
      ]),
];

/** Returns the event that completes the assistant message `itemId`. */
const buildAnswerCompletedEvent = (itemId: string): EventBody => ({
  _tag: "item.completed",
  turnId: "turn-1",
  itemId,
  kind: "assistant_message",
  status: "completed",
});

/** Returns the taps of the assistant message `itemId`, one per delta. */
const buildTaps = (itemId: string, ...deltas: readonly string[]): TapItem[] =>
  deltas.map((delta) => ({ turnId: "turn-1", itemId, streamKind: "assistant_text", delta }));

/**
 * Returns Ada's reply at `position`, which the turn `turn-1` of her session
 * wrote, holding the assistant message `itemId`.
 */
const buildReply = (position: number, itemId: string, text: string): ConversationMessage =>
  buildFixtureMessage(ADA, {
    position,
    text,
    senderRole: "assistant",
    sessionId: SESSION_ID,
    turnId: "turn-1",
    itemId,
    actor: `session:${SESSION_ID}`,
  });

describe("an assistant's Conversation", () => {
  it("reads the newest page of messages, and draws its day stamps, messages, replies and notices", async () => {
    const { calls } = await openConversation({
      messages: [
        buildFixtureMessage(ADA, {
          position: 1,
          text: "Set up the nightly backup.",
          createdAt: "2026-09-09T16:00:00.000Z",
        }),
        {
          ...buildReply(2, "done", "Done. It runs at **03:00**."),
          createdAt: "2026-09-09T16:02:00.000Z",
        },
        buildFixtureMessage(ADA, { position: 3, text: "How did last night's backup go?" }),
        buildFixtureMessage(ADA, {
          position: 4,
          text: "Ada could not answer: the runner is offline.",
          senderRole: "notice",
        }),
      ],
    });

    expect(readBlocks()).toEqual([
      "Yesterday",
      "Set up the nightly backup.9 Sep 18:00",
      "Ada 9 Sep 18:02Done. It runs at 03:00.",
      "Today",
      "How did last night's backup go?11:03",
      "Ada could not answer: the runner is offline.11:04",
    ]);
    const conversation = findConversation();
    expect(conversation.getAttribute("aria-live")).toBeNull();
    expect(within(conversation).getByText("03:00").tagName).toBe("STRONG");
    // A stored reply's face rests; a notice's face shows the failure, still.
    expect(conversation.querySelector(".msg .cr")?.getAttribute("class")).toBe("cr cr--idle");
    expect(conversation.querySelector(".notice .cr")?.classList).toContain("cr--failed");
    expect(conversation.querySelector(".cr--animated")).toBeNull();
    // The newest page, newest first, and no other.
    const reads = findPageReads(calls);
    expect(new Set(reads.map((read) => read.search)).size).toBe(1);
    const search = new URLSearchParams(reads[0]!.search);
    expect(search.get("limit")).toBe("50");
    expect(search.get("cursor")).toBeNull();
    expect(search.get("sort")).toContain("desc");
  });

  it("draws a notice a message follows as a quiet row, and the newest notice filled", async () => {
    await openConversation({
      messages: [
        buildFixtureMessage(ADA, {
          position: 1,
          text: "Ada was interrupted: her turn failed.",
          senderRole: "notice",
          createdAt: "2026-09-09T16:00:00.000Z",
        }),
        buildFixtureMessage(ADA, { position: 2, text: "How did last night's backup go?" }),
        buildFixtureMessage(ADA, {
          position: 3,
          text: "Ada could not answer: the runner is offline.",
          senderRole: "notice",
        }),
      ],
    });

    const notices = [...findConversation().querySelectorAll(".notice")];
    expect(notices.map((notice) => notice.classList.contains("is-past"))).toEqual([true, false]);
    // The quiet row keeps the failed face, led by the alert icon; the newest notice has no icon.
    expect(notices[0]!.querySelector(".cr")?.classList).toContain("cr--failed");
    expect(notices[0]!.firstElementChild?.classList).toContain("ic");
    expect(notices[1]!.querySelector(".ic")).toBeNull();
  });

  it("ends with one notice when the controller sent a row the app cannot read, and keeps the messages drawn", async () => {
    const { live } = await openConversation({
      readSession: () => buildAdaSession({ status: "idle" }),
      messages: [QUESTION],
    });
    const drawn = readBlocks();

    act(() => {
      live.pushUnreadableStreamMessage(SESSION_ID);
    });

    await waitFor(() => {
      // The notice ends with the time the stream became unreadable, like a stored notice.
      expect(readBlocks().at(-1)).toMatch(
        /^The rest of this thread can't be shown because this app is out of date\. Update the app to see it\.\d{2}:\d{2}$/,
      );
    });
    expect(readBlocks().slice(0, -1)).toEqual(drawn);
    expect(findConversation().querySelectorAll(".notice")).toHaveLength(1);
    // The live connection ends a subscription in a task of its own, after the
    // component asked for it, and the tap is left only in the effect that
    // runs after the notice is drawn. So the tap may still be joined when the
    // notice first shows, and the stream, left a step earlier, may be too.
    await waitFor(() => {
      expect(live.readTopics()).not.toContain(buildSessionStreamTopic(SESSION_ID));
      expect(live.readTopics()).not.toContain(buildSessionTapTopic(SESSION_ID));
    });
  });

  it("streams the reply being written, then hands it over to the stored reply when the turn ends", async () => {
    let session: Session = buildAdaSession();
    const messages = [QUESTION];
    const transcript = buildAdaTranscript(TURN_STARTED);
    const { live } = await openConversation({ readSession: () => session, messages, transcript });

    // The turn has no text yet, so the reply being written is its working
    // face and the caret alone.
    expect(readBlocks()).toEqual([
      "Today",
      "How did last night's backup go?11:01",
      "Ada thinking…",
    ]);
    expect(findOpenParagraph().textContent).toBe("");
    const animated = [...findConversation().querySelectorAll(".cr--animated")];
    expect(animated.map((face) => face.closest(".atx-item"))).toEqual([
      findOpenParagraph().closest(".atx-item"),
    ]);

    const [started] = buildNextRows(SESSION_ID, transcript, ...buildAnswerStartEvents("answer"));
    act(() => {
      live.pushStreamRows(SESSION_ID, [started!]);
    });
    act(() => {
      live.pushTaps(SESSION_ID, buildTaps("answer", "It ran at 03:00 ", "and took 4 minutes."));
    });
    await expectOpenParagraphToShow("It ran at 03:00 and took 4 minutes.");
    expect(readBlocks().at(-1)).toBe("Ada answering…It ran at 03:00 and took 4 minutes.");

    // The turn ends. In turn-end mode its last text is stored as the reply,
    // and the session goes idle.
    const ended = buildNextRows(
      SESSION_ID,
      [started!],
      {
        _tag: "content.delta",
        turnId: "turn-1",
        itemId: "answer",
        streamKind: "assistant_text",
        delta: "It ran at 03:00 and took 4 minutes.",
      },
      buildAnswerCompletedEvent("answer"),
      { _tag: "turn.completed", turnId: "turn-1", state: "completed" },
    );
    act(() => {
      live.pushStreamRows(SESSION_ID, ended);
    });
    messages.push(buildReply(2, "answer", "It ran at 03:00 and took 4 minutes."));
    session = buildAdaSession({ status: "idle" });
    act(() => {
      live.pushInvalidation("conversation", [ADA.mainConversationId]);
    });

    await waitFor(() => {
      expect(readBlocks()).toEqual([
        "Today",
        "How did last night's backup go?11:01",
        "Ada 11:02It ran at 03:00 and took 4 minutes.",
      ]);
    });
    expect(findConversation().querySelector(".streaming")).toBeNull();
    expect(findConversation().querySelector(".cr--animated")).toBeNull();
  });

  it("shows only the text not stored yet while a reply in segments is written", async () => {
    const assistant: Assistant = { ...ADA, reply: "segments" };
    const messages = [QUESTION, buildReply(2, "first", "First, the backup ran.")];
    const transcript = buildAdaTranscript(
      TURN_STARTED,
      ...buildAnswerStartEvents("first", "First, the backup ran."),
      buildAnswerCompletedEvent("first"),
      ...buildAnswerStartEvents("second", "Then it was "),
    );
    const { live } = await openConversation({
      assistant,
      readSession: buildAdaSession,
      messages,
      transcript,
    });

    // The first text is stored as a reply, so the reply being written holds
    // only the second.
    expect(readBlocks()).toEqual([
      "Today",
      "How did last night's backup go?11:01",
      "Ada 11:02First, the backup ran.",
      "Ada answering…Then it was ",
    ]);
    expect(findOpenParagraph().textContent).toBe("Then it was ");

    act(() => {
      live.pushStreamRows(
        SESSION_ID,
        buildNextRows(
          SESSION_ID,
          transcript,
          {
            _tag: "content.delta",
            turnId: "turn-1",
            itemId: "second",
            streamKind: "assistant_text",
            delta: "checked.",
          },
          buildAnswerCompletedEvent("second"),
        ),
      );
    });
    messages.push(buildReply(3, "second", "Then it was checked."));
    act(() => {
      live.pushInvalidation("conversation", [ADA.mainConversationId]);
    });

    // The second text is stored too. The turn still runs, so the reply being
    // written is back to the caret alone.
    await waitFor(() => {
      expect(readBlocks()).toEqual([
        "Today",
        "How did last night's backup go?11:01",
        "Ada 11:02First, the backup ran.",
        "Ada 11:03Then it was checked.",
        "Ada thinking…",
      ]);
    });
    expect(findOpenParagraph().textContent).toBe("");
  });

  it("sends a message, shows it once the controller has stored it, and clears the field", async () => {
    const user = userEvent.setup();
    const messages = [QUESTION];
    const { calls, context } = await openConversation({ messages });
    const field = screen.getByRole("textbox", { name: "Message" });
    expect(readFieldPlaceholder(field)).toBe("Message Ada…");

    await user.type(field, "Check it again tonight.{Enter}");

    await waitFor(() => {
      expect(readBlocks().at(-1)).toBe("Check it again tonight.11:02");
    });
    expect(readFieldText(field)).toBe("");
    const sends = calls.filter((call) => call.method === "POST" && call.path === MESSAGES_PATH);
    expect(sends.map((call) => call.body)).toEqual([{ text: "Check it again tonight." }]);
    // The sent message came right after the newest one held, so it was merged
    // without reading the page again.
    expect(findPageReads(calls)).toHaveLength(2);
    expect(
      context.controller!.pendingSubmissions.read(buildAssistantDraftKey(ADA.id)).message.text,
    ).toBe("");
  });

  it("keeps the text, and shows why, when the send fails", async () => {
    const user = userEvent.setup();
    await openConversation({
      messages: [QUESTION],
      handlers: {
        [`POST ${MESSAGES_PATH}`]: {
          status: 404,
          body: buildErrorBody("not_found", "Ada's conversation was not found."),
        },
      },
    });
    const field = screen.getByRole("textbox", { name: "Message" });

    await user.type(field, "Check it again tonight.{Enter}");

    expect((await screen.findByRole("alert")).textContent).toBe(
      "Ada's conversation was not found.",
    );
    expect(readFieldText(field)).toBe("Check it again tonight.");
    expect(readBlocks()).toEqual(["Today", "How did last night's backup go?11:01"]);
  });

  it("stops the current session's turn", async () => {
    const user = userEvent.setup();
    const interrupt = `/api/v1/sessions/${SESSION_ID}/interrupt`;
    const { calls } = await openConversation({
      readSession: buildAdaSession,
      messages: [QUESTION],
      transcript: buildAdaTranscript(TURN_STARTED),
      handlers: { [`POST ${interrupt}`]: { body: buildAdaSession() } },
    });
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Stop" }));

    await waitFor(() => {
      expect(calls.filter((call) => call.path === interrupt)).toHaveLength(1);
    });
  });

  it("answers the current session's Request in the dock, drawn with the assistant's waiting face", async () => {
    const user = userEvent.setup();
    const request: OpenRequest = {
      requestId: "req-1",
      itemId: "tool-1",
      kind: "command_approval",
      decisions: ["allow", "deny"],
      detail: { command: "tail -n 200 /var/log/pg-backup.log" },
    };
    const respond = `/api/v1/sessions/${SESSION_ID}/respond-to-approval-request`;
    const { calls } = await openConversation({
      readSession: () => buildAdaSession({ openRequests: [request] }),
      messages: [QUESTION],
      transcript: buildAdaTranscript(TURN_STARTED),
      handlers: { [`POST ${respond}`]: { body: buildAdaSession() } },
    });
    // The reply being written waits on the user, so its face is still.
    expect(readBlocks().at(-1)).toBe("Ada waiting on you");
    expect(findConversation().querySelector(".cr--animated")).toBeNull();

    await user.click(
      within(screen.getByRole("group", { name: "Run this command?" })).getByRole("button", {
        name: "Allow",
      }),
    );

    await waitFor(() => {
      expect(calls.filter((call) => call.path === respond).map((call) => call.body)).toMatchObject([
        { requestId: "req-1", decision: "allow" },
      ]);
    });
  });

  it("pages between the open Requests, with no line naming who asks", async () => {
    const user = userEvent.setup();
    const buildApproval = (requestId: string, command: string): OpenRequest => ({
      requestId,
      itemId: `tool-${requestId}`,
      kind: "command_approval",
      decisions: ["allow", "deny"],
      detail: { command },
    });
    await openConversation({
      readSession: () =>
        buildAdaSession({
          openRequests: [
            buildApproval("req-1", "tail -n 200 /var/log/pg-backup.log"),
            buildApproval("req-2", "df -h"),
          ],
        }),
      messages: [QUESTION],
      transcript: buildAdaTranscript(TURN_STARTED),
    });
    const findShownCommand = () =>
      screen.getByRole("group", { name: "Run this command?" }).textContent;

    // The oldest Request shows first.
    expect(findShownCommand()).toContain("tail -n 200");
    expect(screen.getByText("1 of 2")).toBeTruthy();
    expect(screen.queryByText("The main agent asks")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Next Request" }));

    expect(findShownCommand()).toContain("df -h");
    expect(screen.getByText("2 of 2")).toBeTruthy();
  });

  describe("a question in the composer", () => {
    const ASKED: OpenRequest = {
      requestId: "req-1",
      itemId: "tool-1",
      kind: "question",
      detail: {
        questions: [
          {
            question: "Run the backup again?",
            header: "Rerun",
            options: [{ label: "Yes" }, { label: "No" }],
            multiSelect: false,
          },
        ],
      },
    };
    const RESPOND = `/api/v1/sessions/${SESSION_ID}/respond-to-question`;

    it("answers the question in the Conversation's composer and keeps the message", async () => {
      const user = userEvent.setup();
      const { calls, context } = await openConversation({
        readSession: () => buildAdaSession({ openRequests: [ASKED] }),
        messages: [QUESTION],
        transcript: buildAdaTranscript(TURN_STARTED),
        handlers: { [`POST ${RESPOND}`]: { body: buildAdaSession() } },
      });
      const draftKey = buildAssistantDraftKey(ADA.id);
      const { pendingSubmissions } = context.controller!;
      act(() => {
        pendingSubmissions.writeText(draftKey, "Half a mess");
      });
      const field = screen.getByRole("textbox", { name: "Message" });
      expect(readFieldPlaceholder(field)).toBe("Or type your own answer");
      expect(readFieldText(field)).toBe("");
      expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
      expect(screen.getByRole("button", { name: "Send answers" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Attach" }).title).toBe(
        "An answer takes text only",
      );

      fireEvent.paste(field, {
        clipboardData: {
          files: [new File(["png"], "shot.png", { type: "image/png" })],
          types: ["Files"],
          getData: () => "",
        },
      });
      expect(document.querySelector(".composer-notice")?.textContent).toBe(
        "An answer takes text only. Images can be sent in a message.",
      );

      await user.type(field, "Only the Sunday one{Enter}");

      await waitFor(() => {
        expect(calls.filter((call) => call.path === RESPOND).map((call) => call.body)).toEqual([
          { requestId: "req-1", answers: { Rerun: "Only the Sunday one" } },
        ]);
      });
      expect(pendingSubmissions.read(draftKey).message.text).toBe("Half a mess");
    });

    it("waits for the user to leave the field before a question takes the composer over", async () => {
      const user = userEvent.setup();
      let session = buildAdaSession();
      const { live } = await openConversation({
        readSession: () => session,
        messages: [QUESTION],
        transcript: buildAdaTranscript(TURN_STARTED),
      });
      const field = screen.getByRole("textbox", { name: "Message" });
      await user.type(field, "Half a mes");

      session = buildAdaSession({ openRequests: [ASKED] });
      act(() => {
        live.pushInvalidation("session", [SESSION_ID], {
          conversationIds: { [SESSION_ID]: ADA.mainConversationId },
        });
      });
      await waitFor(() => {
        expect(document.querySelector(".dock")).not.toBeNull();
      });
      expect(readFieldText(field)).toBe("Half a mes");
      expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Send answers" })).toBeNull();

      fireEvent.blur(field);

      expect(screen.getByRole("button", { name: "Send answers" })).toBeTruthy();
      expect(readFieldText(field)).toBe("");
    });

    it("keeps the answer in the field while an IME composition starts and ends in it", async () => {
      const user = userEvent.setup();
      const { context } = await openConversation({
        readSession: () => buildAdaSession({ openRequests: [ASKED] }),
        messages: [QUESTION],
        transcript: buildAdaTranscript(TURN_STARTED),
      });
      act(() => {
        context.controller!.pendingSubmissions.writeText(buildAssistantDraftKey(ADA.id), "Half");
      });
      const field = screen.getByRole("textbox", { name: "Message" });
      await user.type(field, "Sunday");

      // A composition in the answer must not hold off the question, or the
      // field would show the saved message instead of the answer.
      fireEvent.compositionStart(field);
      expect(readFieldText(field)).toBe("Sunday");
      expect(screen.getByRole("button", { name: "Send answers" })).toBeTruthy();
      fireEvent.compositionEnd(field);
      expect(readFieldText(field)).toBe("Sunday");
      expect(screen.getByRole("button", { name: "Send answers" })).toBeTruthy();
    });

    it("keeps a question off the message while an IME composition is open in it", async () => {
      const user = userEvent.setup();
      let session = buildAdaSession();
      const { live } = await openConversation({
        readSession: () => session,
        messages: [QUESTION],
        transcript: buildAdaTranscript(TURN_STARTED),
      });
      const field = screen.getByRole("textbox", { name: "Message" });
      await user.type(field, "Half a mes");
      fireEvent.compositionStart(field);

      session = buildAdaSession({ openRequests: [ASKED] });
      act(() => {
        live.pushInvalidation("session", [SESSION_ID], {
          conversationIds: { [SESSION_ID]: ADA.mainConversationId },
        });
      });
      await waitFor(() => {
        expect(document.querySelector(".dock")).not.toBeNull();
      });
      expect(readFieldText(field)).toBe("Half a mes");
      expect(screen.queryByRole("button", { name: "Send answers" })).toBeNull();

      fireEvent.compositionEnd(field);
      fireEvent.blur(field);

      expect(screen.getByRole("button", { name: "Send answers" })).toBeTruthy();
    });
  });

  it("answers the current session's Permission Request in the dock, naming its profile", async () => {
    const user = userEvent.setup();
    const session = buildAdaSession({
      openPermissionRequests: [
        {
          id: "01a06d02-9e00-7000-8000-000000000001",
          grant: "task.delete",
          reason: "The task duplicates another one.",
          createdAt: "2026-09-10T09:20:00.000Z",
        },
      ],
    });
    const decide = "/api/v1/permissions/requests/01a06d02-9e00-7000-8000-000000000001/decide";
    const { calls } = await openConversation({
      readSession: () => session,
      messages: [QUESTION],
      handlers: {
        "GET /api/v1/profiles": {
          body: {
            items: [
              {
                id: session.permissionProfileId,
                name: "assistant",
                grants: [],
                shipped: true,
                createdAt: "2026-09-01T09:00:00.000Z",
                updatedAt: "2026-09-01T09:00:00.000Z",
              },
            ],
          },
        },
        [`POST ${decide}`]: { body: {} },
      },
    });
    const dock = screen.getByRole("group", { name: "Grant this permission?" });

    await user.click(
      within(dock).getByRole("button", {
        name: "Add to profile",
        description:
          "Adds task.delete to the profile assistant; every session on it gains the grant.",
      }),
    );

    await waitFor(() => {
      expect(calls.filter((call) => call.path === decide).map((call) => call.body)).toEqual([
        { outcome: "profile" },
      ]);
    });
  });
});

describe("the Conversation's pages", () => {
  /** Returns the whole numbers from `first` to `last`. */
  const range = (first: number, last: number): number[] =>
    Array.from({ length: last - first + 1 }, (_, index) => first + index);

  /**
   * Returns the positions of the messages the cache holds for Ada's
   * Conversation, oldest first. Only the blocks near the bottom are drawn,
   * so the pages read are checked in the cache.
   */
  const readHeldPositions = (queryClient: QueryClient): number[] =>
    flattenMessagePages(
      queryClient.getQueryData<MessagePages>(queryKeys.conversationMessages(ADA.mainConversationId))
        ?.pages ?? [],
    ).map((message) => message.position);

  /** Sixty messages: the newest fifty are the first page, and the other ten the next. */
  const buildSixtyMessages = (): ConversationMessage[] =>
    Array.from({ length: 60 }, (_, index) =>
      buildFixtureMessage(ADA, { position: index + 1, text: `Message ${String(index + 1)}` }),
    );

  /**
   * Gives the Conversation a size, since jsdom lays nothing out: `height`
   * pixels of content in 800, scrolled to `top`. Returns a function that
   * scrolls it to another place, as the user would.
   */
  const sizeConversation = (height: number, top: number): ((top: number) => void) => {
    const conversation = findConversation();
    let scrollTop = top;
    Object.defineProperties(conversation, {
      scrollHeight: { configurable: true, get: () => height },
      clientHeight: { configurable: true, get: () => 800 },
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        // Clamped to the bottom, as the browser does.
        set: (value: number) => {
          scrollTop = Math.min(Math.max(0, value), height - 800);
        },
      },
      // jsdom has none. The virtualizer moves the view with it when blocks
      // above the view are measured.
      scrollTo: {
        configurable: true,
        value: ({ top }: ScrollToOptions) => {
          if (top !== undefined) conversation.scrollTop = top;
        },
      },
    });
    return (next) => {
      scrollTop = next;
      fireEvent.scroll(conversation);
    };
  };

  it("reads the page of earlier messages when the reader scrolls within one screen of the top", async () => {
    const { calls, context } = await openConversation({ messages: buildSixtyMessages() });
    expect(readHeldPositions(context.queryClient)).toEqual(range(11, 60));
    const scrollTo = sizeConversation(4000, 3200);

    scrollTo(1000);
    expect(findPageReads(calls)).toHaveLength(2);
    scrollTo(700);

    await waitFor(() => {
      expect(readHeldPositions(context.queryClient)).toEqual(range(1, 60));
    });
    const reads = findPageReads(calls);
    expect(reads).toHaveLength(3);
    expect(new URLSearchParams(reads[2]!.search).get("cursor")).toBe("11");
    // Every page is read, so scrolling to the top again reads nothing.
    scrollTo(0);
    expect(findPageReads(calls)).toHaveLength(3);
  });

  /**
   * Opens the Conversation with sixty messages, at the bottom of a list of
   * 4000px, and holds the read of the page of earlier messages until the
   * test answers it. Returns a function that scrolls the list, and the
   * function that answers the held read with the ten earlier messages.
   */
  const openWithHeldEarlierPage = async () => {
    const messages = buildSixtyMessages();
    const earlierPage = holdAnswer();
    const opened = await openConversation({
      messages,
      handlers: {
        [`GET ${MESSAGES_PATH}`]: (call) =>
          call.search.includes("cursor")
            ? earlierPage.handler()
            : { body: { items: messages.slice(10).reverse(), nextCursor: "11" } },
      },
    });
    const scrollTo = sizeConversation(4000, 3200);
    // The reader notes the bottom first, as in the app, where the list has
    // scrolled to the bottom on its own.
    scrollTo(3200);
    return {
      ...opened,
      scrollTo,
      answerWithEarlierMessages: () => {
        earlierPage.answer({ body: { items: messages.slice(0, 10).reverse() } });
      },
    };
  };

  it("moves the view of a reader by the height of the earlier messages that are added above", async () => {
    const { context, scrollTo, answerWithEarlierMessages } = await openWithHeldEarlierPage();
    scrollTo(700);
    answerWithEarlierMessages();

    await waitFor(() => {
      expect(readHeldPositions(context.queryClient)).toEqual(range(1, 60));
    });
    expect(findConversation().scrollTop).toBeGreaterThan(700);
  });

  it("does not move the view of a reader who is back at the bottom when the earlier messages are added", async () => {
    const { context, scrollTo, answerWithEarlierMessages } = await openWithHeldEarlierPage();
    // Scrolling up starts the read of the earlier page; the reader returns
    // to the bottom before it answers.
    scrollTo(700);
    scrollTo(3200);
    answerWithEarlierMessages();

    await waitFor(() => {
      expect(readHeldPositions(context.queryClient)).toEqual(range(1, 60));
    });
    expect(findConversation().scrollTop).toBe(3200);
  });

  it("says why earlier messages could not be read, keeps the messages and the reader's place, and reads them again only from Retry, by keyboard", async () => {
    const user = userEvent.setup();
    const messages = buildSixtyMessages();
    const locked = { status: 500, body: buildErrorBody("internal", "The database is locked.") };
    let earlierPage = holdAnswer();
    const { calls, context } = await openConversation({
      messages,
      handlers: {
        [`GET ${MESSAGES_PATH}`]: (call) =>
          call.search.includes("cursor")
            ? earlierPage.handler()
            : { body: { items: messages.slice(10).reverse(), nextCursor: "11" } },
      },
    });
    const scrollTo = sizeConversation(4000, 3200);
    scrollTo(3200);
    scrollTo(700);
    earlierPage.answer(locked);

    // The line is added above the messages, so the view moves down by its
    // height and the message the reader looked at stays where it was.
    await waitFor(() => {
      expect(findConversation().scrollTop).toBeGreaterThan(700);
    });
    expect(readHeldPositions(context.queryClient)).toEqual(range(11, 60));

    // Scrolling near the top, and to it, asks for nothing more.
    scrollTo(600);
    scrollTo(0);
    await act(() => Promise.resolve());
    expect(findPageReads(calls)).toHaveLength(3);
    const conversation = within(findConversation());
    expect(conversation.getByRole("alert").textContent).toBe(
      "Could not read earlier messages: The database is locked.Retry",
    );

    // Retry keeps the focus while it reads, and after another failure.
    earlierPage = holdAnswer();
    act(() => {
      conversation.getByRole("button", { name: "Retry" }).focus();
    });
    await user.keyboard("{Enter}");
    const retrying = conversation.getByRole("button", { name: "Retrying…" });
    expect(retrying.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(retrying);
    earlierPage.answer(locked);
    await waitFor(() => {
      expect(document.activeElement).toBe(conversation.getByRole("button", { name: "Retry" }));
    });
    expect(findPageReads(calls)).toHaveLength(4);

    earlierPage = holdAnswer();
    earlierPage.answer({ body: { items: messages.slice(0, 10).reverse() } });
    await user.keyboard("{Enter}");
    await waitFor(() => {
      expect(readHeldPositions(context.queryClient)).toEqual(range(1, 60));
    });
    expect(conversation.queryByRole("alert")).toBeNull();
    expect(findPageReads(calls)).toHaveLength(5);
  });

  describe("a reader at the top when the earlier messages that go in above end partway through a day", () => {
    // Each block measures 100px, so the virtualizer draws a screen of blocks.
    beforeEach(() => {
      stubBlockSize(100);
    });
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    /**
     * Sixty messages over three days: 1-5 on 7 Sep, 6-20 on 8 Sep and the
     * rest on 10 Sep. The first page holds 11-60, so it opens partway
     * through 8 Sep, under that day's stamp; the earlier page, 1-10, ends
     * partway through it.
     */
    const buildMessagesOverDays = (): ConversationMessage[] =>
      buildSixtyMessages().map((message) =>
        message.position > 20
          ? message
          : {
              ...message,
              createdAt: new Date(
                Date.parse(
                  message.position <= 5 ? "2026-09-07T10:00:00Z" : "2026-09-08T10:00:00Z",
                ) +
                  message.position * 60_000,
              ).toISOString(),
            },
      );

    /**
     * Returns where the block that shows `text` starts, from the top of the
     * view, as a browser lays the column out: the space that stands in for
     * the blocks above the drawn ones, then every drawn block at 100px. The
     * column's top padding is left out: it is the same everywhere.
     */
    const readTopInView = (text: string): number => {
      const conversation = findConversation();
      // The column: what holds the drawn blocks, each marked with its index.
      const column = conversation.querySelector("[data-index]")!.parentElement!;
      let top = 0;
      for (const child of column.children) {
        if (!child.hasAttribute("data-index")) {
          top += Number.parseFloat((child as HTMLElement).style.height);
          continue;
        }
        if (child.textContent.startsWith(text)) return top - conversation.scrollTop;
        top += 100;
      }
      throw new Error(`no drawn block shows ${text}`);
    };

    /** Opens the Conversation at the bottom with the read of the earlier page held, and returns that read. */
    const openOverDays = async () => {
      const messages = buildMessagesOverDays();
      let earlierPage = holdAnswer();
      const opened = await openConversation({
        messages,
        handlers: {
          [`GET ${MESSAGES_PATH}`]: (call) =>
            call.search.includes("cursor")
              ? earlierPage.handler()
              : { body: { items: messages.slice(10).reverse(), nextCursor: "11" } },
        },
      });
      const scrollTo = sizeConversation(8000, 7200);
      scrollTo(7200);
      return {
        ...opened,
        scrollTo,
        holdEarlierPage: () => {
          earlierPage = holdAnswer();
          return earlierPage;
        },
        readEarlierPage: () => earlierPage,
        earlierMessages: messages.slice(0, 10).reverse(),
      };
    };

    it("keeps the first message they were reading where it was, not that day's stamp", async () => {
      const { context, scrollTo, readEarlierPage, earlierMessages } = await openOverDays();
      // At the top: 8 Sep's stamp, then Message 11.
      scrollTo(0);
      expect(readBlocks()[0]).toBe("8 Sep");
      const before = readTopInView("Message 11");

      readEarlierPage().answer({ body: { items: earlierMessages } });
      await waitFor(() => {
        expect(readHeldPositions(context.queryClient)).toEqual(range(1, 60));
      });

      // The stamp moved up the day, above Message 6; Message 11 stayed put.
      expect(readTopInView("Message 11")).toBeCloseTo(before);
    });

    it("keeps that message where it was when the earlier messages come from Retry after a failed read", async () => {
      const user = userEvent.setup();
      const { context, scrollTo, readEarlierPage, holdEarlierPage, earlierMessages } =
        await openOverDays();
      scrollTo(0);
      readEarlierPage().answer({
        status: 500,
        body: buildErrorBody("internal", "The database is locked."),
      });
      const retry = await within(findConversation()).findByRole("button", { name: "Retry" });
      // At the top: the line, 8 Sep's stamp, then Message 11.
      scrollTo(0);
      const before = readTopInView("Message 11");

      holdEarlierPage().answer({ body: { items: earlierMessages } });
      await user.click(retry);
      await waitFor(() => {
        expect(readHeldPositions(context.queryClient)).toEqual(range(1, 60));
      });

      // The line went away and the earlier messages went in above.
      expect(within(findConversation()).queryByRole("alert")).toBeNull();
      expect(readTopInView("Message 11")).toBeCloseTo(before);
    });
  });

  it("reads only the newest page on a push, however many pages are held, also on a push that names no conversation", async () => {
    const messages = buildSixtyMessages();
    const { calls, live, context } = await openConversation({ messages });
    const scrollTo = sizeConversation(4000, 3200);
    // A list that follows the bottom is not moved when earlier messages are
    // added, so the reader first notes the bottom and then scrolls up, as in
    // the app, where the list has scrolled to the bottom on its own.
    scrollTo(3200);
    scrollTo(0);
    await waitFor(() => {
      expect(readHeldPositions(context.queryClient)).toEqual(range(1, 60));
    });
    const before = findPageReads(calls).length;

    messages.push(buildReply(61, "m61", "Message 61"));
    act(() => {
      live.pushInvalidation("conversation", [ADA.mainConversationId]);
    });
    // The reader is kept where they were reading, so the new message is
    // held, not drawn: it is below the view.
    await waitFor(() => {
      expect(readHeldPositions(context.queryClient)).toEqual(range(1, 61));
    });
    // The page with no cursor is the newest page; the earlier pages are kept.
    const afterPush = findPageReads(calls).slice(before);
    expect(afterPush.map((call) => new URLSearchParams(call.search).get("cursor"))).toEqual([null]);

    // The controller's first push on a subscription names no conversation,
    // so it reaches every one, this one too.
    messages.push(buildReply(62, "m62", "Message 62"));
    act(() => {
      live.pushInvalidation("conversation");
    });
    await waitFor(() => {
      expect(readHeldPositions(context.queryClient)).toEqual(range(1, 62));
    });
    expect(findPageReads(calls).slice(before)).toHaveLength(2);
  });

  it("ignores a push about another conversation", async () => {
    const { calls, live } = await openConversation({ messages: [QUESTION] });

    act(() => {
      live.pushInvalidation("conversation", ["01a06d02-c000-7000-8000-0000000000ff"]);
    });

    // Pushes are handed on in order, so once a push about this conversation
    // has been read, the one before it would have been read too.
    act(() => {
      live.pushInvalidation("conversation", [ADA.mainConversationId]);
    });
    await waitFor(() => {
      expect(findPageReads(calls)).toHaveLength(3);
    });
    await act(() => Promise.resolve());
    expect(findPageReads(calls)).toHaveLength(3);
  });

  it("keeps the whole history when a send ends after the user left, and pages it again on return", async () => {
    const user = userEvent.setup();
    const thread = THREAD_FIXTURES.finished;
    const messages = buildSixtyMessages();
    const send = holdAnswer();
    const { calls, router, context } = await openConversation({
      messages,
      handlers: { ...buildThreadHandlers(thread), [`POST ${MESSAGES_PATH}`]: send.handler },
    });
    const { queryClient } = context;
    const messagesKey = queryKeys.conversationMessages(ADA.mainConversationId);

    await user.type(
      screen.getByRole("textbox", { name: "Message" }),
      "Check it again tonight.{Enter}",
    );
    await act(() =>
      router.navigate({ to: "/threads/$sessionId", params: { sessionId: thread.session.id } }),
    );
    await waitFor(() => {
      expect(queryClient.getQueryCache().find({ queryKey: messagesKey })).toBeUndefined();
    });
    const sent = buildFixtureMessage(ADA, { position: 61, text: "Check it again tonight." });
    messages.push(sent);
    send.answer({ body: sent });
    await act(() => Promise.resolve());
    // Stored now, the sent message would make an entry that holds it alone,
    // and the Conversation would open on it with no history before it.
    expect(queryClient.getQueryCache().find({ queryKey: messagesKey })).toBeUndefined();

    await act(() =>
      router.navigate({ to: "/assistants/$assistantId", params: { assistantId: ADA.id } }),
    );
    await waitFor(() => {
      expect(readBlocks().at(-1)).toBe("Check it again tonight.12:01");
    });
    expect(readHeldPositions(queryClient)).toEqual(range(12, 61));
    sizeConversation(4000, 3200)(700);
    await waitFor(() => {
      expect(readHeldPositions(queryClient)).toEqual(range(1, 61));
    });
    expect(new URLSearchParams(findPageReads(calls).at(-1)!.search).get("cursor")).toBe("12");
  });
});

describe("the Conversation's live topics", () => {
  it("shows a reply that lands between its first read and its subscription, when opened while connected", async () => {
    // The Conversation reads its messages over HTTP, then subscribes on the
    // connection the shell already holds. A reply stored in between is
    // pushed to nobody; the controller's first push on the subscription is
    // what makes the page read it.
    const messages = [QUESTION];
    const reply = buildReply(2, "backup", "The backup finished at 03:12.");
    const calls = stubApi({
      ...buildSidebarHandlers({
        ...NO_SIDEBAR_RECORDS,
        assistants: [{ assistant: ADA, session: null }],
      }),
      ...buildConversationHandlers({ assistant: ADA, session: null, messages }),
      // The reply is stored right after the first read is answered.
      [`GET ${MESSAGES_PATH}`]: () => {
        const answer = { body: { items: [...messages].reverse() } };
        if (!messages.includes(reply)) messages.push(reply);
        return answer;
      },
    });
    const { router, live } = await renderApp(
      createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" }),
    );
    await live.waitForFirstPushes();
    expect(findPageReads(calls)).toHaveLength(0);

    await act(() =>
      router.navigate({ to: "/assistants/$assistantId", params: { assistantId: ADA.id } }),
    );

    await waitFor(() => {
      expect(readBlocks().at(-1)).toContain("The backup finished at 03:12.");
    });
    expect(findPageReads(calls)).toHaveLength(2);
  });

  it("follows a new current session to its own stream", async () => {
    const NEXT_ID = "01a06d02-a100-7000-8000-000000000004";
    let session: Session = buildAdaSession();
    const { live, context } = await openConversation({
      readSession: () => session,
      messages: [QUESTION],
      transcript: buildAdaTranscript(TURN_STARTED),
      handlers: { [`GET /api/v1/sessions/${NEXT_ID}/transcript`]: { body: { items: [] } } },
    });

    session = buildAdaSession({ id: NEXT_ID });
    act(() => {
      live.pushInvalidation("session", [NEXT_ID], {
        conversationIds: { [NEXT_ID]: ADA.mainConversationId },
      });
    });

    await waitFor(() => {
      expect(live.readTopics()).toContain(buildSessionStreamTopic(NEXT_ID));
    });
    // The live connection ends a subscription in a task of its own, so the
    // old session's topics may be joined a moment longer.
    await waitFor(() => {
      expect(live.readTopics()).toContain(buildSessionTapTopic(NEXT_ID));
      expect(live.readTopics()).not.toContain(buildSessionStreamTopic(SESSION_ID));
      expect(live.readTopics()).not.toContain(buildSessionTapTopic(SESSION_ID));
    });
    // Only the current session's running turn is kept.
    await waitFor(() => {
      expect(context.queryClient.getQueryData(queryKeys.runningTurn(SESSION_ID))).toBe(undefined);
    });
  });

  it("leaves the conversation topic, and drops the messages, when the user leaves the Conversation", async () => {
    const thread = THREAD_FIXTURES.finished;
    const { live, router, context } = await openConversation({
      readSession: buildAdaSession,
      messages: [QUESTION],
      transcript: buildAdaTranscript(TURN_STARTED),
      handlers: buildThreadHandlers(thread),
    });

    await act(() =>
      router.navigate({ to: "/threads/$sessionId", params: { sessionId: thread.session.id } }),
    );

    await waitFor(() => {
      expect(live.readTopics()).not.toContain("conversation");
      expect(live.readTopics()).not.toContain(buildSessionStreamTopic(SESSION_ID));
    });
    const { queryClient } = context;
    await waitFor(() => {
      expect(queryClient.getQueryData(queryKeys.conversationMessages(ADA.mainConversationId))).toBe(
        undefined,
      );
    });
    expect(queryClient.getQueryData(queryKeys.runningTurn(SESSION_ID))).toBe(undefined);
  });
});
