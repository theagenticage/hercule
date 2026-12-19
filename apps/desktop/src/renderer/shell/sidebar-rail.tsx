import { useEffect, useRef, type DragEvent, type JSX, type KeyboardEvent } from "react";
import { useSuspenseQuery } from "@tanstack/react-query";
import { Link, useRouteContext } from "@tanstack/react-router";
import {
  abbreviateProjectName,
  decideRailTiles,
  moveRailTile,
  pickProjectRailTile,
  readRailTile,
  toggleRailTile,
} from "@hercule/client-core";
import type { RailPage, RailTile } from "@hercule/contract";
import { formatAccelerator, railAccelerator } from "../../ipc/menu-accelerators";
import { useFailedRun } from "../app/failed-run";
import { joinClassNames } from "../app/join-class-names";
import { inboxCountQuery, projectsQuery, settingsQuery } from "../app/queries";
import { useProjectRowCounts } from "../app/session-presentation";
import { showSidebarFace, type SidebarFace } from "../app/sidebar-face";
import { setSidebarZoom, showThreads, useSidebarZoom } from "../app/sidebar-zoom";
import { BellIcon } from "../icons/bell";
import { ChatIcon } from "../icons/chat";
import { DiscussionsIcon } from "../icons/discussions";
import { FleetIcon } from "../icons/fleet";
import type { IconProps } from "../icons/icon-frame";
import { InboxIcon } from "../icons/inbox";
import { OfficeIcon } from "../icons/office";
import { OverviewIcon } from "../icons/overview";
import { PlusIcon } from "../icons/plus";
import { WikiIcon } from "../icons/wiki";
import { WorkflowsIcon } from "../icons/workflows";
import { MenuHeading, MenuLine, MenuPick, ToolMenu } from "../screens/desk/tool-menu";
import { pickProjectTint } from "../screens/project-tile";
import { SELECTED_LINK_PROPS } from "../screens/selected-link-props";
import { usePopoverMenu } from "../screens/use-popover-menu";
import { useSaveSidebarPreferences } from "./use-save-sidebar-preferences";
import "./sidebar-rail.css";

/** The Work pages the rail can hold a tile for, in the order the Customize menu lists them. */
const PAGES: ReadonlyArray<{
  readonly page: RailPage;
  readonly name: string;
  readonly to:
    | "/inbox"
    | "/office"
    | "/notifications"
    | "/workflows"
    | "/discussions"
    | "/wiki"
    | "/fleet";
  readonly Icon: (props: IconProps) => JSX.Element;
}> = [
  { page: "inbox", name: "Inbox", to: "/inbox", Icon: InboxIcon },
  { page: "office", name: "The office", to: "/office", Icon: OfficeIcon },
  { page: "notifications", name: "Notifications", to: "/notifications", Icon: BellIcon },
  { page: "workflows", name: "Workflows", to: "/workflows", Icon: WorkflowsIcon },
  { page: "discussions", name: "Discussions", to: "/discussions", Icon: DiscussionsIcon },
  { page: "wiki", name: "Wiki", to: "/wiki", Icon: WikiIcon },
  { page: "fleet", name: "Fleet", to: "/fleet", Icon: FleetIcon },
];

/** The name of the threads in no project, on their tile and in the menu. */
const NO_PROJECT_NAME = "No project";

/** The keys that move the focus along the rail, and where each moves it. */
const FOCUS_STEPS: Readonly<Record<string, "next" | "previous" | "first" | "last">> = {
  ArrowDown: "next",
  ArrowUp: "previous",
  Home: "first",
  End: "last",
};

/**
 * Moves the focus to the next or previous tile, wrapping around, or to the
 * first or the last: the rail is one tab stop, and ↑, ↓, Home and End move
 * along it.
 */
const moveRailFocus = (event: KeyboardEvent<HTMLElement>): void => {
  const step = FOCUS_STEPS[event.key];
  // The Customize menu inside the rail moves its own focus, and marks the key handled.
  if (step === undefined || event.defaultPrevented) return;
  event.preventDefault();
  const tiles = [
    ...event.currentTarget.querySelectorAll<HTMLElement>(":scope > button, :scope > a"),
  ];
  const at = tiles.findIndex((tile) => tile === document.activeElement);
  const next =
    step === "first"
      ? 0
      : step === "last"
        ? tiles.length - 1
        : (at + (step === "next" ? 1 : -1) + tiles.length) % tiles.length;
  tiles[next]?.focus();
};

/**
 * Renders the rail along the sidebar's left edge, from the top:
 *
 * - Work, which shows the Work face. It carries the Inbox's count of what
 *   waits on the user, hidden at 0 and while the Inbox has a tile of its own,
 *   and a 7px marigold dot while a run is failed on a Task and the Threads
 *   face shows (on the Work face the Overview row shows it).
 * - Threads, which shows the Threads face as the Projects filter has it,
 *   zooming out of a project.
 * - The tiles the user pinned (`ui.sidebar.rail`), in their order, or every
 *   project with a thread not marked Done and then the Inbox until the user
 *   changes it (`decideRailTiles`). A project's tile shows its initials in
 *   its tint and how many of its threads wait on the user. Pressing it shows
 *   the Threads face zoomed in on that project, over the filter; pressing it
 *   again while zoomed zooms out to the filter (`setSidebarZoom`). A page's
 *   tile opens the page. A pinned tile is dragged onto another to move it
 *   there.
 * - Customize the rail, at the foot, whose menu pins and unpins each project,
 *   "No project" and each Work page.
 *
 * Work, Threads, and a project's tile on the Threads face, are drawn pressed
 * while what they show is showing; a page's tile while its page is open.
 *
 * Work, Threads and the projects' tiles control the sidebar's list, the
 * element with the id `listId`.
 *
 * The rail is one tab stop, the pressed tile or else Work, and ↑, ↓, Home
 * and End move along it. ⌥⌘1 to ⌥⌘9 (Ctrl+Alt on Linux) press its first nine
 * tiles from anywhere in the window; each tile's tooltip names its shortcut.
 * The Customize menu draws its items only while it is open.
 */
export function SidebarRail({
  face,
  listId,
}: {
  readonly face: SidebarFace;
  readonly listId: string;
}): JSX.Element {
  const { bridge, controller } = useRouteContext({ from: "/_connected" });
  const { client } = controller;
  const waiting = useSuspenseQuery({
    ...inboxCountQuery(client),
    select: (count) => count.waiting,
  }).data;
  const saved = useSuspenseQuery({
    ...settingsQuery(client),
    // `null` while unset: a suspense read whose data is `undefined` throws when a refresh fails.
    select: (settings) => settings.user["ui.sidebar.rail"] ?? null,
  }).data;
  const projects = useSuspenseQuery(projectsQuery(client)).data;
  const counts = useProjectRowCounts();
  const zoom = useSidebarZoom();
  const { hasFailedRun } = useFailedRun();
  const save = useSaveSidebarPreferences();
  const { triggerProps, menuProps, buildItemProps, isOpen } = usePopoverMenu();
  const dragged = useRef<RailTile | null>(null);
  const navRef = useRef<HTMLElement>(null);
  // ⌥⌘1 to ⌥⌘9 press the tile at their position. The page sees the keys
  // before the menu, so handling them here stops View's Work and Threads,
  // which press the same two tiles.
  const isMac = bridge.platform === "mac";
  useEffect(() => {
    const pressTile = (event: globalThis.KeyboardEvent): void => {
      const primary = isMac ? event.metaKey : event.ctrlKey;
      if (!event.altKey || !primary || event.shiftKey) return;
      const digit = /^Digit([1-9])$/u.exec(event.code)?.[1];
      if (digit === undefined) return;
      const tile =
        navRef.current?.querySelectorAll<HTMLElement>("[data-rail-tile]")[Number(digit) - 1];
      if (tile === undefined) return;
      event.preventDefault();
      tile.click();
    };
    window.addEventListener("keydown", pressTile);
    return () => {
      window.removeEventListener("keydown", pressTile);
    };
  }, [isMac]);

  const tiles = decideRailTiles(saved, projects, counts);
  const onThreads = face === "threads";
  const zoomKey = zoom === null ? null : pickProjectRailTile(zoom.projectId);
  // The one tile in the tab order: the pressed one, else Work.
  const pressedKey =
    face === "orchestration"
      ? "work"
      : zoomKey === null
        ? "threads"
        : tiles.includes(zoomKey)
          ? zoomKey
          : "work";
  const shortcut = (position: number): string => {
    const accelerator = railAccelerator(position);
    return accelerator === null ? "" : ` ${formatAccelerator(accelerator, bridge.platform)}`;
  };
  const saveTiles = (next: readonly RailTile[]): void => {
    if (next !== tiles) save({ "ui.sidebar.rail": next });
  };
  const nameOf = (projectId: string | null): string =>
    projectId === null
      ? NO_PROJECT_NAME
      : (projects.find((project) => project.id === projectId)?.name ?? "");
  const dragProps = (tile: RailTile) => ({
    draggable: true,
    onDragStart: () => {
      dragged.current = tile;
    },
    onDragEnd: () => {
      dragged.current = null;
    },
    onDragOver: (event: DragEvent) => {
      if (dragged.current !== null) event.preventDefault();
    },
    onDrop: () => {
      const from = dragged.current;
      dragged.current = null;
      if (from !== null) saveTiles(moveRailTile(tiles, from, tile));
    },
  });
  const pressProject = (projectId: string | null): void => {
    const isZoomedIn = onThreads && zoom?.projectId === projectId;
    setSidebarZoom(isZoomedIn ? null : { projectId });
    showSidebarFace("threads");
  };
  const workDetails = [
    waiting > 0 && !tiles.includes("page:inbox") ? `${String(waiting)} waiting` : null,
    hasFailedRun && onThreads ? "a run failed" : null,
  ].filter((detail) => detail !== null);
  const workLabel = ["Work", ...workDetails].join(", ");

  return (
    <nav ref={navRef} className="rail" aria-label="Rail" onKeyDown={moveRailFocus}>
      <button
        type="button"
        data-rail-tile=""
        className={joinClassNames("rail-tile rail-tile--icon", face === "orchestration" && "is-on")}
        aria-controls={listId}
        aria-pressed={face === "orchestration"}
        aria-label={workLabel}
        title={`${workLabel}${shortcut(0)}`}
        tabIndex={pressedKey === "work" ? 0 : -1}
        onClick={() => {
          showSidebarFace("orchestration");
        }}
      >
        <OverviewIcon />
        {waiting > 0 && !tiles.includes("page:inbox") && (
          <i className="rail-badge rail-badge--count" aria-hidden="true">
            {waiting}
          </i>
        )}
        {hasFailedRun && onThreads && <i className="rail-fail" aria-hidden="true" />}
      </button>
      <button
        type="button"
        data-rail-tile=""
        className={joinClassNames("rail-tile rail-tile--icon", pressedKey === "threads" && "is-on")}
        aria-controls={listId}
        aria-pressed={pressedKey === "threads"}
        aria-label="Threads"
        title={`Threads${shortcut(1)}`}
        tabIndex={pressedKey === "threads" ? 0 : -1}
        onClick={showThreads}
      >
        <ChatIcon />
      </button>
      <span className="rail-line" />
      {tiles.map((tile, index) => {
        const keys = shortcut(index + 2);
        const read = readRailTile(tile);
        if (read.kind === "page") {
          const { name, to, Icon } = PAGES.find((each) => each.page === read.page)!;
          const count = read.page === "inbox" ? waiting : 0;
          const label = count > 0 ? `${name}, ${String(count)} waiting` : name;
          return (
            <Link
              key={tile}
              to={to}
              data-rail-tile=""
              className="rail-tile rail-tile--icon"
              activeProps={SELECTED_LINK_PROPS}
              aria-label={label}
              title={`${label}${keys}`}
              tabIndex={-1}
              {...dragProps(tile)}
            >
              <Icon />
              {count > 0 && (
                <i className="rail-badge rail-badge--count" aria-hidden="true">
                  {count}
                </i>
              )}
            </Link>
          );
        }
        const { projectId } = read;
        const name = nameOf(projectId);
        const waitingHere = counts[tile]?.waiting ?? 0;
        const isOn = onThreads && zoomKey === tile;
        const label = waitingHere > 0 ? `${name}, ${String(waitingHere)} waiting` : name;
        return (
          <button
            key={tile}
            type="button"
            data-rail-tile=""
            className={joinClassNames(
              "rail-tile",
              projectId === null
                ? "rail-tile--none"
                : `proj--${pickProjectTint(projectId, projects)}`,
              isOn && "is-on",
            )}
            aria-controls={listId}
            aria-pressed={isOn}
            aria-label={label}
            title={`${isOn ? `${label}: press to zoom out` : label}${keys}`}
            tabIndex={pressedKey === tile ? 0 : -1}
            onClick={() => {
              pressProject(projectId);
            }}
            {...dragProps(tile)}
          >
            {projectId === null ? "–" : abbreviateProjectName(name)}
            {waitingHere > 0 && (
              <i className="rail-badge" aria-hidden="true">
                {waitingHere}
              </i>
            )}
          </button>
        );
      })}
      <span className="rail-spacer" />
      <button
        {...triggerProps}
        type="button"
        className="rail-tile rail-tile--icon rail-tile--add"
        aria-label="Customize the rail"
        title="Customize the rail"
        tabIndex={-1}
      >
        <PlusIcon />
      </button>
      <ToolMenu menuProps={menuProps} label="Customize the rail" edge="start">
        {isOpen && (
          <>
            <MenuHeading>Projects</MenuHeading>
            {[...projects.map((project) => project.id), null].map((projectId) => {
              const tile = pickProjectRailTile(projectId);
              const isOn = tiles.includes(tile);
              return (
                <MenuPick
                  key={tile}
                  itemProps={buildItemProps(tile, { checked: isOn })}
                  kind="toggle"
                  name={nameOf(projectId)}
                  mark={
                    <span
                      className={`proj proj--${projectId === null ? "none" : pickProjectTint(projectId, projects)}`}
                    />
                  }
                  isOn={isOn}
                  onPick={() => {
                    saveTiles(toggleRailTile(tiles, tile));
                  }}
                />
              );
            })}
            <MenuLine />
            <MenuHeading>Work pages</MenuHeading>
            {PAGES.map(({ page, name, Icon }) => {
              const tile: RailTile = `page:${page}`;
              const isOn = tiles.includes(tile);
              return (
                <MenuPick
                  key={tile}
                  itemProps={buildItemProps(tile, { checked: isOn })}
                  kind="toggle"
                  name={name}
                  mark={<Icon size={14} />}
                  isOn={isOn}
                  onPick={() => {
                    saveTiles(toggleRailTile(tiles, tile));
                  }}
                />
              );
            })}
            <MenuLine />
            <p className="rail-hint">Drag a tile on the rail to move it.</p>
          </>
        )}
      </ToolMenu>
    </nav>
  );
}
