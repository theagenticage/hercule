/**
 * The words for who says two things are linked, and for where a reference was
 * found. A pair of linked things shows once, under its firmest claim, and every
 * screen that draws a link (the Inbox's tucked rows and hints, the open card's
 * Linked section, Work's pane) words that claim here, so they all agree.
 */
import type { EntityHint, EntityLink } from "@hercule/contract";
import { namePlugin, type PluginName } from "../plugin-names";

/**
 * Returns the sentence for a link's claim, for a hover or a small label:
 *
 * - a `source` claim reads "Linear reports this", with the plugin's display
 *   name (its id when the plugin is not listed);
 * - a `person` claim reads "You linked this", because Hercule has one user;
 * - an `agent` claim reads "Triage linked this", with the name of the Agent
 *   that made it, or "An agent linked this" when it ran as none that exists.
 *
 * A `source` claim with no plugin reads "The source reports this".
 */
export const describeClaim = (
  claim: EntityLink["claim"],
  plugins: ReadonlyArray<PluginName>,
): string => {
  switch (claim.type) {
    case "person":
      return "You linked this";
    case "agent":
      return `${claim.agentName ?? "An agent"} linked this`;
    case "source":
      return `${claim.plugin === undefined ? "The source" : namePlugin(claim.plugin, plugins)} reports this`;
  }
};

/**
 * Returns the sentence for a hint, for a hover or a small label: "Found in the
 * description of OPS-47". It names the text the reference was found in
 * (`evidenceKey`) and, when `mentioner` is given, the identifier of the thing
 * whose text it is. With no evidence key it reads "Found in the text".
 */
export const describeHint = (
  hint: { readonly evidenceKey?: EntityHint["evidenceKey"] | undefined },
  mentioner?: string,
): string => {
  const place = hint.evidenceKey === undefined ? "the text" : `the ${hint.evidenceKey}`;
  return `Found in ${place}${mentioner === undefined ? "" : ` of ${mentioner}`}`;
};
