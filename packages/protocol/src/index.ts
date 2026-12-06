/**
 * The controller-runner protocol: one versioned catalogue of the messages that
 * cross the single WebSocket a runner holds with its controller.
 *
 * When a hello cannot be accepted, the other side closes the socket with a
 * reason rather than sending a message, which is why the catalogue has no
 * error message.
 *
 * This package sits on the runner's import path, so it depends on nothing but
 * `effect`.
 */
import { Schema } from "effect";

import {
  Bytes,
  CredentialVariable,
  Fact,
  HarnessAccount,
  HarnessCredential,
  HarnessHome,
  HERCULE_ID_PATTERN,
  ModelArgument,
  ProviderAccountId,
  RECORDED_FOLDER_NAME_PATTERN,
  MAX_FACT_ITEMS,
  MAX_FACT_LENGTH,
  MAX_MESSAGE_LENGTH,
  MAX_PROBE_MODELS,
  MAX_SECRET_VALUE_LENGTH,
  Seq,
  Sequenced,
  StorageId,
  Subdirectory,
  Timestamp,
  UsageCredit,
  UsageReading,
  UsageWindow,
  WorkspaceStepKey,
} from "./primitives";
import { FolderProblemsReport } from "./folder-problems";
import { ModelDescriptor } from "./models";
import {
  AccountUsageReported,
  FilesEdited,
  GithubTokenAnswer,
  GithubTokenRequest,
  SessionEvent,
  SessionInput,
  SessionInputResult,
  SessionInterrupt,
  SessionRespondToApprovalRequest,
  SessionRespondToQuestion,
  SessionRespondToQuestionResult,
  SessionsReport,
  SessionStart,
  SessionStop,
} from "./sessions";
import { TextGenerationReport, TextGenerationRequest } from "./text-generation";
import {
  CredentialAnswer,
  CredentialRequest,
  DiskUsageReport,
  WorkspaceDispose,
  WorkspaceDetach,
  WorkspaceProvision,
  WorkspaceReport,
  WorkspaceInspect,
  WorkspaceInspection,
  RepositorySkillsInspect,
  RepositorySkillsInspection,
  BranchListRequest,
  BranchListReport,
  RepositorySkillsPreview,
  WorkspaceChangesReport,
  WorkspaceChangesRequest,
  WorkspaceFileDiffReport,
  WorkspaceFileDiffRequest,
  WorkspaceFileDiffsReport,
  WorkspaceFileDiffsRequest,
} from "./workspaces";
import {
  WorkspaceStepResult,
  WorkspaceStepsReport,
  WorkspaceStepStart,
  WorkspaceStepSettle,
} from "./workspace-steps";

export * from "./adapter-errors";
export * from "./attachments";
export * from "./folder-problems";
export * from "./image-signatures";
export * from "./identity-port";
export * from "./models";
export * from "./output-schema";
export * from "./remote";
export * from "./sessions";
export * from "./skill-reference";
export * from "./skills";
export * from "./text-generation";
export * from "./workspace-steps";
export * from "./workspaces";
export {
  Bytes,
  CredentialVariable,
  Fact,
  HarnessAccount,
  HarnessCredential,
  HarnessHome,
  HERCULE_ID_PATTERN,
  ModelArgument,
  ProviderAccountId,
  RECORDED_FOLDER_NAME_PATTERN,
  MAX_FACT_ITEMS,
  MAX_FACT_LENGTH,
  MAX_MESSAGE_LENGTH,
  MAX_PROBE_MODELS,
  MAX_SECRET_VALUE_LENGTH,
  Sequenced,
  StorageId,
  Subdirectory,
  Timestamp,
  UsageCredit,
  UsageReading,
  UsageWindow,
  WorkspaceStepKey,
};

/**
 * The runner protocol version. A runner on any other version is refused at
 * hello, with a message telling the user to upgrade it.
 *
 * - Version 2 put a session's first input on `SessionStart`.
 * - Version 3 added subagents: the `subagentId` on session events and on
 *   `SessionInterrupt`. A capability with a fallback would not be safe here.
 *   A controller that ignored `subagentId` would book a subagent's turns to
 *   the session's own agent, and a runner that ignored it would stop the
 *   whole session where the user asked to stop one subagent (spec 03
 *   section 2.2).
 * - Version 4 prevents older peers from displaying incomplete usage as exact.
 * - Version 5 added the `output_too_large` failure of a workspace step. An
 *   older controller could not decode it and would close the socket on it,
 *   again after every reconnect, so the two refuse each other at hello.
 * - Version 6 added controller promotion: the `ForwardingPointer` frame that
 *   tells a runner where its controller moved (spec 03 section 8.3).
 * - Version 7 added the `file_read` and `file_search` item kinds. An older
 *   controller could not decode an item of either kind, for the same reason
 *   as version 5.
 * - Version 8 added async questions (`async` on a `question` request) and the
 *   `SessionRespondToQuestionResult` frame. An older controller could not
 *   decode an async question or the result frame, and an older runner never
 *   sends the result that a newer controller waits for, so the two refuse each
 *   other at hello.
 * - Version 9 added the `runtime.notice` event. An older controller could not
 *   decode it and would close the socket on it, again after every reconnect, so
 *   the two refuse each other at hello.
 * - Version 10 replaced the `message` of a refused `SessionInputResult` with a
 *   typed `error`. An older controller could not decode the refused result, and
 *   an older runner sends a refusal the newer controller cannot read, so the
 *   two refuse each other at hello.
 * - Version 11 added the `unknown` event, which carries an event whose `_tag`
 *   the receiver does not know. From this version on, a runner may add an event
 *   tag without a version bump, and a controller on 11 or later stores the new
 *   event as `unknown`. A controller on 10 would close the socket on it, so the
 *   two refuse each other at hello.
 * - Version 12 added the `todo_list` item kind, which changes the shape of the
 *   item events: an 11 peer cannot decode an item of that kind. It also brought
 *   back the `item.updated` event, which on its own would need no bump since 11.
 *   A controller on 11 would not store the item and would close the socket on
 *   it, again after every reconnect, so the two refuse each other at hello.
 * - Version 13 added the `wait` and `image_generation` item kinds. A controller
 *   on 12 could not decode an item of either kind and would close the socket
 *   on it, again after every reconnect, so the two refuse each other at hello.
 * - Version 14 renamed the frame fields that name a harness: `harnessId` on
 *   the probe, install, login and session start requests and on the text
 *   generation request, `harnessRefs` on events, and `harnesses` in the runner
 *   facts. The harness ids are now qualified (`claude-code/claude-code`). An
 *   older peer cannot decode the renamed fields, so the two refuse each other
 *   at hello.
 * - Version 15 made the frames name a Provider Account. The probe, login and
 *   text generation requests and the session start carry a `HarnessAccount`
 *   (the account, its Harness Home folder, the model argument and the
 *   credential) in place of the earlier id, config and secrets fields; the
 *   probe report, the login code, the session spec and the
 *   session binding carry `providerAccountId`. An older peer cannot decode any
 *   of them, so the two refuse each other at hello.
 * - Version 16 reshaped the `HarnessAccount`: it lists every
 *   `credentialVariables` the harness reads, and its `credential` has a value
 *   or is absent. It also added the `method` of `loginStart` and the optional
 *   `token` of a successful `loginResult`. An older runner would leave the
 *   ambient key of its own environment in place and could not make a token, so
 *   the two refuse each other at hello.
 * - Version 17 added Account Usage: the required `readUsage` of the probe
 *   request, the required `usage` of the probe result and the
 *   `AccountUsageReported` frame. An older peer cannot decode them, so the two
 *   refuse each other at hello. The new frame needs no capability, because the
 *   bump already keeps it away from an older runner or controller.
 * - Version 18 raised the most models a probe result may list from 64 to
 *   `MAX_PROBE_MODELS` (256). A controller on 17 cannot decode a list of more
 *   than 64 models and would close the socket on it, so the two refuse each
 *   other at hello.
 * - Version 19 added `SessionStart.catalogModels` and
 *   `TextGenerationRequest.catalogModels`, the account's whole Model Catalog
 *   for a harness that declares models. A runner on 18 would drop the key and
 *   start a pi session that cannot run the model the user chose, with no
 *   error, so the two refuse each other at hello. It also raised the most models a probe
 *   result may list from 256 to 1024 (`MAX_PROBE_MODELS`), because pi ships 366
 *   OpenRouter models. A controller on 18 cannot decode more than 256 models.
 * - Version 20 widened `SessionSpec.autoCompaction` to also carry
 *   `{ tokenLimit }`, and added `UsageWindow.scope` for a window that limits
 *   only part of an account. A runner on 19 cannot decode a spec with a token
 *   limit and would fail the start, and a controller on 19 would refuse a
 *   probe result with a scoped window, so the two refuse each other at hello.
 * - Version 21 added `CheckoutReport.changeTotals` and the four frames that
 *   read a checkout's changes (`workspaceChangesRequest`,
 *   `workspaceChangesReport`, `workspaceFileDiffRequest`,
 *   `workspaceFileDiffReport`). It also renamed the metrics report on the
 *   wire, from `watermarkReport { watermark }` to `metricsReport { metrics }`.
 *   A peer on 20 cannot decode the new frames or the renamed report, so the
 *   two refuse each other at hello.
 * - Version 22 added `LoginStart.loginVariant`, the harness-declared sign-in
 *   flow for an account kind (such as Antigravity's `"business"` sign-in for
 *   Google Workspace / Gemini Enterprise accounts). A runner on 21 would drop
 *   the key and silently run personal OAuth for a business account, so the two
 *   refuse each other at hello.
 */
export const PROTOCOL_VERSION = 22;

/**
 * The close code and reason the controller uses to end the connection of a
 * runner it has just retired; this is the only close reason the runner reads.
 * Retiring revokes the credential, so a runner that receives this stops rather
 * than reconnecting with a revoked credential. The code is RFC 6455's policy
 * violation: the connection works, but this controller no longer accepts the
 * runner.
 */
export const RETIRED_CLOSE_CODE = 1008;

export const RETIRED_CLOSE_REASON = "RETIRED";

/** RFC 6455's "going away": the connection works, but this side is closing it. */
export const GOING_AWAY_CLOSE_CODE = 1001;

/**
 * The largest WebSocket message either end accepts, in bytes of its UTF-8
 * text. The controller closes the socket on a larger one, which ends the
 * stream of every session on that runner, so the runner shrinks any event
 * that would not fit before it sends it (spec 06 section 6).
 */
export const MAX_FRAME_BYTES = 2 * 1024 * 1024;

/**
 * The protocol version a peer claims. Any version that could exist decodes,
 * ours or not, so a mismatch is rejected with a clear reason rather than
 * reported as an unreadable frame.
 *
 * Any other version difference between the two binaries only causes a
 * warning, never a block. That is why the runner sends its binary version and
 * the controller only stores it.
 */
const ProtocolVersion = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

/** The extension point: a feature is used only when both hellos list it. */
export const Capabilities = Schema.Array(Fact).check(Schema.isMaxLength(MAX_FACT_ITEMS));

/**
 * Standard base64, with padding. The URL-safe alphabet is a different encoding,
 * and it is rejected here rather than later as a signature that fails to
 * verify.
 */
const Base64 = Schema.String.check(
  Schema.isBetweenLength(4, 1024),
  Schema.isPattern(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/, {
    title: "base64",
    description: "standard base64",
  }),
);

/**
 * The tools a runner probes for, in the order it reports them. The list is
 * fixed in code: there is no setting for it. The runner reads it to know what
 * to probe, and a client reads it to show the tools in the same order.
 */
export const PROBED_TOOLCHAINS = [
  "git",
  "gh",
  "node",
  "pnpm",
  "bun",
  "go",
  "rustc",
  "python3",
  "uv",
  "docker",
  "terraform",
  "dotnet",
] as const;

export const Toolchain = Schema.Struct({
  name: Fact,
  /**
   * The version the tool printed when asked for it (`--version`, or `go
   * version` for `go`): the semantic version in that text, or the whole text
   * trimmed when it holds none.
   */
  version: Fact,
  path: Fact,
});

export type Toolchain = Schema.Schema.Type<typeof Toolchain>;

export const HarnessBinary = Schema.Struct({
  name: Fact,
  present: Schema.Boolean,
  path: Schema.optionalKey(Fact),
});

export type HarnessBinary = Schema.Schema.Type<typeof HarnessBinary>;

/**
 * What a runner knows about the machine it is on. This is state where the
 * latest value wins, not a series of events: it is sent with the hello and sent
 * again only when a value changed. The controller stores a report whole and
 * returns it on its public API, which is why `@hercule/contract` exports this
 * schema rather than a copy of it.
 */
export const RunnerFacts = Schema.Struct({
  os: Fact,
  arch: Fact,
  totalMemoryBytes: Bytes,
  docker: Schema.Boolean,
  toolchains: Schema.Array(Toolchain).check(Schema.isMaxLength(MAX_FACT_ITEMS)),
  /**
   * The names of the toolchains the runner looked for, whether it found them
   * or not. Without it, a client cannot tell "not installed" from "this runner
   * never looked". Absent means a runner built before the list grew, which
   * looked for `git` and `gh` only.
   */
  probedToolchains: Schema.optionalKey(
    Schema.Array(Fact).check(Schema.isMaxLength(MAX_FACT_ITEMS)),
  ),
  harnesses: Schema.Array(HarnessBinary).check(Schema.isMaxLength(MAX_FACT_ITEMS)),
  /**
   * The qualified harness ids (such as `claude-code/claude-code`) this runner
   * build has an adapter for. A fact about the binary rather than the machine,
   * so the fleet view can say that this machine's Hercule cannot run a harness,
   * instead of finding out by trying and failing.
   */
  adapters: Schema.Array(Fact).check(Schema.isMaxLength(MAX_FACT_ITEMS)),
  /**
   * The size of the file system that holds the runner's storage directory: the
   * same file system `RunnerMetrics.diskFreeBytes` is read from. Absent from a
   * runner built before it was reported; the Fleet screen then shows free
   * space without a percentage.
   */
  diskTotalBytes: Schema.optionalKey(Bytes),
  /** The port that serves `GET /identity`, which is used to resolve the "local" alias. */
  identityPort: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
});

export type RunnerFacts = Schema.Schema.Type<typeof RunnerFacts>;

const Percent = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 }));

/**
 * How busy the machine's CPU was over the minute before a report. The runner
 * reads the share of all cores that were busy once a second, as a number from
 * 0 to 100.
 */
export const RunnerCpu = Schema.Struct({
  /** The mean of the minute's reads. */
  averagePercent: Percent,
  /** The highest read of the minute. */
  peakPercent: Percent,
});

export type RunnerCpu = Schema.Schema.Type<typeof RunnerCpu>;

/**
 * The Runner Metrics: the fast-changing part of a runner's state. Never
 * buffered: only the latest value matters. The controller decides what a
 * reading means for placement, by comparing the free disk with the disk
 * watermark it holds, so the runner reports only what the machine has left.
 */
export const RunnerMetrics = Schema.Struct({
  diskFreeBytes: Bytes,
  availableMemoryBytes: Bytes,
  /**
   * The CPU use over the minute before the report, in one of three states:
   * - an object: the minute's mean and highest once-a-second read;
   * - `null`: the runner reads CPU but has no minute yet, as on the report
   *   right after hello;
   * - absent: the runner was built before it reported CPU. The Fleet screen
   *   then says the runner is too old to report CPU.
   */
  cpu: Schema.optionalKey(Schema.NullOr(RunnerCpu)),
});

export type RunnerMetrics = Schema.Schema.Type<typeof RunnerMetrics>;

/**
 * What a machine reports about itself when it presents a join token: only what
 * the controller cannot work out for itself. Everything else about a runner is
 * probed or assigned. When `reserved` is absent, the machine is not reserved.
 *
 * The only decoder of this schema rejects unknown keys, so a misspelled
 * `reserved` is an error rather than a machine silently enrolled as a shared
 * one.
 */
export const JoinRequest = Schema.Struct({
  reserved: Schema.optionalKey(Schema.Boolean),
});

export type JoinRequest = Schema.Schema.Type<typeof JoinRequest>;

/**
 * What the controller returns to a machine that presented a valid join token.
 * The credential appears in this response and nowhere else. The runner stores
 * the identity and key and trusts only them: a controller is a logical
 * identity, not an address, so a hello signed by another key is rejected
 * wherever it comes from.
 */
export const JoinAnswer = Schema.Struct({
  runnerId: Fact,
  name: Fact,
  credential: Fact,
  controllerIdentityId: Fact,
  controllerPublicKey: Base64,
});

export type JoinAnswer = Schema.Schema.Type<typeof JoinAnswer>;

/**
 * The most characters of the message a stopped local runner leaves for its
 * controller (the `failed` line) and of the exit problem the controller records
 * from it. A `failed` line is therefore at most about one kilobyte.
 */
export const MAX_RUNNER_FAILURE_LENGTH = 1000;

/**
 * The first line a runner started by a controller writes to its stdout: the id
 * it already holds, or a request to be enrolled. No stored record tells the
 * controller which runner is the local one, and `runner.json` belongs to the
 * runner, so the child reports its identity over the pipe they share.
 *
 * After a request to be enrolled, the child writes a second line once the join
 * succeeds: the `runnerId` form, with the id the join gave it.
 *
 * When the child exits on a failure, it writes one last line, the `failed`
 * form, with the failure's message. The controller shows it to the user as the
 * reason the local runner keeps stopping.
 */
export const LocalAnnouncement = Schema.Union([
  Schema.Struct({ runnerId: Fact }),
  Schema.Struct({ join: Schema.Literal(true) }),
  Schema.Struct({
    failed: Schema.String.check(Schema.isBetweenLength(1, MAX_RUNNER_FAILURE_LENGTH)),
  }),
]);

export type LocalAnnouncement = Schema.Schema.Type<typeof LocalAnnouncement>;

/**
 * What the controller writes back on the child's stdin. This is the only place
 * the token appears: not in the argv, which `ps` shows to every account on the
 * machine, and not in the environment, which every process the child starts
 * inherits.
 */
export const LocalEnrolment = Schema.Struct({
  /** The controller's URL, as a process on this machine reaches it. */
  controllerUrl: Fact,
  token: Fact,
});

export type LocalEnrolment = Schema.Schema.Type<typeof LocalEnrolment>;

/**
 * Just enough of any frame to read its protocol version. A newer peer's hello
 * may have fields this build's schema rejects, so the full decode fails before
 * the version can be read. Reading the version first lets this build reject an
 * incompatible peer with a clear reason. It has to exist in version 1, because
 * version 2 cannot add it to an older build it is talking to.
 */
export const PeerVersion = Schema.Struct({ protocolVersion: ProtocolVersion });

export type PeerVersion = Schema.Schema.Type<typeof PeerVersion>;

/**
 * The runner's opening frame. It proves nothing: the credential was sent with
 * the upgrade request, and this frame carries the nonce the controller signs.
 */
export const RunnerHello = Schema.Struct({
  _tag: Schema.Literal("runnerHello"),
  protocolVersion: ProtocolVersion,
  capabilities: Capabilities,
  binaryVersion: Fact,
  nonce: Base64,
  facts: RunnerFacts,
});

export type RunnerHello = Schema.Schema.Type<typeof RunnerHello>;

/** The reply to a `Ping`. Receiving it updates `lastSeenAt`. */
export const Pong = Schema.Struct({ _tag: Schema.Literal("pong") });

export type Pong = Schema.Schema.Type<typeof Pong>;

/**
 * What the runner reports about its machine: hourly when something changed,
 * and whenever the controller asks. The name includes "runner" because the
 * controller has facts of its own that this frame does not carry.
 */
export const RunnerFactsReport = Schema.Struct({
  _tag: Schema.Literal("factsReport"),
  facts: RunnerFacts,
});

export type RunnerFactsReport = Schema.Schema.Type<typeof RunnerFactsReport>;

/**
 * A runner's latest Runner Metrics, sent right after every hello and on the
 * runner's periodic check.
 */
export const MetricsReport = Schema.Struct({
  _tag: Schema.Literal("metricsReport"),
  metrics: RunnerMetrics,
});

export type MetricsReport = Schema.Schema.Type<typeof MetricsReport>;

/** Whether the harness reports a usable login, and whose it is. */
export const SnapshotAuth = Schema.Struct({
  status: Schema.Literals(["ok", "unauthenticated", "error"]),
  identity: Schema.optionalKey(Fact),
  planLabel: Schema.optionalKey(Fact),
  backend: Schema.optionalKey(Fact),
  /** Why the probe failed, so an `error` is something the user can act on. */
  message: Schema.optionalKey(Fact),
});

export type SnapshotAuth = Schema.Schema.Type<typeof SnapshotAuth>;

/**
 * What one runner found out about one Provider Account in one harness. A probe has no side
 * effects: it reads the harness's own account and model list and makes no API
 * call. The one exception is a usage read (`ProbeRequest.readUsage`), which goes
 * through the harness's own usage call (Codex's `account/rateLimits/read`, the
 * Claude Agent SDK's usage read).
 */
export const ProbeResult = Schema.Struct({
  harnessVersion: Schema.NullOr(Fact),
  auth: SnapshotAuth,
  models: Schema.Array(ModelDescriptor).check(Schema.isMaxLength(MAX_PROBE_MODELS)),
  /**
   * The account's usage as the harness read it. `null` when the request did
   * not ask for it, or when the harness has no usage to give.
   */
  usage: Schema.NullOr(Schema.Array(UsageReading).check(Schema.isMaxLength(MAX_FACT_ITEMS))),
});

export type ProbeResult = Schema.Schema.Type<typeof ProbeResult>;

/**
 * Matches a request with its reply: several exchanges can be in progress on
 * one connection.
 */
const RequestId = Fact;

/**
 * Asks the runner to probe one harness for one Provider Account. The account's
 * Harness Home, model argument and credential live on the controller, so the
 * request carries them and the runner cannot start this on its own.
 */
export const ProbeRequest = Schema.Struct({
  _tag: Schema.Literal("probeRequest"),
  requestId: RequestId,
  harnessId: Fact,
  harnessAccount: HarnessAccount,
  /**
   * Whether the harness should also read the account's usage. The controller
   * sets it only when its 15-minute rule allows a read, because a usage read
   * is a call to the provider.
   */
  readUsage: Schema.Boolean,
});

export type ProbeRequest = Schema.Schema.Type<typeof ProbeRequest>;

export const ProbeReport = Schema.Struct({
  _tag: Schema.Literal("probeReport"),
  requestId: RequestId,
  providerAccountId: ProviderAccountId,
  result: ProbeResult,
});

export type ProbeReport = Schema.Schema.Type<typeof ProbeReport>;

export const InstallRequest = Schema.Struct({
  _tag: Schema.Literal("installRequest"),
  requestId: RequestId,
  harnessId: Fact,
});

export type InstallRequest = Schema.Schema.Type<typeof InstallRequest>;

export const MAX_INSTALL_MESSAGE_LENGTH = 4096;

/**
 * How an install ended. The runner reports its facts before this frame, so a
 * controller that reads the row after an `ok` sees the machine's current
 * state.
 */
export const InstallResult = Schema.Struct({
  _tag: Schema.Literal("installResult"),
  requestId: RequestId,
  ok: Schema.Boolean,
  /** The installer's error output when it failed, so an operator can act on it. */
  message: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(MAX_INSTALL_MESSAGE_LENGTH))),
});

export type InstallResult = Schema.Schema.Type<typeof InstallResult>;

/**
 * The longest authorize URL a vendor's login may print. OAuth URLs include a
 * challenge and a redirect. Exported because the runner rejects a longer one
 * rather than forwarding a link nobody can finish.
 */
export const MAX_AUTHORIZE_URL_LENGTH = 2048;

const AuthorizeUrl = Schema.String.check(Schema.isBetweenLength(1, MAX_AUTHORIZE_URL_LENGTH));

/**
 * What a login produces:
 *
 * - `sign-in`: the vendor's own login, which leaves its credential in the
 *   account's Harness Home on the runner.
 * - `create-token`: the vendor's command that mints a long-lived token. The
 *   runner returns the token in the success `LoginResult`, and the controller
 *   stores it as the account's credential. Nothing is left in the Harness Home.
 */
export const LoginMethod = Schema.Literals(["sign-in", "create-token"]);

export type LoginMethod = Schema.Schema.Type<typeof LoginMethod>;

/**
 * Asks the runner to start the vendor's own login for one Provider Account in
 * one harness. A `sign-in` credential lands in the account's Harness Home,
 * which is why the request carries the account.
 */
export const LoginStart = Schema.Struct({
  _tag: Schema.Literal("loginStart"),
  requestId: RequestId,
  harnessId: Fact,
  harnessAccount: HarnessAccount,
  method: LoginMethod,
  /**
   * Which of the harness's own sign-in flows to run (such as `"business"` for
   * Antigravity's Google Workspace / Gemini Enterprise sign-in), as declared on
   * `HarnessKindSupport.loginVariant`. Absent means the harness's default flow.
   */
  loginVariant: Schema.optionalKey(Fact),
});

export type LoginStart = Schema.Schema.Type<typeof LoginStart>;

export const LoginCode = Schema.Struct({
  _tag: Schema.Literal("loginCode"),
  requestId: RequestId,
  providerAccountId: ProviderAccountId,
  code: Schema.String.check(Schema.isBetweenLength(1, MAX_FACT_LENGTH)),
});

export type LoginCode = Schema.Schema.Type<typeof LoginCode>;

/** The URL the user opens to authorize, in their own browser, on any machine. */
/** The longest a printed login code may stay valid, in seconds: one day. */
export const MAX_LOGIN_CODE_SECONDS = 86_400;

export const LoginUrl = Schema.Struct({
  _tag: Schema.Literal("loginUrl"),
  requestId: RequestId,
  url: AuthorizeUrl,
  /** Present when the vendor printed a code to type in the browser, instead of expecting a code back. */
  userCode: Schema.optionalKey(Fact),
  /**
   * How many seconds the printed code stays valid, counted from when this
   * frame was sent. Present with `userCode`. A duration rather than an instant,
   * so the runner's clock never has to agree with the controller's. Optional,
   * because a runner on an older build does not send it.
   *
   * At most a day. No vendor's code lasts that long, and the bound keeps the
   * instant the controller computes from it a valid date.
   */
  expiresInSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(MAX_LOGIN_CODE_SECONDS)),
  ),
});

export type LoginUrl = Schema.Schema.Type<typeof LoginUrl>;

/**
 * The capability for `LoginEnded`. The runner lists it at hello when it sends
 * the frame, and the controller when it reads it. A controller on an older
 * build closes the socket on a frame it cannot read, so the runner sends
 * `LoginEnded` only when the controller's hello lists this.
 */
export const LOGIN_ENDED_CAPABILITY = "loginEnded";

/**
 * Sent by the runner, unasked, when a device login stops waiting: its vendor
 * exited, or its code expired and the runner stopped it. A device login reads
 * nothing back, so this is the only way the controller learns that the user
 * finished it in the browser. The frame carries no outcome: the controller
 * probes the account again, and the probe says whether the login worked.
 *
 * `requestId` is the request id of the `LoginStart` that started the login.
 * It names one login rather than an account, so the controller can tell this
 * login's end from the end of an earlier login on the same account. The
 * controller knows which account the login belongs to, so the frame does not
 * repeat it.
 */
export const LoginEnded = Schema.Struct({
  _tag: Schema.Literal("loginEnded"),
  requestId: RequestId,
});

export type LoginEnded = Schema.Schema.Type<typeof LoginEnded>;

/**
 * The login cannot continue: no URL arrived, or there is no login in progress
 * to send a code to. This is different from a rejected code, which leaves the
 * login in progress.
 */
export const LoginFailed = Schema.Struct({
  _tag: Schema.Literal("loginFailed"),
  requestId: RequestId,
  message: Fact,
});

export type LoginFailed = Schema.Schema.Type<typeof LoginFailed>;

/**
 * The result of a pasted code. `ok: false` means the vendor rejected the code,
 * and the login still accepts another one.
 *
 * `token` is the secret a `create-token` login produced. It is present only on
 * a success of that method; the receiver refuses it on any other result. Like
 * a `HarnessCredential` value it is never logged.
 */
export const LoginResult = Schema.Struct({
  _tag: Schema.Literal("loginResult"),
  requestId: RequestId,
  ok: Schema.Boolean,
  message: Schema.optionalKey(Fact),
  token: Schema.optionalKey(
    Schema.String.check(Schema.isBetweenLength(1, MAX_SECRET_VALUE_LENGTH)),
  ),
});

export type LoginResult = Schema.Schema.Type<typeof LoginResult>;

/** A deliberate disconnect, which is how the controller tells `offline` apart from silence. */
export const Goodbye = Schema.Struct({ _tag: Schema.Literal("goodbye") });

export type Goodbye = Schema.Schema.Type<typeof Goodbye>;

/**
 * Tells the runner that its controller has moved to `newAddress`. A controller
 * sends it to every connected runner when a promotion seals it, and in place
 * of a hello to a runner that dials it after that.
 *
 * `signature` is the controller identity's Ed25519 signature over
 * `encodeForwardingPointerBytes(newAddress)`. The runner verifies it against
 * the public key it pinned when it joined, rewrites the controller URL in
 * `runner.json`, and reconnects to the new address. The signature is not
 * bound to a time, so a recorded pointer can be sent again, and it still
 * verifies after later promotions, because the identity's key never changes.
 * After two promotions, a pointer from the first one sends the runner back to
 * an address the controller has left. If the machine there is still sealed,
 * it answers with its own pointer and the runner moves on again. If nothing
 * answers there, the runner keeps dialing it until
 * `hercule runner set-controller` points it at the controller by hand.
 */
export const ForwardingPointer = Schema.Struct({
  _tag: Schema.Literal("forwardingPointer"),
  newAddress: Fact,
  signature: Base64,
});

export type ForwardingPointer = Schema.Schema.Type<typeof ForwardingPointer>;

export const RunnerToController = Schema.Union([
  RunnerHello,
  Pong,
  RunnerFactsReport,
  MetricsReport,
  DiskUsageReport,
  FolderProblemsReport,
  ProbeReport,
  InstallResult,
  LoginUrl,
  LoginFailed,
  LoginResult,
  LoginEnded,
  SessionEvent,
  FilesEdited,
  AccountUsageReported,
  GithubTokenRequest,
  SessionInputResult,
  SessionRespondToQuestionResult,
  SessionsReport,
  WorkspaceReport,
  WorkspaceInspection,
  RepositorySkillsInspection,
  BranchListReport,
  WorkspaceChangesReport,
  WorkspaceFileDiffReport,
  WorkspaceFileDiffsReport,
  CredentialRequest,
  WorkspaceStepResult,
  WorkspaceStepsReport,
  TextGenerationReport,
  Goodbye,
]);

export type RunnerToController = Schema.Schema.Type<typeof RunnerToController>;

/**
 * The controller's opening frame. `signature` signs `encodeChallengeBytes` with
 * the key in `publicKey`, which is how a runner recognises its own controller
 * at whatever address it is reached.
 */
export const ControllerHello = Schema.Struct({
  _tag: Schema.Literal("controllerHello"),
  protocolVersion: ProtocolVersion,
  capabilities: Capabilities,
  /**
   * Compared byte for byte with the one `runner.json` holds. The public
   * contract defines its format, and this package depends on nothing but
   * `effect`, so this only checks that it is an identifier.
   */
  identityId: Fact,
  publicKey: Base64,
  nonce: Base64,
  signature: Base64,
});

export type ControllerHello = Schema.Schema.Type<typeof ControllerHello>;

/**
 * Returns the bytes a controller signs when it answers a hello.
 *
 * The bytes include the runner's own id next to the nonce. A signature over the
 * nonce alone would be valid on any connection: anyone holding any runner
 * credential could open a socket, forward a victim's nonce as its own, and
 * relay the reply as proof of an identity it does not have. The prefix keeps
 * these bytes from being mistaken for anything else the same key signs. A
 * nonce is standard base64, whose alphabet has no colon, so the last colon
 * always separates the id from the nonce.
 */
export const encodeChallengeBytes = (runnerId: string, nonce: string): Uint8Array<ArrayBuffer> =>
  new TextEncoder().encode(`hercule:runner-hello:${runnerId}:${nonce}`);

/**
 * Returns the bytes a controller signs in a `ForwardingPointer`. The prefix
 * keeps the signature from being valid for any other message.
 */
export const encodeForwardingPointerBytes = (newAddress: string): Uint8Array<ArrayBuffer> =>
  new TextEncoder().encode(`hercule:forwarding-pointer:${newAddress}`);

/**
 * Asks the runner to probe its machine now and report what it finds, whether or
 * not anything changed. The hourly report is sent only on a change, so without
 * this, an operator who presses "Refresh facts" on an unchanged machine would
 * wait for a frame that never comes.
 */
export const RunnerFactsRequest = Schema.Struct({ _tag: Schema.Literal("factsRequest") });

export type RunnerFactsRequest = Schema.Schema.Type<typeof RunnerFactsRequest>;

/** The liveness check. A protocol frame, so it proves the runner process is alive. */
export const Ping = Schema.Struct({ _tag: Schema.Literal("ping") });

export type Ping = Schema.Schema.Type<typeof Ping>;

export const Ack = Schema.Struct({
  _tag: Schema.Literal("ack"),
  lastAckedSeq: Seq,
});

export type Ack = Schema.Schema.Type<typeof Ack>;

export const ControllerToRunner = Schema.Union([
  ControllerHello,
  Ping,
  Ack,
  RunnerFactsRequest,
  ProbeRequest,
  InstallRequest,
  LoginStart,
  LoginCode,
  SessionStart,
  SessionStop,
  SessionInput,
  SessionInterrupt,
  SessionRespondToApprovalRequest,
  SessionRespondToQuestion,
  WorkspaceProvision,
  WorkspaceDispose,
  WorkspaceDetach,
  WorkspaceInspect,
  RepositorySkillsInspect,
  RepositorySkillsPreview,
  BranchListRequest,
  WorkspaceChangesRequest,
  WorkspaceFileDiffRequest,
  WorkspaceFileDiffsRequest,
  CredentialAnswer,
  GithubTokenAnswer,
  WorkspaceStepStart,
  WorkspaceStepSettle,
  ForwardingPointer,
  TextGenerationRequest,
]);

export type ControllerToRunner = Schema.Schema.Type<typeof ControllerToRunner>;
