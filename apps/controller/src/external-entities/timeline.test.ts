/**
 * Tests what a timeline treats as news and how a stored change reads:
 *
 * - `detectSourceChanges`: which updates of an existing entity are news
 * - `renderEntityChange`: the words, from the kind's templates or the core's
 *   own, and the cut to the bound of a sentence
 * - the words of a link, worked out at read time from what the user can open
 * - the stored list: one insert per call, the cap of 50 per ref, the newest
 *   change of many refs in one read
 *
 * What a reconcile or a refresh writes on a timeline is tested beside the
 * repository, in `repository.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { MAX_ENTITY_REASON_LENGTH } from "@hercule/contract";
import { inTransaction, TestDatabase } from "../db/testing";
import {
  detectSourceChanges,
  renderEntityChange,
  timelineRepository,
  type EntityChangeRecord,
} from "./timeline";

const status = (label: string) => JSON.stringify({ shape: "dot", tone: "quiet", label });

const detect = (
  existing: {
    completeness: "full" | "partial";
    owner: string | null;
    status: string | null;
    status_key: string | null;
  },
  changes: Record<string, string | null>,
  incomingIsPartial = false,
) =>
  detectSourceChanges({
    ref: "acme:ticket:t1",
    existing,
    incomingIsPartial,
    changes,
  });

describe("detectSourceChanges", () => {
  const full = {
    completeness: "full",
    owner: "Mei",
    status: status("Open"),
    status_key: "open",
  } as const;

  it("detects owner and status-key transitions while ignoring no-op, word-only, and partial-to-full updates", () => {
    expect(detect(full, { owner: "Kofi" }), "new owner").toEqual([
      { ref: "acme:ticket:t1", reason: "reassigned", person: "Kofi" },
    ]);
    expect(detect({ ...full, owner: null }, { owner: "Kofi" }), "none->owner").toHaveLength(1);
    expect(
      detect(full, { status_key: "in_review", status: status("In review") }),
      "status key change",
    ).toEqual([{ ref: "acme:ticket:t1", reason: "moved", value: "In review" }]);
    expect(
      detect(full, { owner: "Kofi", status_key: "done", status: status("Done") }).map(
        (c) => c.reason,
      ),
      "owner before status",
    ).toEqual(["reassigned", "moved"]);
    expect(detect(full, { owner: null }), "cleared owner").toEqual([
      { ref: "acme:ticket:t1", reason: "reassigned" },
    ]);
    expect(detect({ ...full, owner: null }, { owner: null }), "still no owner").toEqual([]);
    expect(detect(full, { status_key: "reopened" }), "different key same word").toEqual([
      { ref: "acme:ticket:t1", reason: "moved", value: "Open" },
    ]);
    expect(
      detect({ ...full, status_key: null }, { status_key: "open", status: status("Open") }),
      "no previous status",
    ).toEqual([]);

    for (const [label, changes] of [
      ["clears status", { status_key: null, status: null }],
      ["same key renamed word", { status: status("Open (renamed)") }],
      [
        "tone-only change",
        { status: JSON.stringify({ shape: "dot", tone: "attention", label: "Open" }) },
      ],
      ["other columns", { title: "A new title" }],
    ] as const) {
      expect(detect(full, changes), label).toEqual([]);
    }

    const partial = {
      completeness: "partial",
      owner: null,
      status: status("Open"),
      status_key: "open",
    } as const;
    expect(
      detect(partial, { owner: "Kofi", status_key: "done", status: status("Done") }),
      "partial->full",
    ).toEqual([]);
    expect(
      detect(partial, { status_key: "done", status: status("Done") }, true),
      "partial->partial",
    ).toHaveLength(1);
  });
});

describe("renderEntityChange", () => {
  const row = (
    reason: "reassigned" | "moved" | "linked",
    facts: { person?: string; value?: string },
    reasonTemplates: unknown = null,
  ) => ({
    reason,
    person: facts.person ?? null,
    value: facts.value ?? null,
    target_ref: null as string | null,
    observed_at: "2026-03-01T00:05:00.000Z",
    reason_templates: reasonTemplates === null ? null : JSON.stringify(reasonTemplates),
  });

  it("renders defaults, kind templates, fallbacks, and length truncation", () => {
    for (const input of [
      { reason: "reassigned", facts: { person: "Kofi" }, say: "Now with Kofi" },
      { reason: "moved", facts: { value: "In review" }, say: "Moved to In review" },
      { reason: "linked", facts: {}, words: "ACME-12", say: "Linked ACME-12" },
    ] as const) {
      expect(
        renderEntityChange(
          row(input.reason, input.facts),
          "words" in input ? input.words : undefined,
        ),
        input.reason,
      ).toEqual({
        reason: input.reason,
        sentence: { say: input.say, tone: "plain" },
        at: "2026-03-01T00:05:00.000Z",
      });
    }

    const cleared = row("reassigned", {});
    expect(renderEntityChange(cleared).sentence).toEqual({ say: "Unassigned", tone: "plain" });
    expect(
      renderEntityChange({
        ...cleared,
        reason_templates: JSON.stringify({
          unassigned: { say: "Nobody has it now", tone: "attention" },
        }),
      }).sentence,
    ).toEqual({ say: "Nobody has it now", tone: "attention" });

    expect(
      renderEntityChange(
        row("linked", {}, { linked: { say: "Joined to {value}", tone: "good" } }),
        "a pull request you cannot open",
      ).sentence,
    ).toEqual({ say: "Joined to a pull request you cannot open", tone: "good" });

    expect(
      renderEntityChange(
        row(
          "reassigned",
          { person: "Kofi" },
          {
            reassigned: { say: "{person} has taken it over", tone: "attention" },
            assigned: { say: "Assigned to you", tone: "plain" },
          },
        ),
      ).sentence,
    ).toEqual({ say: "Kofi has taken it over", tone: "attention" });

    expect(
      renderEntityChange(
        row(
          "moved",
          { value: "Done" },
          { reassigned: { say: "{person} took it", tone: "attention" } },
        ),
      ).sentence,
    ).toEqual({ say: "Moved to Done", tone: "plain" });

    expect(
      renderEntityChange(
        row(
          "moved",
          { value: "Done" },
          { moved: { say: "Now #{number} is {value}", tone: "attention" } },
        ),
      ).sentence,
    ).toEqual({ say: "Moved to Done", tone: "plain" });

    const person = `${"Kofi ".repeat(60)}Mensah`;
    const { say } = renderEntityChange(row("reassigned", { person })).sentence;
    expect(say.length).toBeLessThanOrEqual(MAX_ENTITY_REASON_LENGTH);
    expect(say.endsWith("…")).toBe(true);
  });
});

/** Runs `body` on a fresh migrated database, in one transaction. */
const run = <A>(
  body: (context: {
    readonly timeline: Effect.Success<typeof timelineRepository>;
    readonly sql: SqlClient.SqlClient;
  }) => Effect.Effect<A, unknown, SqlClient.SqlClient>,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const timeline = yield* timelineRepository;
      return yield* body({ timeline, sql });
    }).pipe(inTransaction, Effect.provide(TestDatabase), Effect.orDie),
  );

const moved = (ref: string, value: string): EntityChangeRecord => ({ ref, reason: "moved", value });

describe("the stored timeline", () => {
  it("reads oldest-first per ref, caps at 50 per ref, stores linked refs with null words, and deletes orphans", async () => {
    const outcome = await run(({ timeline, sql }) =>
      Effect.gen(function* () {
        yield* timeline.recordEntityChanges(
          [moved("a", "One"), moved("b", "Other"), moved("a", "Two")],
          "2026-03-01T00:00:00.000Z",
        );
        yield* timeline.recordEntityChanges([moved("a", "Three")], "2026-03-01T00:01:00.000Z");
        const readA = yield* timeline.readTimeline("a");

        yield* timeline.recordEntityChanges(
          Array.from({ length: 49 }, (_, index) => moved("full", `S${index}`)),
          "2026-03-01T00:00:00.000Z",
        );
        yield* timeline.recordEntityChanges(
          Array.from({ length: 7 }, (_, index) => moved("full", `T${index}`)),
          "2026-03-01T00:01:00.000Z",
        );
        yield* timeline.recordEntityChanges([moved("other", "Done")], "2026-03-01T00:02:00.000Z");
        const full = yield* timeline.readTimeline("full");
        const other = yield* timeline.readTimeline("other");

        yield* timeline.recordEntityChanges(
          [
            { ref: "linked-a", reason: "linked", targetRef: "acme:pr:12" },
            moved("linked-a", "Done"),
          ],
          "2026-03-01T00:00:00.000Z",
        );
        const linkedRead = yield* timeline.readTimeline("linked-a");

        yield* timeline.recordLinks(
          [{ fromRef: "pair-a", toRef: "acme:pr:99" }],
          "2026-03-01T00:00:00.000Z",
        );
        const linkRows = yield* sql<{ readonly ref: string; readonly value: string | null }>`
          SELECT ref, value FROM external_entity_timeline
          WHERE ref IN ('pair-a', 'acme:pr:99') ORDER BY id`;

        const deleted = yield* timeline.deleteOrphanedChanges();
        const remaining = (yield* sql`SELECT id FROM external_entity_timeline`).length;
        return { readA, full, other, linkedRead, linkRows, deleted, remaining };
      }),
    );

    expect(outcome.readA.map((c) => c.sentence.say)).toEqual([
      "Moved to One",
      "Moved to Two",
      "Moved to Three",
    ]);
    expect(outcome.readA.map((c) => c.at)).toEqual([
      "2026-03-01T00:00:00.000Z",
      "2026-03-01T00:00:00.000Z",
      "2026-03-01T00:01:00.000Z",
    ]);
    expect(outcome.full).toHaveLength(50);
    expect(outcome.full[0]!.sentence.say).toBe("Moved to S6");
    expect(outcome.full.at(-1)!.sentence.say).toBe("Moved to T6");
    expect(outcome.other).toHaveLength(1);
    expect(outcome.linkedRead.map((c) => c.ref)).toEqual(["acme:pr:12", undefined]);
    expect(outcome.linkRows).toEqual([
      { ref: "pair-a", value: null },
      { ref: "acme:pr:99", value: null },
    ]);
    expect(outcome.deleted).toBeGreaterThan(0);
    expect(outcome.remaining).toBe(0);
  });

  it("writes batches in 2 statements, reads latest changes in 1 statement, and resolves linked nouns in 3 statements", async () => {
    const writeStmts: Array<string> = [];
    const latestStmts: Array<string> = [];
    const linkStmts: Array<string> = [];
    const recordTo = (bucket: Array<string>) =>
      Effect.provideService(Statement.CurrentTransformer, (statement) =>
        Effect.sync(() => {
          bucket.push(statement.compile()[0]);
          return statement;
        }),
      );

    const outcome = await run(({ timeline }) =>
      Effect.gen(function* () {
        yield* timeline
          .recordEntityChanges(
            Array.from({ length: 30 }, (_, index) => moved(`ref-${index}`, "Done")),
            "2026-03-01T00:00:00.000Z",
          )
          .pipe(recordTo(writeStmts));
        yield* timeline.recordEntityChanges(
          [moved("a", "One"), moved("b", "Other"), moved("a", "Two")],
          "2026-03-01T00:00:00.000Z",
        );
        const latest = yield* timeline
          .readLatestChanges(["a", "b", "quiet"])
          .pipe(recordTo(latestStmts));

        const kinds = [
          { kind: "acme/pull-request", noun: "Pull request", refPrefix: "acme:pr:" },
          { kind: "acme/issue", noun: "Issue", refPrefix: "acme:issue:" },
        ];
        yield* timeline.recordEntityChanges(
          [
            { ref: "links", reason: "linked", targetRef: "acme:pr:12" },
            { ref: "links", reason: "linked", targetRef: "acme:issue:4" },
            { ref: "links", reason: "linked", targetRef: "other:thing:9" },
          ],
          "2026-03-01T00:00:00.000Z",
        );
        const withKinds = yield* timeline.readTimeline("links", kinds).pipe(recordTo(linkStmts));
        const withoutKinds = yield* timeline.readTimeline("links");
        return { latest, withKinds, withoutKinds };
      }),
    );

    expect(writeStmts).toHaveLength(2);
    expect(latestStmts).toHaveLength(1);
    expect(new Map([...outcome.latest].map(([ref, c]) => [ref, c.sentence.say]))).toEqual(
      new Map([
        ["a", "Moved to Two"],
        ["b", "Moved to Other"],
      ]),
    );
    expect(outcome.withKinds.map((c) => c.sentence.say)).toEqual([
      "Linked a pull request you cannot open",
      "Linked an issue you cannot open",
      "Linked a thing you cannot open",
    ]);
    expect(outcome.withoutKinds.map((c) => c.sentence.say)).toEqual([
      "Linked a thing you cannot open",
      "Linked a thing you cannot open",
      "Linked a thing you cannot open",
    ]);
    expect(linkStmts).toHaveLength(3);
  });
});
