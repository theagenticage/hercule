/**
 * Tests the composer against the stubbed controller: placeholders, sending
 * (Enter, Send button, menu, Shift+Enter, deduplication, failure/retry,
 * leave/return), Stop, non-resumable threads, image attachments, model/option
 * picks, lip & stack layout, shrunk composer & focus, skills, answering
 * questions, typing guard, and Review Comments.
 */
import { createRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { QueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { findResumeBlockedReason, queryKeys, TYPING_PAUSE_MS } from "@hercule/client-core";
import type {
  Attachment,
  ModelProfile,
  ReviewComment,
  Session,
  SessionRequest,
  SessionSkill,
} from "@hercule/contract";
import {
  buildErrorBody,
  buildReviewCommentHandlers,
  CONTROLLER_URL,
  FIXTURE_ACCOUNT,
  FIXTURE_MODEL_PROFILE,
  FIXTURE_SUBAGENT,
  holdAnswer,
  readFieldPlaceholder,
  readFieldText,
  SIDEBAR_FIXTURE,
  THREAD_FIXTURES,
  type Answer,
  type Call,
  type Handler,
  type ThreadRecords,
} from "../../app/testing";
import { readRecentModels } from "../../app/recent-models";
import { useRequestDraft } from "../../app/request-drafts";
import { ThreadComposer } from "./composer";
import { clearQueuedEdits } from "./use-queued-edit";
import { renderThreadPart } from "./testing";

afterEach(() => {
  clearQueuedEdits();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const WITH_FIXTURE_ACCOUNT: Readonly<Record<string, Handler>> = {
  "GET /api/v1/provider-accounts": { body: [FIXTURE_ACCOUNT] },
  "GET /api/v1/model-profiles": { body: [FIXTURE_MODEL_PROFILE] },
};

const changeSession = (thread: ThreadRecords, over: Partial<Session>): ThreadRecords => ({
  ...thread,
  session: { ...thread.session, ...over },
});

const IDLE = THREAD_FIXTURES.finished;
const BUSY = THREAD_FIXTURES.running;

const buildInputOperation = (thread: ThreadRecords): string =>
  `POST /api/v1/sessions/${thread.session.id}/input`;

const buildInterruptOperation = (thread: ThreadRecords): string =>
  `POST /api/v1/sessions/${thread.session.id}/interrupt`;

const OPENED: Answer = {
  body: { inputId: "01a06d02-7700-7000-8000-000000000099", result: "opened" },
};

const UPLOAD_OPERATION = "POST /api/v1/attachments";

const SCREEN_ATTACHMENT: Attachment = {
  id: "01a06d02-7700-7000-8000-0000000000a1",
  name: "screen.png",
  mimeType: "image/png",
  sizeBytes: 4,
};

const WITHOUT_IMAGES: ModelProfile = {
  ...FIXTURE_MODEL_PROFILE,
  accounts: FIXTURE_MODEL_PROFILE.accounts.map((section) => ({
    ...section,
    entries: section.entries.map((entry) => ({ ...entry, imageInput: null })),
  })),
};

const buildImage = (name: string): File =>
  new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], name, { type: "image/png" });

const openAttachRow = (): HTMLElement => {
  act(() => {
    fireEvent(
      document.querySelector("[popover][aria-label='Add']")!,
      Object.assign(new Event("toggle"), { newState: "open" }),
    );
  });
  return screen.getByRole("menuitem", { name: "Attach an image", hidden: true });
};

const readPicker = (): HTMLInputElement => document.querySelector("input[type=file]")!;
const readNotice = (): string => document.querySelector(".composer-notice")?.textContent ?? "";

interface ScreenReports {
  readonly focus: boolean[];
  scrolls: number;
}

const readSkillReads = (calls: readonly Call[], thread: ThreadRecords): readonly Call[] =>
  calls.filter(
    (call) => call.method === "GET" && call.path === `/api/v1/sessions/${thread.session.id}/skills`,
  );

const renderComposer = async (
  thread: ThreadRecords,
  {
    shrunk = false,
    handlers = {},
    leavable = false,
  }: {
    readonly shrunk?: boolean;
    readonly handlers?: Readonly<Record<string, Handler>>;
    readonly leavable?: boolean;
  } = {},
) => {
  const reports: ScreenReports = { focus: [], scrolls: 0 };
  const rendered = await renderThreadPart(
    function ComposerPart({ sessionId }) {
      const [shown, setShown] = useState(true);
      const composer = shown ? (
        <ThreadComposer
          sessionId={sessionId}
          shrunk={shrunk}
          onFocusChange={(focused) => {
            reports.focus.push(focused);
          }}
          scrollTranscriptToBottom={() => {
            reports.scrolls += 1;
          }}
        />
      ) : null;
      return leavable ? (
        <>
          <button
            type="button"
            onClick={() => {
              setShown(!shown);
            }}
          >
            {shown ? "Leave the thread" : "Come back"}
          </button>
          {composer}
        </>
      ) : (
        composer!
      );
    },
    {
      thread,
      handlers: {
        ...WITH_FIXTURE_ACCOUNT,
        [buildInputOperation(thread)]: OPENED,
        [buildInterruptOperation(thread)]: { body: thread.session },
        ...handlers,
      },
    },
  );
  await waitFor(() => {
    expect(document.querySelector("[popover][aria-label='Add']")).not.toBeNull();
  });
  if (findResumeBlockedReason(thread.session, undefined) === null) {
    await waitFor(() => {
      expect(readSkillReads(rendered.calls, thread)).not.toHaveLength(0);
    });
  }
  return { ...rendered, reports };
};

const readSent = (calls: readonly Call[], thread: ThreadRecords): readonly unknown[] =>
  calls
    .filter((call) => `${call.method} ${call.path}` === buildInputOperation(thread))
    .map((call) => call.body);

/** Returns the writes to Review Comments in `calls`, in order, as method, path and body. */
const readCommentWrites = (calls: readonly Call[]): readonly unknown[] =>
  calls
    .filter((call) => call.method !== "GET" && call.path.includes("review-comments"))
    .map((call) => [call.method, call.path, call.body]);

const countInterrupts = (calls: readonly Call[], thread: ThreadRecords): number =>
  calls.filter((call) => `${call.method} ${call.path}` === buildInterruptOperation(thread)).length;

const readField = (): HTMLElement => screen.getByRole("textbox", { name: "Message" });
const readText = (): string => readFieldText(readField());

const readLip = (): readonly (readonly [string | null, string | null])[] =>
  [...document.querySelector(".lip")!.children].map((part) => [
    part.textContent,
    part.getAttribute("title") ?? part.querySelector("[title]")?.getAttribute("title") ?? null,
  ]);

function UnfoldButton({ sessionId }: { readonly sessionId: string }) {
  const [, changeDraft] = useRequestDraft(sessionId, "req-2");
  return (
    <button
      type="button"
      onClick={() => {
        changeDraft((draft) => ({ ...draft, unfolded: true }));
      }}
    >
      Unfold
    </button>
  );
}

function ShowQuestionButton({
  sessionId,
  index,
}: {
  readonly sessionId: string;
  readonly index: number;
}) {
  const [, changeDraft] = useRequestDraft(sessionId, "req-2");
  return (
    <button
      type="button"
      onClick={() => {
        changeDraft((draft) => ({ ...draft, shownQuestionIndex: index }));
      }}
    >
      {`Show question ${String(index + 1)}`}
    </button>
  );
}

const refreshSession = async (queryClient: QueryClient, sessionId: string): Promise<void> => {
  await act(async () => {
    await queryClient.invalidateQueries({ queryKey: queryKeys.session(sessionId) });
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
    else await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

describe("the composer", () => {
  it("sends via Enter, Send button, and menu command, supports Shift+Enter newlines, ignores blank input, and scrolls to bottom", async () => {
    const user = userEvent.setup();
    const { calls, reports, sendMenuCommand } = await renderComposer(IDLE);
    expect(readFieldPlaceholder(readField())).toBe("Reply…");
    const field = readField();

    // Blank text and menu send on blank field send nothing.
    sendMenuCommand("send");
    await user.type(field, "   {Enter}");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await user.click(field);
    await user.keyboard("{Meta>}a{/Meta}{Backspace}");

    // Shift+Enter adds newline; Enter sends, clears field, and scrolls.
    await user.type(field, "First line{Shift>}{Enter}{/Shift}second line");
    expect(readText()).toBe("First line\nsecond line");
    await user.keyboard("{Enter}");
    await waitFor(() => {
      expect(readText()).toBe("");
    });
    expect(reports.scrolls).toBe(1);

    // Send button and menu command also send.
    await user.type(field, "Via button");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => {
      expect(readText()).toBe("");
    });

    await user.type(field, "Via menu");
    sendMenuCommand("send");
    await waitFor(() => {
      expect(readText()).toBe("");
    });

    expect(readSent(calls, IDLE)).toEqual([
      { text: "First line\nsecond line" },
      { text: "Via button" },
      { text: "Via menu" },
    ]);
  });

  it("deduplicates rapid Enter presses while in flight and keeps newly typed text for the next message", async () => {
    const user = userEvent.setup();
    const held = holdAnswer();
    const { calls } = await renderComposer(IDLE, {
      handlers: { [buildInputOperation(IDLE)]: held.handler },
    });

    await user.type(readField(), "First");
    fireEvent.keyDown(readField(), { key: "Enter" });
    fireEvent.keyDown(readField(), { key: "Enter" });
    await user.keyboard("{Enter}");
    await user.type(readField(), ", and more");
    await user.keyboard("{Enter}");
    held.answer(OPENED);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Send" }).getAttribute("aria-disabled")).toBeNull();
    });
    expect(readText()).toBe("First, and more");
    expect(readSent(calls, IDLE)).toEqual([{ text: "First" }]);
  });

  it("shows refusal alert, keeps text for retry, and preserves in-flight/failure state across leave and return", async () => {
    const user = userEvent.setup();
    const held = holdAnswer();
    const { calls } = await renderComposer(IDLE, {
      leavable: true,
      handlers: { [buildInputOperation(IDLE)]: held.handler },
    });

    await user.type(readField(), "Ship it{Enter}");
    // Leave and return while in flight: Send stays disabled and does not double-send.
    await user.click(screen.getByRole("button", { name: "Leave the thread" }));
    await user.click(screen.getByRole("button", { name: "Come back" }));
    expect(screen.getByRole("button", { name: "Send" }).getAttribute("aria-disabled")).toBe("true");
    await user.type(readField(), "{Enter}");
    expect(readSent(calls, IDLE)).toHaveLength(1);

    // Leave again while it fails, then return: alert and text are preserved.
    await user.click(screen.getByRole("button", { name: "Leave the thread" }));
    held.answer({ status: 409, body: buildErrorBody("invalid_state", "The session has exited.") });
    await user.click(screen.getByRole("button", { name: "Come back" }));
    expect((await screen.findByRole("alert")).textContent).toBe("The session has exited.");
    expect(readText()).toBe("Ship it");

    // Retrying clears alert on success.
    await user.click(readField());
    await user.keyboard("{Enter}");
    held.answer(OPENED);
    await waitFor(() => {
      expect(screen.queryByRole("alert")).toBeNull();
      expect(readText()).toBe("");
    });
    expect(readSent(calls, IDLE)).toEqual([{ text: "Ship it" }, { text: "Ship it" }]);
  });

  it("draws Stop while busy or waiting on a question, interrupts once, shows refusal, and still sends on Enter", async () => {
    const user = userEvent.setup();
    const held = holdAnswer();
    const { calls } = await renderComposer(BUSY, {
      handlers: { [buildInterruptOperation(BUSY)]: held.handler },
    });
    expect(readFieldPlaceholder(readField())).toBe("Queued until the turn finishes…");
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    const stop = screen.getByRole("button", { name: "Stop" });

    await user.click(stop);
    await waitFor(() => {
      expect(stop.getAttribute("aria-disabled")).toBe("true");
    });
    await user.click(stop);
    held.answer({
      status: 409,
      body: buildErrorBody("invalid_state", "The turn has already ended."),
    });
    expect((await screen.findByRole("alert")).textContent).toBe("The turn has already ended.");
    expect(countInterrupts(calls, BUSY)).toBe(1);
    expect(
      calls.find((call) => `${call.method} ${call.path}` === buildInterruptOperation(BUSY))?.body,
    ).toEqual({});

    await user.type(readField(), "Also check the retry test.{Enter}");
    await waitFor(() => {
      expect(readSent(calls, BUSY)).toEqual([{ text: "Also check the retry test." }]);
    });
    cleanup();

    const asked = changeSession(THREAD_FIXTURES.waiting, {
      openRequests: [
        {
          requestId: "req-2",
          itemId: "tool-2",
          kind: "question",
          detail: {
            questions: [
              { question: "Which storage?", header: "Storage", options: [], multiSelect: false },
            ],
          },
        },
      ],
    });
    const askedRendered = await renderComposer(asked);
    await user.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() => {
      expect(countInterrupts(askedRendered.calls, asked)).toBe(1);
    });
  });

  it("blocks editing, menus, sending, and skill reads on a thread that cannot be resumed", async () => {
    const user = userEvent.setup();
    const exited = changeSession(IDLE, {
      status: "exited",
      resumable: false,
      nativeSessionId: null,
      exitedAt: "2026-09-10T09:04:00.000Z",
    });
    const { calls } = await renderComposer(exited);
    const sent = calls.length;

    const field = readField();
    expect(readFieldPlaceholder(field)).toBe(
      "This thread can't be resumed: its transcript is gone.",
    );
    expect(field.getAttribute("contenteditable")).toBe("false");
    expect(field.tabIndex).toBe(0);
    expect(field.getAttribute("aria-disabled")).toBe("true");
    await user.type(field, "Ship it{Enter}");
    expect(readFieldText(field)).toBe("");

    for (const name of ["Effort: Medium", "Claude Sonnet 5"]) {
      const trigger = screen.getByRole("button", { name });
      expect(trigger.getAttribute("aria-disabled")).toBe("true");
      expect(trigger.hasAttribute("popovertarget")).toBe(false);
    }
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(calls).toHaveLength(sent);
    expect(readSkillReads(calls, exited)).toEqual([]);
  });

  it("uploads picked images, holds send while uploading, sends image alone, and supports retry", async () => {
    const user = userEvent.setup();
    const held = holdAnswer();
    let attempts = 0;
    const { calls } = await renderComposer(IDLE, {
      handlers: {
        [UPLOAD_OPERATION]: () => {
          attempts += 1;
          return attempts === 1
            ? { status: 500, body: buildErrorBody("internal", "The disk is full.") }
            : held.handler();
        },
      },
    });
    expect(screen.getByRole("button", { name: "Dictate" }).getAttribute("aria-disabled")).toBe(
      "true",
    );
    expect(openAttachRow().hasAttribute("aria-disabled")).toBe(false);

    await user.upload(readPicker(), buildImage("screen.png"));
    const tile = await screen.findByTitle(/^screen\.png/);
    await waitFor(() => {
      expect(tile.getAttribute("data-status")).toBe("failed");
    });
    expect(readNotice()).toBe("An image failed to upload. Retry it or remove it.");

    await user.click(screen.getByRole("button", { name: "Retry upload for screen.png" }));
    expect(tile.textContent).toContain("Uploading…");
    expect(readNotice()).toBe("Wait for the image to finish uploading.");
    expect(screen.getByRole("button", { name: "Send" }).getAttribute("aria-disabled")).toBe("true");

    await act(async () => {
      held.answer({ status: 201, body: SCREEN_ATTACHMENT });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(tile.getAttribute("data-status")).toBe("uploaded");
    });
    expect(readNotice()).toBe("");

    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => {
      expect(readSent(calls, IDLE)).toHaveLength(1);
    });
    expect(readSent(calls, IDLE)[0]).toMatchObject({ attachments: [SCREEN_ATTACHMENT.id] });
    await waitFor(() => {
      expect(screen.queryByTitle(/^screen\.png/)).toBeNull();
    });
  });

  it("marks expired attachments on 400 validation and blocks images on models that do not accept them", async () => {
    const user = userEvent.setup();
    await renderComposer(IDLE, {
      handlers: {
        [UPLOAD_OPERATION]: { status: 201, body: SCREEN_ATTACHMENT },
        [buildInputOperation(IDLE)]: {
          status: 400,
          body: {
            error: {
              code: "validation",
              message: "screen.png expired; attach it again.",
              details: {
                issues: [{ path: ["attachments", "0"], message: "screen.png expired" }],
              },
            },
          },
        },
      },
    });

    await user.upload(readPicker(), buildImage("screen.png"));
    const tile = await screen.findByTitle(/^screen\.png/);
    await waitFor(() => {
      expect(tile.getAttribute("data-status")).toBe("uploaded");
    });
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => {
      expect(tile.getAttribute("data-status")).toBe("expired");
    });
    expect(screen.getByRole("button", { name: "Send" }).getAttribute("aria-disabled")).toBe("true");
    cleanup();

    const { calls, pendingSubmissions } = await renderComposer(IDLE, {
      handlers: { "GET /api/v1/model-profiles": { body: [WITHOUT_IMAGES] } },
    });
    const sent = calls.length;
    const attach = openAttachRow();
    expect(attach.getAttribute("aria-disabled")).toBe("true");
    expect(attach.getAttribute("title")).toBe("Claude Sonnet 5 does not accept images");

    act(() => {
      pendingSubmissions.updateAttachments(IDLE.session.id, () => [
        {
          key: "image-kept",
          name: "screen.png",
          sizeBytes: 4,
          file: buildImage("screen.png"),
          status: "uploaded",
          attachment: SCREEN_ATTACHMENT,
        },
      ]);
    });
    expect((await screen.findByTitle(/^screen\.png/)).textContent).toContain("Unsupported");
    expect(readNotice()).toContain("does not accept images");
    await user.type(readField(), "Look{Enter}");
    expect(calls).toHaveLength(sent);
  });

  it("renders fixed access mode, model/option triggers, alternate harness suffix, and sends/remembers model picks", async () => {
    const user = userEvent.setup();
    const held = holdAnswer();
    const { calls, pendingSubmissions } = await renderComposer(IDLE, {
      handlers: { [buildInputOperation(IDLE)]: held.handler },
    });
    const sessionId = IDLE.session.id;

    expect(screen.getByTitle("Create a new thread to change the access mode").textContent).toBe(
      "Approval required",
    );
    for (const [name, menu] of [
      ["Effort: Medium", "Model options"],
      ["Claude Sonnet 5", "Model"],
    ] as const) {
      const trigger = screen.getByRole("button", { name });
      expect(trigger.getAttribute("aria-haspopup")).toBe("dialog");
      const target = document.getElementById(trigger.getAttribute("popovertarget")!);
      expect(target?.getAttribute("role")).toBe("dialog");
      expect(target?.getAttribute("aria-label")).toBe(menu);
    }

    // Pending text syncs with pendingSubmissions.
    await user.type(readField(), "Half a thought");
    expect(pendingSubmissions.read(sessionId).message.text).toBe("Half a thought");
    act(() => {
      pendingSubmissions.writeText(sessionId, "Think harder");
      pendingSubmissions.writePicks(sessionId, {
        model: "claude-opus-5",
        options: { effort: "high" },
      });
    });
    expect(readText()).toBe("Think harder");
    expect(screen.getByRole("button", { name: "Effort: High" })).toBeTruthy();
    expect(document.querySelector(".composer-note")?.textContent).toBe(
      "model change applies on send",
    );

    await user.click(readField());
    await user.keyboard("{Enter}");
    await waitFor(() => {
      expect(readSent(calls, IDLE)).toHaveLength(1);
    });
    // A pick made while the send is in flight stays for the next message.
    act(() => {
      pendingSubmissions.writePicks(sessionId, { model: "claude-sonnet-4" });
    });
    held.answer(OPENED);
    await waitFor(() => {
      expect(readText()).toBe("");
    });
    expect(readSent(calls, IDLE)).toEqual([
      { text: "Think harder", model: "claude-opus-5", options: { effort: "high" } },
    ]);
    expect(pendingSubmissions.read(sessionId).picks).toEqual({ model: "claude-sonnet-4" });
    expect(readRecentModels(CONTROLLER_URL)).toEqual([
      {
        providerAccountId: FIXTURE_ACCOUNT.id,
        harnessId: "claude-code/claude-code",
        model: "claude-opus-5",
      },
    ]);
    cleanup();

    // Non-default harness adds "in pi" suffix.
    await renderComposer(changeSession(IDLE, { harnessId: "pi/pi" }));
    expect(screen.getByText("in pi")).toBeTruthy();
  });

  it("renders workspace lip variants (main, ephemeral, none), stacks tally/queue/request above card without stealing focus, and forwards ref", async () => {
    const stackRef = createRef<HTMLDivElement>();
    const approval = SIDEBAR_FIXTURE.threads[0]!.openRequests[0]!;
    await renderThreadPart(
      ({ sessionId }) => (
        <ThreadComposer
          sessionId={sessionId}
          shrunk={false}
          onFocusChange={() => {}}
          scrollTranscriptToBottom={() => {}}
          ref={stackRef}
        />
      ),
      {
        thread: changeSession(THREAD_FIXTURES.queued, { openRequests: [approval] }),
        handlers: WITH_FIXTURE_ACCOUNT,
      },
    );

    expect(stackRef.current).not.toBeNull();
    expect(readLip().map(([text]) => text)).toEqual(["hercule/thread-3f1", "", "moss"]);
    expect(screen.getByRole("group", { name: "Run this command?" })).toBeTruthy();
    expect(document.activeElement).toBe(document.body);
    cleanup();

    await renderComposer(IDLE);
    expect(readLip()).toEqual([
      ["Main workspace", "Workspace details"],
      ["main", "Create a new thread to change the workspace"],
      ["", null],
      ["moss", "Create a new thread to change the machine"],
    ]);
    cleanup();

    await renderComposer(THREAD_FIXTURES.failed);
    expect(
      readLip()
        .map(([text]) => text)
        .slice(0, 2),
    ).toEqual(["No workspace", ""]);
  });
});

describe("the shrunk composer", () => {
  const WAITING = THREAD_FIXTURES.waiting;
  const RESPOND = `POST /api/v1/sessions/${WAITING.session.id}/respond-to-approval-request`;
  const SUBAGENT_REQUEST: SessionRequest = {
    requestId: "req-2",
    itemId: "tool-2",
    kind: "command_approval",
    decisions: ["allow", "deny"],
    detail: { command: "rm -rf tmp" },
    subagentId: FIXTURE_SUBAGENT.id,
  };
  const TWO_REQUESTS: ThreadRecords = {
    ...WAITING,
    session: {
      ...WAITING.session,
      openRequests: [...WAITING.session.openRequests, SUBAGENT_REQUEST],
    },
    subagents: [{ ...FIXTURE_SUBAGENT, sessionId: WAITING.session.id }],
  };

  it("pages and answers Requests from dock-mini without expanding, and expands on clicking the question text", async () => {
    const user = userEvent.setup();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { calls, reports } = await renderComposer(TWO_REQUESTS, {
      shrunk: true,
      handlers: { [RESPOND]: { body: WAITING.session } },
    });
    const pager = document.querySelector<HTMLElement>(".request-pager")!;
    expect(pager.textContent).toBe("1 of 2The main agent asks");
    expect(document.querySelector<HTMLElement>(".dock-mini")!.textContent).toBe(
      "Run git push?AllowDeny",
    );

    await user.click(within(pager).getByRole("button", { name: "Next Request" }));
    expect(pager.textContent).toBe(
      "2 of 2Find the flaky webhook test asks · subagent of the main agentOpen subagent ›",
    );
    const shownMini = document.querySelector<HTMLElement>(".dock-mini")!;
    expect(shownMini.textContent).toBe("Run rm -rf tmp?AllowDeny");
    expect(reports).toEqual({ focus: [false], scrolls: 0 });

    await user.click(within(shownMini).getByRole("button", { name: "Allow" }));
    await waitFor(() => {
      expect(
        calls.filter((call) => `${call.method} ${call.path}` === RESPOND).map((call) => call.body),
      ).toEqual([{ requestId: "req-2", decision: "allow" }]);
    });
    expect(reports.scrolls).toBe(0);

    await user.click(shownMini.querySelector(".dock-mini-q")!);
    expect(document.activeElement).toBe(readField());
    expect(reports.scrolls).toBe(1);
    expect(reports.focus.at(-1)).toBe(true);
  });

  it("reports focus inside/outside composer and ignores blur when the window loses focus", async () => {
    const user = userEvent.setup();
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const { reports } = await renderComposer(IDLE);

    await user.click(readField());
    expect(reports.focus).toEqual([true]);
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Add" }));
    expect(reports.focus).toEqual([true, true, true]);

    // Window losing focus does not report composer blur.
    hasFocus.mockReturnValue(false);
    act(() => {
      (document.activeElement as HTMLElement).blur();
    });
    expect(reports.focus).toEqual([true, true, true]);

    // Focus leaving composer while window stays focused reports false.
    await user.click(readField());
    hasFocus.mockReturnValue(true);
    act(() => {
      (document.activeElement as HTMLElement).blur();
    });
    expect(reports.focus.at(-1)).toBe(false);
  });
});

describe("the skills in the composer", () => {
  const SKILLS = [
    { source: "library", name: "implement", description: "Implement a locked SPEC" },
    { source: "library", name: "review", description: "Review a diff" },
  ] as unknown as readonly SessionSkill[];

  it("filters and inserts a skill chip on $, and shows an error when skill loading fails", async () => {
    const user = userEvent.setup();
    const thread = { ...IDLE, skills: SKILLS };
    await renderComposer(thread);

    await user.type(readField(), "Please $rev");
    const rows = within(await screen.findByRole("listbox", { name: "Skills" })).getAllByRole(
      "option",
    );
    expect(rows.map((row) => row.textContent)).toEqual([expect.stringContaining("review")]);
    await user.keyboard("{Enter}");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(document.querySelector("[data-skill='review']")).not.toBeNull();
    expect(readText()).toBe("Please $review ");
    cleanup();

    await renderComposer(IDLE, {
      handlers: {
        [`GET /api/v1/sessions/${IDLE.session.id}/skills`]: {
          status: 500,
          body: buildErrorBody("internal", "The runner is gone."),
        },
      },
    });
    await user.type(readField(), "$");
    expect(await screen.findByText("Couldn't read this thread's skills")).toBeTruthy();
    expect(screen.getByText("The runner is gone.")).toBeTruthy();
  });
});

describe("the composer answering a question", () => {
  const STORAGE = {
    question: "Which storage should drafts use?",
    header: "Storage",
    options: [{ label: "localStorage", description: "small" }, { label: "IndexedDB" }],
    multiSelect: false,
  } as const;
  const NOTES = {
    question: "Anything else the agent should know?",
    header: "Notes",
    options: [],
    multiSelect: false,
  } as const;
  const ASK: SessionRequest = {
    requestId: "req-2",
    itemId: "tool-2",
    kind: "question",
    detail: { questions: [STORAGE, NOTES] },
  };
  const ASKED = changeSession(THREAD_FIXTURES.waiting, { openRequests: [ASK] });
  const RESPOND = `POST /api/v1/sessions/${ASKED.session.id}/respond-to-question`;

  const readAnswers = (calls: readonly Call[]): readonly unknown[] =>
    calls.filter((call) => `${call.method} ${call.path}` === RESPOND).map((call) => call.body);

  const buildTextClipboard = (text: string): object => ({
    files: [],
    types: ["text/plain"],
    getData: (type: string) => (type === "text/plain" ? text : ""),
  });

  const undo = (): void => {
    fireEvent(
      readField(),
      new InputEvent("beforeinput", { inputType: "historyUndo", cancelable: true }),
    );
  };

  const renderAsking = async (thread: ThreadRecords) => {
    let openRequests = thread.session.openRequests;
    const rendered = await renderComposer(thread, {
      handlers: {
        [`GET /api/v1/sessions/${thread.session.id}`]: () => ({
          body: { ...thread.session, openRequests },
        }),
        [RESPOND]: { body: thread.session },
      },
    });
    const ask = async (requests: Session["openRequests"]): Promise<void> => {
      openRequests = requests;
      await refreshSession(rendered.queryClient, thread.session.id);
    };
    return { ...rendered, ask };
  };

  it("blocks empty step, navigates Next/Previous keeping answers, submits with Enter or menu Send, and locks on submit", async () => {
    const user = userEvent.setup();
    const { calls } = await renderAsking(ASKED);
    expect(readFieldPlaceholder(readField())).toBe("Or type your own answer");
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Previous" })).toBeNull();
    expect(screen.getByRole("button", { name: "Next" }).getAttribute("aria-disabled")).toBe("true");

    // Empty Enter / Next does not advance.
    await user.click(readField());
    await user.keyboard("{Enter}");
    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(readFieldPlaceholder(readField())).toBe("Or type your own answer");

    await user.type(readField(), "Postgres");
    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(readFieldPlaceholder(readField())).toBe("Type your answer");
    await user.type(readField(), "First line{Shift>}{Enter}{/Shift}second line");
    await user.click(screen.getByRole("button", { name: "Previous" }));
    expect(readText()).toBe("Postgres");
    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(readText()).toBe("First line\nsecond line");

    await user.click(readField());
    await user.keyboard("{Enter}");
    await waitFor(() => {
      expect(readAnswers(calls)).toEqual([
        {
          requestId: "req-2",
          answers: { Storage: "Postgres", Notes: "First line\nsecond line" },
        },
      ]);
    });
    expect(readField().getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByRole("button", { name: "Send answers" }).getAttribute("aria-disabled")).toBe(
      "true",
    );
  });

  it("shows refusal and unlocks answers on 409, and submits via menu Send", async () => {
    const user = userEvent.setup();
    let refuse = true;
    const { calls, sendMenuCommand } = await renderComposer(ASKED, {
      handlers: {
        [RESPOND]: () =>
          refuse
            ? { status: 409, body: buildErrorBody("invalid_state", "The request is closed.") }
            : { body: ASKED.session },
      },
    });
    await user.type(readField(), "Postgres{Enter}");
    await user.type(readField(), "Mind the migration{Enter}");

    expect((await screen.findByRole("alert")).textContent).toBe("The request is closed.");
    expect(readField().getAttribute("aria-disabled")).toBeNull();
    expect(screen.getByRole("button", { name: "Send answers" }).getAttribute("aria-disabled")).toBe(
      "false",
    );

    refuse = false;
    act(() => {
      sendMenuCommand("send");
    });
    await waitFor(() => {
      expect(readAnswers(calls)).toHaveLength(2);
    });
  });

  it("preserves half-typed message across question, resets undo history on switch, and keeps answer during IME composition", async () => {
    const user = userEvent.setup();
    const { ask, calls, pendingSubmissions } = await renderAsking(
      changeSession(ASKED, { openRequests: [] }),
    );
    act(() => {
      pendingSubmissions.writeText(ASKED.session.id, "Draft");
    });
    readField().focus();
    await user.keyboard("{Backspace>5/}");
    fireEvent.blur(readField());
    await ask([ASK]);
    expect(screen.getByRole("button", { name: "Next" })).toBeTruthy();

    // Undo does not leak deleted message into answer.
    undo();
    expect(readText()).toBe("");

    // Half-typed message stored elsewhere is preserved while answering and during IME composition.
    act(() => {
      pendingSubmissions.writeText(ASKED.session.id, "Half a mess");
    });
    await user.type(readField(), "Postgres");
    fireEvent.compositionStart(readField());
    expect(readText()).toBe("Postgres");
    fireEvent.compositionEnd(readField());
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.type(readField(), "Done{Enter}");
    await waitFor(() => {
      expect(readAnswers(calls)).toHaveLength(1);
    });
    await ask([]);
    expect(readText()).toBe("Half a mess");
  });

  it("enforces text-only answers (no skills, refuses pasted image, clears notice on switch, enforces 4096-char cap)", async () => {
    const user = userEvent.setup();
    const skills = [
      { source: "library", name: "review", description: "Review a diff" },
    ] as unknown as readonly SessionSkill[];
    const { calls } = await renderThreadPart(
      ({ sessionId }) => (
        <>
          <ShowQuestionButton sessionId={sessionId} index={0} />
          <ShowQuestionButton sessionId={sessionId} index={1} />
          <ThreadComposer
            sessionId={sessionId}
            shrunk={false}
            onFocusChange={() => {}}
            scrollTranscriptToBottom={() => {}}
          />
        </>
      ),
      {
        thread: { ...ASKED, skills },
        handlers: { ...WITH_FIXTURE_ACCOUNT, [RESPOND]: { body: ASKED.session } },
      },
    );

    const attach = openAttachRow();
    expect(attach.getAttribute("aria-disabled")).toBe("true");
    expect(attach.title).toBe("An answer takes text only");

    fireEvent.paste(readField(), {
      clipboardData: { files: [buildImage("shot.png")], types: ["Files"], getData: () => "" },
    });
    expect(readNotice()).toBe("An answer takes text only. Images can be sent in a message.");
    expect(calls.some((call) => call.path === "/api/v1/attachments")).toBe(false);

    // Switching questions clears the notice.
    await user.click(screen.getByRole("button", { name: "Show question 2" }));
    expect(readNotice()).toBe("");
    await user.click(screen.getByRole("button", { name: "Show question 1" }));
    expect(readNotice()).toBe("");

    // Skills are not offered in answers.
    await user.type(readField(), "Use $review");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(document.querySelector("[data-skill]")).toBeNull();
    await user.keyboard("{Enter}");

    // Length cap disables Send answers while allowing Previous.
    fireEvent.paste(readField(), { clipboardData: buildTextClipboard("x".repeat(4097)) });
    expect(readNotice()).toBe("This answer is longer than 4,096 characters.");
    expect(screen.getByRole("button", { name: "Send answers" }).getAttribute("aria-disabled")).toBe(
      "true",
    );
    await user.click(screen.getByRole("button", { name: "Previous" }));
    expect(readText()).toBe("Use $review");
    expect(readAnswers(calls)).toEqual([]);
  });

  it("answers an async question only once it is unfolded, and then draws no Stop while the session is idle", async () => {
    const user = userEvent.setup();
    const idle = changeSession(IDLE, { openRequests: [{ ...ASK, async: true }] });
    await renderThreadPart(
      ({ sessionId }) => (
        <>
          <UnfoldButton sessionId={sessionId} />
          <ThreadComposer
            sessionId={sessionId}
            shrunk={false}
            onFocusChange={() => {}}
            scrollTranscriptToBottom={() => {}}
          />
        </>
      ),
      { thread: idle, handlers: { ...WITH_FIXTURE_ACCOUNT } },
    );
    expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Unfold" }));
    expect(readFieldPlaceholder(readField())).toBe("Or type your own answer");
    expect(screen.getByRole("button", { name: "Next" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  });
});

describe("the typing guard in the composer", () => {
  const ASK: SessionRequest = {
    requestId: "req-2",
    itemId: "tool-2",
    kind: "question",
    detail: {
      questions: [
        { question: "Which storage?", header: "Storage", options: [], multiSelect: false },
      ],
    },
  };
  const THREAD = changeSession(IDLE, { openRequests: [] });

  const typeThenAsk = async ({
    holdClock = false,
    handlers = {},
  }: {
    readonly holdClock?: boolean;
    readonly handlers?: Readonly<Record<string, Handler>>;
  } = {}) => {
    const user = userEvent.setup();
    let openRequests: Session["openRequests"] = [];
    const rendered = await renderComposer(THREAD, {
      handlers: {
        [`GET /api/v1/sessions/${THREAD.session.id}`]: () => ({
          body: { ...THREAD.session, openRequests },
        }),
        ...handlers,
      },
    });
    await user.type(readField(), "Half a mes");
    if (holdClock) vi.setTimerTickMode("manual");
    openRequests = [ASK];
    await refreshSession(rendered.queryClient, THREAD.session.id);
    return { ...rendered, user };
  };

  const expectMessageMode = (): void => {
    expect(readText()).toBe("Half a mes");
    expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
  };

  const expectAnswerMode = (): void => {
    expect(readText()).toBe("");
    expect(screen.getByRole("button", { name: "Send answers" })).toBeTruthy();
  };

  it("holds a question while typing and during IME composition, switching after TYPING_PAUSE_MS", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    await typeThenAsk({ holdClock: true });
    expectMessageMode();

    fireEvent.compositionStart(readField());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TYPING_PAUSE_MS * 3);
    });
    expectMessageMode();

    fireEvent.compositionEnd(readField());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TYPING_PAUSE_MS - 100);
    });
    expectMessageMode();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expectAnswerMode();
  });

  it("yields immediately to the question on blur, successful send, or failed send", async () => {
    await typeThenAsk();
    fireEvent.blur(readField());
    expectAnswerMode();
    cleanup();

    const sent = await typeThenAsk();
    await sent.user.keyboard("{Enter}");
    await waitFor(() => {
      expect(readSent(sent.calls, THREAD)).toEqual([{ text: "Half a mes" }]);
    });
    expectAnswerMode();
    cleanup();

    const failed = await typeThenAsk({
      handlers: {
        [buildInputOperation(THREAD)]: {
          status: 409,
          body: buildErrorBody("invalid_state", "Not now."),
        },
      },
    });
    await failed.user.keyboard("{Enter}");
    await waitFor(() => {
      expect(failed.pendingSubmissions.read(THREAD.session.id).failure).toBe("Not now.");
    });
    expectAnswerMode();
  });
});

describe("the Review Comments in the composer", () => {
  const buildIncluded = (id: string, line: number, over: Partial<ReviewComment> = {}) =>
    ({
      id,
      sessionId: IDLE.session.id,
      anchor: {
        kind: "workspaceDiff",
        checkoutId: "01a06d02-7300-7000-8000-0000000000c1",
        path: "src/cart.ts",
        side: "new",
        startLine: line,
        endLine: line,
        excerpt: "const fee = 2;",
      },
      body: `Look at line ${String(line)}.`,
      state: "included",
      createdAt: "2026-09-10T09:10:00.000Z",
      createdBy: "user",
      updatedAt: `2026-09-10T09:1${String(line)}:00.000Z`,
      ...over,
    }) satisfies ReviewComment;
  const OWN = buildIncluded("01a23c00-0000-7000-8000-0000000000e1", 2);
  const FOUND = buildIncluded("01a23c00-0000-7000-8000-0000000000e2", 4, {
    createdBy: "session:01a06d02-7400-7000-8000-000000000001",
  });
  const WITH_COMMENTS: ThreadRecords = { ...IDLE, reviewComments: [OWN, FOUND] };
  const COMMENTS_PATH = `/api/v1/sessions/${IDLE.session.id}/review-comments`;

  it("renders included chips (including Finding), sends with empty text, and enforces the 50-comment cap", async () => {
    const user = userEvent.setup();
    await renderComposer(IDLE);
    expect(document.querySelector(".composer-above-field")).toBeNull();
    expect(screen.getByRole("button", { name: "Send" }).getAttribute("aria-disabled")).toBe("true");
    cleanup();

    const { calls } = await renderComposer(WITH_COMMENTS);
    const chips = await screen.findByRole("group", { name: "Review comments in the next message" });
    expect(chips.textContent).toContain("Review · 2 comments");
    expect(within(chips).getAllByText("Finding")).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => {
      expect(readSent(calls, WITH_COMMENTS)).toEqual([
        {
          text: "",
          context: [
            { kind: "reviewComment", commentId: OWN.id },
            { kind: "reviewComment", commentId: FOUND.id },
          ],
        },
      ]);
    });
    cleanup();

    const many = Array.from({ length: 52 }, (_, index) =>
      buildIncluded(`01a23c00-0000-7000-8000-${String(index + 1).padStart(12, "0")}`, 2),
    );
    await renderComposer({ ...IDLE, reviewComments: many });
    expect(
      await screen.findByText(
        "A message carries at most 50 review comments. Take 2 comments off to send it.",
      ),
    ).not.toBeNull();
    expect(screen.getByRole("button", { name: "Send" }).getAttribute("aria-disabled")).toBe("true");
  });

  it("opens a pull request comment's tab from its chip on a thread with no workspace, while disabling checkout chips", async () => {
    const user = userEvent.setup();
    const onPullRequest: ReviewComment = {
      ...buildIncluded("01a23c00-0000-7000-8000-0000000000e3", 7),
      anchor: {
        kind: "entityDiff",
        entityId: "01a06d02-7500-7000-8000-000000000002",
        path: "src/fee.ts",
        side: "new",
        startLine: 7,
        endLine: 7,
        excerpt: "const fee = 2;",
      },
    };
    const thread: ThreadRecords = {
      ...IDLE,
      session: { ...IDLE.session, workspaceId: null },
      reviewComments: [OWN, onPullRequest],
    };
    await renderThreadPart(
      ({ sessionId }) => (
        <ThreadComposer
          sessionId={sessionId}
          shrunk={false}
          onFocusChange={() => undefined}
          scrollTranscriptToBottom={() => undefined}
        />
      ),
      { thread, handlers: WITH_FIXTURE_ACCOUNT, inThreadSplit: true },
    );

    const chips = await screen.findByRole("group", { name: "Review comments in the next message" });
    const chipOf = (place: string): HTMLButtonElement =>
      within(chips).getByText(place).closest("button")!;
    expect(chipOf("cart.ts:2").disabled).toBe(true);
    expect(chipOf("fee.ts:7").disabled).toBe(false);
    await user.click(chipOf("fee.ts:7"));
    await screen.findByRole("tab", { name: "Entity" });
  });

  it("reopens own/finding chips via PATCH and deletes outside review thread quotes via DELETE", async () => {
    const user = userEvent.setup();
    const quote = buildIncluded("01a23c00-0000-7000-8000-0000000000e5", 6, {
      origin: {
        entityId: "01a06d02-7500-7000-8000-000000000002",
        entityRef: "github:pull_request:acme/shop#12",
        externalThreadId: "PRRT_1",
        author: { name: "Ada" },
        url: "https://github.com/acme/shop/pull/12#discussion_r1",
      },
    });
    const store = [OWN, FOUND, quote];
    const { calls } = await renderComposer(
      { ...IDLE, reviewComments: store },
      { handlers: buildReviewCommentHandlers(IDLE.session.id, store) },
    );

    await user.click(await screen.findByRole("button", { name: "Take cart.ts:2 off the message" }));
    await user.click(screen.getByRole("button", { name: "Take cart.ts:4 off the message" }));
    await user.click(screen.getByRole("button", { name: "Take cart.ts:6 off the message" }));

    await waitFor(() => {
      expect(
        calls
          .filter((call) => call.path.startsWith("/api/v1/review-comments/"))
          .map((call) => [call.method, call.path, call.body]),
      ).toEqual([
        ["PATCH", `/api/v1/review-comments/${OWN.id}`, { state: "open" }],
        ["PATCH", `/api/v1/review-comments/${FOUND.id}`, { state: "open" }],
        ["DELETE", `/api/v1/review-comments/${quote.id}`, undefined],
      ]);
    });
    await waitFor(() => {
      expect(
        screen.queryByRole("group", { name: "Review comments in the next message" }),
      ).toBeNull();
    });
  });

  describe("Add kept comments", () => {
    const keep = (id: string, line: number, over: Partial<ReviewComment> = {}) =>
      buildIncluded(id, line, { state: "open", ...over });
    const A = keep("01a23c00-0000-7000-8000-0000000000a1", 1);
    const B = keep("01a23c00-0000-7000-8000-0000000000a2", 2);
    const C = keep("01a23c00-0000-7000-8000-0000000000a3", 3);
    const FINDING = keep("01a23c00-0000-7000-8000-0000000000a4", 4, {
      createdBy: "session:01a06d02-7400-7000-8000-000000000001",
    });

    it("omits button for <=1 user kept comment (ignoring findings/quotes), adds all kept comments, and reports partial failures", async () => {
      const user = userEvent.setup();
      const quote = keep("01a23c00-0000-7000-8000-0000000000a5", 5, {
        origin: {
          entityId: "01a06d02-7500-7000-8000-000000000002",
          entityRef: "github:pull_request:acme/shop#12",
          externalThreadId: "PRRT_1",
          author: { name: "Ada" },
          url: "https://github.com/acme/shop/pull/12#discussion_r1",
        },
      });
      await renderComposer({ ...IDLE, reviewComments: [A, FINDING, quote] });
      expect(screen.queryByRole("button", { name: /kept comment/ })).toBeNull();
      cleanup();

      const store = [A, B, C, FINDING];
      const { calls } = await renderComposer(
        { ...IDLE, reviewComments: store },
        { handlers: buildReviewCommentHandlers(IDLE.session.id, store) },
      );
      await user.click(await screen.findByRole("button", { name: "Add 3 kept comments" }));
      await waitFor(() => {
        expect(readCommentWrites(calls)).toEqual([
          [
            "POST",
            `/api/v1/sessions/${IDLE.session.id}/review-comments/include`,
            { commentIds: [A.id, B.id, C.id] },
          ],
        ]);
      });
      const chips = await screen.findByRole("group", {
        name: "Review comments in the next message",
      });
      await waitFor(() => {
        expect(chips.textContent).toContain("Review · 3 comments");
      });
      expect(within(chips).queryByRole("button", { name: /kept comments/ })).toBeNull();
      cleanup();

      const partialStore = [A, B, C];
      await renderComposer(
        { ...IDLE, reviewComments: partialStore },
        {
          handlers: {
            ...buildReviewCommentHandlers(IDLE.session.id, partialStore),
            [`POST /api/v1/sessions/${IDLE.session.id}/review-comments/include`]: () => {
              partialStore[0] = { ...A, state: "included" };
              partialStore[2] = { ...C, state: "included" };
              return {
                body: {
                  results: [
                    { _tag: "included", comment: partialStore[0] },
                    { _tag: "refused", commentId: B.id, message: "It was sent meanwhile." },
                    { _tag: "included", comment: partialStore[2] },
                  ],
                },
              };
            },
          },
        },
      );
      await user.click(await screen.findByRole("button", { name: "Add 3 kept comments" }));
      expect((await screen.findByRole("alert")).textContent).toBe(
        "1 of 3 comments could not be added: It was sent meanwhile.",
      );
      expect(
        screen.getByRole("group", { name: "Review comments in the next message" }).textContent,
      ).toContain("Review · 2 comments");
    });

    it("includes one comment after another when the controller is older and has no include", async () => {
      const user = userEvent.setup();
      const store = [A, B, C];
      const { calls } = await renderComposer(
        { ...IDLE, reviewComments: store },
        {
          handlers: {
            ...buildReviewCommentHandlers(IDLE.session.id, store),
            [`POST /api/v1/sessions/${IDLE.session.id}/review-comments/include`]: {
              status: 404,
              body: buildErrorBody("not_found", "no such route"),
            },
            [`PATCH /api/v1/review-comments/${B.id}`]: {
              status: 409,
              body: buildErrorBody("invalid_state", "It was sent meanwhile."),
            },
          },
        },
      );
      await user.click(await screen.findByRole("button", { name: "Add 3 kept comments" }));
      expect((await screen.findByRole("alert")).textContent).toBe(
        "1 of 3 comments could not be added: It was sent meanwhile.",
      );
      expect(readCommentWrites(calls).slice(1)).toEqual(
        [A, B, C].map((each) => [
          "PATCH",
          `/api/v1/review-comments/${each.id}`,
          { state: "included" },
        ]),
      );
      expect(
        screen.getByRole("group", { name: "Review comments in the next message" }).textContent,
      ).toContain("Review · 2 comments");
    });

    it("serializes Add kept comments against Send in both directions and plans from a fresh read when stale", async () => {
      const user = userEvent.setup();
      // Add in flight blocks Enter send.
      const heldAdd = holdAnswer();
      const store1 = [A, B, C];
      const r1 = await renderComposer(
        { ...IDLE, reviewComments: store1 },
        {
          handlers: {
            ...buildReviewCommentHandlers(IDLE.session.id, store1),
            [`POST /api/v1/sessions/${IDLE.session.id}/review-comments/include`]: heldAdd.handler,
          },
        },
      );
      const add1 = await screen.findByRole("button", { name: "Add 3 kept comments" });
      await user.type(readField(), "Go");
      act(() => {
        add1.click();
        fireEvent.keyDown(readField(), { key: "Enter" });
      });
      expect(readSent(r1.calls, IDLE)).toEqual([]);
      store1.splice(0, 3, ...[A, B, C].map((each) => ({ ...each, state: "included" as const })));
      heldAdd.answer({
        body: { results: store1.map((comment) => ({ _tag: "included", comment })) },
      });
      await waitFor(() => {
        expect(
          screen.getByRole("group", { name: "Review comments in the next message" }).textContent,
        ).toContain("Review · 3 comments");
      });
      expect(readSent(r1.calls, IDLE)).toEqual([]);
      cleanup();

      // Send in flight blocks Add.
      const heldSend = holdAnswer();
      const store2 = [A, B, C];
      const r2 = await renderComposer(
        { ...IDLE, reviewComments: store2 },
        {
          handlers: {
            ...buildReviewCommentHandlers(IDLE.session.id, store2),
            [buildInputOperation(IDLE)]: heldSend.handler,
          },
        },
      );
      const add2 = await screen.findByRole("button", { name: "Add 3 kept comments" });
      await user.type(readField(), "Go");
      act(() => {
        fireEvent.keyDown(readField(), { key: "Enter" });
        add2.click();
      });
      heldSend.answer(OPENED);
      await waitFor(() => {
        expect(readText()).toBe("");
      });
      expect(readSent(r2.calls, IDLE)).toEqual([{ text: "Go" }]);
      expect(readCommentWrites(r2.calls)).toEqual([]);
      cleanup();

      // Plans from fresh read when stale so message never exceeds 50 comments.
      const store3 = [A, B, C];
      const r3 = await renderComposer(
        { ...IDLE, reviewComments: store3 },
        { handlers: buildReviewCommentHandlers(IDLE.session.id, store3) },
      );
      const add3 = await screen.findByRole("button", { name: "Add 3 kept comments" });
      store3.push(
        ...Array.from({ length: 48 }, (_, index) =>
          keep(`01a23c00-0000-7000-8000-00000000b${String(100 + index)}`, 1, {
            state: "included",
          }),
        ),
      );
      await r3.queryClient.invalidateQueries({
        queryKey: queryKeys.reviewComments(IDLE.session.id),
        refetchType: "none",
      });
      await user.click(add3);
      await waitFor(() => {
        expect(
          screen.getByRole("group", { name: "Review comments in the next message" }).textContent,
        ).toContain("Review · 50 comments");
      });
      expect(readCommentWrites(r3.calls)).toEqual([
        [
          "POST",
          `/api/v1/sessions/${IDLE.session.id}/review-comments/include`,
          { commentIds: [A.id, B.id] },
        ],
      ]);
    });
  });

  it("blocks Send until chip writes and their follow-up list read settle", async () => {
    const user = userEvent.setup();
    const heldPatch = holdAnswer();
    const heldRead = holdAnswer();
    const store = [OWN, FOUND];
    const base = buildReviewCommentHandlers(IDLE.session.id, store);
    let holdReads = false;
    const { calls } = await renderComposer(WITH_COMMENTS, {
      handlers: {
        ...base,
        [`PATCH /api/v1/review-comments/${FOUND.id}`]: heldPatch.handler,
        [`GET ${COMMENTS_PATH}`]: (call) => {
          if (holdReads) return heldRead.handler();
          const handler = base[`GET ${COMMENTS_PATH}`]!;
          return typeof handler === "function" ? handler(call) : handler;
        },
      },
    });
    const send = screen.getByRole("button", { name: "Send" });

    holdReads = true;
    await user.click(await screen.findByRole("button", { name: "Take cart.ts:4 off the message" }));
    await waitFor(() => {
      expect(send.getAttribute("aria-disabled")).toBe("true");
    });
    await user.click(send);
    expect(readSent(calls, WITH_COMMENTS)).toEqual([]);

    const reopened = { ...FOUND, state: "open" as const, updatedAt: "2026-09-10T09:20:00.000Z" };
    store[1] = reopened;
    heldPatch.answer({ body: reopened });
    await waitFor(() => {
      expect(store[1]!.state).toBe("open");
    });
    // Still blocked until the list reread finishes.
    expect(send.getAttribute("aria-disabled")).toBe("true");

    holdReads = false;
    heldRead.answer({ body: { items: store } });
    await waitFor(() => {
      expect(send.getAttribute("aria-disabled")).toBeNull();
    });
    await user.click(send);
    await waitFor(() => {
      expect(readSent(calls, WITH_COMMENTS)).toEqual([
        { text: "", context: [{ kind: "reviewComment", commentId: OWN.id }] },
      ]);
    });
  });

  it("blocks Send while initial comments are loading or failing, and sends after Retry recovers", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    let failing = true;
    const { calls } = await renderComposer(WITH_COMMENTS, {
      handlers: {
        [`GET ${COMMENTS_PATH}`]: () =>
          failing
            ? { status: 503, body: buildErrorBody("unavailable", "The controller is busy.") }
            : { body: { items: [OWN, FOUND] } },
      },
    });
    await user.type(readField(), "Check these.");
    expect(screen.getByRole("button", { name: "Send" }).getAttribute("aria-disabled")).toBe("true");
    await user.keyboard("{Enter}");
    expect(readSent(calls, WITH_COMMENTS)).toEqual([]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    const alert = await screen.findByText(/Could not read this thread's review comments/);
    expect(alert.closest('[role="alert"]')?.textContent).toContain("so the message waits");

    failing = false;
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByRole("group", { name: "Review comments in the next message" });
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => {
      expect(readSent(calls, WITH_COMMENTS)).toEqual([
        {
          text: "Check these.",
          context: [
            { kind: "reviewComment", commentId: OWN.id },
            { kind: "reviewComment", commentId: FOUND.id },
          ],
        },
      ]);
    });
  });

  it("clears sent chips immediately, holds next Send until post-send reread answers (including across remount and Retry)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    const input = holdAnswer();
    let reads = 0;
    let failing = true;
    const { calls } = await renderComposer(WITH_COMMENTS, {
      leavable: true,
      handlers: {
        [buildInputOperation(WITH_COMMENTS)]: input.handler,
        [`GET ${COMMENTS_PATH}`]: () => {
          reads += 1;
          if (reads === 1) return { body: { items: [OWN, FOUND] } };
          return failing
            ? { status: 503, body: buildErrorBody("unavailable", "The controller is busy.") }
            : { body: { items: [{ ...OWN, state: "sent" }, FOUND] } };
        },
      },
    });

    await screen.findByRole("group", { name: "Review comments in the next message" });
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => {
      expect(readSent(calls, WITH_COMMENTS)).toHaveLength(1);
    });
    // Leave before send answers, come back while reread is running/failing.
    await user.click(screen.getByRole("button", { name: "Leave the thread" }));
    await act(async () => {
      input.answer(OPENED);
      await vi.advanceTimersByTimeAsync(20);
    });
    await user.click(screen.getByRole("button", { name: "Come back" }));
    expect(screen.queryByRole("group", { name: "Review comments in the next message" })).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    await screen.findByText(/Could not read this thread's review comments/);
    await user.type(readField(), "And this.");
    expect(screen.getByRole("button", { name: "Send" }).getAttribute("aria-disabled")).toBe("true");
    await user.keyboard("{Enter}");
    expect(readSent(calls, WITH_COMMENTS)).toHaveLength(1);

    failing = false;
    await user.click(screen.getByRole("button", { name: "Retry" }));
    const chips = await screen.findByRole("group", { name: "Review comments in the next message" });
    expect(within(chips).getByText("cart.ts:4")).not.toBeNull();
    await user.click(screen.getByRole("button", { name: "Send" }));
    input.answer(OPENED);
    await waitFor(() => {
      expect(readSent(calls, WITH_COMMENTS).at(-1)).toEqual({
        text: "And this.",
        context: [{ kind: "reviewComment", commentId: FOUND.id }],
      });
    });
  });
});

describe("editing queued messages in the composer", () => {
  it("pauses on click or pencil, preserves the stashed draft, saves with paused: false, and supports ArrowUp and Esc", async () => {
    const user = userEvent.setup();
    const queuedThread = THREAD_FIXTURES.queued;
    const [older, newer] = queuedThread.inputs;
    let items = [newer!, older!];
    const patches: { readonly path: string; readonly body: unknown }[] = [];
    const base = `/api/v1/sessions/${queuedThread.session.id}/inputs`;

    await renderComposer(queuedThread, {
      handlers: {
        [`GET ${base}`]: () => ({ body: { items } }),
        [`PATCH ${base}/${older!.id}`]: (call) => {
          patches.push({ path: call.path, body: call.body });
          const body = call.body as { text?: string; attachments?: string[]; paused?: boolean };
          items = items.map((item) =>
            item.id === older!.id
              ? {
                  ...item,
                  text: body.text ?? item.text,
                  paused: body.paused ?? item.paused,
                }
              : item,
          );
          return { body: items.find((item) => item.id === older!.id) };
        },
        [`PATCH ${base}/${newer!.id}`]: (call) => {
          patches.push({ path: call.path, body: call.body });
          const body = call.body as { text?: string; attachments?: string[]; paused?: boolean };
          items = items.map((item) =>
            item.id === newer!.id
              ? {
                  ...item,
                  text: body.text ?? item.text,
                  paused: body.paused ?? item.paused,
                }
              : item,
          );
          return { body: items.find((item) => item.id === newer!.id) };
        },
      },
    });

    // Type a Message Draft first; editing a queued message must stash and restore it.
    const field = screen.getByRole("textbox", { name: "Message" });
    await user.type(field, "Keep this draft");

    // Click the older queued row's text to open it in the composer (pausing first).
    await user.click(screen.getByRole("button", { name: older!.text }));
    await screen.findByText("Editing queued message");
    expect(patches.at(-1)).toEqual({ path: `${base}/${older!.id}`, body: { paused: true } });
    expect(readFieldText(field)).toBe(older!.text);
    expect(screen.getByText(/Draft kept/)).toBeTruthy();

    // Edit text and save: sends text + attachments + paused: false, restores draft.
    await user.type(field, " updated");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(screen.queryByText("Editing queued message")).toBeNull();
    });
    expect(patches.at(-1)).toEqual({
      path: `${base}/${older!.id}`,
      body: { text: `${older!.text} updated`, attachments: [], paused: false },
    });
    expect(readFieldText(field)).toBe("Keep this draft");
    expect(screen.getByText(`${older!.text} updated`)).toBeTruthy();

    // Clear the draft, press ArrowUp -> opens the newest queued message;
    // saving with no changes sends only `{ paused: false }` to preserve the original actor,
    // and Edit is unavailable on other rows while one edit is open.
    await user.clear(field);
    await user.keyboard("{ArrowUp}");
    await screen.findByText("Editing queued message");
    expect(patches.at(-1)).toEqual({ path: `${base}/${newer!.id}`, body: { paused: true } });
    expect(readFieldText(field)).toBe(newer!.text);
    expect(screen.queryByRole("button", { name: "Edit queued message" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(screen.queryByText("Editing queued message")).toBeNull();
    });
    expect(patches.at(-1)).toEqual({ path: `${base}/${newer!.id}`, body: { paused: false } });

    // Re-open with ArrowUp, then Esc cancels & unpauses.
    await user.click(field);
    await user.keyboard("{ArrowUp}");
    await screen.findByText("Editing queued message");
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByText("Editing queued message")).toBeNull();
    });
    expect(patches.at(-1)).toEqual({ path: `${base}/${newer!.id}`, body: { paused: false } });
    expect(readFieldText(field)).toBe("");
  });
});
