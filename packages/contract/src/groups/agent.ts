/**
 * Agents: the named, reusable configuration a session is spawned from.
 *
 * An Agent is an identity and a set of defaults, and nothing else: a prompt, a
 * Provider Account and harness, a permission profile, an access mode, a model
 * and a list of tool restrictions. It holds no state, it has no status axis, and it runs
 * nothing itself. A spawn copies every value it uses onto the Session and
 * never reads back through the Agent afterwards, so an edit changes only the
 * sessions spawned after the edit (ADR 0030).
 *
 * `unenforced` lists what a harness ignores. A harness may store a spec field
 * it does not act on, and the record lists that field, so the caller does not
 * have to discover it from the harness's behaviour.
 */
import { Schema } from "effect";
import { AccessMode, DisallowedTool, ModelSelection, TOOL_FAMILIES } from "@hercule/protocol";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import {
  Forbidden,
  Internal,
  InvalidState,
  NotFound,
  Unauthenticated,
  Validation,
} from "../errors";
import { Id, Timestamp } from "../ids";
import { page, pageParams } from "../pagination";
import { Authenticated } from "../security";
import { bounded } from "../strings";

/** The tool vocabulary comes from the runner protocol; the API returns it unchanged. */
export { DisallowedTool, TOOL_FAMILIES };

/** The longest agent name. */
export const MAX_AGENT_NAME_LENGTH = 128;

/** The longest system prompt. The prompt travels on the `SessionSpec`. */
export const MAX_SYSTEM_PROMPT_LENGTH = 64 * 1024;

const AgentName = bounded(1, MAX_AGENT_NAME_LENGTH);

const SystemPrompt = bounded(1, MAX_SYSTEM_PROMPT_LENGTH);

/** The model a session opens on, by the slug its Provider Account lists. */
const ModelSlug = Schema.NonEmptyString;

/**
 * A field of a session's spec the harness stores but does not act on, read
 * from the harness's declared capabilities at every read.
 */
export const UnenforcedSpecField = Schema.Literals(["disallowedTools"]);

export type UnenforcedSpecField = Schema.Schema.Type<typeof UnenforcedSpecField>;

export const Agent = Schema.Struct({
  id: Id,
  name: AgentName,
  /** Appended to the harness's own system prompt on every session spawned from this agent. */
  systemPrompt: SystemPrompt,
  providerAccountId: Id,
  /** The harness its sessions run in; `null` runs in the account's default harness. */
  harnessId: Schema.NullOr(Schema.String),
  /** The Permission Profile every session spawned from this agent carries. */
  permissionProfileId: Id,
  /** What its sessions may do unasked; agents work unattended, so the default is full access. */
  accessMode: AccessMode,
  /** `null` runs on whatever model the account offers by default. */
  model: Schema.NullOr(ModelSelection),
  disallowedTools: Schema.Array(DisallowedTool),
  /** Which of the fields above this agent's harness ignores; usually empty. */
  unenforced: Schema.Array(UnenforcedSpecField),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});

export type Agent = Schema.Schema.Type<typeof Agent>;

/** What an agent listing may be sorted by. */
export const AGENT_SORT_FIELDS = ["createdAt"] as const;

/**
 * The payload of `agent.create`. The model and its options are two fields here
 * and one `ModelSelection` on the record. A choice belongs to the model that
 * offers it, so `options` is only allowed together with `model`, and the
 * service combines the two into the selection it stores. Every other command
 * takes a model the same way: `--model <slug> --options <json>`.
 */
export const AgentCreateInput = Schema.Struct({
  name: AgentName,
  systemPrompt: SystemPrompt,
  providerAccountId: Id,
  /** When absent, its sessions run in the account's default harness. */
  harnessId: Schema.optionalKey(Schema.String),
  permissionProfileId: Id,
  accessMode: Schema.optionalKey(AccessMode),
  /** When absent, its sessions run on the account's default model. */
  model: Schema.optionalKey(ModelSlug),
  /** The choices that model opens with. Rejected when `model` is absent. */
  options: Schema.optionalKey(ModelSelection.fields.options),
  disallowedTools: Schema.optionalKey(Schema.Array(DisallowedTool)),
});

export type AgentCreateInput = Schema.Schema.Type<typeof AgentCreateInput>;

/** The payload of `agent.update`. A field left out is not changed. */
export const AgentUpdateInput = Schema.Struct({
  name: Schema.optionalKey(AgentName),
  systemPrompt: Schema.optionalKey(SystemPrompt),
  providerAccountId: Schema.optionalKey(Id),
  /** `null` puts the agent back on the account's default harness. */
  harnessId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  permissionProfileId: Schema.optionalKey(Id),
  accessMode: Schema.optionalKey(AccessMode),
  /**
   * `null` puts the agent back on the account's default model. A model given
   * here replaces the stored choices with the `options` given with it, or with
   * no choices at all, because the stored choices belonged to the old model.
   */
  model: Schema.optionalKey(Schema.NullOr(ModelSlug)),
  /** The choices for the model given with them. Options without a model are rejected. */
  options: Schema.optionalKey(ModelSelection.fields.options),
  disallowedTools: Schema.optionalKey(Schema.Array(DisallowedTool)),
});

export type AgentUpdateInput = Schema.Schema.Type<typeof AgentUpdateInput>;

/**
 * The filters of `agent.query`. The profile is the only one: deleting a
 * Permission Profile fails while an Agent uses it, and the caller has to be
 * able to find that Agent.
 */
export const AgentFilter = Schema.Struct({
  /** Only the Agents that spawn their sessions under this Permission Profile. */
  permissionProfileId: Schema.optionalKey(Id),
});

export const agent = HttpApiGroup.make("agent")
  .add(
    HttpApiEndpoint.get("query", "/agents", {
      query: Schema.Struct({
        ...AgentFilter.fields,
        ...pageParams(AGENT_SORT_FIELDS).fields,
      }),
      success: page(Agent),
      error: [Unauthenticated, Forbidden, Validation, Internal],
    }),
    HttpApiEndpoint.get("read", "/agents/:id", {
      params: { id: Id },
      success: Agent,
      error: [Unauthenticated, Forbidden, Validation, NotFound, Internal],
    }),
    HttpApiEndpoint.post("create", "/agents", {
      payload: AgentCreateInput,
      success: Agent,
      error: [Unauthenticated, Forbidden, Validation, Internal],
    }),
    HttpApiEndpoint.patch("update", "/agents/:id", {
      params: { id: Id },
      payload: AgentUpdateInput,
      success: Agent,
      error: [Unauthenticated, Forbidden, Validation, NotFound, InvalidState, Internal],
    }),
    HttpApiEndpoint.delete("delete", "/agents/:id", {
      params: { id: Id },
      success: Schema.Struct({}),
      error: [Unauthenticated, Forbidden, Validation, NotFound, InvalidState, Internal],
    }),
  )
  .middleware(Authenticated);
