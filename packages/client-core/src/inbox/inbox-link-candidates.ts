/**
 * What "Link to..." offers: the things of the Inbox a thing or a group can be
 * linked to, read from the Everything list.
 */
import {
  MAX_INBOX_PAGE,
  type InboxFirstPage,
  type InboxNextPage,
  type InboxThing,
} from "@hercule/contract";
import type { HerculeClient } from "../client";

/** How many things "Link to..." offers at most. */
const MAX_LINK_CANDIDATES = 6;

/**
 * Returns the things of `page` that "Link to..." can offer: a thing on its own,
 * or a member of a group that answers the search. A member that is only in
 * the page because its group answers the search is not offered, since the user
 * did not search for it. Things in `excluded` are left out too.
 */
const listLinkableThings = (
  page: Pick<InboxFirstPage | InboxNextPage, "things" | "groups">,
  excluded: ReadonlySet<string>,
): InboxThing[] => {
  const quietMembers = new Set(
    page.groups.flatMap((group) =>
      group.members.filter((member) => !member.matches).map((member) => member.ref),
    ),
  );
  return page.things.filter((thing) => !excluded.has(thing.ref) && !quietMembers.has(thing.ref));
};

/**
 * Reads the things "Link to..." offers for `text` (no text narrows nothing)
 * when linking from `fromRef`, at most six. Neither `fromRef` nor
 * `excludedRefs` (the members of its group) are offered, because linking them
 * changes nothing.
 *
 * It is one `find` read of the Everything list, which holds only the things
 * that answer the search themselves, flat, and asks for six more than it
 * leaves out, so the things left out never hide one it could offer. When that
 * is more than a page, it pages the list instead, while everything on the
 * pages so far is left out. Fails when a read fails or answers in another
 * mode.
 */
export async function readLinkCandidates(
  client: HerculeClient,
  input: {
    readonly text: string;
    readonly fromRef: string;
    readonly excludedRefs: readonly string[];
  },
  signal: AbortSignal,
): Promise<readonly InboxThing[]> {
  const excluded = new Set([input.fromRef, ...input.excludedRefs]);
  const search = input.text === "" ? {} : { text: input.text };
  const list = { savedQuery: "everything" };
  const limit = MAX_LINK_CANDIDATES + excluded.size;
  if (limit <= MAX_INBOX_PAGE) {
    const found = await client.externalEntity.queryInbox(
      { payload: { mode: "find", list, limit, ...search } },
      { signal },
    );
    if (found.mode !== "find") {
      throw new Error(`The Inbox answered a read in find mode in ${found.mode} mode.`);
    }
    return found.things.filter((thing) => !excluded.has(thing.ref)).slice(0, MAX_LINK_CANDIDATES);
  }
  const first = await client.externalEntity.queryInbox(
    { payload: { mode: "first", list, ...search } },
    { signal },
  );
  if (first.mode !== "first") {
    throw new Error(`The Inbox answered a read in first mode in ${first.mode} mode.`);
  }
  let page: InboxFirstPage | InboxNextPage = first;
  let things = listLinkableThings(page, excluded);
  while (things.length === 0 && page.nextCursor !== undefined) {
    const next = await client.externalEntity.queryInbox(
      { payload: { mode: "next", list, after: page.nextCursor, ...search } },
      { signal },
    );
    if (next.mode !== "next") {
      throw new Error(`The Inbox answered a read in next mode in ${next.mode} mode.`);
    }
    page = next;
    things = listLinkableThings(page, excluded);
  }
  return things.slice(0, MAX_LINK_CANDIDATES);
}
