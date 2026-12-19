import { useId, type JSX } from "react";
import { useSuspenseQuery } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import {
  DEFAULT_SIDEBAR_PREFERENCES,
  pickProjectRailTile,
  type SidebarPreferences,
} from "@hercule/client-core";
import type { SidebarGrouping, SidebarShow } from "@hercule/contract";
import { joinClassNames } from "../app/join-class-names";
import { projectsQuery } from "../app/queries";
import { useProjectRowCounts } from "../app/session-presentation";
import { setSidebarZoom } from "../app/sidebar-zoom";
import { FilterIcon } from "../icons/filter";
import { MenuHeading, MenuLine, MenuPick, ToolMenu } from "../screens/desk/tool-menu";
import { pickProjectTint } from "../screens/project-tile";
import { usePopoverMenu } from "../screens/use-popover-menu";
import type { SidebarPreferencesChange } from "./use-save-sidebar-preferences";

const GROUPINGS: ReadonlyArray<{ readonly value: SidebarGrouping; readonly name: string }> = [
  { value: "state", name: "By state" },
  { value: "project", name: "By project" },
];

const SHOWS: ReadonlyArray<{ readonly value: SidebarShow; readonly name: string }> = [
  { value: "all", name: "Everything" },
  { value: "hideWorking", name: "Hide working" },
  { value: "needsMe", name: "Only what needs me" },
];

/**
 * Renders the button that arranges the thread list, and the menu it opens.
 * The menu has three groups, with the current choices checked from
 * `preferences`:
 *
 * - "Group by" (By state, By project) and "Show" (Everything, Hide working,
 *   Only what needs me). Taking a choice closes the menu and calls `onChoose`
 *   with the one setting it writes. Taking the checked choice calls nothing.
 * - "Projects", the Projects filter: All projects, then a box for each
 *   project with a thread or in the filter, and for "No project" likewise,
 *   each with its count of threads not marked Done. A box adds its project
 *   to the filter or takes it out, and All projects empties it; the menu
 *   stays open, so several projects can be picked. Changing the filter ends
 *   the rail's zoom, so the change shows. A deleted project in the saved
 *   filter counts as not there, and the next change drops it.
 *
 * Esc and a click outside close the menu, and the focus returns to the
 * button. The menu draws its items only while it is open.
 *
 * The button is drawn selected while a choice other than the default is on,
 * so the user can tell the list is narrowed or arranged their way.
 */
export function ArrangeMenu({
  preferences,
  onChoose,
}: {
  readonly preferences: SidebarPreferences;
  readonly onChoose: (choice: SidebarPreferencesChange) => void;
}): JSX.Element {
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  const projects = useSuspenseQuery(projectsQuery(client)).data;
  const counts = useProjectRowCounts();
  const { triggerProps, menuProps, buildItemProps, close, isOpen } = usePopoverMenu();
  const groupingHeadingId = useId();
  const showHeadingId = useId();
  const projectsHeadingId = useId();
  const filter = preferences.projects.filter(
    (projectId) => projectId === null || projects.some((project) => project.id === projectId),
  );
  const isArranged =
    preferences.grouping !== DEFAULT_SIDEBAR_PREFERENCES.grouping ||
    preferences.show !== DEFAULT_SIDEBAR_PREFERENCES.show ||
    filter.length > 0;
  const chooseProjects = (next: readonly (string | null)[]): void => {
    setSidebarZoom(null);
    onChoose({ "ui.sidebar.projects": next });
  };
  const listed: ReadonlyArray<{ readonly projectId: string | null; readonly name: string }> = [
    ...projects.map((project) => ({ projectId: project.id, name: project.name })),
    { projectId: null, name: "No project" },
  ].filter(
    ({ projectId }) =>
      filter.includes(projectId) || counts[pickProjectRailTile(projectId)] !== undefined,
  );

  const pick = (name: string, checked: boolean, choice: SidebarPreferencesChange): JSX.Element => (
    <MenuPick
      key={name}
      itemProps={buildItemProps(name, { checked })}
      kind="choice"
      name={name}
      isOn={checked}
      onPick={() => {
        close();
        if (!checked) onChoose(choice);
      }}
    />
  );

  return (
    <>
      <button
        {...triggerProps}
        type="button"
        className={joinClassNames("icon-btn", isArranged && "is-on")}
        title="Arrange threads"
        aria-label="Arrange threads"
      >
        <FilterIcon />
      </button>
      <ToolMenu menuProps={menuProps} label="Arrange threads" edge="button-end">
        {isOpen && (
          <>
            <div role="group" aria-labelledby={groupingHeadingId}>
              <MenuHeading id={groupingHeadingId}>Group by</MenuHeading>
              {GROUPINGS.map(({ value, name }) =>
                pick(name, preferences.grouping === value, { "ui.sidebar.grouping": value }),
              )}
            </div>
            <MenuLine />
            <div role="group" aria-labelledby={showHeadingId}>
              <MenuHeading id={showHeadingId}>Show</MenuHeading>
              {SHOWS.map(({ value, name }) =>
                pick(name, preferences.show === value, { "ui.sidebar.show": value }),
              )}
            </div>
            <MenuLine />
            <div role="group" aria-labelledby={projectsHeadingId}>
              <MenuHeading id={projectsHeadingId}>Projects</MenuHeading>
              <MenuPick
                itemProps={buildItemProps("All projects", { checked: filter.length === 0 })}
                kind="choice"
                name="All projects"
                isOn={filter.length === 0}
                onPick={() => {
                  if (filter.length > 0) chooseProjects([]);
                }}
              />
              {listed.map(({ projectId, name }) => {
                const isOn = filter.includes(projectId);
                return (
                  <MenuPick
                    key={projectId ?? ""}
                    itemProps={buildItemProps(pickProjectRailTile(projectId), { checked: isOn })}
                    kind="toggle"
                    name={name}
                    mark={
                      <span
                        className={`proj proj--${projectId === null ? "none" : pickProjectTint(projectId, projects)}`}
                      />
                    }
                    isOn={isOn}
                    count={counts[pickProjectRailTile(projectId)]?.live ?? 0}
                    onPick={() => {
                      chooseProjects(
                        isOn ? filter.filter((each) => each !== projectId) : [...filter, projectId],
                      );
                    }}
                  />
                );
              })}
            </div>
          </>
        )}
      </ToolMenu>
    </>
  );
}
