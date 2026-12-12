import { describe, expect, it } from "vitest";
import { QueryClient } from "@tanstack/query-core";
import { buildSession } from "../threads/workspaces.testing";
import { queryKeys } from "./keys";
import { writeSessionActivity } from "./session-activity";

const EARLIER = "2026-12-12T09:00:00.000Z";
const LATER = "2026-12-12T09:00:05.000Z";

const working = buildSession({ id: "working", lastActivityAt: EARLIER });
const idle = buildSession({ id: "idle", lastActivityAt: EARLIER });

describe("writeSessionActivity", () => {
  it("moves a session's last activity in every list and conversation session that holds it, leaving the others", () => {
    const queryClient = new QueryClient();
    // The desktop's lists hold every page as one array, the web app's one page.
    queryClient.setQueryData(queryKeys.sessions({ kind: ["thread"] }), [working, idle]);
    queryClient.setQueryData(queryKeys.sessions(), { items: [idle, working], nextCursor: null });
    queryClient.setQueryData(queryKeys.conversationSession("c1"), working);
    queryClient.setQueryData(queryKeys.conversationSession("c2"), null);

    writeSessionActivity(queryClient, { working: LATER });

    const lastActivity = (sessions: readonly { readonly lastActivityAt: string }[]) =>
      sessions.map((session) => session.lastActivityAt);
    expect(
      lastActivity(queryClient.getQueryData(queryKeys.sessions({ kind: ["thread"] })) ?? []),
    ).toEqual([LATER, EARLIER]);
    expect(
      lastActivity(
        queryClient.getQueryData<{ items: readonly { lastActivityAt: string }[] }>(
          queryKeys.sessions(),
        )?.items ?? [],
      ),
    ).toEqual([EARLIER, LATER]);
    expect(queryClient.getQueryData(queryKeys.conversationSession("c1"))).toEqual({
      ...working,
      lastActivityAt: LATER,
    });
    expect(queryClient.getQueryData(queryKeys.conversationSession("c2"))).toBeNull();
  });

  it("never moves a last activity back, because a read can be newer than the push", () => {
    const queryClient = new QueryClient();
    const read = [buildSession({ id: "working", lastActivityAt: LATER })];
    queryClient.setQueryData(queryKeys.sessions(), read);

    writeSessionActivity(queryClient, { working: EARLIER });

    expect(queryClient.getQueryData(queryKeys.sessions())).toBe(read);
  });

  it("leaves a list already marked out of date as it is, so its next use still reads it", async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(queryKeys.sessions(), [working]);
    await queryClient.invalidateQueries({ queryKey: queryKeys.sessions() });

    writeSessionActivity(queryClient, { working: LATER });

    const query = queryClient.getQueryCache().find({ queryKey: queryKeys.sessions() });
    expect(query?.state.isInvalidated).toBe(true);
    expect(query?.state.data).toEqual([working]);
  });
});
