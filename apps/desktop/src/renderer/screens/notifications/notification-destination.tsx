import type { JSX, ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import type { NotificationDestination } from "@hercule/client-core";

/** The words of the link to each kind of destination. */
const DESTINATION_LABELS: { readonly [Kind in NotificationDestination["kind"]]: string } = {
  thread: "Open thread",
  run: "Open run",
  task: "Open task",
  workflow: "Open workflow",
  machine: "Open machine",
  mcpServer: "Open MCP server",
  providerAccounts: "Open Providers",
  connections: "Open Connections",
};

/** Returns the words of the link to `destination`, such as "Open run". */
export const labelDestination = (destination: NotificationDestination): string =>
  DESTINATION_LABELS[destination.kind];

/**
 * Renders a link to the screen a notification leads to: a thread, a run, the
 * Work board with a Task open, a workflow, a machine, an MCP Server, or the
 * Providers or Connections section of Settings.
 */
export function NotificationDestinationLink({
  destination,
  className,
  children,
}: {
  readonly destination: NotificationDestination;
  readonly className: string;
  readonly children: ReactNode;
}): JSX.Element {
  switch (destination.kind) {
    case "thread":
      return (
        <Link
          to="/threads/$sessionId"
          params={{ sessionId: destination.sessionId }}
          className={className}
        >
          {children}
        </Link>
      );
    case "run":
      return (
        <Link to="/runs/$runId" params={{ runId: destination.runId }} className={className}>
          {children}
        </Link>
      );
    case "task":
      return (
        <Link to="/work" search={{ task: destination.taskId }} className={className}>
          {children}
        </Link>
      );
    case "workflow":
      return (
        <Link
          to="/workflows/$workflowId"
          params={{ workflowId: destination.workflowId }}
          className={className}
        >
          {children}
        </Link>
      );
    case "machine":
      return (
        <Link
          to="/fleet/$runnerId"
          params={{ runnerId: destination.runnerId }}
          className={className}
        >
          {children}
        </Link>
      );
    case "mcpServer":
      return (
        <Link
          to="/settings/mcp-servers/$id"
          params={{ id: destination.mcpServerId }}
          className={className}
        >
          {children}
        </Link>
      );
    case "providerAccounts":
      return (
        <Link to="/settings/providers" className={className}>
          {children}
        </Link>
      );
    case "connections":
      return (
        <Link to="/settings/connections" className={className}>
          {children}
        </Link>
      );
  }
}
