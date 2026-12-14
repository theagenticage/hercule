/**
 * The records of the Inbox specimen (inbox.tsx): the invented Northwind
 * Market world as the controller would answer the Inbox's reads at the
 * specimen's clock, Tuesday 29 September 2026, 09:41 UTC.
 *
 * Three invented-or-public sources feed it: GitHub (pull requests), Tidewatch
 * (a planning tracker: tickets in projects and teams) and Sentry (issues).
 * Every person, company and repository is invented.
 *
 * `answerInboxQuery` plays the controller's `queryInbox`: it picks the things
 * of a saved query or a Browse value, applies the search's clauses and text,
 * and answers the first page with its facets. The page's state (`?state=`) is
 * one of `INBOX_SCENES`: what the fixture changes (the counts, the answer, the
 * connection) and what the page does after it draws (`play`).
 */
import type {
  Connection,
  EntityBlocks,
  EntityLink,
  EntityPeer,
  ExternalEntityDetail,
  InboxGroupDetail,
  InboxGroupQuery,
  InboxOutline,
  InboxFacet,
  InboxFirstPage,
  InboxQuery,
  InboxReply,
  InboxValueQuery,
  InboxValues,
  InboxThing,
  PluginDetail,
  Signal,
} from "@hercule/contract";
import { CORE_SAVED_QUERY_IDS } from "@hercule/contract";
import { buildInboxAsk, buildWorkflowOffer } from "@hercule/client-core/inbox/testing";
import {
  buildAskSignal,
  buildId,
  DETAIL_EXTRAS,
  hoursAgo,
  MENTION,
  PANE_BLOCKS,
  REGRESSED,
  REVIEW,
} from "./inbox-pane-fixture";
import { SPECIMEN_INBOX_WAITING, SPECIMEN_NOW, SPECIMEN_RECORDS } from "./sidebar-fixture";
import {
  buildPlugin,
  GITHUB_PLUGIN,
  LINEAR_PLUGIN,
  SENTRY_MARK,
  TIDEWATCH_PLUGIN,
} from "./plugins-fixture";
import type { SidebarRecords } from "./shell-page";
import {
  buildThreadStartRecords,
  withThreadStartRecords,
  type ThreadStartRecords,
} from "./inbox-thread-fixture";

/** What the fixture knows of a thing besides the row: the values Browse, Narrow and tokens filter on. */
interface Tags {
  readonly repo?: string;
  readonly project?: string;
  readonly team?: string;
  readonly from?: string;
}

interface Item {
  readonly thing: InboxThing;
  readonly tags: Tags;
  /** The saved queries the thing belongs to, besides Everything. */
  readonly lists: ReadonlyArray<string>;
}

const OFFER_SETS = {
  "github/pull-request": [
    { ...buildWorkflowOffer("Review PR", [REVIEW]), workflowId: buildId(700) },
  ],
};

const text = (key: string, label: string, value: string) => ({
  key,
  label,
  type: "text" as const,
  text: value,
});

const pullRequest = (
  n: number,
  number: number,
  title: string,
  asks: ReadonlyArray<{
    readonly kind: string;
    readonly noun: string;
    readonly asker: string;
    readonly say: string;
    readonly hours: number;
  }>,
  repo: string,
  overrides: Partial<InboxThing> = {},
  lists: ReadonlyArray<string> = ["waits"],
): Item => ({
  tags: { repo, team: "Checkout", from: asks[0]?.asker ?? "Mei" },
  lists,
  thing: {
    id: buildId(n),
    ref: `github:pull-request:acme/${repo}#${String(number)}`,
    kind: "github/pull-request",
    noun: "Pull request",
    source: "github",
    identifier: `#${String(number)}`,
    title,
    url: `https://github.example/acme/${repo}/pull/${String(number)}`,
    access: "ok",
    stale: false,
    observedAt: hoursAgo(0.1),
    sourceUpdatedAt: hoursAgo(asks[0]?.hours ?? 4),
    patience: 24,
    face: { place: text("repo", "Repository", repo) },
    asks: asks.map((ask, index) => ({
      ...buildInboxAsk(buildId(500 + n * 10 + index), ask.asker, {
        kind: ask.kind,
        noun: ask.noun,
        createdAt: hoursAgo(ask.hours),
      }),
      say: { say: ask.say, tone: "plain" as const },
    })),
    askCount: asks.length,
    askKinds: [...new Set(asks.map((ask) => ask.kind))],
    openKinds: [...new Set(asks.map((ask) => ask.kind))],
    arrival: 0,
    ...(asks.length === 0
      ? {}
      : { waitingSince: hoursAgo(Math.max(...asks.map((ask) => ask.hours))) }),
    liveWorkflows: [],
    offerSetId: "github/pull-request",
    actingConnections: [],
    accounts: [buildId(900)],
    ...overrides,
  },
});

const ticket = (
  n: number,
  number: number,
  title: string,
  project: string,
  lists: ReadonlyArray<string>,
  hours: number,
  overrides: Partial<InboxThing> = {},
): Item => ({
  tags: { project, team: "Storefront" },
  lists,
  thing: {
    id: buildId(n),
    ref: `tidewatch:ticket:shop-${String(number)}`,
    kind: "tidewatch/ticket",
    noun: "Ticket",
    source: "tidewatch",
    identifier: `SHOP-${String(number)}`,
    title,
    url: `https://tidewatch.example/shop/${String(number)}`,
    status: { shape: "half", tone: "active", label: "In progress" },
    access: "ok",
    stale: false,
    observedAt: hoursAgo(0.1),
    sourceUpdatedAt: hoursAgo(hours),
    patience: 72,
    face: { context: text("project", "Project", project) },
    asks: [],
    askCount: 0,
    askKinds: [],
    openKinds: [],
    arrival: 0,
    liveWorkflows: [],
    offerSetId: "none",
    actingConnections: [],
    accounts: [buildId(901)],
    ...overrides,
  },
});

const ITEMS: ReadonlyArray<Item> = [
  pullRequest(
    1,
    6244,
    "Show the delivery cost on the payment step",
    [
      { kind: MENTION, noun: "mention", asker: "Omar", say: "Omar mentioned you", hours: 2 },
      {
        kind: REVIEW,
        noun: "review request",
        asker: "Mei",
        say: "Mei asked for your review",
        hours: 26,
      },
    ],
    "storefront-web",
    { status: { shape: "cross", tone: "bad", label: "Checks failing" } },
  ),
  pullRequest(
    2,
    6213,
    "Move the order schema to the shared package",
    [
      {
        kind: REVIEW,
        noun: "review request",
        asker: "Tessa",
        say: "Tessa asked for your review",
        hours: 30,
      },
    ],
    "storefront-web",
  ),
  pullRequest(
    3,
    6260,
    "Retry card payments once before failing the order",
    [
      {
        kind: REVIEW,
        noun: "review request",
        asker: "Theo",
        say: "Theo asked for your review",
        hours: 96,
      },
    ],
    "platform-core",
  ),
  pullRequest(
    4,
    6271,
    "Bump the checkout SDK to 4.2",
    [
      {
        kind: REVIEW,
        noun: "review request",
        asker: "Noa",
        say: "Noa asked for your review",
        hours: 0.3,
      },
    ],
    "storefront-web",
  ),
  pullRequest(
    5,
    6255,
    "Fix the flaky basket end-to-end test",
    [{ kind: MENTION, noun: "mention", asker: "Kwame", say: "Kwame mentioned you", hours: 5 }],
    "storefront-web",
  ),
  {
    tags: { project: "storefront-web", team: "Checkout" },
    lists: ["waits"],
    thing: {
      ...ticket(6, 0, "", "", [], 1).thing,
      id: buildId(6),
      ref: "sentry:issue:storefront-1z9",
      kind: "sentry/issue",
      noun: "Error",
      source: "sentry",
      identifier: "STOREFRONT-1Z9",
      title: "TypeError: Cannot read properties of undefined (reading 'deliveryCost')",
      url: "https://sentry.example/storefront-1z9",
      status: { shape: "alert", tone: "bad", label: "Escalating" },
      patience: 12,
      face: {
        place: text("project", "Project", "storefront-web"),
        fact: { key: "events", label: "Events", type: "number", number: 1204 },
      },
      asks: [
        {
          ...buildInboxAsk(buildId(560), "Sentry", {
            kind: REGRESSED,
            noun: "regression",
            createdAt: hoursAgo(1),
          }),
          say: { say: "Came back after it was resolved", tone: "bad" as const },
        },
      ],
      askCount: 1,
      askKinds: [REGRESSED],
      openKinds: [REGRESSED],
      arrival: 0,
      waitingSince: hoursAgo(1),
      accounts: [buildId(902)],
    },
  },
  ticket(
    7,
    142,
    "Show the delivery cost before the payment step",
    "Checkout revamp",
    ["mine", "with-hercule"],
    2,
    {
      task: {
        id: buildId(800),
        title: "Show the delivery cost on the basket",
        workingThreadCount: 0,
      },
      arrival: 0,
      liveWorkflows: [{ workflowId: buildId(700), name: "Review PR" }],
    },
  ),
  ticket(
    8,
    150,
    "The courier app still calls /wishlist/sync on start",
    "Checkout revamp",
    ["mine"],
    20,
  ),
  ticket(9, 163, "Gift cards: show the balance after payment", "Gift cards", ["updates"], 9),
  ticket(10, 171, "Search relevance: boost exact SKU matches", "Search relevance", ["updates"], 44),
  ticket(11, 178, "Loyalty points: round down on refunds", "Loyalty points", ["updates"], 70),
  // Dismissed a day ago with Theo's review request open; Kwame's mention since brings it back.
  // It is on Everything only, so the list of what waits stays as the other states draw it.
  pullRequest(
    12,
    6230,
    "Drop the unused wishlist endpoints",
    [
      {
        kind: REVIEW,
        noun: "review request",
        asker: "Theo",
        say: "Theo asked for your review",
        hours: 48,
      },
      { kind: MENTION, noun: "mention", asker: "Kwame", say: "Kwame mentioned you", hours: 0.4 },
    ],
    "platform-core",
    { dismissedAt: hoursAgo(24) },
    [],
  ),
];

const ALL_THINGS: ReadonlyArray<InboxThing> = ITEMS.map((item) => item.thing);

/** The saved queries, with the same words the controller's core list has. */
const SAVED_QUERIES: InboxOutline["savedQueries"] = [
  {
    id: CORE_SAVED_QUERY_IDS.waits,
    name: "Someone waits on me",
    order: "waiting",
    signalKinds: [],
    count: SPECIMEN_INBOX_WAITING,
  },
  { id: CORE_SAVED_QUERY_IDS.mine, name: "Mine", order: "newest", signalKinds: [], count: 2 },
  { id: CORE_SAVED_QUERY_IDS.updates, name: "Updates", order: "newest", signalKinds: [], count: 3 },
  {
    id: CORE_SAVED_QUERY_IDS.held,
    name: "With Hercule",
    order: "newest",
    signalKinds: [],
    count: 1,
  },
  {
    id: CORE_SAVED_QUERY_IDS.everything,
    name: "Everything",
    order: "newest",
    signalKinds: [],
    count: ITEMS.length,
  },
  {
    id: "github/review-requests",
    name: "Review requests",
    order: "waiting",
    signalKinds: [],
    source: "github",
    count: 3,
  },
];

const PROJECTS: ReadonlyArray<{
  readonly name: string;
  readonly count: number;
  readonly tone: "good" | "attention" | "bad";
}> = [
  { name: "Checkout revamp", count: 2, tone: "attention" },
  { name: "Payment retries", count: 0, tone: "good" },
  { name: "Winter sale", count: 0, tone: "bad" },
  { name: "Search relevance", count: 1, tone: "good" },
  { name: "Loyalty points", count: 1, tone: "good" },
  { name: "Gift cards", count: 1, tone: "good" },
];

const facet = (
  source: string,
  key: string,
  label: string,
  plural: string,
  values: InboxFacet["values"],
): InboxFacet => ({ source, key, label, plural, values, more: 0 });

/** Builds the outline the rail, the search and the list head read, for the fixture's world. */
export const buildInboxWorldOutline = (): InboxOutline => ({
  savedQueries: SAVED_QUERIES,
  sources: [
    {
      source: "github",
      count: 5,
      folded: false,
      accounts: [],
      facets: [
        facet("github", "repo", "Repository", "Repositories", [
          { value: "storefront-web", label: "storefront-web", count: 4 },
          { value: "platform-core", label: "platform-core", count: 1 },
        ]),
      ],
    },
    {
      source: "tidewatch",
      count: 5,
      folded: false,
      accounts: [],
      facets: [
        facet(
          "tidewatch",
          "project",
          "Project",
          "Projects",
          PROJECTS.map((project) => ({
            value: project.name,
            label: project.name,
            count: project.count,
            health: { shape: "ring", tone: project.tone, label: project.name },
          })),
        ),
      ],
    },
    { source: "sentry", count: 1, folded: true, accounts: [] },
  ],
  pins: [
    {
      source: "tidewatch",
      key: "project",
      value: "Checkout revamp",
      label: "Checkout revamp",
      count: 2,
    },
  ],
  fields: [
    { key: "team", label: "Team", type: "text" },
    { key: "from", label: "From", type: "person" },
    { key: "waiting", label: "Waiting", type: "age" },
    { key: "repo", label: "Repository", type: "text", source: "github" },
    { key: "project", label: "Project", type: "text", source: "tidewatch" },
    { key: "events", label: "Events", type: "number", source: "sentry" },
  ],
  failing: [],
});

/** Returns whether `item` passes one clause of the search or of a Browse scope. */
const passes = (item: Item, clause: NonNullable<InboxQuery["clauses"]>[number]): boolean => {
  if (clause.key === "waiting" && item.thing.waitingSince !== undefined) {
    const seconds = (SPECIMEN_NOW - Date.parse(item.thing.waitingSince)) / 1000;
    const limit = typeof clause.value === "number" ? clause.value : Number(clause.value);
    return clause.op === "over" ? seconds > limit : seconds < limit;
  }
  const tag = item.tags[clause.key as keyof Tags];
  return tag !== undefined && String(clause.value).toLowerCase() === tag.toLowerCase();
};

/** Returns the fixture's items in `list`, as the controller picks them before a search narrows them. */
const pickItems = (list: InboxQuery["list"]): ReadonlyArray<Item> => {
  if ("savedQuery" in list) {
    return list.savedQuery === CORE_SAVED_QUERY_IDS.everything
      ? ITEMS
      : list.savedQuery === "github/review-requests"
        ? ITEMS.filter((item) => item.thing.askKinds.includes(REVIEW))
        : ITEMS.filter((item) => item.lists.includes(list.savedQuery));
  }
  return ITEMS.filter((item) =>
    passes(item, { key: list.browse.key, op: "is", value: list.browse.value }),
  );
};

/**
 * Returns the reply of the mode `query` asks for, from `first`, the one page
 * the fixture holds. The fixture has no second page, so `next` is empty, and
 * every held row it still has is on the first page.
 */
const replyInMode = (query: InboxQuery, first: InboxFirstPage): InboxReply => {
  const { offerSets } = first;
  switch (query.mode) {
    case "first":
      return first;
    case "next":
      return { mode: "next", things: [], groups: [], offerSets };
    case "refresh":
      return { mode: "refresh", first, held: { things: [], groups: [], offerSets } };
    case "rows":
      return {
        mode: "rows",
        things: first.things.filter((thing) => query.held.includes(thing.ref)),
        groups: [],
        offerSets,
      };
    case "find":
      return { mode: "find", things: first.things.slice(0, query.limit), offerSets };
    case "arrivals":
      return { mode: "arrivals", things: [], offerSets, more: false };
  }
};

/** Returns the reply of a list that holds nothing. */
const answerNothing = (query: InboxQuery): InboxReply =>
  replyInMode(query, {
    mode: "first",
    things: [],
    groups: [],
    total: 0,
    order: "newest",
    facets: [],
    offerSets: {},
  });

/** The refs of the things the group scenes link together: two pull requests and the issue they fix. */
const GROUPED_REFS: ReadonlyArray<string> = [
  "github:pull-request:acme/storefront-web#6213",
  "github:pull-request:acme/storefront-web#6244",
  "sentry:issue:storefront-1z9",
];

/** The ticket that joins the group though no list holds it, so its row is drawn quieter. */
const QUIET_GROUPED_REF = "tidewatch:ticket:shop-142";

/** The pull requests the large group adds to the three above, so it holds more than seven things. */
const LARGE_GROUP_EXTRAS: ReadonlyArray<Item> = Array.from({ length: 9 }, (_, index) =>
  pullRequest(
    30 + index,
    7000 + index,
    `Split the checkout form, part ${String(index + 1)}`,
    [
      {
        kind: REVIEW,
        noun: "review request",
        asker: "Mei",
        say: "Mei asked for your review",
        hours: 3 + index,
      },
    ],
    "storefront-web",
  ),
);

/** Returns the things `refs` name, in the order of `refs`. Fails when the fixture has none of one of them. */
const findThings = (refs: ReadonlyArray<string>, extras: ReadonlyArray<Item>): InboxThing[] =>
  refs.map((ref) => {
    const found = [...ALL_THINGS, ...extras.map((item) => item.thing)].find(
      (thing) => thing.ref === ref,
    );
    if (found === undefined) throw new Error(`The fixture has no thing ${ref}.`);
    return found;
  });

/** What a group scene links: its members, the pairs between them, and what it adds to the first page. */
interface GroupWorld {
  /** The members the list's query holds, the first of them places the group. */
  readonly refs: ReadonlyArray<string>;
  /** The members the list's query does not hold. */
  readonly quietRefs: ReadonlyArray<string>;
  readonly extras: ReadonlyArray<Item>;
  readonly links: ReadonlyArray<EntityLink>;
}

const SMALL_GROUP: GroupWorld = {
  refs: GROUPED_REFS,
  quietRefs: [QUIET_GROUPED_REF],
  extras: [],
  links: [
    {
      fromRef: QUIET_GROUPED_REF,
      toRef: GROUPED_REFS[1]!,
      claim: { type: "source", plugin: "tidewatch" },
      hasPersonClaim: false,
    },
    {
      fromRef: GROUPED_REFS[1]!,
      toRef: GROUPED_REFS[2]!,
      claim: { type: "person", actor: "user" },
      hasPersonClaim: true,
    },
    {
      fromRef: QUIET_GROUPED_REF,
      toRef: GROUPED_REFS[0]!,
      claim: { type: "person", actor: "user" },
      hasPersonClaim: true,
    },
  ],
};

const LARGE_GROUP: GroupWorld = {
  refs: [...GROUPED_REFS, ...LARGE_GROUP_EXTRAS.map((item) => item.thing.ref)],
  quietRefs: [QUIET_GROUPED_REF],
  extras: LARGE_GROUP_EXTRAS,
  links: SMALL_GROUP.links,
};

/**
 * Returns `page` with the things of `world` drawn as one group, standing where
 * the first of them stands, as the controller does. The members the list's
 * query does not hold come last, with `matches` false. A page that holds fewer
 * than two of the members is returned as it is.
 */
const groupFirstPage = (page: InboxFirstPage, world: GroupWorld): InboxFirstPage => {
  const heldRefs = [...world.refs, ...world.quietRefs];
  const members = [
    ...page.things.filter((thing) => world.refs.includes(thing.ref)),
    ...world.extras.map((item) => item.thing),
  ];
  const label = members[0];
  if (label === undefined || members.length < 2) return page;
  const quiet = findThings(world.quietRefs, world.extras);
  const others = page.things.filter((thing) => !heldRefs.includes(thing.ref));
  const at = page.things.indexOf(label);
  const before = others.slice(0, at);
  return {
    ...page,
    things: [...before, ...members, ...quiet, ...others.slice(at)],
    groups: [
      {
        labelRef: label.ref,
        label: label.title,
        members: [
          ...members.map((thing) => ({ id: thing.id, ref: thing.ref, matches: true })),
          ...quiet.map((thing) => ({ id: thing.id, ref: thing.ref, matches: false })),
        ],
        size: members.length + quiet.length,
      },
    ],
  };
};

/** The small group with its pull request #6213 linked by the Triage agent rather than by the user. */
const AGENT_GROUP: GroupWorld = {
  ...SMALL_GROUP,
  links: [
    ...SMALL_GROUP.links.slice(0, 2),
    {
      fromRef: QUIET_GROUPED_REF,
      toRef: GROUPED_REFS[0]!,
      claim: {
        type: "agent",
        actor: "session:01a26800-0000-7000-8000-000000000001",
        agentName: "Triage",
      },
      hasPersonClaim: false,
    },
  ],
};

/** Plays `queryInbox` over the fixture's things, with the things of `world` grouped. */
const answerInboxQueryWithWorld =
  (world: GroupWorld) =>
  (query: InboxQuery): InboxReply => {
    const reply = answerInboxQuery(query);
    if (reply.mode === "first") return groupFirstPage(reply, world);
    return reply.mode === "refresh"
      ? { ...reply, first: groupFirstPage(reply.first, world) }
      : reply;
  };

/** Plays `queryInbox` over the fixture's things, with the linked things grouped (the group scenes). */
export const answerInboxQueryWithGroup = answerInboxQueryWithWorld(SMALL_GROUP);

/** Plays `queryInbox` with eleven linked things grouped, which is more than a group shows at once. */
const answerInboxQueryWithLargeGroup = answerInboxQueryWithWorld(LARGE_GROUP);

/** Builds the peer a group's pane lists for `thing`. */
const buildPeer = (thing: InboxThing): EntityPeer => ({
  id: thing.id,
  ref: thing.ref,
  kind: thing.kind,
  noun: thing.noun,
  identifier: thing.identifier,
  title: thing.title,
  url: thing.url,
  ...(thing.status === undefined ? {} : { status: thing.status }),
  yours: false,
  restricted: false,
});

/** Plays `readInboxGroup` for the group of `world`, whichever of its members the read names. */
const answerInboxGroupOf = (world: GroupWorld) => (): InboxGroupDetail => {
  const things = findThings([...world.refs, ...world.quietRefs], world.extras);
  return {
    labelRef: things[0]!.ref,
    label: things[0]!.title,
    members: things.map(buildPeer),
    links: [...world.links],
    complete: true,
  };
};

/** Plays the controller's `queryInbox` over the fixture's things. */
export const answerInboxQuery = (query: InboxQuery): InboxReply => {
  const { list } = query;
  let items = pickItems(list);
  items = items.filter((item) => (query.clauses ?? []).every((clause) => passes(item, clause)));
  const words = (query.text ?? "").trim().toLowerCase();
  if (words !== "") items = items.filter((item) => item.thing.title.toLowerCase().includes(words));
  const isWaiting =
    "browse" in list ||
    list.savedQuery === CORE_SAVED_QUERY_IDS.waits ||
    list.savedQuery === "github/review-requests";
  const ordered = isWaiting
    ? items.toSorted((a, b) =>
        (a.thing.waitingSince ?? "9").localeCompare(b.thing.waitingSince ?? "9"),
      )
    : items.toSorted((a, b) => b.thing.sourceUpdatedAt.localeCompare(a.thing.sourceUpdatedAt));
  const things = ordered.map((item) => item.thing);
  const repos = tally(ordered, "repo");
  const projects = tally(ordered, "project");
  return replyInMode(query, {
    mode: "first",
    things,
    groups: [],
    total: things.length,
    order: isWaiting ? "waiting" : "newest",
    offerSets: OFFER_SETS,
    facets: [
      ...(repos.length === 0 ? [] : [facet("github", "repo", "Repository", "Repositories", repos)]),
      ...(projects.length === 0
        ? []
        : [facet("tidewatch", "project", "Project", "Projects", projects)]),
    ],
  });
};

/** Counts the values of the tag `key` among `items`, most common first. */
const tally = (items: ReadonlyArray<Item>, key: keyof Tags): InboxFacet["values"] => {
  const counts = new Map<string, number>();
  for (const item of items) {
    const value = item.tags[key];
    if (value !== undefined) counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return [...counts]
    .toSorted((a, b) => b[1] - a[1])
    .map(([value, count]) => ({ value, label: value, count }));
};

/** Plays the controller's `suggestInboxValues`: the values of a tag among the list's items, most common first. */
export const answerInboxValues = (query: InboxValueQuery): InboxValues => {
  const prefix = query.prefix.toLowerCase();
  const values = tally(pickItems(query.list), query.key as keyof Tags).filter((value) =>
    value.label.toLowerCase().startsWith(prefix),
  );
  return { values: values.map((value) => ({ ...value, source: "tidewatch" })) };
};

/** Returns the number the fixture gave the thing `id`, which `buildId` made the id from. */
const readItemNumber = (id: string): number => Number(id.slice(-12));

/** Builds what the pane reads for `thing`: its asks as signal lines, and what its extras add. */
export const buildInboxDetail = (thing: InboxThing): ExternalEntityDetail => ({
  id: thing.id,
  ref: thing.ref,
  kind: thing.kind,
  noun: thing.noun,
  card: "compact",
  pace: thing.kind === "github/pull-request" ? "fast" : "slow",
  patience: thing.patience,
  identifier: thing.identifier,
  title: thing.title,
  url: thing.url,
  ...(thing.status === undefined ? {} : { status: thing.status }),
  lifecycle: "open",
  yours: thing.task !== undefined,
  facts: [],
  concerns: [],
  access: "ok",
  observedAt: thing.observedAt,
  stale: false,
  sourceUpdatedAt: thing.sourceUpdatedAt,
  firstObservedAt: hoursAgo(72),
  ...(thing.waitingSince === undefined ? {} : { waitingSince: thing.waitingSince }),
  ...(thing.task === undefined ? {} : { taskId: thing.task.id }),
  ancestors: [],
  contextComplete: true,
  kindAvailable: true,
  fields: [],
  face: thing.face,
  places: [],
  edges: [],
  links: [],
  hints: [],
  conflicts: [],
  signals: thing.asks.map((ask) => ({
    id: ask.id,
    kind: ask.kind,
    title: ask.say.say,
    ...(ask.asker === undefined ? {} : { asker: ask.asker }),
    priority: "normal" as const,
    status: "open" as const,
    createdAt: ask.createdAt,
    say: ask.say,
    snoozed: false,
    asks: true,
  })),
  openCount: thing.askCount,
  signalCount: thing.askCount,
  timeline: [],
  peers: [],
  offers: OFFER_SETS[thing.offerSetId as keyof typeof OFFER_SETS] ?? [],
  actingConnections: [],
  ...DETAIL_EXTRAS.get(readItemNumber(thing.id)),
});

/** Everything the specimen reads of the Inbox besides the shell's lists. */
export interface InboxRecords {
  readonly outline: InboxOutline;
  /** Answers one page read. `"never"` plays a controller that has not answered yet, which draws the loading shapes. */
  readonly answer: (query: InboxQuery) => InboxReply | "never";
  /** Answers the read of a field's values, which the search offers as it is typed. */
  readonly answerValues: (query: InboxValueQuery) => InboxValues;
  /** What the pane reads for a thing, by id. */
  readonly details: ReadonlyMap<string, ExternalEntityDetail>;
  /** What `signal.read` returns for each ask, by the ask's id. */
  readonly signals: ReadonlyMap<string, Signal>;
  /** What the source shows of a thing, by the thing's id. `"fails"` plays a source that cannot be read. */
  readonly blocks: ReadonlyMap<string, EntityBlocks | "fails">;
  /** Answers the read of the group a thing is in, for the pane of a group. The group scenes set it. */
  readonly answerGroup?: (query: InboxGroupQuery) => InboxGroupDetail;
  /** Whether the live connection is down, which draws the offline pill. */
  readonly isOffline?: boolean;
  /** The selector of what the page draws last, when that is not a row or an empty state. */
  readonly drawn?: string;
  /** The width of the window to draw at, in pixels, which the capture script sets. The default window when left out. */
  readonly windowWidth?: number;
  /** The width the user gave the pane, which the page keeps in `localStorage`. */
  readonly paneWidth?: number;
  /** What the fake controller answers and starts for the start-thread dialog. */
  readonly threadStart?: ThreadStartRecords;
}

const DETAILS = new Map(ALL_THINGS.map((thing) => [thing.id, buildInboxDetail(thing)]));

const SIGNALS = new Map(
  ALL_THINGS.flatMap((thing) =>
    thing.asks.map((ask) => [ask.id, buildAskSignal(thing, ask)] as const),
  ),
);

const BLOCKS = new Map(
  ALL_THINGS.flatMap((thing) => {
    const blocks = PANE_BLOCKS.get(readItemNumber(thing.id));
    return blocks === undefined ? [] : [[thing.id, blocks] as const];
  }),
);

/** What the page does after it draws: presses what a user would press. */
type Play = (page: Document) => Promise<void>;

/** One state of the Inbox page, picked by `?state=`. */
export interface InboxScene {
  readonly name: string;
  readonly records: InboxRecords;
  readonly play?: Play;
}

/** The things the `dialog` states start from: three pull requests and an error, which the controller matches to webshop. */
const DIALOG_THINGS = ["#6244", "#6255", "#6271", "STOREFRONT-1Z9"];

const THREAD_START = buildThreadStartRecords(
  ALL_THINGS.filter((thing) => thing.kind === "github/pull-request").map(({ id, identifier }) => ({
    id,
    identifier,
  })),
  DIALOG_THINGS.map((identifier) => {
    const thing = ALL_THINGS.find((each) => each.identifier === identifier)!;
    const place = thing.face?.place;
    return {
      id: thing.id,
      ref: thing.ref,
      title: thing.title,
      ...(thing.status === undefined ? {} : { status: thing.status.label }),
      ...(place?.type === "text" ? { place: place.text } : {}),
    };
  }),
);

const BASE: InboxRecords = {
  outline: buildInboxWorldOutline(),
  answer: answerInboxQuery,
  answerValues: answerInboxValues,
  details: DETAILS,
  signals: SIGNALS,
  blocks: BLOCKS,
};

/** The two GitHub accounts of the Browse scene: the company's and a contractor's. */
const NORTHWIND_ACCOUNT = buildId(900);
const LABS_ACCOUNT = buildId(903);

const buildRepositoryFacet = (
  connectionId: ReturnType<typeof buildId>,
  values: ReadonlyArray<readonly [string, number]>,
  more = 0,
): InboxFacet => ({
  source: "github",
  connectionId,
  key: "repo",
  label: "Repository",
  plural: "Repositories",
  more,
  values: values.map(([value, count]) => ({ value, label: value, count })),
});

/**
 * The outline of the Browse scene: names as long as real ones. Two GitHub
 * accounts with many repositories (two with the same name under
 * different owners), and a Linear source with long project and team names.
 */
const BROWSE_OUTLINE: InboxOutline = {
  ...BASE.outline,
  sources: [
    {
      source: "github",
      count: 14,
      folded: false,
      accounts: [
        { connectionId: NORTHWIND_ACCOUNT, label: "northwind-market", count: 11 },
        { connectionId: LABS_ACCOUNT, label: "northwind-labs", count: 3 },
      ],
      facets: [
        buildRepositoryFacet(
          NORTHWIND_ACCOUNT,
          [
            ["NorthwindMarket/storefront-web-checkout-experiments", 4],
            ["NorthwindMarket/platform-core", 3],
            ["NorthwindMarket/storefront-web", 2],
            ["NorthwindArchive/storefront-web", 0],
            ["NorthwindMarket/payment-gateway-reconciliation-service", 1],
            ["NorthwindMarket/infrastructure", 1],
            ["NorthwindMarket/mobile-app-android", 0],
            ["NorthwindMarket/mobile-app-ios", 0],
            ["NorthwindMarket/design-system-tokens", 0],
            ["NorthwindMarket/data-warehouse-pipelines", 0],
            ["NorthwindMarket/loyalty-points-engine", 0],
            ["NorthwindMarket/docs", 0],
          ],
          3,
        ),
        buildRepositoryFacet(LABS_ACCOUNT, [
          ["NorthwindLabs/storefront-web", 2],
          ["NorthwindLabs/recommendation-engine-prototype", 1],
          ["NorthwindLabs/docs", 0],
        ]),
      ],
    },
    {
      source: "linear",
      count: 14,
      folded: false,
      accounts: [],
      facets: [
        facet("linear", "project", "Project", "Projects", [
          ...PROJECTS.map((project) => ({
            value: project.name,
            label: project.name,
            count: project.count,
            health: { shape: "ring" as const, tone: project.tone, label: project.name },
          })),
          {
            value: "Warehouse management system rollout for the Rotterdam distribution centre",
            label: "Warehouse management system rollout for the Rotterdam distribution centre",
            count: 0,
            health: { shape: "ring" as const, tone: "attention" as const, label: "At risk" },
          },
        ]),
        facet("linear", "team", "Team", "Teams", [
          { value: "Payments", label: "Payments", count: 6 },
          {
            value: "Checkout and Basket Experience",
            label: "Checkout and Basket Experience",
            count: 3,
          },
        ]),
      ],
    },
  ],
  pins: [
    {
      source: "linear",
      key: "project",
      value: "Checkout revamp",
      label: "Checkout revamp",
      count: 2,
    },
    {
      source: "github",
      connectionId: LABS_ACCOUNT,
      key: "repo",
      value: "NorthwindLabs/recommendation-engine-prototype",
      label: "NorthwindLabs/recommendation-engine-prototype",
      count: 1,
    },
  ],
  fields: [
    ...BASE.outline.fields,
    { key: "project", label: "Project", type: "text", source: "linear" },
  ],
};

const nextFrame = (): Promise<void> =>
  new Promise((resolve) => requestAnimationFrame(() => resolve()));

/** Waits for `selector` to match, for up to five seconds, and returns the element. */
const waitFor = async (page: Document, selector: string): Promise<HTMLElement> => {
  const deadline = performance.now() + 5000;
  let found = page.querySelector<HTMLElement>(selector);
  while (found === null && performance.now() < deadline) {
    await nextFrame();
    found = page.querySelector<HTMLElement>(selector);
  }
  if (found === null) throw new Error(`The Inbox page never drew ${selector}.`);
  return found;
};

/** Types `words` into the search field as a user would, one input event with the whole text. */
const typeSearch = async (page: Document, words: string): Promise<void> => {
  const input = await waitFor(page, ".ib-sx input");
  if (!(input instanceof HTMLInputElement)) throw new Error("The search field is not an input.");
  input.focus();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, words);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await nextFrame();
};

/** Returns the first element that matches `selector` and holds `words`, or `undefined`. */
const findByText = (page: Document, selector: string, words: string): HTMLElement | undefined =>
  [...page.querySelectorAll<HTMLElement>(selector)].find((each) =>
    (each.textContent ?? "").includes(words),
  );

/** Presses the row of the list that holds `words`, as a click does, so the pane opens its thing. */
const openRow = async (page: Document, words: string): Promise<void> => {
  const deadline = performance.now() + 5000;
  let row = findByText(page, ".ib-row", words);
  while (row === undefined && performance.now() < deadline) {
    await nextFrame();
    row = findByText(page, ".ib-row", words);
  }
  if (row === undefined) throw new Error(`The list has no row with "${words}".`);
  row.click();
  await waitFor(page, ".ib-pane-title");
};

/** Presses the item of the rail whose name holds `words`, and waits for the list it opens. */
const openRailItem = async (page: Document, words: string): Promise<void> => {
  await waitFor(page, "[data-rail-item]");
  const item = findByText(page, "[data-rail-item]", words);
  if (item === undefined) throw new Error(`The rail has no item with "${words}".`);
  item.click();
  await waitFor(page, ".ib-row");
};

/**
 * Waits until the pane has read what it draws for the open thing: the answers
 * of its current ask and, with `hasBlocks`, what its source shows of it
 * (blocks, or the line that says they could not be read).
 */
const settlePane = async (page: Document, hasBlocks = true): Promise<void> => {
  await waitFor(page, ".sig.is-open .sig-answers");
  if (hasBlocks) await waitFor(page, ".ib-pane-blocks:not(.ib-pane-blocks-skel)");
};

/** Opens pull request #6244, the thing the drawing's pane is drawn for, and waits for the whole pane. */
const openPullRequest: Play = async (page) => {
  await openRow(page, "#6244");
  await settlePane(page);
};

/** The records of the group scenes: the list draws the linked things as one group. */
const GROUP_RECORDS: InboxRecords = {
  ...BASE,
  answer: answerInboxQueryWithGroup,
  answerGroup: answerInboxGroupOf(SMALL_GROUP),
};

/** The records of the group scene with a pair the Triage agent linked. */
const AGENT_GROUP_RECORDS: InboxRecords = {
  ...BASE,
  answer: answerInboxQueryWithGroup,
  answerGroup: answerInboxGroupOf(AGENT_GROUP),
};

/**
 * The records of the scene where the Triage agent linked pull request #6244
 * to an error no list holds, so the pull request has no group and its pane's
 * Linked section is where the link shows.
 */
const AGENT_LINK_RECORDS: InboxRecords = {
  ...BASE,
  details: new Map(
    [...DETAILS].map(([id, detail]) => [
      id,
      detail.identifier === "#6244"
        ? {
            ...detail,
            links: detail.links.map((link) =>
              link.claim.type === "person"
                ? {
                    ...link,
                    claim: {
                      type: "agent",
                      actor: "session:01a26800-0000-7000-8000-000000000001",
                      agentName: "Triage",
                    },
                    hasPersonClaim: false,
                  }
                : link,
            ),
          }
        : detail,
    ]),
  ),
};

/** The records of the scenes with a group of more than seven things. */
const LARGE_GROUP_RECORDS: InboxRecords = {
  ...BASE,
  answer: answerInboxQueryWithLargeGroup,
  answerGroup: answerInboxGroupOf(LARGE_GROUP),
};

/** Presses the chevron of the first group, which unfolds it, and waits for its members. */
const unfoldGroup: Play = async (page) => {
  const fold = await waitFor(page, ".ib-group-fold");
  fold.click();
  await waitFor(page, '[role="treeitem"][aria-level="2"]');
};

/** Presses the first group's row, as a click does, so the pane opens the group, and waits for its pairs. */
const openGroupPane: Play = async (page) => {
  const row = await waitFor(page, ".ib-row--group");
  row.click();
  await waitFor(page, ".ib-group-pairs");
};

/** Presses L on the row of pull request #6213, which opens "Link to..." for it, and waits for the results. */
const pressLinkOnRow: Play = async (page) => {
  await openRow(page, "#6213");
  const row = findByText(page, ".ib-row", "#6213");
  if (row === undefined) throw new Error("The list has no row with #6213.");
  row.focus();
  row.dispatchEvent(new KeyboardEvent("keydown", { key: "l", bubbles: true }));
  await waitFor(page, ".link-to-item");
};

/**
 * Selects the rows whose text holds each of `needles`, with their ticks, then
 * presses N, which opens the start-thread dialog on them, and returns once the
 * controller's match of a project has answered and the dialog shows it.
 */
const openThreadDialog = async (page: Document, needles: ReadonlyArray<string>): Promise<void> => {
  await waitFor(page, ".ib-row");
  for (const needle of needles) {
    const row = [...page.querySelectorAll<HTMLElement>(".ib-row")].find((each) =>
      (each.textContent ?? "").includes(needle),
    );
    const tick = row?.querySelector<HTMLElement>(".ib-row-tick");
    if (tick === null || tick === undefined) throw new Error(`The list has no row for ${needle}.`);
    tick.click();
    await nextFrame();
  }
  // The dialog opens with Web Animations. Chromium rasterises the chips' marks
  // and the composer's icons a little differently from run to run once they
  // have been animated, which no screenshot wait cures, so these states open
  // with Reduce motion, which the dialog's motion obeys by reading this token.
  page.documentElement.style.setProperty("--dur-2", "0s");
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "n", bubbles: true }));
  await waitFor(page, ".thread-dialog .composer-card");
  // The reason line says "Looking for the project" until the match answers.
  const deadline = performance.now() + 5000;
  while (
    performance.now() < deadline &&
    (page.querySelector(".thread-dialog-why")?.textContent ?? "").startsWith("Looking")
  ) {
    await nextFrame();
  }
};

/**
 * Starts the thread from the dialog that `openThreadDialog` opened, and
 * returns once the first message shows each thing as a card read from the
 * controller, with the undo line ("Started a thread on ...") held up.
 *
 * The line hides itself after 8 seconds by a real timer, which the fixed clock
 * does not stop, so a slow capture would find it gone and measure a different
 * page. A pointer over the line keeps it, the way a user's pointer would.
 */
const startDialogThread = async (page: Document): Promise<void> => {
  await openThreadDialog(page, DIALOG_THINGS);
  (await waitFor(page, '.thread-dialog [title="Start thread"]')).click();
  await waitFor(page, ".thread-dialog-foot");
  const deadline = performance.now() + 5000;
  while (
    performance.now() < deadline &&
    page.querySelectorAll(".msg-card .msg-card-top b").length < DIALOG_THINGS.length
  ) {
    await nextFrame();
  }
  const line = await waitFor(page, ".undo-line.is-on");
  line.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
  await nextFrame();
};

/** The states of the page, in the order the capture takes them. */
export const INBOX_SCENES: ReadonlyArray<InboxScene> = [
  { name: "waits", records: BASE, play: openPullRequest },
  {
    name: "browse",
    records: { ...BASE, outline: BROWSE_OUTLINE },
    play: async (page) => {
      await waitFor(page, ".ib-rail-value");
      const row = [...page.querySelectorAll<HTMLElement>(".ib-rail-value")].find((each) =>
        (each.textContent ?? "").includes("Checkout revamp"),
      );
      if (row === undefined) throw new Error("The rail lists no Checkout revamp.");
      row.click();
      await waitFor(page, ".ib-row");
      await waitFor(page, ".ib-pane-task");
      await waitFor(page, ".ib-pane-blocks:not(.ib-pane-blocks-skel)");
    },
  },
  {
    name: "search",
    records: BASE,
    play: async (page) => {
      await waitFor(page, ".ib-row");
      await typeSearch(page, "team:Checkout waiting:>2h team:");
      // The field keeps the focus, with the values of the open clause offered under it.
      await waitFor(page, '[role="option"]');
    },
  },
  {
    name: "group-closed",
    records: GROUP_RECORDS,
    play: async (page) => {
      await waitFor(page, ".ib-row--group");
    },
  },
  {
    name: "group-open",
    records: GROUP_RECORDS,
    play: unfoldGroup,
  },
  {
    name: "group-large",
    records: LARGE_GROUP_RECORDS,
    play: unfoldGroup,
  },
  {
    name: "group-pane",
    records: GROUP_RECORDS,
    play: async (page) => {
      await unfoldGroup(page);
      await openGroupPane(page);
    },
  },
  {
    name: "group-pane-agent",
    records: AGENT_GROUP_RECORDS,
    play: async (page) => {
      await unfoldGroup(page);
      await openGroupPane(page);
    },
  },
  {
    name: "pane-agent-link",
    records: AGENT_LINK_RECORDS,
    play: openPullRequest,
  },
  {
    name: "group-large-pane",
    records: LARGE_GROUP_RECORDS,
    play: async (page) => {
      await unfoldGroup(page);
      await openGroupPane(page);
    },
  },
  {
    name: "link-to",
    records: BASE,
    play: pressLinkOnRow,
  },
  {
    name: "empty",
    records: {
      ...BASE,
      answer: (query) =>
        "savedQuery" in query.list && query.list.savedQuery === CORE_SAVED_QUERY_IDS.waits
          ? answerNothing(query)
          : answerInboxQuery(query),
      outline: {
        ...BASE.outline,
        savedQueries: SAVED_QUERIES.map((query) =>
          query.id === CORE_SAVED_QUERY_IDS.waits ? { ...query, count: 0 } : query,
        ),
      },
    },
  },
  {
    name: "zero",
    records: {
      ...BASE,
      answer: answerNothing,
      outline: {
        ...BASE.outline,
        savedQueries: SAVED_QUERIES.map((query) => ({ ...query, count: 0 })),
        sources: [],
        pins: [],
      },
    },
  },
  { name: "loading", records: { ...BASE, answer: () => "never", drawn: ".ib-skel" } },
  { name: "offline", records: { ...BASE, isOffline: true } },
  {
    name: "failing",
    records: {
      ...BASE,
      outline: { ...BASE.outline, failing: [{ source: "github", updatedAt: hoursAgo(1) }] },
    },
  },
  {
    name: "selection",
    records: BASE,
    play: async (page) => {
      await waitFor(page, ".ib-row");
      for (const tick of [...page.querySelectorAll<HTMLElement>(".ib-row-tick")].slice(1, 4)) {
        tick.click();
        await nextFrame();
      }
      await waitFor(page, ".ib-pane-members");
    },
  },
  { name: "narrow", records: { ...BASE, paneWidth: 360 }, play: openPullRequest },
  { name: "pane-440", records: { ...BASE, paneWidth: 440 }, play: openPullRequest },
  {
    name: "narrow-menu",
    records: BASE,
    play: async (page) => {
      (await waitFor(page, "button.ib-narrow")).click();
      await waitFor(page, ".ib-narrow-heading");
    },
  },
  { name: "width-1280", records: { ...BASE, windowWidth: 1280 }, play: openPullRequest },
  { name: "width-1024", records: { ...BASE, windowWidth: 1024 }, play: openPullRequest },
  { name: "stacked-880", records: { ...BASE, windowWidth: 880 } },
  {
    // The source cannot be read: the pane draws one quiet line where its blocks would be.
    name: "blocks-failed",
    records: { ...BASE, blocks: new Map([[buildId(1), "fails" as const]]) },
    play: async (page) => {
      await openRow(page, "#6244");
      await waitFor(page, ".ib-pane-blocks-note");
    },
  },
  {
    // A Sentry issue: one ask, and a trend, fields and a stack trace for blocks.
    name: "sentry",
    records: BASE,
    play: async (page) => {
      await openRow(page, "STOREFRONT-1Z9");
      await settlePane(page);
    },
  },
  {
    // The second ask unfolded, which makes it the current one.
    name: "second-ask",
    records: BASE,
    play: async (page) => {
      await openPullRequest(page);
      const head = findByText(page, ".sig-head", "Mei");
      if (head === undefined) throw new Error("The pane has no ask from Mei.");
      head.click();
      await waitFor(page, '.sig.is-open[aria-current="true"] [data-answer=approve]');
    },
  },
  {
    // A reply box open, with words typed that the draft keeps.
    name: "reply",
    records: BASE,
    play: async (page) => {
      await openPullRequest(page);
      (await waitFor(page, "[data-answer=reply]")).click();
      const box = await waitFor(page, ".sig-reply textarea");
      if (!(box instanceof HTMLTextAreaElement))
        throw new Error("The reply box is not a textarea.");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        box,
        "Yes. Finance asked for the invoice's rounding, so I'll move it after VAT today.",
      );
      box.dispatchEvent(new Event("input", { bubbles: true }));
      await nextFrame();
    },
  },
  {
    // An answer that acts on the source, pressed and held: the undo line says when it is sent.
    name: "held",
    records: BASE,
    play: async (page) => {
      await openRow(page, "#6213");
      await settlePane(page);
      (await waitFor(page, "[data-answer=approve]")).click();
      await waitFor(page, ".undo-text, .side-toast-text");
      // The pane moved on to the next thing and took the focus with it; a pointer press shows no ring.
      if (page.activeElement instanceof HTMLElement) page.activeElement.blur();
    },
  },
  {
    // A thing on a Task: the strip under its meta line names the Task, says what runs on it, and views it.
    name: "task",
    records: BASE,
    play: async (page) => {
      await openRailItem(page, "With Hercule");
      await waitFor(page, ".ib-pane-task");
      await waitFor(page, ".ib-pane-blocks:not(.ib-pane-blocks-skel)");
    },
  },
  {
    // A thing that came back after a dismissal: the meta line says what brought it back.
    name: "returned",
    records: BASE,
    play: async (page) => {
      await openRailItem(page, "Everything");
      await openRow(page, "#6230");
      await waitFor(page, ".sig.is-open .sig-answers");
    },
  },
  {
    name: "dialog",
    records: { ...BASE, threadStart: THREAD_START },
    play: (page) => openThreadDialog(page, DIALOG_THINGS),
  },
  {
    // The error alone: no pull request points at a project, so the pick asks.
    name: "dialog-unpicked",
    records: { ...BASE, threadStart: THREAD_START },
    play: (page) => openThreadDialog(page, ["STOREFRONT-1Z9"]),
  },
  {
    name: "dialog-why",
    records: { ...BASE, threadStart: THREAD_START },
    play: async (page) => {
      await openThreadDialog(page, DIALOG_THINGS);
      (await waitFor(page, ".thread-dialog .lip-pick")).click();
      await waitFor(page, ".project-pick-menu:popover-open");
    },
  },
  {
    name: "dialog-started",
    records: { ...BASE, threadStart: THREAD_START },
    play: startDialogThread,
  },
  {
    // The started thread with "Context sent with it" opened.
    name: "dialog-context",
    records: { ...BASE, threadStart: THREAD_START },
    play: async (page) => {
      await startDialogThread(page);
      (await waitFor(page, ".msg-ctx")).click();
      await waitFor(page, ".msg-ctx-body");
      await nextFrame();
    },
  },
];

const connect = (id: string, type: string, label: string): Connection => ({
  id,
  type,
  label,
  displayName: label,
  status: "connected",
  labels: [],
  config: {},
  feedIntervals: {},
  credentials: [],
  createdAt: hoursAgo(24 * 40),
  updatedAt: hoursAgo(24 * 40),
});

const PLUGINS: ReadonlyArray<PluginDetail> = [
  GITHUB_PLUGIN,
  LINEAR_PLUGIN,
  TIDEWATCH_PLUGIN,
  buildPlugin("sentry", "Sentry", SENTRY_MARK),
];

/** The sidebar's lists with the three plugins and their Connections, for a specimen that opens the Inbox. */
export const INBOX_SIDEBAR_RECORDS: SidebarRecords = withThreadStartRecords({
  ...SPECIMEN_RECORDS,
  plugins: PLUGINS,
  connections: [
    connect(buildId(900), "github/github", "acme"),
    connect(buildId(901), "tidewatch/tidewatch", "shop"),
    connect(buildId(902), "sentry/sentry", "northwind"),
  ],
});
