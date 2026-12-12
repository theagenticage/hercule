import { describe, expect, it } from "vitest";
import { QueryClient, QueryObserver } from "@tanstack/query-core";
import type { Workspace } from "@hercule/contract";
import type { HerculeClient } from "../client";
import { buildWorkspace } from "../threads/workspaces.testing";
import { buildQueryKeys, queryKeys } from "./keys";
import type { LiveInvalidatePush } from "./live";
import { invalidateForWorkspacePush } from "./workspace-push";

const OBSERVED = "2026-12-12T09:00:00.000Z";
const TURN_OBSERVED = "2026-12-12T09:00:05.000Z";
const LATER_OBSERVED = "2026-12-12T09:00:09.000Z";

const main = buildWorkspace({ id: "main", observedAt: OBSERVED });
const worktree = buildWorkspace({ id: "worktree", kind: "ephemeral", observedAt: OBSERVED });

/** A read the test answers or fails when it chooses. */
interface Held<Value> {
  readonly answer: (value: Value) => void;
  readonly fail: () => void;
}

/** Resolves once every promise callback queued so far has run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Returns a client whose workspace list holds `main` and `worktree`, in the
 * desktop's shape (every page as one array) or the web app's (one page), and
 * a fake controller whose reads of the list and of one workspace each wait
 * until the test answers them. With `shown` false no screen reads the list.
 */
const arrangeList = ({
  shape = "array",
  shown = true,
}: { readonly shape?: "array" | "page"; readonly shown?: boolean } = {}) => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const toData = (rows: readonly Workspace[]) =>
    shape === "array" ? rows : { items: rows, nextCursor: null };
  const queryKey = queryKeys.workspaces();
  queryClient.setQueryData(queryKey, toData([worktree, main]));
  const listReads: Array<Held<readonly Workspace[]>> = [];
  const rowReads: Array<Held<Workspace> & { readonly id: string }> = [];
  const observer = new QueryObserver(queryClient, {
    queryKey,
    staleTime: Infinity,
    queryFn: () =>
      new Promise<unknown>((resolve, reject) => {
        listReads.push({
          answer: (rows) => resolve(toData(rows)),
          fail: () => reject(new Error("the controller failed the read")),
        });
      }),
  });
  const stop = shown ? observer.subscribe(() => {}) : () => {};
  const client = {
    workspace: {
      read: ({ params }: { readonly params: { readonly id: string } }) =>
        new Promise<Workspace>((resolve, reject) => {
          rowReads.push({
            id: params.id,
            answer: resolve,
            fail: () => reject(new Error("the controller failed the read")),
          });
        }),
    },
  } as unknown as HerculeClient;
  const push = (ids: readonly string[], kind: LiveInvalidatePush["kind"] = "updated") => {
    invalidateForWorkspacePush(queryClient, client, buildQueryKeys("workspace", ids), {
      ids,
      kind,
      derived: false,
    });
  };
  const readRows = (): readonly Workspace[] => {
    const data = queryClient.getQueryData<unknown>(queryKey);
    return Array.isArray(data) ? data : (data as { items: readonly Workspace[] }).items;
  };
  return { queryClient, listReads, rowReads, push, readRows, stop };
};

describe("invalidateForWorkspacePush", () => {
  it.each(["array", "page"] as const)(
    "reads one updated workspace into a %s list without reading the list",
    async (shape) => {
      const list = arrangeList({ shape });

      list.push(["main"]);
      expect(list.rowReads.map((read) => read.id)).toEqual(["main"]);
      list.rowReads.shift()!.answer({ ...main, observedAt: TURN_OBSERVED });
      await settle();

      expect(list.readRows()).toEqual([worktree, { ...main, observedAt: TURN_OBSERVED }]);
      expect(list.listReads).toHaveLength(0);
      list.stop();
    },
  );

  it.each([
    { push: "a created workspace", ids: ["new"], kind: "created" },
    { push: "a deleted workspace", ids: ["worktree"], kind: "deleted" },
    { push: "two workspaces", ids: ["main", "worktree"], kind: "updated" },
    { push: "a subscription's first push, which names none", ids: [], kind: "updated" },
    { push: "a workspace the list does not hold", ids: ["older"], kind: "updated" },
  ] as const)("reads the whole list for $push", async ({ ids, kind }) => {
    const list = arrangeList();

    list.push(ids, kind);
    await settle();

    expect(list.listReads).toHaveLength(1);
    expect(list.rowReads).toHaveLength(0);
    list.stop();
  });

  it("only marks a list no screen shows out of date, and reads nothing", async () => {
    const list = arrangeList({ shown: false });

    list.push(["main"]);
    await settle();

    const query = list.queryClient.getQueryCache().find({ queryKey: queryKeys.workspaces() });
    expect(query?.state.isInvalidated).toBe(true);
    expect(list.listReads).toHaveLength(0);
    expect(list.rowReads).toHaveLength(0);
  });

  it("leaves a list that is being read to that read, and reads it once more after", async () => {
    const list = arrangeList();
    list.push([]);
    await settle();

    list.push(["main"]);
    list.listReads.shift()!.answer([worktree, main]);
    await settle();

    expect(list.rowReads).toHaveLength(0);
    expect(list.listReads).toHaveLength(1);
    list.stop();
  });

  it("reads the whole list when the workspace's read fails", async () => {
    const list = arrangeList();

    list.push(["main"]);
    list.rowReads.shift()!.fail();
    await settle();

    expect(list.listReads).toHaveLength(1);
    expect(list.readRows()).toEqual([worktree, main]);
    list.stop();
  });

  it("reads the whole list when a push names another workspace during a read, and ends on that read", async () => {
    const list = arrangeList();
    list.push(["main"]);
    list.push(["worktree"]);
    await settle();
    expect(list.listReads).toHaveLength(1);

    list.rowReads.shift()!.answer({ ...main, observedAt: TURN_OBSERVED });
    await settle();
    list.listReads.shift()!.answer([worktree, { ...main, observedAt: LATER_OBSERVED }]);
    await settle();

    expect(list.readRows()).toEqual([worktree, { ...main, observedAt: LATER_OBSERVED }]);
    expect(list.listReads).toHaveLength(0);
    list.stop();
  });

  it("reads the list again when a list read that started later answered first, since either may be newer", async () => {
    const list = arrangeList();
    list.push(["main"]);
    list.push(["worktree"]);
    await settle();
    list.listReads.shift()!.answer([worktree, { ...main, observedAt: LATER_OBSERVED }]);
    await settle();

    list.rowReads.shift()!.answer({ ...main, observedAt: TURN_OBSERVED });
    await settle();

    expect(list.readRows()).toEqual([worktree, { ...main, observedAt: LATER_OBSERVED }]);
    expect(list.listReads).toHaveLength(1);
    list.stop();
  });

  it("keeps a list marked out of date during the read marked, so the screen that shows it next reads it", async () => {
    const list = arrangeList();
    list.push(["main"]);
    list.stop();
    list.push([]);

    list.rowReads.shift()!.answer({ ...main, observedAt: TURN_OBSERVED });
    await settle();

    const query = list.queryClient.getQueryCache().find({ queryKey: queryKeys.workspaces() });
    expect(query?.state.isInvalidated).toBe(true);
    expect(list.readRows()).toEqual([worktree, main]);
  });

  it("writes nothing when the cache was emptied during the read, as on sign-out", async () => {
    const list = arrangeList();
    list.push(["main"]);
    list.stop();
    list.queryClient.clear();

    list.rowReads.shift()!.answer({ ...main, observedAt: TURN_OBSERVED });
    await settle();

    expect(list.queryClient.getQueryData(queryKeys.workspaces())).toBeUndefined();
    expect(list.listReads).toHaveLength(0);
  });

  it("reads a workspace once more after its read when pushes named it again, one read at a time", async () => {
    const list = arrangeList();

    list.push(["main"]);
    list.push(["main"]);
    list.push(["main"]);
    expect(list.rowReads).toHaveLength(1);
    list.rowReads.shift()!.answer({ ...main, observedAt: TURN_OBSERVED });
    await settle();
    expect(list.readRows()).toEqual([worktree, { ...main, observedAt: TURN_OBSERVED }]);
    expect(list.rowReads).toHaveLength(1);
    list.rowReads.shift()!.answer({ ...main, observedAt: LATER_OBSERVED });
    await settle();

    expect(list.readRows()).toEqual([worktree, { ...main, observedAt: LATER_OBSERVED }]);
    expect(list.rowReads).toHaveLength(0);
    expect(list.listReads).toHaveLength(0);
    list.stop();
  });
});
