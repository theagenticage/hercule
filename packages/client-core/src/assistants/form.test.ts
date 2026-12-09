/**
 * Tests the assistant form's five functions:
 * - `buildAssistantDraft(assistant)` fills the form from the stored assistant.
 * - `mergeAssistantEdits(assistant, edits, fields)` records an edit, and
 *   forgets one that is back at the stored value.
 * - `buildAssistantUpdate(assistant, draft)` returns only the fields the user
 *   changed, so a save leaves every other field as it is on the controller.
 * - `dropSavedEdits(edits, sent)` keeps the edits a landed save did not
 *   store, such as text typed while the save ran.
 * - `describeWhenAssistantChangesApply(name)` says when each kind of saved
 *   change reaches the session of the assistant `name`.
 */
import { describe, expect, it } from "vitest";
import type { Assistant } from "@hercule/contract";
import {
  buildAssistantDraft,
  buildAssistantUpdate,
  describeWhenAssistantChangesApply,
  dropSavedEdits,
  mergeAssistantEdits,
} from "./form";

const AT = "2026-09-25T09:00:00.000Z";

const ADA: Assistant = {
  id: "01a06d02-a000-7000-8000-000000000001",
  name: "Ada",
  systemPrompt: "You are Ada.",
  providerAccountId: "01a06d02-1000-7000-8000-000000000001",
  harnessId: null,
  permissionProfileId: "01a06d02-3000-7000-8000-000000000001",
  accessMode: "auto-accept-edits",
  model: null,
  disallowedTools: ["edit"],
  unenforced: [],
  heartbeat: { enabled: false, schedule: "0 7-23 * * *", prompt: "Check in.", target: "web" },
  rotation: { contextFraction: 0.7, maxContextTokens: 200000, dailyAt: "04:00" },
  reply: "turn-end",
  mainConversationId: "01a06d02-c000-7000-8000-000000000001",
  createdAt: AT,
  updatedAt: AT,
};

describe("assistant form helpers", () => {
  it("builds draft from stored assistant including model slug without options", () => {
    expect(buildAssistantDraft(ADA)).toEqual({
      name: "Ada",
      systemPrompt: "You are Ada.",
      providerAccountId: ADA.providerAccountId,
      harnessId: null,
      permissionProfileId: ADA.permissionProfileId,
      accessMode: "auto-accept-edits",
      reply: "turn-end",
      model: null,
    });

    const withModel = { ...ADA, model: { model: "claude-sonnet-5", options: { effort: "high" } } };
    expect(buildAssistantDraft(withModel).model).toBe("claude-sonnet-5");
  });

  it("merges edits and forgets fields reverted to stored values", () => {
    expect(mergeAssistantEdits(ADA, { name: "Ada L" }, { reply: "segments" })).toEqual({
      name: "Ada L",
      reply: "segments",
    });
    expect(mergeAssistantEdits(ADA, { name: "Ada L" }, { name: "Ada Lovelace" })).toEqual({
      name: "Ada Lovelace",
    });
    expect(mergeAssistantEdits(ADA, { model: "claude-opus-5" }, { model: null })).toEqual({});
    expect(mergeAssistantEdits(ADA, { name: "Ada L", reply: "segments" }, { name: "Ada" })).toEqual(
      { reply: "segments" },
    );
  });

  it("builds minimal update payload for changed fields, exact whitespace, model/harness resets, and no-op reverts", () => {
    expect(buildAssistantUpdate(ADA, buildAssistantDraft(ADA))).toEqual({});
    expect(
      buildAssistantUpdate(ADA, {
        ...buildAssistantDraft(ADA),
        name: "Ada Lovelace",
        reply: "segments",
      }),
    ).toEqual({ name: "Ada Lovelace", reply: "segments" });

    const allChanged = {
      name: "Bob",
      systemPrompt: "You are Bob.",
      providerAccountId: "01a06d02-1000-7000-8000-000000000002",
      harnessId: "pi/pi",
      permissionProfileId: "01a06d02-3000-7000-8000-000000000002",
      accessMode: "full-access" as const,
      reply: "segments" as const,
      model: "claude-sonnet-5",
    };
    expect(buildAssistantUpdate(ADA, allChanged)).toEqual(allChanged);
    expect(buildAssistantUpdate(ADA, { ...buildAssistantDraft(ADA), name: "Ada " })).toEqual({
      name: "Ada ",
    });

    const withModel = { ...ADA, model: { model: "claude-sonnet-5", options: { effort: "high" } } };
    expect(
      buildAssistantUpdate(withModel, { ...buildAssistantDraft(withModel), name: "Ada L" }),
    ).toEqual({ name: "Ada L" });
    expect(
      buildAssistantUpdate(withModel, {
        ...buildAssistantDraft(withModel),
        model: "claude-opus-5",
      }),
    ).toEqual({ model: "claude-opus-5" });
    expect(
      buildAssistantUpdate(withModel, { ...buildAssistantDraft(withModel), model: null }),
    ).toEqual({ model: null });

    const withHarness = { ...ADA, harnessId: "pi/pi" };
    expect(
      buildAssistantUpdate(withHarness, { ...buildAssistantDraft(withHarness), harnessId: null }),
    ).toEqual({ harnessId: null });

    expect(
      buildAssistantUpdate(ADA, { ...buildAssistantDraft(ADA), accessMode: "auto-accept-edits" }),
    ).toEqual({});
  });

  it("drops saved edits while keeping newer or unsent edits, and describes when changes apply", () => {
    expect(
      dropSavedEdits({ name: "Ada L", reply: "segments" }, { name: "Ada L", reply: "segments" }),
    ).toEqual({});
    expect(
      dropSavedEdits(
        { name: "Ada Lovelace", reply: "segments" },
        { name: "Ada L", reply: "segments" },
      ),
    ).toEqual({ name: "Ada Lovelace" });
    expect(dropSavedEdits({ model: null, name: "Ada L" }, { model: null })).toEqual({
      name: "Ada L",
    });
    expect(dropSavedEdits({ name: "Ada L", accessMode: "auto" }, { name: "Ada L" })).toEqual({
      accessMode: "auto",
    });

    expect(describeWhenAssistantChangesApply("Ada")).toBe(
      "Reply applies at once. Access mode and permission profile apply when Ada's session next resumes, after it is unloaded for being idle or is stopped. The other fields apply only to a new session.",
    );
  });
});
