import type { JSX } from "react";
import { connectionNeedsAttention, runnerNeedsAttention } from "@hercule/client-core";
import { useSuspenseQuery } from "@tanstack/react-query";
import { Link, useRouteContext } from "@tanstack/react-router";
import { connectionsQuery, runnersQuery } from "../app/queries";
import { ConnectionsIcon } from "../icons/connections";
import { FleetIcon } from "../icons/fleet";
import { AttentionDot } from "../screens/attention-dot";
import { SELECTED_LINK_PROPS } from "../screens/selected-link-props";
import {
  CONNECTION_ATTENTION,
  CONNECTIONS_SECTION,
  SettingsNavRow,
} from "../screens/settings/settings-nav-row";

/** The text of the Fleet row's dot, as its tooltip and its accessible name. */
const FLEET_ATTENTION = "A machine needs attention";

/**
 * Renders the Hercule face's System section: Fleet, which opens the Fleet
 * screen, is selected on any Fleet route, a machine's page included, and ends
 * in the red dot while a machine has a Runner Problem, and Connections, which
 * leads to Settings › Connections and ends in the red dot while a Connection
 * needs attention.
 *
 * The book's last row, Settings, is not drawn: the foot's Settings button,
 * just below, is the same way in (spec 17 §The Hercule face).
 *
 * The shell's loader reads the Connections and the runners and keeps them
 * cached for the life of the window, so nothing here waits in practice. Each
 * is read through a `select`, so this section draws again only when its dot
 * appears or goes away.
 */
export function SystemSection(): JSX.Element {
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  const someConnectionNeedsAttention = useSuspenseQuery({
    ...connectionsQuery(client),
    select: (connections) => connections.some(connectionNeedsAttention),
  }).data;
  const someMachineNeedsAttention = useSuspenseQuery({
    ...runnersQuery(client),
    select: (runners) => runners.some(runnerNeedsAttention),
  }).data;
  return (
    <section className="side-sec">
      <h3 className="side-h">
        <span>System</span>
      </h3>
      <Link to="/fleet" className="nav-row" activeProps={SELECTED_LINK_PROPS}>
        <FleetIcon />
        <span>Fleet</span>
        {someMachineNeedsAttention && <AttentionDot label={FLEET_ATTENTION} />}
      </Link>
      <SettingsNavRow
        label="Connections"
        Icon={ConnectionsIcon}
        to={CONNECTIONS_SECTION}
        attentionLabel={someConnectionNeedsAttention ? CONNECTION_ATTENTION : undefined}
      />
    </section>
  );
}
