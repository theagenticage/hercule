/**
 * Artifacts: HTML pages an agent shows the user inside its reply and in the
 * thread's Artifacts pane (GLOSSARY Artifact, spec 02 Artifact).
 *
 * An Artifact belongs to the session that put it, and holds immutable
 * Artifact Revisions. Each revision is a full snapshot: its title, its HTML,
 * the data the page reads as `hercule.data`, and whether it may send input to
 * its thread. A reply shows one revision with the reference
 * `![<title>](artifact:<id>@<revision>)`, so an earlier reply keeps showing
 * the revision it was written with.
 *
 * The bytes live in the database, like a Wiki Page's body, so an artifact
 * outlives its workspace and every client on every machine reads it.
 */
import { Schema } from "effect";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import { closedStruct } from "../closed";
import { Forbidden, Internal, NotFound, Unauthenticated, Validation } from "../errors";
import { Actor, Id, Timestamp } from "../ids";
import { cursorParams, page } from "../pagination";
import { Authenticated } from "../security";
import { bounded, nonBlankLine } from "../strings";

/**
 * The longest HTML of a revision, in UTF-16 code units. The whole request,
 * data included, must also fit the API's body limit of 2 MiB.
 */
export const MAX_ARTIFACT_HTML_LENGTH = 512 * 1024;

/** The longest title, in characters. */
export const MAX_ARTIFACT_TITLE_LENGTH = 120;

/** The longest note on a revision, in characters. */
export const MAX_ARTIFACT_NOTE_LENGTH = 200;

/** The kinds of Artifact. Only `html` in v1; another kind is one more literal. */
export const ARTIFACT_KINDS = ["html"] as const;

export const ArtifactKind = Schema.Literals(ARTIFACT_KINDS);

export type ArtifactKind = Schema.Schema.Type<typeof ArtifactKind>;

/** A revision number. Revision 1 is the artifact as it was first put. */
export const ArtifactRevisionNumber = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

const ArtifactTitle = nonBlankLine(MAX_ARTIFACT_TITLE_LENGTH);
const ArtifactNote = nonBlankLine(MAX_ARTIFACT_NOTE_LENGTH);
const ArtifactHtml = bounded(1, MAX_ARTIFACT_HTML_LENGTH);

/** One revision of an artifact, without its HTML and data. */
export const ArtifactRevisionSummary = Schema.Struct({
  revision: ArtifactRevisionNumber,
  title: Schema.String,
  /** Whether the page may send messages to its thread with `hercule.send`, during user activation (spec 13 section 13). */
  takesInput: Schema.Boolean,
  /** What changed, as the author said; absent on a revision put without one. */
  note: Schema.optionalKey(Schema.String),
  /** Whether the revision has data for `hercule.data`. */
  hasData: Schema.Boolean,
  at: Timestamp,
  actor: Actor,
});

export type ArtifactRevisionSummary = Schema.Schema.Type<typeof ArtifactRevisionSummary>;

/** A row of `artifact.query`: an artifact and its newest revision, without HTML or data. */
export const ArtifactSummary = Schema.Struct({
  id: Id,
  /** The session that put it: its thread is where it sends input. */
  sessionId: Id,
  kind: ArtifactKind,
  createdAt: Timestamp,
  createdBy: Actor,
  newest: ArtifactRevisionSummary,
});

export type ArtifactSummary = Schema.Schema.Type<typeof ArtifactSummary>;

/** One revision in full: its summary, its HTML, and its data or `null`. */
export const ArtifactRevision = Schema.Struct({
  ...ArtifactRevisionSummary.fields,
  html: Schema.String,
  /** The JSON value the page reads as `hercule.data`; `null` when the revision has none. */
  data: Schema.Json,
});

export type ArtifactRevision = Schema.Schema.Type<typeof ArtifactRevision>;

/**
 * What `artifact.read` returns: the artifact, every revision's summary
 * (newest first), and one revision in full, the newest unless `revision`
 * asked for another.
 */
export const ArtifactWithRevision = Schema.Struct({
  id: Id,
  sessionId: Id,
  kind: ArtifactKind,
  createdAt: Timestamp,
  createdBy: Actor,
  revisions: Schema.Array(ArtifactRevisionSummary),
  revision: ArtifactRevision,
});

export type ArtifactWithRevision = Schema.Schema.Type<typeof ArtifactWithRevision>;

/**
 * The payload of `artifact.put`.
 *
 * - Without `id`, it creates an artifact in the caller's session, at revision
 *   1. The caller must be a session, and `title` is required.
 * - With `id`, it adds the next revision. A `title` or `data` left out is
 *   copied from the previous revision, and `data: null` removes the data.
 *   `input` is on when given or when the previous revision had it.
 *
 * The controller refuses HTML with a script that does not parse, naming the
 * script, the line in the HTML, and the parser's message.
 */
export const ArtifactPutInput = closedStruct({
  id: Schema.optionalKey(Id),
  title: Schema.optionalKey(ArtifactTitle),
  html: ArtifactHtml,
  /** Any JSON value; the page reads it as `hercule.data`, which is `null` when there is none. */
  data: Schema.optionalKey(Schema.Json),
  /** Lets the page send messages to its thread with `hercule.send`, during user activation. */
  input: Schema.optionalKey(Schema.Boolean),
  note: Schema.optionalKey(ArtifactNote),
});

export type ArtifactPutInput = Schema.Schema.Type<typeof ArtifactPutInput>;

/**
 * Which artifacts `artifact.query` lists: exactly one of
 *
 * - `sessionId`: the artifacts that session put;
 * - `workspaceId`: the artifacts of every session that ran in that workspace,
 *   also after the workspace was disposed.
 *
 * A wider scope later (a repository, a project) is one more key.
 */
const refuseOtherThanOneScope = Schema.makeFilter(
  (query: { readonly sessionId?: string; readonly workspaceId?: string }) =>
    (query.sessionId === undefined) !== (query.workspaceId === undefined)
      ? undefined
      : "Give exactly one of sessionId and workspaceId.",
);

/** The scope and paging of `artifact.query`. The list is newest first, by its newest revision. */
export const ArtifactQuery = Schema.Struct({
  sessionId: Schema.optionalKey(Id),
  workspaceId: Schema.optionalKey(Id),
  ...cursorParams.fields,
}).check(refuseOtherThanOneScope);

export type ArtifactQuery = Schema.Schema.Type<typeof ArtifactQuery>;

export const artifact = HttpApiGroup.make("artifact")
  .add(
    HttpApiEndpoint.post("put", "/artifacts", {
      payload: ArtifactPutInput,
      success: ArtifactSummary,
      error: [Unauthenticated, Forbidden, Validation, NotFound, Internal],
    }),
    HttpApiEndpoint.get("query", "/artifacts", {
      query: ArtifactQuery,
      success: page(ArtifactSummary),
      error: [Unauthenticated, Forbidden, Validation, NotFound, Internal],
    }),
    HttpApiEndpoint.get("read", "/artifacts/:id", {
      params: { id: Id },
      query: Schema.Struct({ revision: Schema.optionalKey(ArtifactRevisionNumber) }),
      success: ArtifactWithRevision,
      error: [Unauthenticated, Forbidden, Validation, NotFound, Internal],
    }),
  )
  .middleware(Authenticated);
