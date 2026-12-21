/**
 * The pi adapter. It runs one pi process per session, plus one per running
 * subagent, and talks to each in pi's RPC mode. Each process runs in a private
 * agent folder of its own, built from the account's Harness Home right before
 * the process is spawned (see `agent-folder.ts`), and the transcripts go to
 * the home's own `sessions` folder. If pi used the developer's own directory,
 * Hercule's sessions would mix with the user's login, skills and settings. Two
 * exceptions are named on the command line:
 *
 * - a session with a library skills folder loads the skills in it, which
 *   come from the Skill Library, and the skills of its repositories;
 * - a Thread on the controller's local runner also reads the user's own
 *   prompt templates and instructions.
 */
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import type * as Schema from "effect/Schema";
import type {
  ApprovalDecision,
  DisallowedTool,
  ItemKind,
  ExitReason,
  ModelSelection,
  OpenRequest,
  ProbeResult,
  HarnessEvent,
  SendResult,
  SessionBinding,
  SessionSpec,
  SubagentId,
  TextGenerationOutcome,
  TextGenerationSpec,
  TurnState,
} from "@hercule/protocol";
import {
  AdapterFailed,
  AnswerNotDelivered,
  HarnessProtocolError,
  InputNotDelivered,
  ModelChangeRefused,
  ResumeTranscriptMissing,
  SessionNotRunning,
  SteerRefused,
  type AdapterError,
} from "@hercule/protocol";
import type {
  AdapterTurnInput,
  LocalAttachment,
  HarnessAdapter,
  HarnessRunnerContext,
  SessionStartContext,
  TextGenerationContext,
  UserMaterial,
} from "../index";
import {
  buildAdapterFailed,
  buildHarnessNotInstalled,
  buildHarnessNotRunnable,
  buildHarnessProtocolError,
  buildStartFailure,
  buildInputLost,
  buildInputRefused,
  buildInputStopped,
  buildModelChangeRefused,
  buildSessionAlreadyRunning,
  buildSessionNotRunning,
} from "../adapter-error-builders";
import { readAttachmentBase64 } from "../attachments";
import { buildUserMessage } from "../events";
import { joinInstructions } from "../prompt";
import { applyCredential, formatModelArgument } from "../account";
import { buildFailedProbe } from "../probe";
import {
  isExecutableNotFound,
  killProcessesHolding,
  runProcess,
  spawnPi,
  stopChild,
  type Run,
} from "../process";
import { keepStderrTail, STDERR_WAIT } from "../stderr-tail";
import {
  isRealFolder,
  PLAIN_ID_PATTERN,
  readFolderNames,
  removeSessionFiles,
} from "../session-files";
import { truncateFact, truncateMessage } from "../text";
import {
  buildUnavailableReferences,
  findImages,
  replaceImages,
  uploadImages,
  type ImageReferences,
} from "../tool-result-images";
import { makeHeldCompletions, type HeldCompletions, type ItemCompleted } from "../held-completions";
import { SESSION_STOPPED } from "../../attachments";
import { captureIgnoredMessageReporter, captureUnknownItemReporter } from "../message-reporting";
import { SESSION_MARKS_DIR_VARIABLE } from "../../edit-marks";
import { now } from "../../report";
import { decideMcpLaunch, type McpLaunch } from "./mcp";
import {
  ACCESS_MODE_VARIABLE,
  AGENT_FILE_VARIABLE,
  EXTENSION_SOURCE,
  MCP_GATEWAY_URL_VARIABLE,
  NO_AUTO_COMPACTION_VARIABLE,
  OUTPUT_SCHEMA_VARIABLE,
  SUBAGENT_DIALOG,
  SUBAGENT_TOOL,
  SUBAGENTS_VARIABLE,
  SUBMIT_RESULT_TOOL,
  type SubagentReply,
} from "./extension";
import {
  buildHandledInputEvents,
  endTurn,
  normalize,
  buildNormalizingState,
  buildSubagentState,
  buildUsageEvents,
  readFactArg,
  type Normalizing,
  type RunningTool,
} from "./normalize";
import { readPiHome } from "./edited-path";
import {
  createAgentFolder,
  makeModelFilesBuilder,
  removeAgentFolder,
  writeModelFiles,
  type ModelFiles,
} from "./agent-folder";
import { writeFileAtomically } from "../atomic-file";
import { DEFAULT_THINKING, makePiInstall, makeProbe } from "./probe";
import { readPiProvider } from "./provider";
import {
  describeError,
  makeRpc,
  STARTUP_DEADLINE,
  type PiChild,
  type PiRpc,
  type PiRpcFailure,
  type PiSpawn,
} from "./rpc";
import { buildPiPrompt } from "./skill-prompt";

/** The qualified id of the pi harness (see `CLAUDE_CODE`). */
export const PI = "pi/pi";

const PI_BINARY = "pi";

/** The name the user knows this harness by, as it appears in the messages shown to them. */
const PI_NAME = "pi";

/**
 * How long pi gets to exit by itself after its stdin is closed, even when it is
 * waiting on an approval. After that it is killed: a pi that kept running
 * would still hold the user's key while Hercule believes the session is over.
 */
const STOP_DEADLINE: Duration.Duration = Duration.seconds(2);

/**
 * The request kinds a held tool call can open. They are taken from the
 * protocol's own type, so renaming a kind there breaks the build here instead
 * of leaving an old name behind.
 */
type ParkKind = Extract<
  OpenRequest["kind"],
  "command_approval" | "file_change_approval" | "file_read_approval" | "tool_approval"
>;

export interface PiSeam {
  /** The line-framed child a session is hosted on. */
  readonly spawn: PiSpawn;
  readonly run: Run;
  /** Kills every process that holds a file open (see `spawnAgent`). */
  readonly killProcessesHolding: (file: string) => Effect.Effect<void>;
}

/**
 * An approval one of the session's agents is parked on. `request` is what
 * every surface shows and answers. `dialogId` is pi's own id for the dialog:
 * pi reads only that id and a value back, so the answer is sent under it.
 */
interface Park {
  readonly request: OpenRequest;
  /** The agent whose pi holds the call, and which reads the answer. */
  readonly agent: RunningAgent;
  readonly dialogId: string;
  /** pi's id for the held tool call, used to recognise the call when it ends. */
  readonly toolCallId: string;
}

/** One pi process of a session: the session's own agent, or one of its subagents. */
interface RunningAgent {
  readonly child: PiChild;
  readonly rpc: PiRpc;
  /** The normalizer's state for this process. Its `subagentId` names the agent. */
  readonly state: Normalizing;
  /** How many levels below the session's own agent this agent runs: 0 for the session's own. */
  readonly depth: number;
  /**
   * Why pi's output could not be read, once that has happened. It is reported
   * with pi's last error output when pi's process ends.
   */
  readFailure?: string;
}

/** A subagent: an agent that another agent of the session started with its `subagent` tool. */
interface Subagent extends RunningAgent {
  readonly subagentId: SubagentId;
  /** The agent whose `subagent` call started this subagent, and waits for its reply. */
  readonly parent: RunningAgent;
  /** pi's id for that call's dialog, which the reply is sent under. */
  readonly dialogId: string;
  /** The item id of that call in the parent's transcript. */
  readonly toolCallItemId: string;
}

const isSubagent = (agent: RunningAgent): agent is Subagent => "parent" in agent;

/**
 * The prompt the runner sends when a turn finishes without calling
 * `submit_result`. It is one fixed sentence, because it ends up in the
 * transcript of every session with an output schema that needs it.
 */
export const REPROMPT = `You must call ${SUBMIT_RESULT_TOOL} with your answer; do nothing else.`;

/**
 * How many times the runner re-prompts one turn before it reports that the
 * turn gave no answer. More re-prompts would risk a session that never ends.
 * Two is the default for pi.
 */
const MAX_REPROMPTS = 2;

/**
 * How many answers pi may reject in one turn before the runner ends the turn.
 * pi validates each `submit_result` call against the tool's schema and returns
 * the validation error to the model as the call's result. A model that cannot
 * satisfy the schema keeps retrying for as long as it is allowed to: one live
 * session, on a schema no value could satisfy, called the tool 84 times in
 * five minutes. A few tries are enough for a model that only made a mistake.
 * After that the turn ends, and its last answer is validated as the result.
 *
 * This is one of the two limits on a pi turn with an output schema;
 * `MAX_REPROMPTS` above is the other.
 */
const MAX_REFUSED_ANSWERS = 3;

/**
 * How many subagents one session may run at once. pi runs a message's tool
 * calls at the same time, and each subagent is a pi process with its own
 * model calls, so a model that asked for many at once could exhaust the
 * machine or the key's rate limit. A call over the limit fails at once and
 * the agent can try again later.
 */
const MAX_RUNNING_SUBAGENTS = 4;

/**
 * How many levels of subagents a session may have below its own agent. An
 * agent at this depth gets no `subagent` tool, so a subagent's subagent cannot
 * start another.
 */
const MAX_SUBAGENT_DEPTH = 2;

/**
 * Reads each image as base64, in pi's `images` shape. Fails with
 * `AdapterFailed`, naming the image, when a cached file cannot be read. pi's
 * size limit is not checked here: the probe declares it, and the controller
 * never sends a larger image.
 */
const readPiImages = (
  attachments: ReadonlyArray<LocalAttachment>,
): Effect.Effect<ReadonlyArray<Record<string, string>>, AdapterFailed> =>
  Effect.forEach(attachments, (attachment) =>
    Effect.map(readAttachmentBase64(attachment), (data) => ({
      type: "image",
      data,
      mimeType: attachment.mimeType,
    })),
  ).pipe(Effect.mapError((message) => new AdapterFailed({ message })));

/**
 * The error `spawnAgent` throws when the pi process itself could not be
 * started, as opposed to a file that had to be written before it. The original
 * error is kept as `cause`, so `startSession` can tell a missing pi binary
 * from a full disk.
 */
class SpawnFailed extends Error {
  constructor(cause: unknown) {
    super(describeError(cause), { cause });
  }
}

/**
 * The error `startAgentProcess` throws when the agent folder or the
 * instructions file in it could not be written, before anything was spawned.
 * The original error is kept as `cause`.
 */
class PrepareFailed extends Error {
  constructor(cause: unknown) {
    super(describeError(cause), { cause });
  }
}

/**
 * The message of the `SteerRefused` for an input that arrives while pi
 * compacts the conversation between turns. The user sees it as written.
 */
const COMPACTING_MESSAGE =
  "Not sent yet: pi is compacting the conversation. The input stays queued and runs when pi finishes.";

/**
 * Checks whether Hercule's extension cancels the automatic compactions of an
 * agent at this subagent depth. It does for the session's own pi (depth 0)
 * when the spec turns auto-compaction off. The controller rotates the session
 * and not its subagents, so a subagent keeps its own compaction.
 */
const cancelsAutomaticCompaction = (spec: SessionSpec, depth: number): boolean =>
  spec.autoCompaction === false && depth === 0;

/**
 * Builds the failure of `sendInput` for a `prompt` or `steer` command that
 * did not get a response. When pi refused the command, it did not take the
 * input. In every other case the runner cannot tell whether pi took it.
 */
const buildInputFailure = (failure: PiRpcFailure): InputNotDelivered | HarnessProtocolError => {
  switch (failure._tag) {
    case "PiRefusedCommand":
      return buildInputRefused(PI_NAME, failure.message);
    case "PiTimedOut":
      // Pi may still be running, so the message must not say that contact was lost.
      return buildHarnessProtocolError(
        `${PI_NAME} did not acknowledge the input in time, so the input may or may not have arrived: ${failure.message}`,
      );
    default:
      return buildInputLost(PI_NAME, failure.message);
  }
};

/**
 * Builds the failure of `sendInput` for a `set_model` or `set_thinking_level`
 * command that did not get a response. The session keeps the model it had
 * when pi refused the change. When pi answered too late, or the runner lost
 * contact with it, the change may or may not have happened.
 */
const buildModelChangeFailure = (
  failure: PiRpcFailure,
): ModelChangeRefused | HarnessProtocolError => {
  switch (failure._tag) {
    case "PiRefusedCommand":
      return buildModelChangeRefused(
        PI_NAME,
        "change the model or thinking level",
        failure.message,
      );
    case "PiTimedOut":
      // Pi may still be running, so the message must not say that contact was lost.
      return buildHarnessProtocolError(
        `${PI_NAME} did not acknowledge the model change in time, so it may or may not have happened: ${failure.message}`,
      );
    default:
      return buildHarnessProtocolError(
        `The runner lost contact with ${PI_NAME} while changing the model, so the change may or may not have happened: ${failure.message}`,
      );
  }
};

/** Builds the error of a session start that could not prepare its files before pi was spawned. */
const buildPrepareFailure = (error: unknown): AdapterFailed =>
  buildAdapterFailed(
    `The runner could not prepare ${PI_NAME}'s folder for the session: ${describeError(error)}`,
  );

/** Why the check of a freshly started pi failed, as a message for the user. */
interface StartCheckFailure {
  /** True when pi was gone before it answered, rather than answering wrongly. */
  readonly exited: boolean;
  readonly message: string;
}

/**
 * Waits for a pi just spawned with `--model` to load, asks it which model it
 * runs on with `get_state`, and fails with a message for the user when it runs
 * on another one.
 *
 * `--model` is the only way to choose pi's first model, and pi reads it
 * loosely. An id that pi does not list can match another model whose id or name
 * contains it, so a request for `openrouter/vendor/x` could run on
 * `openrouter/vendor/x-pro`. pi reports this only with a warning on its error
 * output, which nobody reads while the session runs. `set_model`, used for a
 * switch inside a session, matches the id exactly and has no such risk.
 *
 * pi also builds a model from an unknown id on top of another model's
 * settings. That model still has the requested id, so it passes this check.
 *
 * Fails with `exited: true` when pi is gone before it answers, so the caller
 * can tell a pi that could not start from one that started on the wrong model.
 * Treating that as success would let `session.started` follow the exit of the
 * same pi.
 */
const confirmStartedModel = (
  rpc: PiRpc,
  modelArgument: string,
  model: string,
): Effect.Effect<void, StartCheckFailure> =>
  Effect.gen(function* () {
    const provider = yield* Effect.try({
      try: () => readPiProvider(modelArgument),
      catch: (error): StartCheckFailure => ({ exited: false, message: describeError(error) }),
    });
    const response = yield* rpc.send({ type: "get_state" }, STARTUP_DEADLINE).pipe(
      Effect.mapError((failure): StartCheckFailure =>
        failure._tag === "PiExited" || failure._tag === "PiUnreachable"
          ? { exited: true, message: `${PI_NAME} stopped while it was starting.` }
          : {
              exited: false,
              message: `${PI_NAME} did not report which model it started on, so nothing was run on it: ${failure.message}`,
            },
      ),
    );
    const started = (response["data"] as { readonly model?: Record<string, unknown> | null } | null)
      ?.model;
    if (started?.["provider"] === provider && started["id"] === model) return;
    const actual =
      started === undefined || started === null
        ? "no model"
        : `${String(started["provider"])}/${String(started["id"])}`;
    return yield* Effect.fail<StartCheckFailure>({
      exited: false,
      message: `${PI_NAME} started on ${actual} instead of ${provider}/${model}, so nothing was run on it. ${PI_NAME} does not list ${provider}/${model} and picked a similar model. The model may have left the provider's catalog: refresh the account's models and choose another model.`,
    });
  });

/** The detail of a completed pi step. `content` holds the images its tool returned. */
type PiCompletedDetail = Readonly<Record<string, Schema.Json>>;

/** The `raw` of a completed tool call: pi's `tool_execution_end` line. */
interface PiToolEndRaw {
  readonly source: string;
  readonly payload: Readonly<Record<string, Schema.Json>>;
}

/** A session this adapter hosts, and the adapter's state for its pi processes. */
interface Held {
  readonly binding: SessionBinding;
  readonly spec: SessionSpec;
  readonly ctx: SessionStartContext;
  /** The pi binary the session's own agent runs, which its subagents run too. */
  readonly binary: string;
  /** The session's own agent, whose pi process is the session's. */
  readonly root: RunningAgent;
  /** The subagents running now, by id. An ended subagent is removed. */
  readonly subagents: Map<SubagentId, Subagent>;
  /**
   * The model files the session's launch computed. Each pi process of the
   * session, the subagents' too, gets them written into an agent folder of its
   * own, so a subagent loads the same declared models as its parent did at
   * launch. They do not change during the session: a model change goes to pi
   * as a command and touches no file.
   */
  readonly modelFiles: ModelFiles;
  /**
   * How many subagent pi processes have not been released yet: those running,
   * and those stopped whose process has not exited or been cleaned up. The
   * running limit counts these, not `subagents`, because a stopped
   * subagent's process can live on for up to `STOP_DEADLINE`.
   */
  subagentProcesses: number;
  /** The approvals the session's agents are parked on, by request id. */
  readonly parks: Map<string, Park>;
  /** The completed steps of all the session's agents that wait for the upload of their images. */
  readonly heldCompletions: HeldCompletions;
  /**
   * The model and thinking level the session runs on now. An input can change
   * them, and a subagent starts on whatever the session uses at that moment.
   */
  modelSelection: ModelSelection;
  /** Whether `stopSession` is stopping this session. The stop then reports the exit. */
  stopping: boolean;
  /**
   * How the start's check of pi's model is going. While it is `checking`, an
   * exit of pi is held back by the watch on its process, because the start
   * decides how to report it: as a failed start when the check fails, else as
   * an exit after `session.started`. A held-back exit is recorded as `exited`,
   * with what pi wrote on its error output.
   */
  startup:
    | { readonly _tag: "checking" }
    | { readonly _tag: "exited"; readonly message: string }
    | { readonly _tag: "done" };
  /** Counts Stops so an input waiting on an RPC reply cannot continue after its Stop. */
  inputGeneration: number;
}

/**
 * The decisions offered for a held call. "Allow always" would need the approval
 * hook to remember a rule for the rest of the session, which is not built. So
 * it is not offered, instead of silently acting as a one-time allow.
 */
const DECISIONS: readonly [ApprovalDecision, ...ReadonlyArray<ApprovalDecision>] = [
  "allow",
  "deny",
  "cancel",
];

/** Converts a decision to pi's dialog response: cancelled, or confirmed true or false. */
const buildDialogAnswer = (decision: ApprovalDecision): Record<string, unknown> =>
  decision === "cancel" ? { cancelled: true } : { confirmed: decision === "allow" };

/**
 * The request kind for a held call, by the item kind the normalizer gave the
 * call: a command, a file change, a file read, or (for anything else) a tool
 * by name. A search or a listing reads files too, so it asks the same question
 * as a read. Which calls are held is decided in `policy.ts`; this only picks
 * the kind.
 */
const APPROVALS: Readonly<Partial<Record<ItemKind, ParkKind>>> = {
  command_execution: "command_approval",
  file_change: "file_change_approval",
  file_read: "file_read_approval",
  file_search: "file_read_approval",
};

/**
 * Builds the approval request the user answers. Its detail comes from the
 * held call's fields in pi's dialog, not from the arguments pi started the
 * call with: pi validates and converts the arguments before the approval hook
 * sees them, and the card must show what will run. Surfaces show the command,
 * the paths or the tool name.
 */
const buildOpenRequest = (
  requestId: string,
  item: RunningTool,
  kind: ParkKind,
  dialog: ApprovalDialog,
): OpenRequest => {
  const common = { requestId, itemId: item.itemId, decisions: DECISIONS };
  if (kind === "command_approval") {
    return { ...common, kind, detail: { command: truncateMessage(dialog.command) } };
  }
  if (kind === "file_change_approval" || kind === "file_read_approval") {
    // An empty path is left out, because the protocol refuses one and a frame
    // it refuses is lost.
    return { ...common, kind, detail: { paths: dialog.path === undefined ? [] : [dialog.path] } };
  }
  return { ...common, kind, detail: { toolName: truncateFact(item.toolName) } };
};

/**
 * The approval hook's dialog: the held call's id, and the command and path
 * pi will run it with. `command` is "" and `path` undefined when the call has
 * none; `path` is already cut to the fact bound.
 */
interface ApprovalDialog {
  readonly kind: "approval";
  readonly id: string;
  readonly toolCallId: string;
  readonly command: string;
  readonly path: string | undefined;
}

/**
 * A pi dialog the extension opened, and the tool call it is about. Either the
 * approval hook holds the call until the user decides, or the `subagent` tool
 * asks the runner to start a subagent with the call's task.
 */
type Dialog =
  | ApprovalDialog
  | {
      readonly kind: "subagent";
      readonly id: string;
      readonly toolCallId: string;
      readonly description: string;
      readonly prompt: string;
    };

/**
 * Parses the JSON the extension wrote into a dialog: the held call for an
 * approval, or the task for a subagent. Returns an empty object when the text
 * is not a JSON object.
 */
const parseDialogJson = (message: unknown): Record<string, unknown> => {
  if (typeof message !== "string") return {};
  try {
    const parsed: unknown = JSON.parse(message);
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    // Only Hercule's extension opens dialogs in these sessions, so text in
    // any other shape names no call. The adapter denies an approval about no
    // call, and refuses a subagent for no call.
    return {};
  }
};

const readString = (record: Record<string, unknown>, key: string): string =>
  typeof record[key] === "string" ? record[key] : "";

/**
 * Parses a frame as a dialog the extension opened. Returns undefined for any
 * other frame. Only two requests count: a `confirm` from the approval hook,
 * and an `input` from the `subagent` tool, which pi sends with the JSON in
 * its placeholder. pi also sends notifications and status updates as
 * requests, and those need no response.
 */
const parseDialog = (frame: unknown): Dialog | undefined => {
  if (typeof frame !== "object" || frame === null) return undefined;
  const asked = frame as Record<string, unknown>;
  const id = asked["id"];
  if (asked["type"] !== "extension_ui_request" || typeof id !== "string") return undefined;
  if (asked["method"] === "confirm") {
    const held = parseDialogJson(asked["message"]);
    return {
      kind: "approval",
      id,
      toolCallId: readString(held, "toolCallId"),
      command: readString(held, "command"),
      path: readFactArg(held, "path"),
    };
  }
  if (asked["method"] === "input" && asked["title"] === SUBAGENT_DIALOG) {
    const task = parseDialogJson(asked["placeholder"]);
    return {
      kind: "subagent",
      id,
      toolCallId: readString(task, "toolCallId"),
      description: readString(task, "description"),
      prompt: readString(task, "prompt"),
    };
  }
  return undefined;
};

/**
 * Builds the reply a subagent gives its parent from how its turn ended: its
 * last message when the turn completed, and otherwise why it has none.
 */
const buildSubagentReply = (
  ended: TurnState,
  lastAssistantText: string,
  error: string | undefined,
): SubagentReply => {
  if (ended === "completed") {
    return {
      text:
        lastAssistantText === ""
          ? "The subagent finished without a final message."
          : lastAssistantText,
    };
  }
  if (ended === "interrupted") return { error: "The subagent was stopped before it finished." };
  return { error: error === undefined ? "The subagent failed." : `The subagent failed: ${error}` };
};

/** The reply a subagent's parent gets when the user stops the subagent. */
const STOPPED_BY_USER: SubagentReply = { error: "The user stopped this subagent." };

/** Checks whether a frame is pi's `agent_settled` event: pi has nothing left to run for now. */
const announcesAgentSettled = (frame: unknown): boolean =>
  typeof frame === "object" &&
  frame !== null &&
  (frame as { readonly type?: unknown }).type === "agent_settled";

/**
 * Checks whether pi's response to a `prompt` command says that pi handled the
 * input itself (`disposition: "handled"`): the input was one of pi's own
 * commands, or an extension's input hook consumed it. pi then starts no agent
 * run. The other dispositions are `started` and `queued`.
 */
const announcesHandledPrompt = (response: Readonly<Record<string, unknown>>): boolean => {
  const data = response["data"];
  return (
    typeof data === "object" &&
    data !== null &&
    (data as { readonly disposition?: unknown }).disposition === "handled"
  );
};

/**
 * Checks whether the runner should re-prompt the turn when pi settles. All of
 * these must hold:
 *
 * - the session has an output schema;
 * - a turn is in flight and has not answered yet;
 * - the turn has re-prompts left;
 * - the system did not end the turn;
 * - pi's run completed normally.
 */
const owesAnswer = (state: Normalizing): boolean =>
  state.outputSchema !== undefined &&
  state.turnId !== undefined &&
  state.answer === undefined &&
  state.reprompts < MAX_REPROMPTS &&
  // A turn the system ended is over. Re-prompting it would restart a session
  // the user just stopped, and the turn would never close.
  state.endedBySystem === undefined &&
  // A run that failed or was aborted is over too. Only a run that completed
  // had the chance to answer and did not.
  state.stopped.state === "completed";

/**
 * Returns the directory for session transcripts inside the Harness Home.
 * pi names each transcript after the session's start time and id.
 */
const buildSessionsDir = (home: string): string => join(home, "sessions");

/**
 * Returns the path of the copy of the extension one agent loads, in that
 * agent's private agent folder, named after the agent: the session's id for
 * the session's own agent, or the subagent's id (see `spawnAgent`).
 */
const buildExtensionPath = (agentFolder: string, agentId: string): string =>
  join(agentFolder, `extension-${agentId}.ts`);

/**
 * Returns the path the Agent's instructions for one session are written to, in
 * the private agent folder of the session's own agent. When the
 * `--append-system-prompt` value names a file pi can open, pi reads that file;
 * otherwise it uses the value as the text.
 * The adapter always passes a path, for two reasons:
 *
 * - instructions on the command line would be visible in the machine's
 *   process list;
 * - a prompt that looks like a filename, such as `AGENTS.md`, would be
 *   replaced by the contents of that file.
 */
const buildSystemPromptPath = (agentFolder: string): string =>
  join(agentFolder, "system-prompt.txt");

/**
 * Builds the instructions pi appends to its own system prompt for a session:
 * the orientation every session starts with, the Agent's system prompt, the
 * coordination paragraph, then an assistant's memory. Returns undefined when
 * the session has none of them, and then no instructions file is written.
 *
 * pi does not get the Hercule skill yet (#199). When it does, the skill goes
 * right after the system prompt, because the coordination paragraph and the
 * memory are always the last parts.
 */
const buildSessionInstructions = (orientation: string, spec: SessionSpec): string | undefined =>
  joinInstructions([orientation, spec.systemPrompt, spec.coordination, spec.memory]);

const getSessionThinkingLevel = (selection: ModelSelection): string => {
  const picked = selection.options["thinking"];
  return typeof picked === "string" && picked !== "" ? picked : DEFAULT_THINKING;
};

/**
 * Finds the transcript file of a native session by its id. Returns undefined
 * when there is none. pi is given the path, not the id: with a bare id, pi
 * searches the sessions of the current directory, and when it has to search
 * wider it asks a question on stdin, which is Hercule's JSON channel.
 */
const findTranscript = (home: string, nativeSessionId: string): string | undefined => {
  let names: ReadonlyArray<string>;
  try {
    names = readdirSync(buildSessionsDir(home));
  } catch {
    return undefined;
  }
  const found = names.find((name) => name.endsWith(`_${nativeSessionId}.jsonl`));
  return found === undefined ? undefined : join(buildSessionsDir(home), found);
};

/**
 * The pi 0.85.1 tools in each tool family of the session spec. The two web
 * families map to no tool, because pi has no web tool and fails to start when
 * given a tool name it does not know.
 */
const PI_TOOLS_BY_FAMILY: Readonly<Record<DisallowedTool, ReadonlyArray<string>>> = {
  edit: ["edit"],
  write: ["write"],
  shell: ["bash"],
  "web-search": [],
  "web-fetch": [],
};

/**
 * Builds the flags that load the user's own material into one pi process:
 * `--prompt-template` per prompt template directory, and
 * `--append-system-prompt` for the instructions file the user has.
 * Returns no flags when there is no material, which is the case for every
 * session that is not a Thread on the controller's local runner.
 */
const buildUserMaterialFlags = (material: UserMaterial | undefined): ReadonlyArray<string> =>
  material === undefined
    ? []
    : [
        ...material.promptTemplateDirs.flatMap((dir) => ["--prompt-template", dir]),
        ...(material.instructionsFile === undefined
          ? []
          : ["--append-system-prompt", material.instructionsFile]),
      ];

/**
 * Which pi process `buildArgv` builds the arguments for: the session's own,
 * with the transcript it continues and the file its instructions were written
 * to, if any, or a subagent's.
 */
type AgentLaunch =
  | {
      readonly kind: "session";
      readonly sessionId: string;
      readonly transcript: string | undefined;
      readonly systemPromptFile: string | undefined;
    }
  | { readonly kind: "subagent" };

/**
 * Returns the folders whose `skills` folder pi loads with `--skill`, in the
 * order pi gets them: the library skills folder, then the repository skills
 * folders in checkout order. The order is the precedence, because pi keeps the
 * first skill of a name.
 */
const listSkillFolders = (ctx: HarnessRunnerContext): ReadonlyArray<string> => [
  ...(ctx.librarySkillsFolder === undefined ? [] : [ctx.librarySkillsFolder]),
  ...(ctx.repositorySkillsFolders ?? []),
];

/**
 * Builds pi's command-line arguments for a session's own pi process, or for a
 * subagent's.
 *
 * - A new session gets Hercule's session id with `--session-id`. A resume
 *   passes the transcript with `--session` instead: pi rejects the two
 *   together, because the transcript already has its own session id.
 * - A subagent keeps no transcript (`--no-session`), because it lives only
 *   as long as its one task. It gets the same tools (the MCP Gateway's too),
 *   access, skills and user material as the session, but not the Agent's instructions: its parent's
 *   prompt is its whole brief.
 */
const buildArgv = (
  spec: SessionSpec,
  ctx: SessionStartContext,
  selection: ModelSelection,
  launch: AgentLaunch,
  extensionFile: string,
  mcp: McpLaunch,
): ReadonlyArray<string> => {
  const session = launch.kind === "session" ? launch : undefined;
  const transcript = session?.transcript;
  const resuming = spec.continue?.mode === "resume" && transcript !== undefined;
  const excluded = (spec.disallowedTools ?? []).flatMap((family) => PI_TOOLS_BY_FAMILY[family]);
  return [
    "--mode",
    "rpc",
    // A session with a workspace reads context files, because the
    // repository's instructions are part of the work. pi then reads the
    // `AGENTS.md` or `CLAUDE.md` in the workspace and in every directory above
    // it, which is accepted. A session without one runs in an empty scratch
    // directory and reads no context file, so no stray file on this runner can
    // reach it. Either way the agent directory pi also reads is the session's
    // private folder, never the user's own. A Thread that sees the
    // user's material gets the user's instructions file through its own flag,
    // after the Agent's own system prompt.
    ...(spec.workspaceId === null ? ["--no-context-files"] : []),
    // Load nothing else of the user's own: a Hercule session runs only on what
    // the controller configured for it, not on whatever this machine has
    // installed.
    "--no-extensions",
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
    // Hercule handles approvals through the extension below. pi's own prompt
    // would appear on the JSON channel, where no person is reading it. It also
    // leaves the workspace untrusted, so pi never reads its `.pi/settings.json`
    // over the agent folder's (see `agent-folder.ts`).
    "--no-approve",
    "--offline",
    "-e",
    extensionFile,
    // `--no-extensions` also drops pi's bundled MCP client and tool search, so
    // the session's MCP Gateway needs them named. A subagent gets them too,
    // because it has the session's tools (see `decideMcpLaunch`).
    ...mcp.argv,
    ...(session === undefined
      ? ["--no-session"]
      : [
          "--session-dir",
          buildSessionsDir(ctx.home),
          ...(resuming ? ["--session", transcript] : ["--session-id", session.sessionId]),
          ...(spec.continue?.mode === "fork" && transcript !== undefined
            ? ["--fork", transcript]
            : []),
        ]),
    "--model",
    formatModelArgument(ctx.modelArgument, selection.model),
    "--thinking",
    getSessionThinkingLevel(selection),
    // Added after pi's own system prompt, never replacing it, and passed as
    // the path of the file `startSession` wrote it to, not as the text.
    ...(session?.systemPromptFile === undefined
      ? []
      : ["--append-system-prompt", session.systemPromptFile]),
    // The `--no-*` flags above stop pi's own discovery, but pi still loads a
    // directory named with `--skill` or `--prompt-template` under them. Both
    // exceptions below use that, and both go on this process's command line,
    // not into an agent directory.
    //
    // A session with a library skills folder loads the skills in it, which
    // come from the Skill Library. A subagent loads them
    // too, because it does part of the session's work and gets everything else
    // the session's own process gets but the Agent's instructions. The runner
    // removes the folder once the session exits. The session's subagents are
    // told to close at that moment, without waiting for them, so a subagent
    // still shutting down can lose the folder. Only a process that is ending
    // ever sees that.
    //
    // The skills of the session's repositories go after
    // the library's, one `--skill` per checkout that has any. The order
    // matters: pi keeps the first skill of a name and silently drops every
    // later one. So a library skill wins a bare name over a repository skill,
    // and between two checkouts with a skill of the same name the earlier
    // checkout wins.
    ...listSkillFolders(ctx).flatMap((folder) => ["--skill", join(folder, "skills")]),
    // A Thread on the controller's local runner also sees the user's own
    // prompt templates and instructions. The user's own
    // skills never load: a Thread's skills come from the Skill Library. The
    // user's extensions never load either, even for a Thread.
    //
    // pi appends each `--append-system-prompt` in the order given, so the
    // user's instructions come after the Agent's own system prompt, as they
    // do for Codex.
    ...buildUserMaterialFlags(ctx.userMaterial),
    // pi reads a flag with an empty value as an unknown flag, so the flag is
    // left out when there is nothing to exclude.
    ...(excluded.length === 0 ? [] : ["--exclude-tools", excluded.join(",")]),
  ];
};

/**
 * Builds pi's command-line arguments for one text generation: a pi that keeps
 * no transcript, reads nothing of the machine's own, and has only the
 * `submit_result` tool.
 *
 * - `--no-builtin-tools` removes pi's read, edit and write tools but keeps the
 *   extension's. `--no-tools` would also remove `submit_result`, which is how
 *   the answer comes back. The extension registers `bash` itself, which
 *   `--no-builtin-tools` does not remove, so `--exclude-tools bash` does.
 * - Thinking is `off`. pi clamps a level the model does not support to the
 *   nearest one it does, so this is the cheapest setting on every model.
 * - The instructions are passed as a file path, not as text, so they do not
 *   show in the machine's process list.
 */
const buildTextGenerationArgv = (
  spec: TextGenerationSpec,
  modelArgument: string,
  extensionFile: string,
  instructionsFile: string,
): ReadonlyArray<string> => [
  "--mode",
  "rpc",
  "--no-session",
  "--no-context-files",
  "--no-extensions",
  "--no-skills",
  "--no-prompt-templates",
  "--no-themes",
  "--no-approve",
  "--offline",
  "--no-builtin-tools",
  "--exclude-tools",
  "bash",
  "-e",
  extensionFile,
  "--model",
  formatModelArgument(modelArgument, spec.model),
  "--thinking",
  "off",
  "--system-prompt",
  instructionsFile,
];

/**
 * Checks a line pi wrote during a text generation. Returns why the call must
 * fail at once, or undefined when the line breaks no rule. A text generation
 * allows one tool, `submit_result`, and has nobody to ask, so these end it:
 *
 * - the model starts a call to any other tool;
 * - pi asks for approval of a call, which can only be a call to another tool,
 *   because `submit_result` is never asked about (see `requiresApproval`).
 *
 * pi is started with its other tools removed, so this is a second check: a pi
 * that did not honor the flags is stopped here, before it can run anything.
 */
const findTextGenerationViolation = (frame: unknown): string | undefined => {
  if (typeof frame !== "object" || frame === null) return undefined;
  const event = frame as Record<string, unknown>;
  if (event["type"] === "tool_execution_start" && event["toolName"] !== SUBMIT_RESULT_TOOL) {
    // The tool name is chosen by the model, and a failure message is stored
    // and shown to the user, so the name must not appear in it.
    return `the model tried to use a tool other than ${SUBMIT_RESULT_TOOL}, and a text generation allows only ${SUBMIT_RESULT_TOOL}`;
  }
  return parseDialog(frame) === undefined
    ? undefined
    : `pi asked for approval, and a text generation allows only ${SUBMIT_RESULT_TOOL} and has nobody to ask`;
};

/**
 * Decides how a text generation ended from the turn that pi's one prompt
 * started. A turn that did not complete, or has no structured result, is a
 * failed call. A completed turn is judged by the output schema: a value that
 * matches is the answer, anything else is invalid output with the reason.
 */
const decideTextGenerationOutcome = (
  turn: Extract<HarnessEvent, { readonly _tag: "turn.completed" }>,
): TextGenerationOutcome => {
  const result = turn.structuredResult;
  if (turn.state !== "completed" || result === undefined) {
    return {
      outcome: "failed",
      message: truncateMessage(turn.error ?? `pi ended the turn as ${turn.state}`),
    };
  }
  return result.outcome === "ok"
    ? { outcome: "ok", value: result.value, usage: turn.usage ?? null }
    : { outcome: "invalid-output", reason: result.reason };
};

export const makePiAdapter = (seam: PiSeam): HarnessAdapter => {
  // Creating an unbounded PubSub allocates and nothing more, so it is safe to
  // run here and keeps `findAdapter` the synchronous lookup every other caller
  // already treats it as.
  const published = Effect.runSync(PubSub.unbounded<HarnessEvent>());
  const sessions = new Map<string, Held>();

  const emit = (event: HarnessEvent): void => {
    PubSub.publishUnsafe(published, event);
  };

  /** Emits a runtime warning from the adapter itself, not from pi, on the session's stream. */
  const warn = (sessionId: string, message: string): void => {
    emit({
      _tag: "runtime.warning",
      eventId: crypto.randomUUID(),
      sessionId,
      at: now(),
      message: truncateMessage(message),
    });
  };

  /**
   * Runs `act` and ignores any error. A broken pipe throws on every write and
   * on the kill after it, but the session is over either way.
   */
  const attempt = (act: () => void): void => {
    try {
      act();
    } catch {
      // The child is already gone, so there is nothing to do.
    }
  };

  /** Writes one response to a dialog the extension opened in `agent`'s pi. */
  const answerDialog = (
    agent: RunningAgent,
    dialogId: string,
    answer: Record<string, unknown>,
  ): void => {
    attempt(() =>
      agent.child.write(
        `${JSON.stringify({ type: "extension_ui_response", id: dialogId, ...answer })}\n`,
      ),
    );
  };

  /** Answers the dialog of a `subagent` call in `agent`'s pi with the subagent's reply, or a refusal. */
  const answerSubagentDialog = (
    agent: RunningAgent,
    dialogId: string,
    reply: SubagentReply,
  ): void => {
    answerDialog(agent, dialogId, { value: JSON.stringify(reply) });
  };

  /**
   * Resolves one open approval. It sends the decision to the pi that holds
   * the call, so the call runs or is blocked, and emits `request.resolved`,
   * so surfaces stop offering the card.
   */
  const resolvePark = (held: Held, park: Park, decision: ApprovalDecision): void => {
    held.parks.delete(park.request.requestId);
    // Mark the call as declined, so the transcript shows the user's decision
    // instead of a failed call.
    if (decision !== "allow") park.agent.state.declined.add(park.toolCallId);
    answerDialog(park.agent, park.dialogId, buildDialogAnswer(decision));
    const subagentId = park.agent.state.subagentId;
    emit({
      _tag: "request.resolved",
      eventId: crypto.randomUUID(),
      sessionId: held.binding.sessionId,
      at: now(),
      ...(subagentId === undefined ? {} : { subagentId }),
      requestId: park.request.requestId,
      decision,
    });
  };

  /** Cancels every open approval of `agent`. Nobody decided them; their agent stopped waiting. */
  const cancelParksOf = (held: Held, agent: RunningAgent): void => {
    for (const park of [...held.parks.values()]) {
      if (park.agent === agent) resolvePark(held, park, "cancel");
    }
  };

  /**
   * Aborts the turn an agent's pi is running. The `turn.completed` event
   * reports the end. The reason is recorded here in `endedBySystem` instead of
   * read back from pi, because pi reports an abort during a tool call as an
   * error on the message in flight, while the turn actually ended because the
   * system asked.
   */
  const abortTurn = (
    agent: RunningAgent,
    reason: NonNullable<Normalizing["endedBySystem"]>,
  ): Effect.Effect<void> =>
    Effect.suspend(() => {
      agent.state.endedBySystem ??= reason;
      return Effect.ignore(agent.rpc.send({ type: "abort" }));
    });

  /**
   * Handles a pi approval dialog: opens an approval request for the held
   * call, or denies the dialog at once when the call is unknown. Each agent
   * may have several approvals open at once, because pi runs a message's tool
   * calls at the same time; each is answered on its own.
   */
  const openPark = (held: Held, agent: RunningAgent, dialog: ApprovalDialog): void => {
    const sessionId = held.binding.sessionId;
    const item = agent.state.tools.get(dialog.toolCallId);
    if (item === undefined) {
      // The approval card is shown on the call it is about, and no such call
      // is running. Denying is the only way to avoid pi holding a call that
      // nobody will ever answer.
      answerDialog(agent, dialog.id, buildDialogAnswer("deny"));
      warn(sessionId, "pi asked for approval of a tool call that is not running, so it was denied");
      return;
    }
    const request = buildOpenRequest(
      crypto.randomUUID(),
      item,
      APPROVALS[item.kind] ?? "tool_approval",
      dialog,
    );
    held.parks.set(request.requestId, {
      request,
      agent,
      dialogId: dialog.id,
      toolCallId: dialog.toolCallId,
    });
    const subagentId = agent.state.subagentId;
    emit({
      _tag: "request.opened",
      eventId: crypto.randomUUID(),
      sessionId,
      at: now(),
      ...(subagentId === undefined ? {} : { subagentId }),
      request,
    });
  };

  /** Returns the running subagents `agent` started itself. */
  const listStartedBy = (held: Held, agent: RunningAgent): ReadonlyArray<Subagent> =>
    [...held.subagents.values()].filter((subagent) => subagent.parent === agent);

  /**
   * Ends every running subagent `agent` started, as interrupted and with no
   * reply, because `agent` no longer waits for one.
   */
  const endSubagentsStartedBy = (held: Held, agent: RunningAgent): void => {
    for (const subagent of listStartedBy(held, agent)) {
      endSubagent(held, subagent, { state: "interrupted" }, undefined);
    }
  };

  /**
   * Closes a subagent's pi: aborts whatever it is running, closes its stdin,
   * which makes pi exit, and kills it if it is still running after
   * `STOP_DEADLINE`. A subagent keeps no transcript, so nothing is lost either
   * way, but a pi left running would keep the account's key and its model
   * calls.
   */
  const closeProcess = (child: PiChild): void => {
    // Without the abort, a subagent stopped mid model call waits for that
    // call before it reads the end of its input. Nothing waits for pi's
    // response, because the process is going away.
    attempt(() => child.write(`${JSON.stringify({ type: "abort" })}\n`));
    attempt(() => child.end());
    Effect.runFork(
      Effect.timeoutOption(
        Effect.promise(() => child.exited),
        STOP_DEADLINE,
      ).pipe(
        Effect.tap((exited) =>
          Option.isNone(exited) ? Effect.sync(() => attempt(() => child.kill())) : Effect.void,
        ),
      ),
    );
  };

  /**
   * Ends a running subagent, after first ending every subagent below it. Does
   * nothing when the subagent has already ended. For the subagent it:
   *
   * - cancels its open approvals;
   * - ends its turn with the outcome `ended` gives, when the turn is still open;
   * - sends `reply` to its parent, unless `reply` is undefined because the
   *   parent's call no longer waits for one;
   * - closes its pi process.
   */
  const endSubagent = (
    held: Held,
    subagent: Subagent,
    ended: Normalizing["stopped"],
    reply: SubagentReply | undefined,
  ): void => {
    if (held.subagents.get(subagent.subagentId) !== subagent) return;
    held.subagents.delete(subagent.subagentId);
    endSubagentsStartedBy(held, subagent);
    cancelParksOf(held, subagent);
    for (const event of endTurn(subagent.state, ended)) emit(event);
    if (reply !== undefined) answerSubagentDialog(subagent.parent, subagent.dialogId, reply);
    closeProcess(subagent.child);
  };

  /**
   * Returns why the adapter refuses the subagent `parent`'s call asks for, or
   * undefined when it may start. The runner checks the depth itself: the
   * missing `subagent` tool at the deepest level only keeps the model from
   * being offered it, and an extension file changed on disk could offer it
   * anyway.
   */
  const findRefusal = (held: Held, parent: RunningAgent): string | undefined => {
    if (parent.depth >= MAX_SUBAGENT_DEPTH) {
      return `Subagents may only go ${String(MAX_SUBAGENT_DEPTH)} levels deep, and this agent is at the deepest level. Do the task yourself.`;
    }
    // A session being stopped, or a turn being aborted, would close the new
    // subagent at once, after it had already started a model call.
    if (held.stopping || parent.state.endedBySystem !== undefined) {
      return "This agent is being stopped, so it cannot start a subagent.";
    }
    if (held.subagentProcesses >= MAX_RUNNING_SUBAGENTS) {
      return `This session already has ${String(MAX_RUNNING_SUBAGENTS)} subagents running or still stopping, the most it may have at once. Wait for one of them to finish, or do the task yourself.`;
    }
    return undefined;
  };

  /**
   * Starts the subagent an agent's `subagent` tool asked for: a pi process of
   * its own, on the session's current model, prompted with the call's task.
   * The call fails at once, with the reason as its result, when `findRefusal`
   * refuses it or the process cannot start, and when the process starts on
   * another model than the session's.
   *
   * The subagent's pi runs in a private agent folder of its own, created
   * (see `startAgentProcess`) from the model files the session's launch
   * computed and removed when that pi has exited. The folder is never the parent's, so nothing the parent
   * writes into its folder (a `models.json` or an `mcp.json`, say) reaches the
   * subagent, and the subagent loads the same declared models its parent did
   * at launch. The process is spawned before this returns. The launch then
   * waits for the new pi's first answer, and the session can be stopped, or the
   * call ended, during that wait. So it checks again before it sends the task,
   * and closes the process when the subagent is no longer wanted.
   */
  const startSubagent = (
    held: Held,
    parent: RunningAgent,
    dialog: Extract<Dialog, { kind: "subagent" }>,
  ): void => {
    const refuse = (error: string): void => answerSubagentDialog(parent, dialog.id, { error });
    const item = parent.state.tools.get(dialog.toolCallId);
    // The subagent's row is the call's item, so a request about no running
    // call has nowhere to show, as for an approval about no call.
    if (item === undefined || item.toolName !== SUBAGENT_TOOL) {
      refuse("Hercule found no running subagent call for this request.");
      warn(held.binding.sessionId, "pi asked for a subagent for a call that is not running");
      return;
    }
    const refusal = findRefusal(held, parent);
    if (refusal !== undefined) {
      refuse(refusal);
      return;
    }
    const subagentId = crypto.randomUUID();
    const depth = parent.depth + 1;
    let child: PiChild;
    try {
      child = startAgentProcess({
        spec: held.spec,
        ctx: held.ctx,
        binary: held.binary,
        modelFiles: held.modelFiles,
        selection: held.modelSelection,
        agent: { kind: "subagent", subagentId, depth },
        onReleased: () => {
          held.subagentProcesses -= 1;
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      refuse(`The subagent could not start: ${message}`);
      warn(held.binding.sessionId, `could not start a pi subagent: ${message}`);
      return;
    }
    // Counted when the process spawns, and given back when it is released.
    held.subagentProcesses += 1;
    item.subagentId = subagentId;
    const state = buildSubagentState(held.root.state, subagentId);
    const subagent: Subagent = {
      child,
      rpc: makeRpc(child, {
        onLine: (line, frame) => onLine(held, subagent, line, frame),
        onWarning: (message) => warn(held.binding.sessionId, message),
        onReadError: (message) => void (subagent.readFailure = message),
      }),
      state,
      depth,
      subagentId,
      parent,
      dialogId: dialog.id,
      toolCallItemId: item.itemId,
    };
    held.subagents.set(subagentId, subagent);
    const parentSubagentId = parent.state.subagentId;
    emit({
      _tag: "subagent.started",
      eventId: crypto.randomUUID(),
      sessionId: held.binding.sessionId,
      at: now(),
      subagentId,
      ...(parentSubagentId === undefined ? {} : { parentSubagentId }),
      itemId: item.itemId,
      ...(dialog.description === "" ? {} : { description: truncateMessage(dialog.description) }),
    });
    watchChild(held, subagent);
    Effect.runFork(subagent.rpc.pump);
    Effect.runFork(
      Effect.gen(function* () {
        const checked = yield* Effect.result(
          confirmStartedModel(subagent.rpc, held.ctx.modelArgument, held.modelSelection.model),
        );
        // The session may have been stopped, or the call ended, while pi
        // loaded. The process is then closed, or must be, and gets no task.
        if (
          !isRunning(held, subagent) ||
          held.stopping ||
          parent.state.endedBySystem !== undefined
        ) {
          endSubagent(held, subagent, { state: "interrupted" }, undefined);
          return;
        }
        if (checked._tag === "Failure") {
          // A pi that exited is reported by `watchChild`, with its stderr
          // as the reason.
          if (checked.failure.exited) return;
          endSubagent(
            held,
            subagent,
            { state: "failed", error: checked.failure.message },
            { error: `The subagent could not start: ${checked.failure.message}` },
          );
          return;
        }
        // Create the id before sending, as `sendInput` does: pi's
        // `agent_start` can arrive before its response to the prompt.
        const turnId = (state.turnId = crypto.randomUUID());
        for (const event of buildUserMessage({
          sessionId: held.binding.sessionId,
          subagentId,
          turnId,
          text: dialog.prompt,
          steered: false,
          harnessRefs: { nativeSessionId: held.binding.nativeSessionId },
        })) {
          emit(event);
        }
        yield* Effect.catch(
          subagent.rpc.send({ type: "prompt", message: dialog.prompt }, STARTUP_DEADLINE),
          (error) =>
            Effect.sync(() => {
              // A pi that exited is reported by `watchChild`, with its stderr as
              // the reason, which tells more than this error does.
              if (error._tag === "PiExited") return;
              endSubagent(
                held,
                subagent,
                {
                  state: "failed",
                  error: `pi did not take the subagent's task: ${error.message}`,
                },
                { error: `The subagent could not start: ${error.message}` },
              );
            }),
        );
      }),
    );
  };

  /**
   * Ends a session, whichever way it ended: removes its entry, ends its
   * subagents, cancels its open approvals, ends its turn and emits
   * `session.exited`. `message` is pi's last stderr output; it becomes both
   * the turn's error and the exit message.
   */
  const exitSession = (sessionId: string, reason: ExitReason, message?: string): void => {
    const held = sessions.get(sessionId);
    // The process exit and a supervisor stop can both call this for the same
    // session. Only the first reports the exit.
    if (held === undefined) return;
    sessions.delete(sessionId);
    // A subagent never outlives its session. No event is made up for its
    // turn: the controller stops every running subagent when the session
    // exits.
    endAllSubagents(held);
    // Nobody can answer an approval on a session that is gone. Cancel it
    // instead of denying it, because nobody decided.
    cancelParksOf(held, held.root);
    // The turn and its items end with pi. An item left running would show a
    // spinner for as long as anyone looks at the session. A stop marks the
    // turn interrupted; a pi that exited by itself mid-turn marks it failed,
    // with its stderr as the error.
    for (const event of endTurn(
      held.root.state,
      held.stopping
        ? { state: "interrupted" }
        : {
            state: "failed",
            ...(message === undefined || message === "" ? {} : { error: message }),
          },
    )) {
      emit(event);
    }
    held.heldCompletions.releaseAll();
    emit({
      _tag: "session.exited",
      eventId: crypto.randomUUID(),
      sessionId,
      at: now(),
      reason,
      ...(message === undefined || message === "" ? {} : { message: truncateMessage(message) }),
    });
  };

  /**
   * Closes every subagent's pi without reporting anything about their turns,
   * for a session that is ending, and reports each one's Token Usage so far.
   * Their open approvals are cancelled, because those cards could never be
   * answered.
   */
  const endAllSubagents = (held: Held): void => {
    for (const subagent of held.subagents.values()) {
      cancelParksOf(held, subagent);
      // The subagent's record keeps what it spent so far. Its turn gets no
      // event, but its Token Usage is known, not made up.
      for (const event of buildUsageEvents(subagent.state)) emit(event);
      closeProcess(subagent.child);
    }
    held.subagents.clear();
  };

  /**
   * Re-prompts the turn to call `submit_result`, inside the turn already open.
   * It sends pi's `prompt` command directly instead of a session input, because
   * an input would show up in the transcript as a message the user never wrote.
   */
  const askAgain = (held: Held, agent: RunningAgent): void => {
    const state = agent.state;
    state.reprompts += 1;
    Effect.runFork(
      Effect.catch(agent.rpc.send({ type: "prompt", message: REPROMPT }), (error) =>
        Effect.sync(() => {
          // Nothing will end this turn now, so end it here. A turn left open
          // would make the session look busy forever.
          warn(held.binding.sessionId, `could not ask pi again for an answer: ${error.message}`);
          for (const event of endTurn(state)) emit(event);
        }),
      ),
    );
  };

  /**
   * Ends a turn whose answers pi keeps rejecting. The turn keeps its last
   * answer, so it ends with a result that reports the schema failure instead
   * of looping on the validator forever.
   */
  const stopAsking = (held: Held, agent: RunningAgent): void => {
    warn(
      held.binding.sessionId,
      `pi rejected ${String(MAX_REFUSED_ANSWERS)} calls to ${SUBMIT_RESULT_TOOL} because their arguments do not match this session's output schema, so the turn was ended after the last one`,
    );
    Effect.runFork(abortTurn(agent, "schema"));
  };

  /**
   * Checks whether `agent` is still one of `held`'s running agents. Lines from
   * a pi the adapter has already let go of are ignored.
   */
  const isRunning = (held: Held, agent: RunningAgent): boolean =>
    sessions.get(held.binding.sessionId) === held &&
    (!isSubagent(agent) || held.subagents.get(agent.subagentId) === agent);

  /**
   * Emits a step's completion. One whose tool returned images is held back
   * until they are uploaded, and then holds a reference to each in place of
   * its bytes, in `raw` too. A tool that only printed an image as text is not
   * held back: its step shows no image.
   */
  const emitCompletion = (held: Held, event: ItemCompleted): void => {
    const images = new Set<string>();
    const detail = event.detail as PiCompletedDetail | undefined;
    findImages(detail?.content, images);
    if (detail === undefined || images.size === 0) {
      emit(event);
      return;
    }
    const raw = event.raw as PiToolEndRaw;
    findImages(raw.payload.result, images);
    // Only what the tool returned is searched and replaced. A short data URL in
    // its text can hold characters that an id or a path of the event has too.
    const withReferences = (references: ImageReferences): ItemCompleted => ({
      ...event,
      detail: { ...detail, content: replaceImages(detail.content, references) as Schema.Json },
      raw: {
        ...raw,
        payload: {
          ...raw.payload,
          result: replaceImages(raw.payload.result, references) as Schema.Json,
        },
      },
    });
    held.heldCompletions.hold(
      (signal) =>
        Effect.map(
          uploadImages(held.ctx.attachmentUploader, held.binding.sessionId, images, signal),
          withReferences,
        ),
      () => withReferences(buildUnavailableReferences(images, SESSION_STOPPED)),
    );
  };

  /**
   * Handles one line of an agent's pi stdout that is not a response to a
   * command. A dialog is handled here. Anything else goes to the normalizer,
   * which turns it into the session's events.
   *
   * When an agent's turn ends, so does every subagent it started that is
   * still running: a call that no longer waits for a reply leaves its
   * subagent with nobody to work for. A subagent's own turn ending ends the
   * subagent, and its last message goes to its parent as the reply.
   */
  const onLine = (held: Held, agent: RunningAgent, line: string, frame: unknown): void => {
    if (!isRunning(held, agent)) return;
    // When the turn still owes an answer, pi settling does not end the turn.
    // The normalizer never sees this settle, so the turn stays open while the
    // runner re-prompts.
    if (announcesAgentSettled(frame) && owesAnswer(agent.state)) {
      askAgain(held, agent);
      return;
    }
    const dialog = parseDialog(frame);
    // A dialog is not an event about what pi did, so the normalizer never
    // sees it.
    if (dialog?.kind === "approval") {
      openPark(held, agent, dialog);
      return;
    }
    if (dialog?.kind === "subagent") {
      startSubagent(held, agent, dialog);
      return;
    }
    let completed: Extract<HarnessEvent, { _tag: "turn.completed" }> | undefined;
    for (const event of normalize(agent.state, line, frame)) {
      // A `subagent` call normally ends after its subagent replied. One that
      // ends first, because its turn was aborted, no longer waits for the
      // subagent, so the subagent stops with nobody to answer.
      if (event._tag === "item.completed" && event.kind === "subagent") {
        for (const subagent of listStartedBy(held, agent)) {
          if (subagent.toolCallItemId === event.itemId) {
            endSubagent(held, subagent, { state: "interrupted" }, undefined);
          }
        }
      }
      if (event._tag === "turn.completed") {
        completed = event;
        // pi no longer holds the call once the turn ends, so an approval card
        // left open could never be answered.
        cancelParksOf(held, agent);
        endSubagentsStartedBy(held, agent);
      }
      if (event._tag === "item.completed") emitCompletion(held, event);
      else emit(event);
    }
    if (completed !== undefined && isSubagent(agent)) {
      endSubagent(
        held,
        agent,
        { state: completed.state },
        buildSubagentReply(completed.state, agent.state.lastAssistantText, completed.error),
      );
      return;
    }
    if (
      agent.state.refusedAnswers >= MAX_REFUSED_ANSWERS &&
      agent.state.endedBySystem === undefined
    ) {
      stopAsking(held, agent);
    }
  };

  /**
   * Watches an agent's pi process: keeps its last stderr lines, and reports
   * them when pi exits by itself. The session's own pi exiting ends the
   * session; a subagent's pi exiting ends that subagent, and its parent gets
   * the error as the reply. While a session's start is still checking pi's
   * model (`Held.startup`), the session's exit is recorded instead of
   * reported.
   *
   * Returns a function that waits until pi's error output is read to the end,
   * or `STDERR_WAIT` at most, and returns its last lines, joined by newlines.
   */
  const watchChild = (held: Held, agent: RunningAgent): (() => Promise<string>) => {
    const child = agent.child;
    const stderr = keepStderrTail(child.stderr);
    // The read failure comes first: it is Hercule's own account of why pi was
    // stopped, and the error output after it is pi's.
    const describeFailure = (): string =>
      [...(agent.readFailure === undefined ? [] : [agent.readFailure]), ...stderr.lastLines()].join(
        "\n",
      );
    // A descendant of pi that holds the pipe open keeps it from ending, and
    // the lines read so far are then all there is.
    const waitForStderrEnd = (): Promise<void> =>
      Effect.runPromise(
        Effect.asVoid(
          Effect.timeoutOption(
            Effect.promise(() => stderr.ended),
            STDERR_WAIT,
          ),
        ),
      );
    const onChildGone = async (code: number | undefined): Promise<void> => {
      // `stopSession` waits for this exit and reports its own reason. A pi
      // that exited by itself has nobody else to report it.
      if (held.stopping) return;
      // pi's last stderr lines can still be in the pipe when the exit arrives.
      // Wait for them, so a crash is reported with its reason.
      await waitForStderrEnd();
      // A stop, or a stop and a resume under the same id, can finish while the
      // wait lasts. The exit is then not this process's to report.
      if (held.stopping || !isRunning(held, agent)) return;
      const message = code === 0 && agent.readFailure === undefined ? "" : describeFailure();
      if (!isSubagent(agent)) {
        if (held.startup._tag === "checking") {
          held.startup = { _tag: "exited", message };
          return;
        }
        exitSession(held.binding.sessionId, "process_exit", message);
        return;
      }
      const error = message === "" ? "its pi process exited" : message;
      endSubagent(
        held,
        agent,
        { state: "failed", error },
        { error: `The subagent failed: ${error}` },
      );
    };
    void child.exited.then(onChildGone, () => onChildGone(undefined));
    return async () => {
      await waitForStderrEnd();
      return describeFailure();
    };
  };

  const buildModelFiles = makeModelFilesBuilder(seam.spawn);

  /**
   * Starts one agent's pi process with `argv`, on its own copy of the
   * extension at `extensionFile`, and returns the process. Throws when the
   * copy cannot be written or pi cannot start, after deleting the copy. A
   * failure to start pi is thrown as `SpawnFailed`; a failure to write the copy
   * is thrown as the file system's own error.
   *
   * When the process exits, every process its bash calls left running is
   * killed, the copy is deleted, and then `onReleased` runs. Each bash call
   * holds the copy open (see `AGENT_FILE_VARIABLE`), so the copy is how those
   * processes are found.
   *
   * The copy is the agent's alone, under a name that includes the agent's
   * id. An agent that may write files without asking could otherwise rewrite
   * a shared extension file before another agent loads it, and so run that
   * agent without the approval hook.
   */
  const spawnAgent = (
    argv: ReadonlyArray<string>,
    env: Record<string, string | undefined>,
    cwd: string | null,
    extensionFile: string,
    onReleased: () => void = () => undefined,
  ): PiChild => {
    const removeExtension = (): void => attempt(() => rmSync(extensionFile, { force: true }));
    let child: PiChild;
    try {
      writeFileAtomically(extensionFile, EXTENSION_SOURCE);
    } catch (error) {
      removeExtension();
      throw error;
    }
    try {
      child = seam.spawn(argv, env, cwd);
    } catch (error) {
      removeExtension();
      throw new SpawnFailed(error);
    }
    // `Effect.exit` keeps a failed kill from stopping the two steps after it:
    // the copy, and the folder `onReleased` removes, must not stay behind
    // because a process that holds the copy could not be killed.
    const release = async (): Promise<void> => {
      await Effect.runPromise(Effect.exit(seam.killProcessesHolding(extensionFile)));
      removeExtension();
      onReleased();
    };
    void child.exited.then(release, release);
    return child;
  };

  /**
   * Builds the environment of a pi command: the account's own, with the
   * credential applied. The Harness Home is the agent directory unless `extra`
   * names another: the probe's commands only read the home, and a launch
   * passes its private agent folder.
   */
  const buildEnv = (
    ctx: HarnessRunnerContext,
    extra: Readonly<Record<string, string | undefined>> = {},
  ): Record<string, string | undefined> => {
    const env: Record<string, string | undefined> = {
      ...ctx.env,
      PI_CODING_AGENT_DIR: ctx.home,
      // A pi that updated itself would run a version nobody chose, and the
      // check is a network request from a machine that may have no network.
      PI_SKIP_VERSION_CHECK: "1",
      ...extra,
    };
    // An extra variable given as undefined is removed, even when the
    // runner's own environment sets it.
    for (const [name, value] of Object.entries(extra)) if (value === undefined) delete env[name];
    return applyCredential(env, ctx);
  };

  /**
   * Builds the environment of one agent's pi process: the account's own, plus
   * what the extension reads. Every agent gets the session's access mode, and
   * the `subagent` tool unless it runs at `MAX_SUBAGENT_DEPTH`. Only the
   * session's own agent gets the output schema, because only it answers with
   * one. Only the session's own agent can have automatic compaction off: the
   * controller rotates the session, not its subagents, so a subagent that could
   * not compact would have no way to free its context. `extensionFile` is the
   * agent's own copy of the extension. When the session has an edit watch,
   * every agent gets the marks directory. `agentFolder` is the agent's own
   * private agent folder, which becomes pi's agent directory. `mcp` is the
   * process's MCP launch decision (see `decideMcpLaunch`): every agent gets the
   * MCP Gateway's address when the session has the gateway.
   */
  const buildAgentEnv = (
    ctx: SessionStartContext,
    spec: SessionSpec,
    depth: number,
    extensionFile: string,
    agentFolder: string,
    mcp: McpLaunch,
  ): Record<string, string | undefined> =>
    buildEnv(ctx, {
      PI_CODING_AGENT_DIR: agentFolder,
      [ACCESS_MODE_VARIABLE]: spec.accessMode,
      [AGENT_FILE_VARIABLE]: extensionFile,
      [SESSION_MARKS_DIR_VARIABLE]: ctx.editMarks?.sessionMarksDir,
      // These variables are given even when they do not apply, as undefined,
      // so `buildEnv` removes them. A runner started from inside a pi session
      // would otherwise pass that session's values on.
      [SUBAGENTS_VARIABLE]: depth < MAX_SUBAGENT_DEPTH ? "1" : undefined,
      // The schema goes in the environment, not the command line, so the
      // arguments stay exactly as this adapter built them, whatever the schema
      // contains.
      [OUTPUT_SCHEMA_VARIABLE]:
        spec.outputSchema === undefined || depth > 0
          ? undefined
          : JSON.stringify(spec.outputSchema),
      [NO_AUTO_COMPACTION_VARIABLE]: cancelsAutomaticCompaction(spec, depth) ? "1" : undefined,
      ...mcp.env,
    });

  /**
   * Starts one pi process for a session's own agent or for a subagent, and
   * returns it. Everything the process needs is prepared here, in this order:
   *
   * 1. A private agent folder, created from the launch's model files (see
   *    `createAgentFolder`), and for a session's own agent, the instructions
   *    file in it.
   * 2. The process's MCP launch decision (see `decideMcpLaunch`), made once
   *    and used for both its command line and its environment.
   * 3. The process itself, on its own copy of the extension (see `spawnAgent`).
   *
   * The folder is removed when any step fails, and when the process has
   * exited, after its leftover processes are killed. `onReleased` runs then,
   * and its caller needs no cleanup of its own.
   *
   * Throws `PrepareFailed` when the folder or the instructions cannot be
   * written, `SpawnFailed` when pi cannot start, and the file system's own
   * error when the extension copy cannot be written.
   */
  const startAgentProcess = (request: {
    readonly spec: SessionSpec;
    readonly ctx: SessionStartContext;
    readonly binary: string;
    readonly modelFiles: ModelFiles;
    /** The model the process starts on. A subagent starts on its session's current one. */
    readonly selection: ModelSelection;
    readonly agent:
      | {
          readonly kind: "session";
          readonly sessionId: string;
          readonly transcript: string | undefined;
          /** The text for the instructions file, or undefined when the session has none. */
          readonly instructions: string | undefined;
        }
      | { readonly kind: "subagent"; readonly subagentId: string; readonly depth: number };
    /** Runs after the process has exited and its folder is removed. */
    readonly onReleased: () => void;
  }): PiChild => {
    const { spec, ctx, agent } = request;
    let folder: string;
    try {
      folder = createAgentFolder(ctx.recordedFolders, request.modelFiles);
    } catch (error) {
      throw new PrepareFailed(error);
    }
    try {
      const agentId = agent.kind === "session" ? agent.sessionId : agent.subagentId;
      const extensionFile = buildExtensionPath(folder, agentId);
      let launch: AgentLaunch = { kind: "subagent" };
      if (agent.kind === "session") {
        let systemPromptFile: string | undefined;
        if (agent.instructions !== undefined) {
          systemPromptFile = buildSystemPromptPath(folder);
          try {
            writeFileAtomically(systemPromptFile, agent.instructions);
          } catch (error) {
            throw new PrepareFailed(error);
          }
        }
        launch = {
          kind: "session",
          sessionId: agent.sessionId,
          transcript: agent.transcript,
          systemPromptFile,
        };
      }
      const mcp = decideMcpLaunch(ctx.mcpServers);
      const depth = agent.kind === "session" ? 0 : agent.depth;
      return spawnAgent(
        [request.binary, ...buildArgv(spec, ctx, request.selection, launch, extensionFile, mcp)],
        buildAgentEnv(ctx, spec, depth, extensionFile, folder, mcp),
        // pi resolves every relative path against the directory it starts in,
        // so a child that inherited the runner's directory would write the
        // user's work into whatever directory the runner was started from.
        ctx.cwd,
        extensionFile,
        () => {
          removeAgentFolder(ctx.recordedFolders, folder);
          request.onReleased();
        },
      );
    } catch (error) {
      removeAgentFolder(ctx.recordedFolders, folder);
      throw error;
    }
  };

  const probe = makeProbe(seam.spawn, seam.run);

  /** Returns the session this adapter hosts, or fails with `SessionNotRunning` when it hosts none. */
  const getHostedSession = (sessionId: string): Effect.Effect<Held, SessionNotRunning> =>
    Effect.suspend(() => {
      const held = sessions.get(sessionId);
      return held === undefined ? Effect.fail(buildSessionNotRunning()) : Effect.succeed(held);
    });

  /**
   * Sets the model and its thinking level before the prompt that uses them.
   * pi takes each as a separate command. Fails with `ModelChangeRefused` when
   * pi rejects either one, and the input then fails too: prompting anyway
   * would run the turn on the model the user meant to replace. Fails with
   * `InputNotDelivered` when the input was stopped in the meantime.
   */
  const selectModel = (
    held: Held,
    selection: ModelSelection,
    generation: number,
  ): Effect.Effect<void, ModelChangeRefused | HarnessProtocolError | InputNotDelivered> =>
    Effect.gen(function* () {
      const root = held.root;
      yield* root.rpc
        .send({
          type: "set_model",
          // Does not throw: `startSession` already read the provider from this
          // model argument when it built pi's command line.
          provider: readPiProvider(held.ctx.modelArgument),
          modelId: selection.model,
        })
        .pipe(Effect.mapError(buildModelChangeFailure));
      // Record the model now, not after the level: pi has already switched
      // model, and if pi then rejected the level, turns would report the old
      // model.
      root.state.model = selection.model;
      held.modelSelection = { ...held.modelSelection, model: selection.model };
      if (held.inputGeneration !== generation || held.stopping)
        return yield* Effect.fail(buildInputStopped());
      yield* root.rpc
        .send({
          type: "set_thinking_level",
          level: getSessionThinkingLevel(selection),
        })
        .pipe(Effect.mapError(buildModelChangeFailure));
      held.modelSelection = selection;
    });

  /**
   * Runs one text generation in the call's scratch directory, `ctx.cwd`, and
   * returns how it ended. Fails with a message when pi cannot be started or
   * refuses the prompt. The pi gets the instructions as its system prompt and
   * the input as its one prompt, and this waits for the turn to end. The pi is
   * stopped when this finishes or is interrupted, and this returns only after
   * it has exited (see `stopChild`).
   *
   * The call fails at once when the model uses a tool other than
   * `submit_result` or pi asks for an approval (see
   * `findTextGenerationViolation`).
   *
   * The turn is read with the same normalizer as a session, so the answer,
   * the usage and the schema check are the ones a session with an output
   * schema gets. Unlike a session, the turn is not re-prompted when pi
   * settles without an answer: that is reported as invalid output.
   */
  const generateText = (
    ctx: TextGenerationContext,
    spec: TextGenerationSpec,
  ): Effect.Effect<TextGenerationOutcome, string> =>
    Effect.acquireUseRelease(
      // The scratch directory is pi's agent directory for this call: the
      // account's model files are written into it, with the models the request
      // carries declared (see `makeModelFilesBuilder`).
      buildModelFiles(ctx.binary, ctx, buildEnv(ctx), undefined).pipe(
        Effect.mapError(describeError),
        Effect.andThen((files) =>
          Effect.try({
            try: () => {
              writeModelFiles(ctx.cwd, files);
              const extensionFile = join(ctx.cwd, "extension.ts");
              const instructionsFile = join(ctx.cwd, "instructions.txt");
              writeFileSync(instructionsFile, spec.instructions, { mode: 0o600 });
              const released = Promise.withResolvers<void>();
              const child = spawnAgent(
                [
                  ctx.binary,
                  ...buildTextGenerationArgv(
                    spec,
                    ctx.modelArgument,
                    extensionFile,
                    instructionsFile,
                  ),
                ],
                buildEnv(ctx, {
                  // pi writes bookkeeping files into its agent directory even with
                  // `--no-session`. Pointing it at the scratch directory removes
                  // them with the call. The key comes from the environment, not
                  // from this directory.
                  PI_CODING_AGENT_DIR: ctx.cwd,
                  // The approval hook never asks about `submit_result`, so the
                  // answer does not wait. It asks about every other tool, and
                  // such a request fails the call (see
                  // `findTextGenerationViolation`). Full access would instead run
                  // a tool that pi kept by mistake, without asking.
                  [ACCESS_MODE_VARIABLE]: "approval-required",
                  [AGENT_FILE_VARIABLE]: extensionFile,
                  [OUTPUT_SCHEMA_VARIABLE]: JSON.stringify(spec.outputSchema),
                  // Given as undefined so `buildEnv` removes them, in case the
                  // runner itself was started from inside a pi session.
                  [SUBAGENTS_VARIABLE]: undefined,
                  [NO_AUTO_COMPACTION_VARIABLE]: undefined,
                  [SESSION_MARKS_DIR_VARIABLE]: undefined,
                  // A text generation has no MCP: it loads none of pi's
                  // bundled extensions, so a registration would only fail.
                  [MCP_GATEWAY_URL_VARIABLE]: undefined,
                }),
                // pi's working directory. It is the scratch directory, never a
                // workspace, so a call can neither see nor change the user's files.
                ctx.cwd,
                extensionFile,
                released.resolve,
              );
              return { child, released: released.promise };
            },
            catch: describeError,
          }),
        ),
      ),
      ({ child }) =>
        Effect.gen(function* () {
          const settled = Deferred.makeUnsafe<TextGenerationOutcome>();
          // pi's error output is read so its pipe never fills, and then
          // discarded: the failure message is stored in the audit log and
          // shown in Settings, and error output can hold a credential or quote
          // the input.
          // Nothing waits for it to end: a descendant of pi that holds the pipe
          // open would keep the call from settling.
          void (async () => {
            try {
              const lines = child.stderr[Symbol.asyncIterator]();
              while ((await lines.next()).done !== true);
            } catch {
              // A killed child has no more output.
            }
          })();
          const id = crypto.randomUUID();
          const reportUnknownMessage = yield* captureUnknownItemReporter("Pi", id);
          const reportLineFault = yield* captureIgnoredMessageReporter(id);
          const agent: RunningAgent = {
            child,
            rpc: makeRpc(child, {
              onLine: (line, frame) => {
                const violation = findTextGenerationViolation(frame);
                if (violation !== undefined) {
                  Deferred.doneUnsafe(
                    settled,
                    Effect.succeed<TextGenerationOutcome>({
                      outcome: "failed",
                      message: violation,
                    }),
                  );
                  return;
                }
                for (const event of normalize(agent.state, line, frame)) {
                  if (event._tag === "turn.completed") {
                    Deferred.doneUnsafe(
                      settled,
                      Effect.succeed(decideTextGenerationOutcome(event)),
                    );
                  }
                }
                // A model that keeps sending answers the schema rejects would
                // otherwise run until the deadline.
                if (
                  agent.state.refusedAnswers >= MAX_REFUSED_ANSWERS &&
                  agent.state.endedBySystem === undefined
                ) {
                  Effect.runFork(abortTurn(agent, "schema"));
                }
              },
              // A text generation has no thread to warn. The runner's log
              // holds it, once per cause, and the call's own deadline ends a
              // call that lost the line it waited for.
              onWarning: (message) => reportLineFault(message, message),
              onReadError: (message) => void (agent.readFailure = message),
            }),
            state: buildNormalizingState(
              id,
              id,
              spec.outputSchema,
              readPiHome(ctx.env),
              reportUnknownMessage,
            ),
            depth: 0,
          };
          // If pi exits before the turn ends, there is no turn to wait for.
          Effect.runFork(
            agent.rpc.pump.pipe(
              Effect.andThen(
                Effect.sync(() =>
                  Deferred.doneUnsafe(
                    settled,
                    Effect.succeed<TextGenerationOutcome>({
                      outcome: "failed",
                      // Unlike pi's error output, a read failure is Hercule's own
                      // text and holds no credential.
                      message: agent.readFailure ?? "pi exited before it answered",
                    }),
                  ),
                ),
              ),
            ),
          );
          yield* confirmStartedModel(agent.rpc, ctx.modelArgument, spec.model).pipe(
            // A pi that exited is reported by the next lines: the prompt finds
            // it gone and the watch above settles the call as failed. That
            // report is deliberately free of pi's error output, which can
            // hold a credential.
            Effect.catch((failure) =>
              failure.exited ? Effect.void : Effect.fail(failure.message),
            ),
          );
          yield* Effect.catch(
            agent.rpc.send({ type: "prompt", message: spec.input }, STARTUP_DEADLINE),
            (error) =>
              // A pi that already exited is reported below, by the watch on its
              // exit.
              error._tag === "PiExited" ? Effect.void : Effect.fail(error.message),
          );
          return yield* Deferred.await(settled);
        }),
      // A pi left running would keep the account's key and go on with its
      // model call. The runner removes the scratch directory and frees the
      // call's slot after this, so it waits until pi has really exited and
      // `spawnAgent` has deleted the extension copy in that directory. A
      // removal of the directory that runs beside that deletion can leave the
      // directory behind.
      ({ child, released }) =>
        stopChild(child).pipe(Effect.andThen(Effect.promise(() => released))),
    );

  return {
    harnessId: PI,
    harnessName: PI_NAME,
    binaryName: PI_BINARY,
    // pi's own MCP client connects the gateway: `startSession` loads it with
    // the flags `decideMcpLaunch` returns, and Hercule's extension registers
    // the gateway with it. Without this, the controller would give a pi
    // session no gateway entry.
    mapsMcpServers: true,

    events: Stream.fromPubSub(published),
    usageReports: Stream.empty,

    probe: (ctx: HarnessRunnerContext): Effect.Effect<ProbeResult> => {
      const binary = ctx.binary;
      if (binary === undefined) {
        return Effect.succeed(buildFailedProbe(null, `no ${PI_BINARY} on this machine`));
      }
      return Effect.try({
        try: () => readPiProvider(ctx.modelArgument),
        catch: (error) => describeError(error),
      }).pipe(
        Effect.matchEffect({
          onFailure: (message) => Effect.succeed(buildFailedProbe(null, message)),
          onSuccess: (provider) =>
            probe(binary, ctx.home, buildEnv(ctx), provider, ctx.credential?.variable),
        }),
      );
    },

    startSession: (sessionId, spec, ctx) =>
      Effect.gen(function* () {
        const binary = ctx.binary;
        if (binary === undefined) return yield* Effect.fail(buildHarnessNotInstalled(PI_NAME));
        // The entry stays until its pi has exited, so this session's pi is
        // still running. A second pi under the same id would write the same
        // transcript and leave the first one orphaned.
        if (sessions.has(sessionId)) {
          return yield* Effect.fail(buildSessionAlreadyRunning());
        }
        const carried = spec.continue;
        const transcript =
          carried === undefined ? undefined : findTranscript(ctx.home, carried.nativeSessionId);
        if (carried !== undefined && transcript === undefined) {
          // Launching without it would start an empty session under the
          // resumed session's id: the conversation would silently lose its
          // history.
          return yield* Effect.fail(
            new ResumeTranscriptMissing({
              message:
                "The conversation cannot be resumed on this runner: pi's record of it is no longer here. Start a new thread to continue the work.",
            }),
          );
        }
        const instructions = buildSessionInstructions(ctx.herculeTool.orientation, spec);
        yield* Effect.try({
          try: () => mkdirSync(buildSessionsDir(ctx.home), { recursive: true, mode: 0o700 }),
          catch: buildPrepareFailure,
        });
        // Computed once, before any folder exists. The session's own pi and
        // each subagent's get these files written into a folder of their own,
        // so a token limit caps a subagent's context too. Unlike
        // `autoCompaction: false`, which only the rotated session needs, a
        // limit is about how large any of the session's contexts may grow.
        const tokenLimit =
          typeof spec.autoCompaction === "object" ? spec.autoCompaction.tokenLimit : undefined;
        const modelFiles = yield* buildModelFiles(binary, ctx, buildEnv(ctx), tokenLimit).pipe(
          Effect.mapError(buildPrepareFailure),
        );
        const child = yield* Effect.try({
          try: () =>
            startAgentProcess({
              spec,
              ctx,
              binary,
              modelFiles,
              selection: spec.modelSelection,
              agent: { kind: "session", sessionId, transcript, instructions },
              onReleased: () => undefined,
            }),
          catch: (error) => {
            if (error instanceof PrepareFailed) return buildPrepareFailure(error.cause);
            if (!(error instanceof SpawnFailed)) {
              // A failed write of the extension before the spawn.
              return buildStartFailure(PI_NAME, describeError(error));
            }
            // Only a spawn that failed because the binary is missing means pi
            // is not installed. Otherwise the binary exists but cannot run,
            // for example because node is not on the PATH of the runner.
            return isExecutableNotFound(error.cause, { binary, cwd: ctx.cwd })
              ? buildHarnessNotInstalled(PI_NAME)
              : buildHarnessNotRunnable(PI_NAME, describeError(error));
          },
        });
        // A resumed session continues the native session. A fork is a new
        // native session, created under this session's id.
        const nativeSessionId = carried?.mode === "resume" ? carried.nativeSessionId : sessionId;
        const state = buildNormalizingState(
          sessionId,
          nativeSessionId,
          spec.outputSchema,
          readPiHome(ctx.env),
          yield* captureUnknownItemReporter("Pi", sessionId),
        );
        state.model = spec.modelSelection.model;
        state.automaticCompactionCancelled = cancelsAutomaticCompaction(spec, 0);
        const binding: SessionBinding = {
          sessionId,
          nativeSessionId,
          providerAccountId: spec.providerAccountId,
        };
        const root: RunningAgent = {
          child,
          rpc: makeRpc(child, {
            onLine: (line, frame) => onLine(held, root, line, frame),
            onWarning: (message) => warn(sessionId, message),
            onReadError: (message) => void (root.readFailure = message),
          }),
          state,
          depth: 0,
        };
        const held: Held = {
          binding,
          spec,
          ctx,
          binary,
          root,
          subagents: new Map(),
          modelFiles,
          subagentProcesses: 0,
          parks: new Map(),
          heldCompletions: makeHeldCompletions(emit),
          modelSelection: spec.modelSelection,
          stopping: false,
          startup: { _tag: "checking" },
          inputGeneration: 0,
        };
        sessions.set(sessionId, held);
        const readComplaints = watchChild(held, root);
        Effect.runFork(root.rpc.pump);
        const checkFailure = yield* Effect.match(
          confirmStartedModel(root.rpc, ctx.modelArgument, spec.modelSelection.model),
          { onFailure: (failure) => failure, onSuccess: () => undefined },
        );
        if (checkFailure !== undefined) {
          // pi has done nothing yet, so it is stopped without the careful
          // shutdown of `stopSession`. `stopping` keeps the watch on its
          // process from reporting the exit of a session that never started:
          // the failed start is the one report.
          held.stopping = true;
          sessions.delete(sessionId);
          yield* stopChild(child);
          // A pi that exited has said why on its error output. Without it the
          // user would only learn that pi stopped.
          const complaints = checkFailure.exited ? yield* Effect.promise(readComplaints) : "";
          return yield* Effect.fail(
            buildAdapterFailed(
              complaints === ""
                ? checkFailure.message
                : `${checkFailure.message} ${truncateMessage(complaints)}`,
            ),
          );
        }
        const exitedDuringCheck = held.startup._tag === "exited" ? held.startup : undefined;
        held.startup = { _tag: "done" };
        // The native id goes on this event because the controller has no
        // other way to learn it: a session started after the runner's hello
        // is not listed again.
        emit({
          _tag: "session.started",
          eventId: crypto.randomUUID(),
          sessionId,
          at: now(),
          harnessRefs: { nativeSessionId },
        });
        // What the user's material lost, so the user knows what pi does not see.
        for (const warning of ctx.userMaterial?.warnings ?? []) warn(sessionId, warning);
        // pi answered and then exited before the check was over. The exit is
        // reported now, after the start it follows.
        if (exitedDuringCheck !== undefined) {
          exitSession(sessionId, "process_exit", exitedDuringCheck.message);
        }
        return binding;
      }),

    sendInput: (
      sessionId: string,
      input: AdapterTurnInput,
    ): Effect.Effect<SendResult, AdapterError> =>
      Effect.gen(function* () {
        const held = yield* getHostedSession(sessionId);
        if (held.root.state.synthetic) {
          return yield* Effect.fail(new SteerRefused({ message: COMPACTING_MESSAGE }));
        }
        const images = yield* readPiImages(input.attachments ?? []);
        const generation = held.inputGeneration;
        if (input.modelSelection !== undefined)
          yield* selectModel(held, input.modelSelection, generation);
        if (held.inputGeneration !== generation || held.stopping)
          return yield* Effect.fail(buildInputStopped());
        const root = held.root;
        // pi is idle while it compacts between turns: a steer would queue with
        // no run to answer it, and a prompt could start a run in a turn that
        // is about to close. The prompt or steer is withheld, so the input is
        // not written to pi. (A `set_model` already in flight may still
        // complete.) The input stays queued and runs when the compaction's
        // turn ends.
        if (root.state.synthetic) {
          return yield* Effect.fail(new SteerRefused({ message: COMPACTING_MESSAGE }));
        }
        // A turn is in flight exactly while the state holds its id. An input
        // during a turn steers it, instead of opening a second turn and
        // leaving the first one with nothing to end it.
        const steered = root.state.turnId !== undefined;
        // Create the id before sending, not after: pi's `agent_start` can
        // arrive before its response to the prompt, and the normalizer uses
        // whatever turn id the state holds at that moment.
        const turnId = (root.state.turnId ??= crypto.randomUUID());
        const prompt = buildPiPrompt(input, listSkillFolders(held.ctx));
        const response = yield* Effect.tapError(
          root.rpc.send({
            type: steered ? "steer" : "prompt",
            message: prompt.text,
            ...(images.length === 0 ? {} : { images }),
          }),
          (failure) =>
            Effect.sync(() => {
              // A steer leaves the turn it found as it is.
              if (steered) return;
              // pi announced the turn before it answered the prompt, because
              // it compacts first. What happens to the turn depends on whether
              // pi took the prompt:
              // - pi refused it: the turn is over, and ends like any turn.
              // - pi may still take it (a slow compaction, a lost reply): the
              //   run goes on in this turn, and its events must find it.
              if (root.state.announced) {
                if (failure._tag === "PiRefusedCommand") {
                  for (const event of endTurn(root.state, {
                    state: "failed",
                    error: failure.message,
                  })) {
                    emit(event);
                  }
                }
                return;
              }
              // Nothing was announced. A prompt pi rejected opened no turn,
              // and leaving its id would make the next input steer a turn
              // that never started.
              root.state.turnId = undefined;
            }),
        ).pipe(Effect.mapError(buildInputFailure));
        // pi handles a prompt itself when it is one of pi's own commands, such
        // as `/mcp`. It then starts no agent run, so it never sends
        // `agent_settled` to end the turn, and the turn ends after the user's
        // message below. A steer gets no such answer: pi queues it for a run
        // that is going.
        const handledByPi = !steered && announcesHandledPrompt(response);
        // A successful prompt reply acknowledges delivery even when Stop
        // raced it. Abort again if that reply accepted work after the first
        // abort; never let the delayed acceptance restart the stopped turn.
        if (
          !handledByPi &&
          held.inputGeneration !== generation &&
          root.state.turnId === turnId &&
          !held.stopping
        )
          yield* abortTurn(root, "interrupt");
        const userMessage = buildUserMessage({
          sessionId,
          turnId,
          text: input.text,
          attachments: input.attachments,
          // Only the skills pi got, so the client draws no chip for a skill the
          // thread warns it was skipped.
          skillReferences: input.skillReferences?.filter(
            (reference) => !prompt.skipped.includes(reference.referenceName),
          ),
          skippedSkills: { harnessName: PI_NAME, names: prompt.skipped },
          senderSessionId: input.senderSessionId,
          inputId: input.inputId,
          steered,
          harnessRefs: { nativeSessionId: held.binding.nativeSessionId },
        });
        for (const event of handledByPi
          ? buildHandledInputEvents(root.state, userMessage)
          : userMessage) {
          emit(event);
        }
        return { turnId, delivery: steered ? "steered" : "opened" };
      }),

    interrupt: (sessionId: string, subagentId?: SubagentId): Effect.Effect<void> =>
      Effect.suspend(() => {
        const held = sessions.get(sessionId);
        if (held === undefined) return Effect.void;
        if (subagentId !== undefined) {
          // Stops that subagent and every subagent below it. Its parent keeps
          // working, with the stop as the call's result. A subagent that
          // already ended has nothing left to stop.
          const subagent = held.subagents.get(subagentId);
          if (subagent !== undefined) {
            endSubagent(held, subagent, { state: "interrupted" }, STOPPED_BY_USER);
          }
          return Effect.void;
        }
        held.inputGeneration += 1;
        // Stop all work in the session: every subagent, then the session's
        // own turn. The subagents get no reply, because the abort below also
        // ends the calls waiting for them.
        endSubagentsStartedBy(held, held.root);
        // Cancel the open approvals first. Nobody denied the calls; their
        // turn was stopped. An approval hook still waiting for an answer would
        // keep the turn open through the abort meant to end it.
        cancelParksOf(held, held.root);
        // The `turn.completed` event reports the interrupt; nothing else does.
        return held.root.state.turnId === undefined
          ? Effect.void
          : abortTurn(held.root, "interrupt");
      }),

    respondToApprovalRequest: (
      sessionId: string,
      requestId: string,
      decision: ApprovalDecision,
    ): Effect.Effect<void> =>
      Effect.suspend(() => {
        const held = sessions.get(sessionId);
        const park = held?.parks.get(requestId);
        // The approval was already answered, or its session is gone: there is
        // nothing left to decide.
        if (held === undefined || park === undefined) return Effect.void;
        resolvePark(held, park, decision);
        // A cancel blocks the call and also ends the turn of the agent that
        // asked, and only that agent's. pi treats a blocked call as one tool
        // it may not run, and would otherwise carry on with the rest of its
        // plan.
        return decision === "cancel" ? abortTurn(park.agent, "interrupt") : Effect.void;
      }),

    // pi parks only on a confirm dialog, never on a question (issue #316), so
    // there is never a question here to answer. The `subagent` tool's input
    // dialog is answered by the runner itself and never reaches the user.
    respondToQuestion: (): Effect.Effect<void, AnswerNotDelivered> =>
      Effect.fail(
        new AnswerNotDelivered({
          message: "pi asks no questions, so there is no question to answer.",
        }),
      ),

    stopSession: (sessionId: string, reason: ExitReason): Effect.Effect<void> =>
      Effect.gen(function* () {
        const held = sessions.get(sessionId);
        // pi already exited, and that exit already ended this session.
        if (held === undefined) return;
        held.stopping = true;
        // The subagents hold the account's key too, and keep no transcript,
        // so they are closed first and not waited for.
        endAllSubagents(held);
        const child = held.root.child;
        // Closing stdin tells pi to exit. Killing it outright would skip the
        // transcript flush that makes the session resumable. If the pipe is
        // already broken, pi is already exiting.
        attempt(() => child.end());
        const leaving = Effect.timeoutOption(
          Effect.promise(() => child.exited),
          STOP_DEADLINE,
        );
        if (Option.isSome(yield* leaving)) {
          exitSession(sessionId, reason);
          return;
        }
        // pi did not exit, so kill it: nothing else will make it exit, and it
        // holds the account's key for as long as it runs.
        attempt(() => child.kill());
        // Wait for the exit, because the session entry is what stops a second
        // pi from starting on this transcript. Removing it while the first pi
        // is still writing would put two processes on one file.
        if (Option.isNone(yield* leaving)) {
          warn(
            sessionId,
            `pi did not stop within ${Duration.format(Duration.times(STOP_DEADLINE, 2))} of being asked, and may still be running`,
          );
        }
        exitSession(sessionId, reason);
      }),

    listSessions: Effect.sync(() => [...sessions.values()].map((held) => held.binding)),

    // pi keeps one file per session, its transcript.
    deleteSessionFiles: (home, nativeSessionId) =>
      removeSessionFiles(nativeSessionId, PLAIN_ID_PATTERN, async () => {
        // Unlike `findTranscript`, a folder that cannot be read fails the
        // deletion instead of reading as "no transcript", so files left behind
        // are reported.
        const folder = buildSessionsDir(home);
        if (!(await isRealFolder(folder))) return [];
        const name = (await readFolderNames(folder)).find((one) =>
          one.endsWith(`_${nativeSessionId}.jsonl`),
        );
        return name === undefined ? [] : [join(folder, name)];
      }),
    generateText: generateText,

    install: makePiInstall(seam.run),
  };
};

export const pi: HarnessAdapter = makePiAdapter({
  spawn: spawnPi,
  run: runProcess,
  killProcessesHolding,
});
