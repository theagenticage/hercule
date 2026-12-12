/**
 * Tests `findResumeBlockedReason(session, workspace)`, which returns why a
 * thread cannot take input, or `null` when it can.
 */
import { describe, expect, it } from "vitest";
import type { Session } from "@hercule/contract";
import { findResumeBlockedReason } from "@hercule/client-core";
import { buildWorkspace } from "@hercule/client-core/threads/testing";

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
  providerAccountId: "account-anthropic",
  harnessId: "claude-code/claude-code",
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

const buildSession = (overrides: Partial<Session>): Session => ({ ...BASE, ...overrides });

const READY = buildWorkspace({ id: "w0", status: "ready" });

describe("findResumeBlockedReason", () => {
  it("returns null for live or resumable sessions, even when a workspace is deleted", () => {
    expect(findResumeBlockedReason(buildSession({ status: "idle" }), READY)).toBeNull();
    expect(findResumeBlockedReason(buildSession({ status: "busy" }), READY)).toBeNull();

    const resumable = buildSession({ status: "exited", resumable: true, nativeSessionId: "n" });
    expect(findResumeBlockedReason(resumable, READY)).toBeNull();
    expect(
      findResumeBlockedReason(resumable, buildWorkspace({ id: "w0", status: "deleted" })),
    ).toBeNull();
  });

  it("reports archive, removed workspace, failed workspace, missing transcript, and retired runner in priority order", () => {
    const archived = { at: "2026-11-02T09:00:00.000Z", by: "user" } as const;
    expect(findResumeBlockedReason(buildSession({ status: "idle", archived }), READY)).toBe(
      "it is archived",
    );
    expect(
      findResumeBlockedReason(
        buildSession({ status: "exited", nativeSessionId: null, archived }),
        buildWorkspace({ id: "w0", status: "deleted" }),
      ),
    ).toBe("it is archived");

    const noTranscript = buildSession({
      status: "exited",
      resumable: false,
      nativeSessionId: null,
    });
    for (const status of ["deleted", "lost"] as const) {
      expect(
        findResumeBlockedReason(noTranscript, buildWorkspace({ id: "w0", status })),
        status,
      ).toBe("its workspace was removed");
    }
    expect(findResumeBlockedReason(noTranscript, READY)).toBe("its transcript is gone");
    expect(
      findResumeBlockedReason(noTranscript, buildWorkspace({ id: "w0", status: "failed" })),
    ).toBe("its workspace could not be made");

    const retired = buildSession({ status: "exited", resumable: false, nativeSessionId: "n" });
    expect(findResumeBlockedReason(retired, READY)).toBe("its runner was retired");
    expect(findResumeBlockedReason(retired, undefined)).toBe("its runner was retired");
  });
});
