import type { JSX } from "react";
import {
  describeConnectionHealth,
  describeConnectionTypeName,
  showsAccountBesideLabel,
  summarizeConnections,
  type ConnectionActivity,
  type ConnectionType,
  type PluginIdentity,
} from "@hercule/client-core";
import type { Connection, EventCountsByConnection } from "@hercule/contract";
import { AgentToolsButton, type AgentTools } from "./agent-tools";
import { ConnectionTypeMark } from "./connection-type-mark";
import { ConnectionRowMenu } from "./connection-row-menu";
import "./connections.css";

/** Writes a count as the book does, with a comma between thousands: "2,418". */
const formatCount = (count: number): string => count.toLocaleString("en-US");

/**
 * What a count shows when the events could not be read: a dash, which a
 * screen reader reads as words, because it may skip punctuation.
 */
const UNKNOWN_COUNT = (
  <span role="img" aria-label="Event count unavailable">
    –
  </span>
);

/**
 * Renders Settings > Connections' page (spec 17 §Settings, Connections): a
 * strip of counts, then the "Event sources" table with one row per
 * Connection, in the order given. Every Connection type the plugins declare
 * today has an event source, so every Connection is a row.
 *
 * The strip shows:
 *
 * - the events all the Connections received in the last 24 hours, from
 *   `counts`;
 * - how many Connections there are;
 * - how many are failing, in the fail colour while there is one.
 *
 * Each row shows:
 *
 * - the mark of the plugin that declares the Connection's type, or the
 *   initial of the plugin's id when `plugins` does not hold that plugin;
 * - "<type> · <label>", where <type> is the type's display name, or the
 *   Connection's raw type when the binary no longer holds the type;
 * - under it, the account the Connection acts as, unless the label already
 *   is that account's name (`showsAccountBesideLabel`). The line is then
 *   left out rather than repeat the name;
 * - on that line, for a Connection in `agentTools`, a small button for each
 *   MCP server its plugins offer, with what the server is doing, which calls
 *   `onOpenAgentTools`, or, when the servers could not be read, a muted note
 *   saying so;
 * - one bar per hour of the last 24, the busiest hour's the tallest, and
 *   the events of those 24 hours. Without `counts`, the bars are left out
 *   and every count reads "–", never 0, because the events are unknown;
 * - its health in words. A failing Connection reads its status detail in
 *   the fail colour, with a dot, on a tinted row. A connected one whose
 *   event source left a warning reads the warning in the attention colour,
 *   with a dot, on an untinted row. Either text wraps rather than end in an
 *   ellipsis, because the user needs all of it;
 * - the ⋯ menu, whose items call `onReconnect`, `onConfigure`,
 *   `onOpenAgentTools` and `onDelete` with the Connection. Agent tools… leads
 *   to the first of the Connection's servers.
 *
 * With no Connection, a quiet note takes the place of the strip and the
 * table, as Settings > Assistants draws one with no assistant. It points to
 * Add a Connection, or, when `types` is empty, says that no installed plugin
 * offers a type.
 */
export function ConnectionTable({
  connections,
  counts,
  types,
  plugins,
  agentTools,
  onReconnect,
  onConfigure,
  onOpenAgentTools,
  onDelete,
}: {
  readonly connections: ReadonlyArray<Connection>;
  /**
   * The events of the last 24 hours, as `event.countByConnection` returns
   * them, or undefined when they could not be read.
   */
  readonly counts: EventCountsByConnection | undefined;
  readonly types: ReadonlyArray<ConnectionType>;
  readonly plugins: ReadonlyArray<PluginIdentity>;
  /**
   * What each Connection says about its plugins' MCP servers, one note for
   * each, by the Connection's id. A Connection with no entry has no such
   * server and shows nothing about it, and so does every Connection while
   * this is undefined, because the servers are still being read.
   */
  readonly agentTools: ReadonlyMap<string, readonly AgentTools[]> | undefined;
  /** Reconnect is offered only while the Connection's type is in the binary. */
  readonly onReconnect: (connection: Connection, type: ConnectionType) => void;
  readonly onConfigure: (connection: Connection) => void;
  readonly onOpenAgentTools: (tools: AgentTools) => void;
  readonly onDelete: (connection: Connection) => void;
}): JSX.Element {
  if (connections.length === 0) {
    return (
      <section className="connection-list">
        <div className="sec-top">
          <h2>Event sources</h2>
          <span>Where work comes from</span>
        </div>
        <div className="set-empty">
          <b>No Connections yet</b>
          <span>
            {types.length === 0
              ? "No installed plugin offers a Connection type, so there is nothing to add yet."
              : "Events come in through a Connection, and agents act through it. Add one with Add a Connection."}
          </span>
        </div>
      </section>
    );
  }
  // Without counts, the summary still counts the failing Connections, and
  // its activity is not drawn.
  const summary = summarizeConnections(connections, counts ?? { connections: [] });
  return (
    <>
      <div className="conn-stats">
        <div className="conn-stat">
          <b>{counts === undefined ? UNKNOWN_COUNT : formatCount(summary.eventCount)}</b>
          <span>{summary.eventCount === 1 ? "event in 24 hours" : "events in 24 hours"}</span>
        </div>
        <div className="conn-stat">
          <b>{formatCount(connections.length)}</b>
          <span>{connections.length === 1 ? "event source" : "event sources"}</span>
        </div>
        <div className="conn-stat">
          <b className={summary.failingCount > 0 ? "is-fail" : undefined}>
            {formatCount(summary.failingCount)}
          </b>
          <span>failing</span>
        </div>
        <span className="spacer" />
        <div className="conn-stats-note">
          What they report lands on the Inbox,
          <br />
          and their events can start workflows.
        </div>
      </div>
      <section className="connection-list">
        <div className="sec-top">
          <h2>Event sources</h2>
          <span>Where work comes from</span>
        </div>
        <div className="tbl-h">
          <span />
          <span>Connection</span>
          <span>Last 24 hours</span>
          <span className="r">Events</span>
          <span>Health</span>
          <span />
        </div>
        {connections.map((connection) => {
          const type = types.find((each) => each.type === connection.type);
          const name = `${describeConnectionTypeName(connection, type)} · ${connection.label}`;
          const health = describeConnectionHealth(connection);
          // `summarizeConnections` returns an entry for every Connection it is given.
          const activity = summary.activity.get(connection.id)!;
          const tools = agentTools?.get(connection.id);
          return (
            <div key={connection.id} className={health.tone === "fail" ? "conn is-fail" : "conn"}>
              <span className="mk">
                <ConnectionTypeMark type={connection.type} plugins={plugins} />
              </span>
              <span className="nm">
                <b title={name}>{name}</b>
                {tools === undefined ? (
                  showsAccountBesideLabel(connection) && <span>{connection.displayName}</span>
                ) : (
                  <span className="conn-line">
                    {showsAccountBesideLabel(connection) && <span>{connection.displayName}</span>}
                    {tools.map((note, index) => (
                      <AgentToolsButton
                        // The notes are listed in the order of the offers, which never changes while the row is drawn.
                        key={index}
                        tools={note}
                        onOpen={() => {
                          onOpenAgentTools(note);
                        }}
                      />
                    ))}
                  </span>
                )}
              </span>
              {counts === undefined ? <span /> : <HourlyBars activity={activity} />}
              <span className="n">
                {counts === undefined ? UNKNOWN_COUNT : formatCount(activity.total)}
              </span>
              {health.tone === "plain" ? (
                <span className="health">{health.text}</span>
              ) : (
                <span className={`health health--${health.tone}`} title={health.text}>
                  <i className={`dot dot--${health.tone}`} />
                  {health.text}
                </span>
              )}
              <ConnectionRowMenu
                name={name}
                onReconnect={
                  type === undefined
                    ? undefined
                    : () => {
                        onReconnect(connection, type);
                      }
                }
                onConfigure={() => {
                  onConfigure(connection);
                }}
                onOpenAgentTools={
                  tools === undefined
                    ? undefined
                    : () => {
                        onOpenAgentTools(tools[0]!);
                      }
                }
                onDelete={() => {
                  onDelete(connection);
                }}
              />
            </div>
          );
        })}
      </section>
    </>
  );
}

/**
 * Draws a Connection's last 24 hours as one bar per hour, oldest on the
 * left. Each bar's tooltip gives its count. The row's event count says the
 * same in words, so the bars are hidden from assistive technology.
 */
function HourlyBars({ activity }: { readonly activity: ConnectionActivity }): JSX.Element {
  return (
    <span className="spark" aria-hidden="true">
      {activity.hourly.map((count, hour) => (
        <i
          // The hours never move or reorder, so their place is their key.
          key={hour}
          style={{ height: `${String(activity.barHeights[hour])}%` }}
          title={`${formatCount(count)} ${count === 1 ? "event" : "events"}`}
        />
      ))}
    </span>
  );
}
