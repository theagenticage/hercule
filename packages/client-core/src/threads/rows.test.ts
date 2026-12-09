/**
 * Tests `buildThreadRows(sessions, mode, runners)`, which turns sessions into
 * the rows the sidebar and All sessions render, most recently active first.
 */
import { describe, expect, it } from "vitest";
import type { Runner, Session, SessionStatus } from "@hercule/contract";
import { buildProviderAccount, buildSnapshot, ANTHROPIC_IDENTITY } from "../providers.testing";
import { buildThreadRows } from "./rows";
import { buildRunner } from "./workspaces.testing";

/** The account whose catalog gives rows their model names. It offers two models. */
const CLAUDE = buildProviderAccount(ANTHROPIC_IDENTITY, [
  buildSnapshot({
    models: [
      {
        slug: "default",
        name: "Default (recommended)",
        imageInput: { maxBytes: null },
        options: [],
      },
      { slug: "claude-opus-5", name: "Claude Opus 5", imageInput: { maxBytes: null }, options: [] },
    ],
  }),
]);

type Mark = "working" | "idle" | "exited";

const BASE: Session = {
  id: "s0",
  title: "Fix the login bug",
  kind: "thread",
  role: null,
  status: "idle",
  resumable: false,
  resumeHeld: false,
  toolCalls: 0,
  permissionProfileId: "profile-unrestricted",
  agentId: null,
  conversationId: null,
  runId: null,
  stepId: null,
  providerAccountId: ANTHROPIC_IDENTITY.id,
  harnessId: ANTHROPIC_IDENTITY.harnessId,
  runnerId: "runner-1",
  workspaceId: null,
  projectId: null,
  requestedAccessMode: "approval-required",
  accessMode: "approval-required",
  nativeSessionId: null,
  modelSelection: { model: "claude-sonnet-5", options: {} },
  parentSessionId: null,
  openRequests: [],
  openPermissionRequests: [],
  createdAt: "2026-09-08T09:00:00.000Z",
  startedAt: "2026-09-08T09:00:01.000Z",
  exitedAt: null,
  lastActivityAt: "2026-09-08T09:05:00.000Z",
  unenforced: [],
  subagentCounts: { total: 0, running: 0 },
  mcpServers: [],
};

const buildSession = (overrides: Partial<Session> & { id: string }): Session => ({
  ...BASE,
  ...overrides,
});

describe("buildThreadRows", () => {
  it("maps session status and resumability to marks, passes title and activityAt, and marks queued/offline ends", () => {
    const statusMarks: readonly (readonly [SessionStatus, Mark])[] = [
      ["busy", "working"],
      ["starting", "working"],
      ["queued", "working"],
      ["idle", "idle"],
      ["exited", "exited"],
    ];
    for (const [status, mark] of statusMarks) {
      const rows = buildThreadRows([buildSession({ id: "s1", status })], "plain", []);
      expect(rows[0], status).toMatchObject({ id: "s1", mark });
    }

    const resumable = buildThreadRows(
      [buildSession({ id: "s1", status: "exited", resumable: true, nativeSessionId: "n" })],
      "plain",
      [],
    );
    expect(resumable[0]).toMatchObject({ id: "s1", mark: "idle" });

    const gone = buildThreadRows(
      [buildSession({ id: "s2", status: "exited", resumable: false })],
      "plain",
      [],
    );
    expect(gone[0]).toMatchObject({ id: "s2", mark: "exited" });

    const basic = buildThreadRows(
      [
        buildSession({
          id: "s1",
          title: "Fix the login bug",
          lastActivityAt: "2026-09-08T09:05:00.000Z",
        }),
      ],
      "plain",
      [],
    );
    expect(basic[0]).toMatchObject({
      id: "s1",
      title: "Fix the login bug",
      activityAt: "2026-09-08T09:05:00.000Z",
    });

    const offline: Runner = { ...buildRunner("runner-2", "moss"), connectivity: "offline" };
    const endRows = buildThreadRows(
      [
        buildSession({
          id: "queued",
          status: "queued",
          lastActivityAt: "2026-09-08T11:00:00.000Z",
        }),
        buildSession({ id: "busy", status: "busy", lastActivityAt: "2026-09-08T10:00:00.000Z" }),
        buildSession({ id: "away", status: "busy", runnerId: "runner-2" }),
      ],
      "plain",
      [offline],
    );
    expect(endRows.map((row) => [row.id, row.end])).toEqual([
      ["queued", { kind: "word", word: "queued" }],
      ["busy", { kind: "mark", mark: "working" }],
      ["away", { kind: "word", word: "offline" }],
    ]);
  });

  it("formats secondLine from the model catalog in meta mode and omits it in plain mode", () => {
    const metaCases = [
      ["claude-opus-5", "Claude Opus 5"],
      ["default", "Default (recommended)"],
      ["claude-opus-4-8", "claude-opus-4-8"],
    ] as const;
    for (const [model, expected] of metaCases) {
      const rows = buildThreadRows(
        [
          buildSession({
            id: "s1",
            providerAccountId: CLAUDE.id,
            modelSelection: { model, options: {} },
          }),
        ],
        "meta",
        [],
        [CLAUDE],
      );
      expect(rows[0]!.secondLine, model).toBe(expected);
    }

    const plain = buildThreadRows(
      [buildSession({ id: "s1", modelSelection: { model: "claude-opus-5", options: {} } })],
      "plain",
      [],
    );
    expect(plain[0]!.secondLine).toBeNull();
  });

  it("sorts rows by lastActivityAt descending with deterministic session id tie-breaking", () => {
    const older = buildSession({ id: "older", lastActivityAt: "2026-09-08T09:00:00.000Z" });
    const newest = buildSession({ id: "newest", lastActivityAt: "2026-09-08T11:00:00.000Z" });
    const middle = buildSession({ id: "middle", lastActivityAt: "2026-09-08T10:00:00.000Z" });
    expect(buildThreadRows([older, newest, middle], "plain", []).map((row) => row.id)).toEqual([
      "newest",
      "middle",
      "older",
    ]);

    const at = "2026-09-08T09:00:00.000Z";
    const tied = ["s-c", "s-a", "s-b"].map((id) => buildSession({ id, lastActivityAt: at }));
    expect(buildThreadRows(tied, "plain", []).map((row) => row.id)).toEqual(["s-a", "s-b", "s-c"]);
    expect(buildThreadRows(tied.toReversed(), "plain", []).map((row) => row.id)).toEqual([
      "s-a",
      "s-b",
      "s-c",
    ]);
  });
});
