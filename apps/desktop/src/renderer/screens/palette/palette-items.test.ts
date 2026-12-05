/** Tests how the answers of the controller's searches become the groups of the palette's list. */
import { describe, expect, it } from "vitest";
import type { InboxThing, Passage, Session, Task } from "@hercule/contract";
import { buildServerGroups, type ServerSnapshot } from "./palette-items";
import type { ServerSection } from "./use-server-search";

const SNAPSHOT: ServerSnapshot = {
  now: Date.parse("2026-12-05T12:00:00.000Z"),
  projects: [],
  members: new Map(),
  opens: new Map(),
  localKeys: new Set(),
};

/** Returns the Done thread `id` titled `title`: the only fields the palette's entries read. */
const buildOlderThread = (id: string, title: string): Session =>
  ({
    id,
    kind: "thread",
    title,
    role: null,
    projectId: null,
    lastActivityAt: "2026-06-01T09:00:00.000Z",
    done: { at: "2026-06-01T10:00:00.000Z", by: "user" },
  }) as unknown as Session;

/** Returns a passage of the thread `sessionId` at `position`. */
const buildPassage = (sessionId: string, position: number, subagentId?: string): Passage =>
  ({
    sessionId,
    sessionTitle: "Billing",
    position,
    ...(subagentId === undefined ? {} : { subagentId }),
    excerpt: "the billing run failed",
    at: "2026-12-05T09:00:00.000Z",
  }) as unknown as Passage;

describe("buildServerGroups", () => {
  it("keys a passage by its thread and its position, so another passage of the thread is another row", () => {
    const sections: ServerSection[] = [
      {
        source: "transcripts",
        text: "billing",
        isStale: false,
        rows: [buildPassage("s1", 42), buildPassage("s1", 77, "sub-a"), buildPassage("s2", 42)],
      },
    ];

    const keys = buildServerGroups(sections, SNAPSHOT, "billing")[0]!.rows.map((row) => row.key);

    expect(new Set(keys).size).toBe(3);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it("marks a group stale when its rows answer other words, and lists the groups in the order of the sections", () => {
    const sections: ServerSection[] = [
      { source: "tasks", text: "bill", isStale: true, rows: [{ id: "t1", title: "Bill" } as Task] },
      {
        source: "inbox",
        text: "billing",
        isStale: false,
        rows: [{ ref: "github:pr:a/b#1", title: "Billing" } as InboxThing],
      },
    ];

    const groups = buildServerGroups(sections, SNAPSHOT, "billing");

    expect(groups.map((group) => [group.label, group.isStale])).toEqual([
      ["Tasks", true],
      ["Inbox", false],
    ]);
  });

  it("leaves out a section with no rows", () => {
    const groups = buildServerGroups(
      [{ source: "tasks", text: "billing", isStale: false, rows: [] }],
      SNAPSHOT,
      "billing",
    );

    expect(groups).toEqual([]);
  });

  it("ranks older threads against the query, leaves out what the palette lists itself, and shows 8 at most", () => {
    const listed = buildOlderThread("00000000-0000-7000-8000-000000000001", "Billing listed");
    const others = Array.from({ length: 10 }, (_, index) =>
      buildOlderThread(
        `00000000-0000-7000-8000-0000000001${String(index).padStart(2, "0")}`,
        `Billing ${String(index)}`,
      ),
    );
    const sections: ServerSection[] = [
      {
        source: "olderThreads",
        text: "billing",
        isStale: false,
        rows: [listed, buildOlderThread("00000000-0000-7000-8000-000000000002", "Tax"), ...others],
      },
    ];

    const [group] = buildServerGroups(
      sections,
      { ...SNAPSHOT, localKeys: new Set([`thread:${listed.id}`]) },
      "billing",
    );

    expect(group!.label).toBe("Older threads");
    expect(group!.rows).toHaveLength(8);
    expect(group!.rows.map((row) => row.key)).not.toContain(`thread:${listed.id}`);
  });
});
