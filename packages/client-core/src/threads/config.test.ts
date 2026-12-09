/**
 * Tests `readThreadConfig(thread)`, which returns what the thread itself runs
 * with, and `holdsMessageContent(message)`, which decides whether a message
 * draft holds anything to send.
 */
import { describe, expect, it } from "vitest";
import type { Session } from "@hercule/contract";
import type { ShelfItem } from "../attachments/shelf";
import { holdsMessageContent, readThreadConfig, type ThreadConfig } from "./config";

const BASE: ThreadConfig = {
  providerAccountId: "a-anthropic",
  harnessId: "claude-code/claude-code",
  model: "claude-sonnet-5",
  accessMode: "approval-required",
  runnerId: "r-local",
  profileId: "p-unrestricted",
  options: { effort: "high" },
};

const SESSION: Session = {
  id: "s1",
  title: "Fix the login bug",
  kind: "thread",
  role: null,
  status: "idle",
  resumable: false,
  resumeHeld: false,
  toolCalls: 0,
  permissionProfileId: "p-unrestricted",
  agentId: null,
  conversationId: null,
  runId: null,
  stepId: null,
  providerAccountId: "a-anthropic",
  harnessId: "claude-code/claude-code",
  runnerId: "r-local",
  workspaceId: "w-1",
  projectId: null,
  requestedAccessMode: "full-access",
  accessMode: "approval-required",
  nativeSessionId: null,
  modelSelection: { model: "claude-sonnet-5", options: { effort: "high" } },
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

describe("config", () => {
  it("reads draft config directly and derives active thread config from session state", () => {
    expect(readThreadConfig({ kind: "draft", config: BASE })).toBe(BASE);
    expect(readThreadConfig({ kind: "active", session: SESSION })).toEqual({
      ...BASE,
      projectId: null,
      workspace: { kind: "existing", workspaceId: "w-1" },
    });
    expect(
      readThreadConfig({ kind: "active", session: { ...SESSION, workspaceId: null } }),
    ).toMatchObject({ workspace: { kind: "none" } });
  });

  it("checks whether a message draft holds non-blank text or attachments", () => {
    const IMAGE: ShelfItem = {
      key: "one",
      name: "one.png",
      sizeBytes: 1,
      file: Object.assign(new Blob(["x"]), { name: "one.png" }),
      status: "uploading",
    };

    const cases: readonly (readonly [string, string, readonly ShelfItem[], boolean])[] = [
      ["no text and no image", "", [], false],
      ["blank text", "  \n", [], false],
      ["text", "Also the tests", [], true],
      ["an image with no text", "", [IMAGE], true],
    ];
    for (const [label, text, attachments, holds] of cases) {
      expect(holdsMessageContent({ text, attachments }), label).toBe(holds);
    }
  });
});
