/**
 * What a subagent's row draws, in the Thread Card and in the Subagents pane
 * alike (#1455), so a subagent reads the same in both places.
 */
import { useSuspenseQuery } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { describeSubagentUse, findModelName } from "@hercule/client-core";
import {
  buildSubagentLine,
  labelModels,
  type AgentLine,
  type CardSession,
} from "@hercule/client-core/thread-card";
import type { Subagent } from "@hercule/contract";
import { providerAccountsQuery } from "../../app/queries";

/** A subagent's row: its line, and what its mark, its model and its card read from the provider accounts. */
export interface SubagentLineView {
  readonly line: AgentLine;
  /** The provider of `parent`'s account, undefined when the account is gone. */
  readonly providerId: string | undefined;
  /** Its model's display name, for the row's description. */
  readonly modelName: string | undefined;
  /** Its model's short label, only when it draws a mark of its own (`labelModels`). */
  readonly modelLabel: string | undefined;
  /** What its hover card lists under its state: what it has used. */
  readonly facts: readonly string[];
}

/**
 * Returns the row of `subagent`, which runs on the account and harness of its
 * thread `parent`. It reads only the provider accounts the shell keeps.
 */
export const useSubagentLine = (
  subagent: Subagent,
  parent: Pick<CardSession, "providerAccountId" | "harnessId" | "model" | "subagentAsks">,
): SubagentLineView => {
  const line = buildSubagentLine(subagent, parent);
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  const { providerId, modelName, modelLabel } = useSuspenseQuery({
    ...providerAccountsQuery(client),
    select: (accounts) => {
      const account = accounts.find((each) => each.id === parent.providerAccountId);
      const nameOf = (model: string): string => findModelName(account, parent.harnessId, model);
      return {
        providerId: account?.providerId,
        modelName: subagent.model === undefined ? undefined : nameOf(subagent.model),
        // A subagent draws its mark only on a model other than its thread's, so the mark then says
        // "another model" and the label says which.
        modelLabel:
          subagent.model === undefined || !line.drawsMark
            ? undefined
            : labelModels([parent.model, subagent.model], nameOf).get(subagent.model),
      };
    },
  }).data;
  return { line, providerId, modelName, modelLabel, facts: [describeSubagentUse(subagent)] };
};
