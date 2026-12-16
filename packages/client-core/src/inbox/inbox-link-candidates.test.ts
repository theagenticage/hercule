/** Tests what "Link to..." offers: which things of the Everything list, and in which reads. */
import { describe, expect, it, vi } from "vitest";
import type { InboxGroup, InboxQuery, InboxThing } from "@hercule/contract";
import type { HerculeClient } from "../client";
import {
  answerFakeInboxQuery,
  buildInboxOutline,
  buildInboxThing,
  type FakeInbox,
} from "./cards.testing";
import { readLinkCandidates } from "./inbox-link-candidates";

/**
 * Returns a client whose Everything list holds `everything`, in pages of 200,
 * answered as the fake controller answers with `groups` named on every page,
 * and the mock that records the reads.
 */
const holding = (everything: InboxThing[], groups: InboxGroup[] = []) => {
  const inbox: FakeInbox = {
    lists: { everything },
    outline: buildInboxOutline(),
    newestArrival: 0,
    pageSize: 200,
    offerSets: {},
  };
  const queryInbox = vi.fn(({ payload }: { payload: InboxQuery }) => {
    const reply = answerFakeInboxQuery(inbox, payload);
    return Promise.resolve(
      reply.mode === "first" || reply.mode === "next" ? { ...reply, groups } : reply,
    );
  });
  const client = { externalEntity: { queryInbox } } as unknown as HerculeClient;
  return { client, queryInbox };
};

const read = (client: HerculeClient, text = "", excludedRefs: string[] = []) =>
  readLinkCandidates(
    client,
    { text, fromRef: "acme:ticket:from", excludedRefs },
    new AbortController().signal,
  );

const refsOf = (things: readonly InboxThing[]) => things.map((thing) => thing.ref);

/** The things of a group of 201 with the thing linked from: more than a page of the Inbox. */
const BIG_GROUP = Array.from({ length: 200 }, (_, n) => buildInboxThing(`member${String(n)}`));

describe("readLinkCandidates", () => {
  it("finds six more than it leaves out in one read, and offers at most six, without the thing and its group", async () => {
    const { client, queryInbox } = holding([
      buildInboxThing("from"),
      buildInboxThing("member"),
      ...Array.from({ length: 10 }, (_, n) => buildInboxThing(`t${String(n)}`)),
    ]);
    const things = await read(client, "", ["acme:ticket:member"]);
    expect(refsOf(things)).toEqual([0, 1, 2, 3, 4, 5].map((n) => `acme:ticket:t${String(n)}`));
    expect(queryInbox).toHaveBeenCalledTimes(1);
    expect(queryInbox.mock.calls[0]?.[0]).toEqual({
      payload: { mode: "find", list: { savedQuery: "everything" }, limit: 8 },
    });
  });

  it("searches for the text it is given", async () => {
    const { client, queryInbox } = holding([]);
    await read(client, "checkout");
    expect(queryInbox.mock.calls[0]?.[0].payload).toMatchObject({ text: "checkout" });
  });

  it("offers the only thing that answers behind a group that fills more than a page", async () => {
    const { client } = holding([...BIG_GROUP, buildInboxThing("later")]);
    const things = await read(client, "", refsOf(BIG_GROUP));
    expect(refsOf(things)).toEqual(["acme:ticket:later"]);
  });

  it("past such a group, does not offer a member of a group that did not match the search, but offers one that did and a lone thing", async () => {
    const [matches, quiet, alone] = ["matches", "quiet", "alone"].map((id) => buildInboxThing(id));
    const group: InboxGroup = {
      labelRef: matches!.ref,
      label: matches!.title,
      members: [
        { id: matches!.id, ref: matches!.ref, matches: true },
        { id: quiet!.id, ref: quiet!.ref, matches: false },
      ],
      size: 2,
    };
    const { client } = holding([...BIG_GROUP, matches!, quiet!, alone!], [group]);
    expect(refsOf(await read(client, "", refsOf(BIG_GROUP)))).toEqual([
      "acme:ticket:matches",
      "acme:ticket:alone",
    ]);
  });
});
