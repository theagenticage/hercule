/**
 * The Artifact operations of the API (`artifact.put`, `query` and `read`),
 * and the check `session.input` makes of a message an artifact's page sent
 * (spec 11, "artifact"; spec 02, Artifact).
 *
 * Each operation checks its `artifact` grant. A put without an id creates an
 * artifact in the caller's session, so only a session creates one; a put
 * with an id adds the next revision, by any caller holding the grant, and
 * the artifact keeps its session. A put writes one `artifact.put` audit
 * entry, which announces the artifact's session on the `artifact` topic.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import {
  ArtifactPutInput,
  ArtifactQuery,
  ArtifactRevisionNumber,
  createDecodeValidationError,
  createNotFoundError,
  createValidationError,
  DEFAULT_PAGE_LIMIT,
  formatArtifactContext,
  Id,
  composePrompt,
  MAX_PROMPT_LENGTH,
  type ArtifactContextReference,
  type ArtifactSummary,
  type ArtifactWithRevision,
  type Forbidden,
  type NotFound,
  type Validation,
} from "@hercule/contract";
import { currentStamp, requireGrant } from "../actor";
import { nowIso, refuseCursor, withTransaction } from "../db";
import { AuditLog } from "../events";
import { artifactRepository } from "./repository";
import { findScriptError } from "./scripts";

const ReadInput = Schema.Struct({ id: Id, revision: Schema.optionalKey(ArtifactRevisionNumber) });

const decodePut = Schema.decodeUnknownEffect(ArtifactPutInput);
const decodeQuery = Schema.decodeUnknownEffect(ArtifactQuery);
const decodeRead = Schema.decodeUnknownEffect(ReadInput);

/** One page of Artifacts, in the contract's shape. */
export interface ArtifactPage {
  readonly items: ReadonlyArray<ArtifactSummary>;
  readonly nextCursor?: string;
}

type OperationError = Forbidden | Validation | NotFound | SqlError;

const NO_SUCH_ARTIFACT = "no such artifact";
const ONLY_A_SESSION_CREATES =
  "an artifact belongs to a thread: put it from a session, or give --id to revise one";
const NEEDS_TITLE = "A new artifact needs a title.";
const TOO_LONG_WITH_ARTIFACT = `The words and the artifact line together pass the ${MAX_PROMPT_LENGTH.toLocaleString("en-US")} characters a prompt may hold. Send shorter words.`;

/** Fails with `Validation` at `path` with `message`. */
const refuse = (path: ReadonlyArray<string>, message: string) =>
  Effect.fail(createValidationError([{ path, message }]));

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const audit = yield* AuditLog;
  const artifacts = yield* artifactRepository;

  const readOrFail = (id: string) =>
    Effect.flatMap(
      artifacts.read(id),
      Option.match({
        onNone: () => Effect.fail(createNotFoundError(NO_SUCH_ARTIFACT)),
        onSome: Effect.succeed,
      }),
    );

  return {
    /**
     * Creates an artifact at revision 1, or with `id` adds its next revision,
     * and returns the artifact with that revision's summary. A revision
     * copies a `title` or `data` left out from the newest one (`data: null`
     * removes the data), and takes input when `input` is true or the newest
     * one did. Fails with `Validation` for a script that does not parse, and
     * for a create by a caller that is not a session or without a title;
     * with `NotFound` for an unknown `id`.
     */
    put: (input: ArtifactPutInput): Effect.Effect<ArtifactSummary, OperationError> =>
      Effect.gen(function* () {
        const actor = yield* requireGrant("artifact.put");
        const put = yield* Effect.mapError(decodePut(input), createDecodeValidationError);
        const scriptError = findScriptError(put.html);
        if (scriptError !== undefined) return yield* refuse(["html"], scriptError);
        const data =
          put.data === undefined ? undefined : put.data === null ? null : JSON.stringify(put.data);
        return yield* withTransaction(
          sql,
          Effect.gen(function* () {
            const at = yield* nowIso;
            const stamp = yield* currentStamp;
            const common = { html: put.html, note: put.note, at, actor: stamp };
            let record;
            let revision;
            if (put.id === undefined) {
              if (actor._tag !== "session") return yield* refuse([], ONLY_A_SESSION_CREATES);
              if (put.title === undefined) return yield* refuse(["title"], NEEDS_TITLE);
              const content = {
                ...common,
                title: put.title,
                data: data ?? null,
                takesInput: put.input === true,
              };
              const id = yield* artifacts.insert(actor.sessionId, "html", content);
              record = {
                id,
                sessionId: actor.sessionId,
                kind: "html" as const,
                createdAt: at,
                createdBy: stamp,
              };
              revision = { number: 1, content };
            } else {
              record = yield* readOrFail(put.id);
              const newest = yield* artifacts.readNewest(put.id);
              const content = {
                ...common,
                title: put.title ?? newest.title,
                data: data === undefined ? newest.data : data,
                takesInput: put.input === true || newest.takesInput,
              };
              yield* artifacts.insertRevision(put.id, newest.revision + 1, content);
              revision = { number: newest.revision + 1, content };
            }
            yield* audit.append({
              kind: "artifact.put",
              actor: stamp,
              record: { topic: "artifact", id: record.sessionId },
              payload: {
                artifactId: record.id,
                sessionId: record.sessionId,
                revision: revision.number,
              },
              at,
            });
            const { content } = revision;
            return {
              ...record,
              newest: {
                revision: revision.number,
                title: content.title,
                takesInput: content.takesInput,
                ...(content.note === undefined ? {} : { note: content.note }),
                hasData: content.data !== null,
                at,
                actor: stamp,
              },
            };
          }),
        );
      }),

    /**
     * Returns one page of the artifacts of a session, or of every session of
     * a workspace (disposed or not), newest first by their newest revision.
     * Fails with `NotFound` for an unknown session or workspace.
     */
    query: (input: ArtifactQuery): Effect.Effect<ArtifactPage, OperationError> =>
      Effect.gen(function* () {
        yield* requireGrant("artifact.query");
        const { sessionId, workspaceId, limit, cursor } = yield* Effect.mapError(
          decodeQuery(input),
          createDecodeValidationError,
        );
        // The schema holds exactly one of the two.
        const scope = sessionId === undefined ? { workspaceId: workspaceId! } : { sessionId };
        const exists =
          sessionId === undefined
            ? yield* artifacts.hasWorkspace(workspaceId!)
            : yield* artifacts.hasSession(sessionId);
        if (!exists) {
          return yield* Effect.fail(
            createNotFoundError(sessionId === undefined ? "no such workspace" : "no such session"),
          );
        }
        const page = yield* refuseCursor(
          artifacts.list(scope, limit ?? DEFAULT_PAGE_LIMIT, cursor),
        );
        return {
          items: page.items,
          ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
        };
      }),

    /**
     * Returns the artifact, every revision's summary (newest first), and the
     * newest revision in full, or the one `revision` names. Fails with
     * `NotFound` for an unknown artifact or revision.
     */
    read: (input: {
      readonly id: string;
      readonly revision?: number;
    }): Effect.Effect<ArtifactWithRevision, OperationError> =>
      Effect.gen(function* () {
        yield* requireGrant("artifact.read");
        const { id, revision } = yield* Effect.mapError(
          decodeRead(input),
          createDecodeValidationError,
        );
        const record = yield* readOrFail(id);
        const revisions = yield* artifacts.listRevisions(id);
        const full = yield* artifacts.readRevision(id, revision ?? revisions[0]!.revision);
        if (Option.isNone(full)) {
          return yield* Effect.fail(createNotFoundError(`no revision ${String(revision)}`));
        }
        return { ...record, revisions, revision: full.value };
      }),
  };
});

/** The Artifact service. Each operation checks its own grant. */
export class ArtifactService extends Context.Service<
  ArtifactService,
  Effect.Success<typeof make>
>()("hercule/controller/artifacts/ArtifactService") {}

export const ArtifactServiceLayer: Layer.Layer<
  ArtifactService,
  never,
  SqlClient.SqlClient | AuditLog
> = Layer.effect(ArtifactService)(make);

/**
 * Checks the `artifact` reference of a `session.input` with `words` to the
 * session `sessionId`, and returns the reference to store, with the
 * revision's title written in (a title the caller sent is replaced), and the
 * artifact line the agent gets after the words (`formatArtifactContext`).
 * Fails with `Validation` at `["context", "0"]` unless the artifact is the
 * session's own and the revision takes input, and at `["text"]` when the
 * words and the line together pass `MAX_PROMPT_LENGTH`. Joins the caller's transaction; checks no
 * grant: `session.input` checked its own.
 */
export const checkArtifactSend = (
  sessionId: string,
  reference: ArtifactContextReference,
  words: string,
): Effect.Effect<
  { readonly reference: ArtifactContextReference; readonly renderedContext: string },
  Validation | SqlError,
  SqlClient.SqlClient
> =>
  Effect.gen(function* () {
    const artifacts = yield* artifactRepository;
    const { artifactId, revision } = reference;
    const record = yield* artifacts.read(artifactId);
    const summary = yield* artifacts.readRevisionSummary(artifactId, revision);
    if (Option.isNone(record) || Option.isNone(summary)) {
      return yield* refuse(
        ["context", "0"],
        `no artifact ${artifactId} with revision ${String(revision)}`,
      );
    }
    if (record.value.sessionId !== sessionId) {
      return yield* refuse(
        ["context", "0"],
        "This artifact belongs to another thread: a page sends only to its own thread.",
      );
    }
    if (!summary.value.takesInput) {
      return yield* refuse(
        ["context", "0"],
        `Revision ${String(revision)} of this artifact was put without --input true, so its page cannot send.`,
      );
    }
    const title = summary.value.title;
    const renderedContext = formatArtifactContext({ artifactId, revision, title });
    if (composePrompt(words, renderedContext).length > MAX_PROMPT_LENGTH) {
      return yield* refuse(["text"], TOO_LONG_WITH_ARTIFACT);
    }
    return { reference: { kind: "artifact", artifactId, revision, title }, renderedContext };
  });
