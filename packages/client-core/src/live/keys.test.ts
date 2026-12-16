import { assert, describe, it } from "vitest";
import { LIVE_SESSION_STATUSES, MUTABLE_LIVE_TOPICS } from "@hercule/contract";
import { buildMachineFiveMinuteScope, FLEET_HOUR_METRICS_SCOPE } from "../fleet/metrics-history";
import { buildQueryKeys, queryKeys, type LiveQueryKey } from "./keys";

/** Checks whether `prefix` matches `key` as TanStack Query matches a prefix: element by element. */
const isPrefixOf = (prefix: LiveQueryKey, key: LiveQueryKey): boolean =>
  prefix.length <= key.length && prefix.every((part, index) => part === key[index]);

/** Returns only the keys of conversations' current sessions among the keys a `session` push invalidates. */
const listConversationSessionKeys = (
  ids: ReadonlyArray<string>,
  conversationIds?: Readonly<Record<string, string | null>>,
) =>
  buildQueryKeys("session", ids, { conversationIds }).filter(
    (key) => key[0] === queryKeys.conversationSession()[0],
  );

describe("buildQueryKeys", () => {
  it("invalidates list and record keys for workspace, discussion, skill, wikiPage, and reviewComment pushes", () => {
    assert.deepStrictEqual(buildQueryKeys("workspace", ["first", "second"]), [
      queryKeys.workspaces(),
      queryKeys.workspace("first"),
      queryKeys.workspace("second"),
    ]);
    assert.deepStrictEqual(buildQueryKeys("workspace", []), [
      queryKeys.workspaces(),
      queryKeys.workspace(),
    ]);

    assert.deepStrictEqual(buildQueryKeys("discussion", ["first", "second"]), [
      queryKeys.discussions(),
      queryKeys.discussion("first"),
      queryKeys.discussion("second"),
    ]);
    assert.deepStrictEqual(buildQueryKeys("discussion", []), [
      queryKeys.discussions(),
      queryKeys.discussion(),
    ]);

    const skillKeys = buildQueryKeys("skill", ["grilling"]);
    assert.deepStrictEqual(skillKeys, [queryKeys.skills(), queryKeys.skill("grilling")]);
    assert.isFalse(skillKeys.some((key) => isPrefixOf(key, queryKeys.skill("teach"))));
    assert.deepStrictEqual(buildQueryKeys("skill", []), [queryKeys.skills(), queryKeys.skill()]);
    const diff = queryKeys.skillDiff("grilling", "e".repeat(64));
    assert.isTrue(buildQueryKeys("skill", ["grilling"]).some((key) => isPrefixOf(key, diff)));
    assert.isFalse(buildQueryKeys("skill", ["teach"]).some((key) => isPrefixOf(key, diff)));

    assert.deepStrictEqual(buildQueryKeys("wikiPage", ["first", "second"]), [
      queryKeys.wikiPages(),
      queryKeys.wikiPage("first"),
      queryKeys.wikiPage("second"),
    ]);
    assert.deepStrictEqual(buildQueryKeys("wikiPage", []), [
      queryKeys.wikiPages(),
      queryKeys.wikiPage(),
    ]);
    const [, wikiPage] = buildQueryKeys("wikiPage", ["p1"]);
    assert.isTrue(isPrefixOf(wikiPage!, queryKeys.wikiPage("p1", 3)));
    assert.isFalse(isPrefixOf(wikiPage!, queryKeys.wikiPage("p2", 3)));
    assert.strictEqual(
      new Set(
        [
          queryKeys.discussions(),
          queryKeys.discussion("a"),
          queryKeys.wikiPages(),
          queryKeys.wikiPage("a"),
        ].map((key) => key[0]),
      ).size,
      4,
    );

    const reviewKeys = buildQueryKeys("reviewComment", ["s1", "s2"]);
    assert.deepStrictEqual(reviewKeys, [
      queryKeys.reviewComments("s1"),
      queryKeys.reviewComments("s2"),
    ]);
    assert.isFalse(reviewKeys.some((key) => isPrefixOf(key, queryKeys.reviewComments("s3"))));
    assert.deepStrictEqual(buildQueryKeys("reviewComment", []), [queryKeys.reviewComments()]);
  });

  it("reads every artifact listing and newest read again on an artifact push, never a fixed revision", () => {
    const keys = buildQueryKeys("artifact", ["session-1"]);
    const reads = (key: LiveQueryKey): boolean => keys.some((prefix) => isPrefixOf(prefix, key));
    assert.isTrue(reads(queryKeys.artifacts("workspace", "workspace-1")));
    assert.isTrue(reads(queryKeys.artifactNewest("artifact-1")));
    assert.isFalse(reads(queryKeys.artifactRevision("artifact-1", 2)));
  });

  it("invalidates Work board, merge check, failure dot, and Task detail keys for ordinary vs derived task pushes", () => {
    assert.isTrue(isPrefixOf(queryKeys.mergeCheck(), queryKeys.mergeCheck("a", "b")));
    assert.isFalse(isPrefixOf(queryKeys.mergeCheck("a", "b"), queryKeys.mergeCheck("b", "a")));

    for (const derived of [undefined, true] as const) {
      for (const ids of [[], ["t1"]]) {
        assert.isTrue(
          buildQueryKeys("task", ids, { derived }).some((key) =>
            isPrefixOf(key, queryKeys.mergeCheck("a", "b")),
          ),
        );
      }
    }

    for (const ids of [[], ["t1"]]) {
      assert.isTrue(
        buildQueryKeys("task", ids).some((key) => isPrefixOf(key, queryKeys.workBoard())),
      );
      assert.isTrue(
        buildQueryKeys("task", ids).some((key) => isPrefixOf(key, queryKeys.taskAttention())),
      );
      assert.isFalse(
        buildQueryKeys("task", ids, { derived: true }).some((key) =>
          isPrefixOf(key, queryKeys.taskAttention()),
        ),
      );
      assert.isTrue(
        buildQueryKeys("task", ids).some((key) => isPrefixOf(key, queryKeys.taskDetail("t1"))),
      );
    }

    assert.deepStrictEqual(buildQueryKeys("task", [], { derived: true }), [
      queryKeys.workBoard(),
      queryKeys.mergeCheck(),
    ]);
    assert.deepStrictEqual(buildQueryKeys("task", ["t1", "t2"], { derived: true }), [
      queryKeys.workBoard(),
      queryKeys.taskDetail("t1"),
      queryKeys.taskDetail("t2"),
      queryKeys.mergeCheck(),
    ]);
  });

  it("reads the Tasks' own reads, and nothing of the Inbox or the entities, for a Task that links nothing", () => {
    const keys = buildQueryKeys("task", ["t1"], { kind: "created", linksNothing: true });
    const reads = (read: LiveQueryKey) => keys.some((key) => isPrefixOf(key, read));
    for (const read of [
      queryKeys.workBoard(),
      queryKeys.taskAttention(),
      queryKeys.tasks({ status: ["open"] }),
      queryKeys.taskDetail("t1"),
      queryKeys.mergeCheck("t1", "t2"),
    ]) {
      assert.isTrue(reads(read), JSON.stringify(read));
    }
    for (const read of [
      queryKeys.inbox({ list: { savedQuery: "waits" } }),
      queryKeys.inboxCount(),
      queryKeys.inboxOutline(),
      queryKeys.externalEntity("e1"),
      queryKeys.taskLinkedEntities("t1"),
      queryKeys.entitySuggestions(),
      queryKeys.taskDetail("t2"),
    ]) {
      assert.isFalse(reads(read), JSON.stringify(read));
    }
  });

  it("lets derived decide a Task push that is marked both, and reads linksNothing on no other topic", () => {
    assert.deepStrictEqual(
      buildQueryKeys("task", ["t1"], { kind: "updated", derived: true, linksNothing: true }),
      buildQueryKeys("task", ["t1"], { kind: "updated", derived: true }),
    );
    const countsOnly = {
      kind: "updated",
      conversationIds: { s1: null },
      countsOnly: true,
    } as const;
    assert.deepStrictEqual(
      buildQueryKeys("session", ["s1"], { ...countsOnly, linksNothing: true }),
      buildQueryKeys("session", ["s1"], countsOnly),
    );
  });

  it("maps exact Inbox, entity pane, signal, connection, and plugin invalidation sets", () => {
    const inboxKeys = [queryKeys.inbox(), queryKeys.inboxCount()];
    const rows: ReadonlyArray<{
      readonly name: string;
      readonly topic: "task" | "signal" | "externalEntity" | "connection" | "plugin";
      readonly derived?: true;
      readonly ids: ReadonlyArray<string>;
      readonly keys: ReadonlyArray<LiveQueryKey>;
    }> = [
      {
        name: "externalEntity with ids",
        topic: "externalEntity",
        ids: ["e1", "e2"],
        keys: [
          ...inboxKeys,
          queryKeys.externalEntity(),
          queryKeys.entityCards(),
          queryKeys.workBoard(),
          queryKeys.task(),
          queryKeys.entitySuggestions(),
        ],
      },
      {
        name: "externalEntity without ids",
        topic: "externalEntity",
        ids: [],
        keys: [
          ...inboxKeys,
          queryKeys.externalEntity(),
          queryKeys.entityCards(),
          queryKeys.workBoard(),
          queryKeys.task(),
          queryKeys.entitySuggestions(),
        ],
      },
      {
        name: "signal with ids",
        topic: "signal",
        ids: ["s1"],
        keys: [
          queryKeys.signals(),
          queryKeys.signal("s1"),
          ...inboxKeys,
          queryKeys.externalEntity(),
        ],
      },
      {
        name: "signal without ids",
        topic: "signal",
        ids: [],
        keys: [queryKeys.signals(), queryKeys.signal(), ...inboxKeys, queryKeys.externalEntity()],
      },
      {
        name: "plain task with ids",
        topic: "task",
        ids: ["t1"],
        keys: [
          queryKeys.tasks(),
          queryKeys.task("t1"),
          ...inboxKeys,
          queryKeys.externalEntity(),
          queryKeys.entitySuggestions(),
          queryKeys.mergeCheck(),
        ],
      },
      {
        name: "plain task without ids",
        topic: "task",
        ids: [],
        keys: [
          queryKeys.tasks(),
          queryKeys.task(),
          ...inboxKeys,
          queryKeys.externalEntity(),
          queryKeys.entitySuggestions(),
          queryKeys.mergeCheck(),
        ],
      },
      {
        name: "derived task",
        topic: "task",
        derived: true,
        ids: ["t1"],
        keys: [queryKeys.workBoard(), queryKeys.taskDetail("t1"), queryKeys.mergeCheck()],
      },
      {
        name: "connection with ids",
        topic: "connection",
        ids: ["c1"],
        keys: [
          queryKeys.connections(),
          queryKeys.connection("c1"),
          queryKeys.signals(),
          queryKeys.signal(),
          ...inboxKeys,
          queryKeys.externalEntity(),
          queryKeys.entityCards(),
          queryKeys.workBoard(),
          queryKeys.task(),
          queryKeys.entitySuggestions(),
        ],
      },
      {
        name: "connection without ids",
        topic: "connection",
        ids: [],
        keys: [
          queryKeys.connections(),
          queryKeys.connection(),
          queryKeys.signals(),
          queryKeys.signal(),
          ...inboxKeys,
          queryKeys.externalEntity(),
          queryKeys.entityCards(),
          queryKeys.workBoard(),
          queryKeys.task(),
          queryKeys.entitySuggestions(),
        ],
      },
      {
        name: "plugin",
        topic: "plugin",
        ids: ["github"],
        keys: [
          queryKeys.plugins(),
          queryKeys.connection(),
          queryKeys.signals(),
          queryKeys.signal(),
          ...inboxKeys,
          queryKeys.externalEntity(),
          queryKeys.entityCards(),
          queryKeys.workBoard(),
          queryKeys.task(),
          queryKeys.entitySuggestions(),
        ],
      },
    ];

    for (const row of rows) {
      assert.deepStrictEqual(
        buildQueryKeys(row.topic, row.ids, { derived: row.derived }),
        row.keys,
        row.name,
      );
    }

    // Rail outline shares Inbox prefix; context cards invalidate only on entity/connection/plugin pushes.
    for (const topic of ["task", "signal", "externalEntity", "connection", "plugin"] as const) {
      assert.isTrue(
        buildQueryKeys(topic, ["x"]).some((read) => isPrefixOf(read, queryKeys.inboxOutline())),
        topic,
      );
    }
    assert.notDeepEqual(
      queryKeys.inboxOutline(),
      queryKeys.inbox({ list: { savedQuery: "waits" } }),
    );
    for (const topic of ["externalEntity", "connection", "plugin"] as const) {
      assert.isTrue(
        buildQueryKeys(topic, []).some((key) => isPrefixOf(key, queryKeys.entityCards(["e1"]))),
        topic,
      );
    }
    for (const topic of ["task", "signal"] as const) {
      assert.isFalse(
        buildQueryKeys(topic, []).some((key) => isPrefixOf(key, queryKeys.entityCards(["e1"]))),
        topic,
      );
    }
    assert.isFalse(
      buildQueryKeys("externalEntity", ["e1"]).some((read) =>
        isPrefixOf(read, queryKeys.signals({ view: "to-do" })),
      ),
    );
    assert.isTrue(
      buildQueryKeys("signal", ["first"]).some((key) =>
        isPrefixOf(key, queryKeys.signals({ view: "to-do" })),
      ),
    );
    for (const topic of ["workflow", "connection", "plugin"] as const) {
      const keys = buildQueryKeys(topic, ["changed"]);
      assert.isTrue(keys.some((key) => isPrefixOf(key, queryKeys.signals({ view: "to-do" }))));
      assert.isTrue(keys.some((key) => isPrefixOf(key, queryKeys.signal("any"))));
    }
    assert.isTrue(
      buildQueryKeys("plugin", ["github"]).some((key) =>
        isPrefixOf(key, queryKeys.connection("any")),
      ),
    );
  });

  it("handles workflow, run, and session pushes for Inbox, entity panes, triggers, strips, and non-matching topics", () => {
    const inboxKeys = [queryKeys.inbox(), queryKeys.inboxCount()];

    const wfNamed = buildQueryKeys("workflow", ["w1"]);
    for (const key of [
      queryKeys.inbox(),
      queryKeys.externalEntity(),
      queryKeys.triggers(),
      queryKeys.triggers("w2"),
    ]) {
      assert.isTrue(wfNamed.some((read) => isPrefixOf(read, key)));
    }
    for (const key of [queryKeys.inboxCount(), queryKeys.entitySuggestions()]) {
      assert.isFalse(wfNamed.some((read) => isPrefixOf(read, key)));
    }

    const wfDerived = buildQueryKeys("workflow", ["w1"], { derived: true });
    assert.deepStrictEqual(wfDerived, [
      queryKeys.workflows(),
      queryKeys.workflow("w1"),
      queryKeys.triggers(),
    ]);
    for (const key of [
      ...inboxKeys,
      queryKeys.externalEntity(),
      queryKeys.entitySuggestions(),
      queryKeys.signals(),
    ]) {
      assert.isFalse(wfDerived.some((read) => isPrefixOf(read, key)));
    }

    const wfEmpty = buildQueryKeys("workflow", []);
    for (const key of [...inboxKeys, queryKeys.externalEntity()]) {
      assert.isFalse(wfEmpty.some((read) => isPrefixOf(read, key)));
    }

    for (const topic of ["run", "session", "wikiPage"] as const) {
      for (const ids of [[], ["x"]]) {
        const keys = buildQueryKeys(topic, ids);
        for (const key of [
          ...inboxKeys,
          queryKeys.externalEntity(),
          queryKeys.entitySuggestions(),
        ]) {
          assert.isFalse(
            keys.some((read) => isPrefixOf(read, key)),
            `a ${topic} push naming ${ids.join() || "no ids"}`,
          );
        }
      }
    }

    assert.isTrue(
      buildQueryKeys("run", ["r1"]).some((key) =>
        isPrefixOf(key, queryKeys.runs({ newestPerWorkflow: 20 })),
      ),
    );
    assert.isTrue(
      buildQueryKeys("session", ["s1"]).some((key) =>
        isPrefixOf(
          key,
          queryKeys.sessions({
            kind: ["agent", "run", "assistant"],
            status: LIVE_SESSION_STATUSES,
            archived: false,
          }),
        ),
      ),
    );
  });

  it("scopes conversationSession invalidations by conversationIds and keeps them outside the sessions prefix", () => {
    assert.deepStrictEqual(
      listConversationSessionKeys(["thread-1", "run-session"], {
        "thread-1": null,
        "run-session": null,
      }),
      [],
    );
    assert.deepStrictEqual(
      listConversationSessionKeys(["ada-old", "thread-1", "milo-current", "ada-new"], {
        "ada-old": "ada-conversation",
        "thread-1": null,
        "milo-current": "milo-conversation",
        "ada-new": "ada-conversation",
      }),
      [
        queryKeys.conversationSession("ada-conversation"),
        queryKeys.conversationSession("milo-conversation"),
      ],
    );
    assert.deepStrictEqual(listConversationSessionKeys(["s1"]), [queryKeys.conversationSession()]);
    assert.deepStrictEqual(listConversationSessionKeys(["s1", "s2"], { s1: null }), [
      queryKeys.conversationSession(),
    ]);
    assert.deepStrictEqual(listConversationSessionKeys([]), [queryKeys.conversationSession()]);
    assert.notStrictEqual(queryKeys.conversationSession("c1")[0], queryKeys.sessions()[0]);
  });

  it("never invalidates runningTurn, sender, composer skills, or runnerMetrics via mutable topic pushes", () => {
    const runningTurn = queryKeys.runningTurn("s1");
    const sender = queryKeys.sender("s1");
    for (const topic of MUTABLE_LIVE_TOPICS) {
      for (const ids of [[], ["s1"]]) {
        const pushed = buildQueryKeys(topic, ids, { conversationIds: { s1: "c1" } });
        assert.deepStrictEqual(
          pushed.filter((key) => isPrefixOf(key, runningTurn)),
          [],
          `runningTurn: ${topic} (${ids.join() || "none"})`,
        );
        assert.deepStrictEqual(
          pushed.filter((key) => isPrefixOf(key, sender)),
          [],
          `sender: ${topic} (${ids.join() || "none"})`,
        );
      }
    }
    assert.isFalse(isPrefixOf(queryKeys.transcript("s1"), runningTurn));
    assert.isFalse(isPrefixOf(runningTurn, queryKeys.transcript("s1")));

    // Composer skill lists stay outside session and skill invalidations and key on runner/repos or session id.
    for (const pushed of [buildQueryKeys("session", ["s1"]), buildQueryKeys("skill", [])]) {
      assert.isFalse(pushed.some((key) => isPrefixOf(key, queryKeys.sessionSkills("s1"))));
      assert.isFalse(pushed.some((key) => isPrefixOf(key, queryKeys.previewSkills())));
    }
    assert.isFalse(isPrefixOf(queryKeys.session("s1"), queryKeys.sessionSkills("s1")));
    const filter = { runnerId: "r1", resourceId: ["a", "b"] };
    assert.isTrue(isPrefixOf(queryKeys.previewSkills(), queryKeys.previewSkills(filter)));
    assert.notDeepEqual(
      queryKeys.previewSkills(filter),
      queryKeys.previewSkills({ runnerId: "r1", resourceId: ["a"] }),
    );
    assert.isTrue(isPrefixOf(queryKeys.sessionSkills(), queryKeys.sessionSkills("s1")));
    assert.notDeepEqual(queryKeys.sessionSkills("s1"), queryKeys.sessionSkills("s2"));

    // Runner metrics history is never invalidated and distinguishes scopes.
    assert.deepEqual(buildQueryKeys("runnerMetrics", []), []);
    assert.deepEqual(buildQueryKeys("runnerMetrics", ["r1"]), []);
    const metricKey = queryKeys.runnerMetrics(buildMachineFiveMinuteScope("r1"));
    for (const topic of ["runner", "session", "provider"] as const) {
      assert.isFalse(buildQueryKeys(topic, []).some((pushed) => isPrefixOf(pushed, metricKey)));
    }
    const metricKeys = [
      queryKeys.runnerMetrics(FLEET_HOUR_METRICS_SCOPE),
      metricKey,
      queryKeys.runnerMetrics(buildMachineFiveMinuteScope("r2")),
    ];
    assert.strictEqual(
      new Set(metricKeys.map((key) => JSON.stringify(key))).size,
      metricKeys.length,
    );
    assert.deepEqual(metricKey, queryKeys.runnerMetrics(buildMachineFiveMinuteScope("r1")));
  });

  it("invalidates mcpServer pages and only refreshes projects/settings on delete", () => {
    const updated = buildQueryKeys("mcpServer", ["a"], { kind: "updated" });
    assert.deepStrictEqual(updated, [queryKeys.mcpServers(), queryKeys.mcpServer("a")]);
    assert.isFalse(updated.some((key) => isPrefixOf(key, queryKeys.mcpServer("b"))));
    assert.deepStrictEqual(buildQueryKeys("mcpServer", [], { kind: "updated" }), [
      queryKeys.mcpServers(),
      queryKeys.mcpServer(),
    ]);

    for (const kind of ["updated", "created", undefined] as const) {
      for (const ids of [["a"], []]) {
        const keys = buildQueryKeys("mcpServer", ids, { kind });
        assert.isFalse(keys.some((key) => isPrefixOf(key, queryKeys.project("p1"))));
        assert.isFalse(keys.some((key) => isPrefixOf(key, queryKeys.settings())));
      }
    }

    const deleted = buildQueryKeys("mcpServer", ["a"], { kind: "deleted" });
    assert.isTrue(deleted.some((key) => isPrefixOf(key, queryKeys.project("p1"))));
    assert.isTrue(deleted.some((key) => isPrefixOf(key, queryKeys.settings())));
  });
});
