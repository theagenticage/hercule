import type { JSX } from "react";
import { useSuspenseQuery } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { countHiddenRows } from "@hercule/client-core";
import { joinClassNames } from "../app/join-class-names";
import { projectsQuery } from "../app/queries";
import { useProjectRowCounts } from "../app/session-presentation";
import { setSidebarZoom } from "../app/sidebar-zoom";
import { useSaveSidebarPreferences } from "./use-save-sidebar-preferences";

/**
 * Renders the strip over the thread list while it is narrowed to some
 * projects, `shownProjects`, so a hidden row is never a surprise: "Only
 * webshop, ops · 4 hidden", naming the projects shown (`null` is "No
 * project") and how many rows not marked Done the narrowing hides.
 *
 * - While the rail zooms in on a project (`isZoomed`), the strip is drawn
 *   selected, and ends in "Back to filter", or "Show all" when the user has
 *   no Projects filter (`hasFilter`): either zooms out.
 * - Else the Projects filter narrows the list, and "Clear" clears it.
 */
export function ProjectsStrip({
  shownProjects,
  isZoomed,
  hasFilter,
}: {
  readonly shownProjects: ReadonlySet<string | null>;
  readonly isZoomed: boolean;
  readonly hasFilter: boolean;
}): JSX.Element {
  const { client } = useRouteContext({ from: "/_connected/_shell" }).controller;
  const projects = useSuspenseQuery(projectsQuery(client)).data;
  const counts = useProjectRowCounts();
  const save = useSaveSidebarPreferences();
  const names = [
    ...projects.filter((project) => shownProjects.has(project.id)).map((project) => project.name),
    ...(shownProjects.has(null) ? ["No project"] : []),
  ].join(", ");
  return (
    <div className={joinClassNames("side-strip", isZoomed && "is-on")}>
      <span className="side-strip-text">
        Only <b>{names}</b>
        <span className="side-strip-hidden">
          {" · "}
          {countHiddenRows(counts, shownProjects)} hidden
        </span>
      </span>{" "}
      {isZoomed ? (
        <button
          type="button"
          className="link"
          onClick={() => {
            setSidebarZoom(null);
          }}
        >
          {hasFilter ? "Back to filter" : "Show all"}
        </button>
      ) : (
        <button
          type="button"
          className="link"
          onClick={() => {
            save({ "ui.sidebar.projects": [] });
          }}
        >
          Clear
        </button>
      )}
    </div>
  );
}
