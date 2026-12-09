/**
 * Tests `RequestDock` against the stubbed controller: approval cards and diffs,
 * approval keyboard/focus shortcuts, in-flight/accepted/error states,
 * single/multi/async/secret question flows, composerBelow routing, draft
 * displacement, length limits, and `useSendAnswers` deduplication.
 */
import { describe, expect, it } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { buildApprovalCard, formatDescribeLine, queryKeys } from "@hercule/client-core";
import type { OpenRequest, QuestionAnswers } from "@hercule/contract";
import {
  buildErrorBody,
  FIXTURE_THREAD_IDS,
  holdAnswer,
  THREAD_FIXTURES,
  type Answer,
  type Call,
  type Handler,
} from "../../app/testing";
import { buildLook } from "../../faces";
import { renderThreadPart } from "../thread/testing";
import { useRequestDraft, useSendAnswers } from "../../app/request-drafts";
import { RequestDock } from "./dock";

const COMMAND: OpenRequest = {
  requestId: "req-1",
  itemId: "tool-1",
  kind: "command_approval",
  decisions: ["allow", "allow_always", "deny", "cancel"],
  detail: { command: "git push" },
};

const RESPOND_TO_APPROVAL_REQUEST = `POST /api/v1/sessions/${FIXTURE_THREAD_IDS.runbook}/respond-to-approval-request`;
const RESPOND_TO_QUESTION = `POST /api/v1/sessions/${FIXTURE_THREAD_IDS.runbook}/respond-to-question`;
const ACCEPTED: Answer = { body: THREAD_FIXTURES.waiting.session };

interface DockPlace {
  readonly composerBelow?: boolean;
  readonly messageDraftKey?: string;
}

const renderDock = (
  request: OpenRequest,
  respond: Handler = ACCEPTED,
  { composerBelow = false, messageDraftKey }: DockPlace = {},
) =>
  renderThreadPart(
    ({ sessionId }) => (
      <>
        <button type="button">Outside</button>
        <RequestDock
          sessionId={sessionId}
          look={buildLook(sessionId)}
          request={request}
          composerBelow={composerBelow}
          messageDraftKey={messageDraftKey ?? sessionId}
        />
      </>
    ),
    {
      thread: THREAD_FIXTURES.waiting,
      handlers: { [RESPOND_TO_APPROVAL_REQUEST]: respond, [RESPOND_TO_QUESTION]: respond },
    },
  );

const readDecisions = (calls: readonly Call[]): readonly unknown[] =>
  calls
    .filter((call) => `${call.method} ${call.path}` === RESPOND_TO_APPROVAL_REQUEST)
    .map((call) => (call.body as { readonly decision: unknown }).decision);

const readBodies = (calls: readonly Call[]): readonly unknown[] =>
  calls
    .filter((call) =>
      [RESPOND_TO_QUESTION, RESPOND_TO_APPROVAL_REQUEST].includes(`${call.method} ${call.path}`),
    )
    .map((call) => call.body);

const readDock = (title = "Run this command?"): HTMLElement =>
  screen.getByRole("group", { name: title });

const readQuestionDock = (): HTMLElement =>
  screen.getByRole("group", { name: /^The agent needs (an answer|answers)\.$/ });

const focus = (element: HTMLElement): void => {
  act(() => {
    element.focus();
  });
};

type Question = Extract<OpenRequest, { kind: "question" }>["detail"]["questions"][number];

const STORAGE: Question = {
  question: "Which storage should drafts use?",
  header: "Storage",
  options: [
    { label: "localStorage", description: "small and synchronous" },
    { label: "IndexedDB", description: "large and asynchronous" },
  ],
  multiSelect: false,
};

const FEATURES: Question = {
  question: "Which features should ship?",
  header: "Features",
  options: [
    { label: "Sync", description: "" },
    { label: "Search", description: "" },
  ],
  multiSelect: true,
};

const QUESTIONS: OpenRequest = {
  requestId: "req-2",
  itemId: "tool-2",
  kind: "question",
  detail: { questions: [STORAGE, FEATURES] },
};

const ONE_QUESTION: OpenRequest = { ...QUESTIONS, detail: { questions: [STORAGE] } };
const SECRET_QUESTION: OpenRequest = {
  ...QUESTIONS,
  detail: { questions: [{ ...STORAGE, header: "Token", options: [], secret: true }] },
};
const ASYNC_QUESTIONS: OpenRequest = { ...QUESTIONS, async: true };
const FOLDED_ROW = "The agent asked 2 questions. It keeps working.";
const BOTH_ANSWERS = { requestId: "req-2", answers: { Storage: "IndexedDB", Features: ["Sync"] } };

const findChoice = (role: "radio" | "checkbox", label: string): HTMLElement =>
  within(readQuestionDock()).getByRole(role, { name: (name) => name.startsWith(label) });
const readOwnAnswer = (): HTMLElement =>
  within(readQuestionDock()).getByLabelText("Your own answer");
const readSend = (): HTMLElement =>
  within(readQuestionDock()).getByRole("button", { name: "Send answers" });
const readButton = (name: string): HTMLElement =>
  within(readQuestionDock()).getByRole("button", { name });
const isLocked = (element: HTMLElement): boolean =>
  (element as HTMLInputElement | HTMLButtonElement).disabled === true ||
  element.getAttribute("aria-disabled") === "true";
const queryDockText = (text: string | RegExp): HTMLElement | null =>
  within(readQuestionDock()).queryByText(text, { ignore: ".dock-mini *" });

const renderDockWithComposerSender = (
  request: OpenRequest,
  respond: Handler,
  answers: QuestionAnswers,
  place: DockPlace,
) =>
  renderThreadPart(
    ({ sessionId }) => {
      const send = useSendAnswers(sessionId);
      const [draft] = useRequestDraft(sessionId, request.requestId);
      return (
        <>
          <button
            type="button"
            onClick={() => {
              send(request.requestId, answers);
            }}
          >
            Send from the composer
          </button>
          <output aria-label="Failure in the draft">{draft.failure}</output>
          <RequestDock
            sessionId={sessionId}
            look={buildLook(sessionId)}
            request={request}
            composerBelow={place.composerBelow ?? false}
            messageDraftKey={sessionId}
          />
        </>
      );
    },
    {
      thread: THREAD_FIXTURES.waiting,
      handlers: { [RESPOND_TO_QUESTION]: respond },
    },
  );

describe("RequestDock approvals", () => {
  it("renders approval titles, subjects, ledger rows with keys, proposed diffs, and never steals focus", async () => {
    // Command approval: ledger rows, keys, aria-labels, and focus stays on body.
    await renderDock(COMMAND);
    expect(document.activeElement).toBe(document.body);
    const cmdDock = readDock("Run this command?");
    expect([...cmdDock.querySelectorAll("code")].map((c) => c.textContent)).toEqual(["git push"]);
    const keys = { allow: "↩", allow_always: "⌥↩", deny: "esc", cancel: undefined };
    for (const row of buildApprovalCard(COMMAND).rows) {
      const answer = within(cmdDock).getByRole("button", {
        name: row.label,
        description: formatDescribeLine(row.describeLine),
      });
      expect(answer.querySelector("kbd")?.textContent).toBe(keys[row.id]);
    }
    expect(
      within(cmdDock)
        .getAllByRole("button")
        .map((a) => a.getAttribute("aria-label")),
    ).toEqual(["Allow", "Allow always", "Deny", "Cancel"]);
    cleanup();

    // Other approval kinds wire client-core title and subject.
    const variants: ReadonlyArray<readonly [OpenRequest, string, readonly string[]]> = [
      [
        { ...COMMAND, kind: "file_change_approval", detail: { paths: ["src/auth.ts"] } },
        "Change this file?",
        ["src/auth.ts"],
      ],
      [{ ...COMMAND, kind: "file_read_approval", detail: { paths: [] } }, "Read files?", []],
      [
        { ...COMMAND, kind: "tool_approval", detail: { toolName: "WebFetch" } },
        "Run WebFetch?",
        [],
      ],
    ];
    for (const [req, title, subject] of variants) {
      await renderDock(req);
      expect([...readDock(title).querySelectorAll("code")].map((c) => c.textContent)).toEqual(
        subject,
      );
      cleanup();
    }

    // Proposed edit diffs with removed/added/CR markers and notices.
    await renderDock({
      ...COMMAND,
      kind: "file_change_approval",
      detail: {
        paths: ["src/auth.ts", "notes.md"],
        changes: [
          {
            path: "src/auth.ts",
            oldText: "const a = 1;\nexport { a };",
            newText: "const a = 2;\nexport { a };",
            replaceAll: true,
          },
          { path: "notes.md", newText: "# Notes ␍\r\n" },
        ],
        changesTruncated: true,
      },
    });
    const diffDock = readDock("Change these files?");
    expect(diffDock.querySelectorAll("code")).toHaveLength(0);
    const read = (path: string) =>
      [...within(diffDock).getByText(path).parentElement!.querySelectorAll("[data-kind]")].map(
        (line) => `${line.getAttribute("data-kind")!} ${line.textContent.slice(1)}`,
      );
    expect(read("src/auth.ts")).toEqual([
      "removed const a = 1;",
      "added const a = 2;",
      "context export { a };",
    ]);
    expect(read("notes.md")).toEqual(["added # Notes ␍␍"]);
    expect(within(diffDock).getAllByRole("img", { name: "Removed" })).toHaveLength(1);
    expect(within(diffDock).getAllByRole("img", { name: "Added" })).toHaveLength(2);
    expect(within(diffDock).getAllByRole("img", { name: "carriage return" })).toHaveLength(1);
    expect(within(diffDock).getByText("Replaces every match in the file.")).toBeDefined();
    expect(within(diffDock).getByText("Only part of the change is shown.")).toBeDefined();
  });

  it("handles approval keyboard shortcuts (Enter, Alt+Enter, Escape), focused buttons, unoffered decisions, and outside focus", async () => {
    const user = userEvent.setup();

    // Outside focus ignored; Enter on dock sends allow.
    const allow = await renderDock(COMMAND);
    focus(screen.getByRole("button", { name: "Outside" }));
    await user.keyboard("{Enter}{Escape}{Alt>}{Enter}{/Alt}");
    focus(readDock());
    await user.keyboard("{Enter}");
    await waitFor(() => {
      expect(readDecisions(allow.calls)).toEqual(["allow"]);
    });
    expect(
      allow.calls.find((c) => `${c.method} ${c.path}` === RESPOND_TO_APPROVAL_REQUEST)?.body,
    ).toEqual({ requestId: "req-1", decision: "allow" });
    cleanup();

    // Alt+Enter on focused Deny cancels default button click and sends only allow_always.
    const always = await renderDock(COMMAND);
    const denyBtn = within(readDock()).getByRole("button", { name: "Deny" });
    focus(denyBtn);
    expect(fireEvent.keyDown(denyBtn, { key: "Enter", altKey: true })).toBe(false);
    await waitFor(() => {
      expect(always.queryClient.isMutating()).toBe(0);
    });
    expect(readDecisions(always.calls)).toEqual(["allow_always"]);
    cleanup();

    // Escape from inside dock denies; Enter on focused Deny denies.
    const esc = await renderDock(COMMAND);
    focus(within(readDock()).getByRole("button", { name: "Allow always" }));
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(readDecisions(esc.calls)).toEqual(["deny"]);
    });
    cleanup();

    const focusedDeny = await renderDock(COMMAND);
    focus(within(readDock()).getByRole("button", { name: "Deny" }));
    await user.keyboard("{Enter}");
    await waitFor(() => {
      expect(readDecisions(focusedDeny.calls)).toEqual(["deny"]);
    });
    cleanup();

    // Unoffered decision shortcut is ignored.
    const limited = await renderDock({ ...COMMAND, decisions: ["allow", "deny"] });
    focus(readDock());
    await user.keyboard("{Alt>}{Enter}{/Alt}");
    await user.keyboard("{Enter}");
    await waitFor(() => {
      expect(readDecisions(limited.calls)).toEqual(["allow"]);
    });
  });

  it("locks answers while in-flight and after acceptance, and shows alert + unlocks on refusal (even without cached session)", async () => {
    const user = userEvent.setup();

    // In-flight locks all answers; refusal shows alert and unlocks for retry.
    const held = holdAnswer();
    const answers: Answer[] = [];
    const first = await renderDock(COMMAND, () =>
      answers.length > 0 ? answers.shift()! : held.handler(),
    );
    focus(readDock());
    await user.keyboard("{Enter}");
    await waitFor(() => {
      expect(readDecisions(first.calls)).toEqual(["allow"]);
    });
    for (const answer of within(readDock()).getAllByRole("button")) {
      expect(answer.getAttribute("aria-disabled")).toBe("true");
    }
    await user.keyboard("{Escape}{Alt>}{Enter}{/Alt}");
    await user.click(within(readDock()).getByRole("button", { name: "Deny" }));

    answers.push(ACCEPTED);
    held.answer({
      status: 409,
      body: buildErrorBody("invalid_state", "The request is no longer open."),
    });
    expect((await screen.findByRole("alert")).textContent).toBe("The request is no longer open.");
    for (const answer of within(readDock()).getAllByRole("button")) {
      expect(answer.getAttribute("aria-disabled")).toBeNull();
    }
    focus(readDock());
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(readDecisions(first.calls)).toEqual(["allow", "deny"]);
    });
    // Accepted answer stays locked.
    for (const answer of within(readDock()).getAllByRole("button")) {
      expect(answer.getAttribute("aria-disabled")).toBe("true");
    }
    cleanup();

    // Refusal with session absent from cache still unlocks.
    const held2 = holdAnswer();
    const noCache = await renderDock(COMMAND, held2.handler);
    noCache.queryClient.removeQueries({ queryKey: queryKeys.session(FIXTURE_THREAD_IDS.runbook) });
    await user.click(within(readDock()).getByRole("button", { name: "Allow" }));
    held2.answer({ status: 409, body: buildErrorBody("invalid_state", "Try again.") });
    await screen.findByRole("alert");
    for (const answer of within(readDock()).getAllByRole("button")) {
      expect(answer.getAttribute("aria-disabled")).toBeNull();
    }
  });
});

describe("RequestDock questions", () => {
  it("steps through multi-question and single-question flows, submits trimmed answers, locks after send, and preserves answers on error", async () => {
    const user = userEvent.setup();

    // Lone question: no progress label, no Next, Send locked until non-blank answer, no approval buttons.
    const lone = await renderDock(ONE_QUESTION);
    expect(queryDockText(/\b1 of 1\b/)).toBeNull();
    expect(within(readQuestionDock()).queryByRole("button", { name: "Next" })).toBeNull();
    for (const name of ["Allow", "Deny", "Cancel"]) {
      expect(within(readQuestionDock()).queryByRole("button", { name })).toBeNull();
    }
    expect(readOwnAnswer().getAttribute("type")).toBe("text");
    expect(isLocked(readSend())).toBe(true);
    await user.type(readOwnAnswer(), "   ");
    expect(isLocked(readSend())).toBe(true);
    await user.click(findChoice("radio", "IndexedDB"));
    expect(isLocked(readSend())).toBe(false);
    await user.click(readSend());
    await waitFor(() => {
      expect(lone.queryClient.isMutating()).toBe(0);
    });
    expect(isLocked(findChoice("radio", "localStorage"))).toBe(true);
    expect(isLocked(readOwnAnswer())).toBe(true);
    expect(isLocked(readSend())).toBe(true);
    cleanup();

    // Multi-question with Previous navigation, error recovery, and trimmed multiSelect + own answer.
    const replies: Answer[] = [
      {
        status: 409,
        body: buildErrorBody("invalid_state", "The harness did not take the answer."),
      },
      ACCEPTED,
    ];
    const multi = await renderDock(QUESTIONS, () => replies.shift()!);
    expect(queryDockText("Question 1 of 2")).not.toBeNull();
    expect(within(readQuestionDock()).queryByRole("button", { name: "Previous" })).toBeNull();
    await user.click(findChoice("radio", "localStorage"));
    await user.click(readButton("Next"));

    expect(queryDockText("Question 2 of 2")).not.toBeNull();
    expect(isLocked(readSend())).toBe(true);
    expect(isLocked(readButton("Previous"))).toBe(false);
    await user.click(readButton("Previous"));
    expect((findChoice("radio", "localStorage") as HTMLInputElement).checked).toBe(true);
    await user.click(readButton("Next"));

    await user.click(findChoice("checkbox", "Sync"));
    await user.click(findChoice("checkbox", "Search"));
    await user.type(readOwnAnswer(), " Offline mode ");
    await user.click(readSend());

    expect((await screen.findByRole("alert")).textContent).toBe(
      "The harness did not take the answer.",
    );
    expect(isLocked(readSend())).toBe(false);
    expect((findChoice("checkbox", "Sync") as HTMLInputElement).checked).toBe(true);
    expect((readOwnAnswer() as HTMLInputElement).value).toBe(" Offline mode ");

    await user.click(readSend());
    await waitFor(() => {
      expect(readBodies(multi.calls)).toHaveLength(2);
    });
    expect(readBodies(multi.calls)[1]).toEqual({
      requestId: "req-2",
      answers: { Storage: "localStorage", Features: ["Sync", "Search", "Offline mode"] },
    });
    expect(isLocked(readButton("Previous"))).toBe(true);
  });

  it("handles question keyboard shortcuts (Enter, Meta+Enter, Escape, IME Enter) and optionless questions", async () => {
    const user = userEvent.setup();

    // Unanswered Enter, IME Enter, and Escape do nothing; Enter/Meta+Enter advance; Meta+Enter prevents default.
    const first = await renderDock(QUESTIONS);
    focus(readQuestionDock());
    await user.keyboard("{Enter}");
    expect(queryDockText("Question 1 of 2")).not.toBeNull();
    await user.keyboard("{Escape}");
    await user.type(readOwnAnswer(), "にほんご");
    expect(fireEvent.keyDown(readOwnAnswer(), { key: "Enter", isComposing: true })).toBe(true);
    expect(queryDockText("Question 1 of 2")).not.toBeNull();

    // Meta+Enter on own-answer field advances and cancels default.
    expect(fireEvent.keyDown(readOwnAnswer(), { key: "Enter", metaKey: true })).toBe(false);
    expect(queryDockText("Question 2 of 2")).not.toBeNull();
    expect(readBodies(first.calls)).toEqual([]);

    // Go back, test Meta+Enter on focused Next button.
    await user.click(readButton("Previous"));
    expect(fireEvent.keyDown(readButton("Next"), { key: "Enter", metaKey: true })).toBe(false);
    expect(queryDockText("Question 2 of 2")).not.toBeNull();
    cleanup();

    // Clicking a radio choice + Enter advances; Enter on last question sends trimmed own answer.
    const second = await renderDock(QUESTIONS);
    await user.click(findChoice("radio", "IndexedDB"));
    await user.keyboard("{Enter}");
    expect(queryDockText("Question 2 of 2")).not.toBeNull();
    await user.type(readOwnAnswer(), "  custom ");
    await user.keyboard("{Enter}");
    await waitFor(() => {
      expect(readBodies(second.calls)).toEqual([
        { requestId: "req-2", answers: { Storage: "IndexedDB", Features: ["custom"] } },
      ]);
    });
    cleanup();

    // Optionless question answered with own text.
    const optionless = await renderDock({
      ...QUESTIONS,
      detail: { questions: [{ ...STORAGE, options: [] }] },
    });
    expect(within(readQuestionDock()).queryAllByRole("radio")).toEqual([]);
    await user.type(readOwnAnswer(), "a sqlite file");
    await user.click(readSend());
    await waitFor(() => {
      expect(readBodies(optionless.calls)).toEqual([
        { requestId: "req-2", answers: { Storage: "a sqlite file" } },
      ]);
    });
  });

  it("handles composerBelow field hiding, secret password masking and warning, and failure routing", async () => {
    const user = userEvent.setup();

    // composerBelow hides field and step buttons but keeps picks.
    await renderDock(QUESTIONS, ACCEPTED, { composerBelow: true });
    expect(within(readQuestionDock()).queryByLabelText("Your own answer")).toBeNull();
    for (const name of ["Next", "Send answers", "Previous"]) {
      expect(within(readQuestionDock()).queryByRole("button", { name })).toBeNull();
    }
    await user.click(findChoice("radio", "IndexedDB"));
    expect((findChoice("radio", "IndexedDB") as HTMLInputElement).checked).toBe(true);
    cleanup();

    // Secret question keeps password-masked field, warning, and Send even with composerBelow.
    const secret = await renderDock(SECRET_QUESTION, ACCEPTED, { composerBelow: true });
    expect(
      queryDockText(
        "The agent asked to keep this answer secret. It is stored in the thread like any other answer.",
      ),
    ).not.toBeNull();
    const field = readOwnAnswer();
    expect(field.getAttribute("type")).toBe("password");
    await user.type(field, "hunter2");
    await user.click(readSend());
    await waitFor(() => {
      expect(readBodies(secret.calls)).toEqual([
        { requestId: "req-2", answers: { Token: "hunter2" } },
      ]);
    });
    cleanup();

    // Failure routing: with composerBelow goes to draft (no alert); without composerBelow shows alert.
    const failResp: Answer = {
      status: 409,
      body: buildErrorBody("invalid_state", "The harness did not take the answer."),
    };
    const draftErr = await renderDockWithComposerSender(
      ONE_QUESTION,
      failResp,
      { Storage: "IndexedDB" },
      { composerBelow: true },
    );
    await user.click(screen.getByRole("button", { name: "Send from the composer" }));
    await waitFor(() => {
      expect(draftErr.queryClient.isMutating()).toBe(0);
    });
    expect(screen.getByLabelText("Failure in the draft").textContent).toBe(
      "The harness did not take the answer.",
    );
    expect(screen.queryByRole("alert")).toBeNull();
    cleanup();

    const alertErr = await renderDockWithComposerSender(
      ONE_QUESTION,
      failResp,
      { Storage: "IndexedDB" },
      { composerBelow: false },
    );
    await user.click(screen.getByRole("button", { name: "Send from the composer" }));
    await waitFor(() => {
      expect(alertErr.queryClient.isMutating()).toBe(0);
    });
    expect((await screen.findByRole("alert")).textContent).toBe(
      "The harness did not take the answer.",
    );
  });

  it("handles async questions: starts folded, toggles Answer/Later preserving picks, ignores folded keys, and handles async secret", async () => {
    const user = userEvent.setup();

    // Blocking question has no Answer/Later.
    await renderDock(QUESTIONS);
    expect(within(readQuestionDock()).queryByRole("button", { name: "Later" })).toBeNull();
    expect(within(readQuestionDock()).queryByRole("button", { name: "Answer" })).toBeNull();
    cleanup();

    // Async question starts folded; Enter/Meta+Enter while folded do nothing (Meta+Enter prevents default).
    const asyncDock = await renderDock(ASYNC_QUESTIONS);
    const folded = readDock(FOLDED_ROW);
    expect(within(folded).getByRole("button", { name: "Answer" })).toBeTruthy();
    expect(within(folded).queryAllByRole("radio")).toEqual([]);
    focus(folded);
    await user.keyboard("{Enter}");
    expect(fireEvent.keyDown(folded, { key: "Enter", metaKey: true })).toBe(false);

    // Open -> pick -> Next -> pick -> Later -> reopen preserves step & picks -> send.
    await user.click(within(folded).getByRole("button", { name: "Answer" }));
    await user.click(findChoice("radio", "IndexedDB"));
    await user.click(readButton("Next"));
    await user.click(findChoice("checkbox", "Sync"));
    await user.click(readButton("Later"));
    expect(within(readDock(FOLDED_ROW)).queryAllByRole("checkbox")).toEqual([]);

    await user.click(within(readDock(FOLDED_ROW)).getByRole("button", { name: "Answer" }));
    expect(queryDockText("Question 2 of 2")).not.toBeNull();
    expect((findChoice("checkbox", "Sync") as HTMLInputElement).checked).toBe(true);
    await user.click(readSend());
    await waitFor(() => {
      expect(readBodies(asyncDock.calls)).toEqual([BOTH_ANSWERS]);
    });
    cleanup();

    // Async secret question with composerBelow still answers in card.
    const asyncSecret = await renderDock({ ...SECRET_QUESTION, async: true }, ACCEPTED, {
      composerBelow: true,
    });
    await user.click(
      within(readDock("The agent asked a question. It keeps working.")).getByRole("button", {
        name: "Answer",
      }),
    );
    await user.type(readOwnAnswer(), "hunter2");
    await user.click(readSend());
    await waitFor(() => {
      expect(readBodies(asyncSecret.calls)).toEqual([
        { requestId: "req-2", answers: { Token: "hunter2" } },
      ]);
    });
  });

  it("moves displaced own-answer text to messageDraftKey on pick, enforces 4096-char limit, and deduplicates useSendAnswers per requestId", async () => {
    const user = userEvent.setup();

    // Displaced text moves to given messageDraftKey.
    const displaced = await renderDock(QUESTIONS, ACCEPTED, { messageDraftKey: "assistant:a-1" });
    displaced.pendingSubmissions.writeText("assistant:a-1", "Half a message  ");
    await user.type(readOwnAnswer(), "a sqlite file");
    await user.click(findChoice("radio", "IndexedDB"));
    expect((readOwnAnswer() as HTMLInputElement).value).toBe("");
    expect(displaced.pendingSubmissions.read("assistant:a-1").message.text).toBe(
      "Half a message  \n\na sqlite file",
    );
    expect(displaced.pendingSubmissions.read(FIXTURE_THREAD_IDS.runbook).message.text).toBe("");
    cleanup();

    // >4096 chars shows notice and locks Send.
    await renderDock(ONE_QUESTION);
    fireEvent.change(readOwnAnswer(), { target: { value: "x".repeat(4097) } });
    expect(screen.getByText(/longer than 4,096 characters/)).toBeTruthy();
    expect(isLocked(readSend())).toBe(true);
    cleanup();

    // useSendAnswers deduplicates rapid calls for same requestId and sends different requestIds independently.
    const held = holdAnswer();
    const dedup = await renderThreadPart(
      ({ sessionId }) => {
        const send = useSendAnswers(sessionId);
        return (
          <button
            type="button"
            onClick={() => {
              send("req-2", { Storage: "IndexedDB" });
              send("req-2", { Storage: "IndexedDB" });
              send("req-3", { Storage: "localStorage" });
            }}
          >
            Send batch
          </button>
        );
      },
      { thread: THREAD_FIXTURES.waiting, handlers: { [RESPOND_TO_QUESTION]: held.handler } },
    );
    await user.click(screen.getByRole("button", { name: "Send batch" }));
    held.answer(ACCEPTED);
    await waitFor(() => {
      expect(readBodies(dedup.calls)).toEqual([
        { requestId: "req-2", answers: { Storage: "IndexedDB" } },
        { requestId: "req-3", answers: { Storage: "localStorage" } },
      ]);
    });
  });
});
