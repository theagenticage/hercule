/**
 * PROTOTYPE, throwaway: never merge. Five ways to filter the sidebar by
 * project, switched with `?variant=` on the prototype page
 * (specimens/prototype-project-filter/). Off unless the URL has `?variant=`,
 * so the app itself is untouched.
 *
 * - `current`: today's sidebar, for comparison.
 * - `menu`: a Projects group in the Arrange menu, with a strip over the list
 *   while a filter is on.
 * - `chips`: a row of project chips under the actions row.
 * - `scope`: one project picked at the top of the sidebar, like a workspace
 *   switcher.
 * - `rail`: a narrow rail of project tiles along the sidebar's left edge.
 *
 * Every variant filters the same thing: the thread rows (Threads, Working,
 * the project sections, Snoozed and Done). Waiting on you is never filtered,
 * as Show never filters it. The open thread's row always stays.
 */
import {
  useEffect,
  useRef,
  useSyncExternalStore,
  type DragEvent,
  type JSX,
  type MouseEvent,
} from "react";
import { createPortal } from "react-dom";
import type { GroupRow } from "@hercule/client-core";
import type { Project, SidebarGrouping, SidebarShow } from "@hercule/contract";
import { joinClassNames } from "../app/join-class-names";
import { Link } from "@tanstack/react-router";
import { useSuspenseQuery } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { useFailedRun } from "../app/failed-run";
import { inboxCountQuery } from "../app/queries";
import type { SidebarFace } from "../app/sidebar-face";
import { BellIcon } from "../icons/bell";
import { ChatIcon } from "../icons/chat";
import { ChevronDownIcon } from "../icons/chevron-down";
import { DiscussionsIcon } from "../icons/discussions";
import { FleetIcon } from "../icons/fleet";
import { InboxIcon } from "../icons/inbox";
import { OfficeIcon } from "../icons/office";
import { OverviewIcon } from "../icons/overview";
import { PlusIcon } from "../icons/plus";
import { WikiIcon } from "../icons/wiki";
import { WorkflowsIcon } from "../icons/workflows";
import { SELECTED_LINK_PROPS } from "../screens/selected-link-props";
import { MenuHeading, MenuLine, MenuPick, ToolMenu } from "../screens/desk/tool-menu";
import { pickProjectTint, type ProjectTint } from "../screens/project-tile";
import { usePopoverMenu } from "../screens/use-popover-menu";
import "./project-filter.prototype.css";

export type FilterVariant = "current" | "menu" | "chips" | "scope" | "rail" | "workrail";

export const VARIANTS: ReadonlyArray<{ readonly key: FilterVariant; readonly name: string }> = [
  { key: "current", name: "Today's sidebar" },
  { key: "menu", name: "A: In the Arrange menu" },
  { key: "chips", name: "B: Project chips" },
  { key: "scope", name: "C: Project scope at the top" },
  { key: "rail", name: "D: Project rail" },
  { key: "workrail", name: "E: Configurable rail + A" },
];

/** `null` in a set stands for the threads in no project. An empty set is every project. */
export interface PrototypeState {
  readonly variant: FilterVariant;
  readonly projectIds: ReadonlySet<string | null>;
  readonly grouping: SidebarGrouping | null;
  readonly show: SidebarShow | null;
  readonly bar: boolean;
  /** Variant E: the rail's pinned items, in order (`project:<id>`, `project:none`, `page:<key>`), or `null` for the default. */
  readonly rail: readonly string[] | null;
}

const NO_PROJECT = "none";
const params = new URLSearchParams(location.search);
const isOn = import.meta.env.DEV && params.has("variant");

const readVariant = (value: string | null): FilterVariant =>
  VARIANTS.find((each) => each.key === value)?.key ?? "current";

let state: PrototypeState = {
  variant: readVariant(params.get("variant")),
  projectIds: new Set(
    (params.get("projects") ?? "")
      .split(",")
      .filter((id) => id !== "")
      .map((id) => (id === NO_PROJECT ? null : id)),
  ),
  grouping:
    params.get("grouping") === "project"
      ? "project"
      : params.get("grouping") === "state"
        ? "state"
        : null,
  show: null,
  bar: params.get("bar") !== "0",
  rail: params.has("rail")
    ? (params.get("rail") ?? "").split(",").filter((key) => key !== "")
    : null,
};
const listeners = new Set<() => void>();

const writeUrl = (): void => {
  const url = new URL(location.href);
  url.searchParams.set("variant", state.variant);
  if (state.projectIds.size === 0) url.searchParams.delete("projects");
  else
    url.searchParams.set("projects", [...state.projectIds].map((id) => id ?? NO_PROJECT).join(","));
  if (state.rail === null) url.searchParams.delete("rail");
  else url.searchParams.set("rail", state.rail.join(","));
  if (state.grouping === null) url.searchParams.delete("grouping");
  else url.searchParams.set("grouping", state.grouping);
  history.replaceState(null, "", url);
};

const update = (patch: Partial<PrototypeState>): void => {
  state = { ...state, ...patch };
  writeUrl();
  for (const listener of listeners) listener();
};

export const prototype = {
  setRail: (rail: readonly string[]) => update({ rail }),
  setVariant: (variant: FilterVariant) => update({ variant }),
  cycle: (step: 1 | -1) => {
    const index = VARIANTS.findIndex((each) => each.key === state.variant);
    update({ variant: VARIANTS[(index + step + VARIANTS.length) % VARIANTS.length]!.key });
  },
  setGrouping: (grouping: SidebarGrouping) => update({ grouping }),
  setShow: (show: SidebarShow) => update({ show }),
  clear: () => update({ projectIds: new Set() }),
  /** Shows only `projectId`, or every project again when it was already the only one. */
  solo: (projectId: string | null) =>
    update({
      projectIds:
        state.projectIds.size === 1 && state.projectIds.has(projectId)
          ? new Set()
          : new Set([projectId]),
    }),
  /** Adds `projectId` to the filter, or takes it out. */
  toggle: (projectId: string | null) => {
    const next = new Set(state.projectIds);
    if (next.has(projectId)) next.delete(projectId);
    else next.add(projectId);
    update({ projectIds: next });
  },
};

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** The prototype's state, or `null` when the page is not the prototype. */
export function useProjectFilterPrototype(): PrototypeState | null {
  const current = useSyncExternalStore(subscribe, () => state);
  return isOn ? current : null;
}

/** Returns the rows the filter keeps. The open thread's row always stays. */
export const filterRowsByProject = (
  rows: readonly GroupRow[],
  projectIds: ReadonlySet<string | null>,
  selectedId: string | null,
): readonly GroupRow[] =>
  projectIds.size === 0
    ? rows
    : rows.filter(
        (row) =>
          projectIds.has(row.projectId) ||
          row.members.some((member) => member.sessionId === selectedId),
      );

/** A project as the pickers show it. */
export interface ProjectStat {
  readonly projectId: string | null;
  readonly name: string;
  readonly tint: ProjectTint | null;
  /** Rows not on the Done shelf. */
  readonly live: number;
  readonly waiting: number;
  readonly unread: number;
}

/** Every project with a live row, in the project list's order, then "No project". */
export const buildProjectStats = (
  rows: readonly GroupRow[],
  projects: readonly Project[],
): readonly ProjectStat[] => {
  const stat = (projectId: string | null, name: string): ProjectStat => {
    const live = rows.filter((row) => row.projectId === projectId && row.doneAt === null);
    return {
      projectId,
      name,
      tint: projectId === null ? null : pickProjectTint(projectId, projects),
      live: live.length,
      waiting: live.filter((row) => row.attention.tier === "waiting").length,
      unread: live.filter((row) => row.unread).length,
    };
  };
  return [
    ...projects.map((project) => stat(project.id, project.name)),
    stat(null, "No project"),
  ].filter((each) => each.live > 0);
};

const Swatch = ({ tint }: { readonly tint: ProjectTint | null }): JSX.Element => (
  <span className={`proj proj--${tint ?? "none"} pf-swatch`} aria-hidden="true" />
);

const describeFilter = (stats: readonly ProjectStat[], ids: ReadonlySet<string | null>): string =>
  stats
    .filter((each) => ids.has(each.projectId))
    .map((each) => each.name)
    .join(", ");

const isAdditive = (event: MouseEvent): boolean => event.metaKey || event.ctrlKey || event.shiftKey;

/* ------------------------------------------------------------------ A */

/** The Projects group the Arrange menu gains in variant A. Picks do not close the menu. */
export function ArrangeMenuProjects({
  stats,
  projectIds,
  buildItemProps,
}: {
  readonly stats: readonly ProjectStat[];
  readonly projectIds: ReadonlySet<string | null>;
  readonly buildItemProps: ReturnType<typeof usePopoverMenu>["buildItemProps"];
}): JSX.Element {
  return (
    <>
      <MenuLine />
      <div role="group" aria-label="Projects">
        <MenuHeading>Projects</MenuHeading>
        <MenuPick
          itemProps={buildItemProps("pf-all", { checked: projectIds.size === 0 })}
          kind="choice"
          name="All projects"
          isOn={projectIds.size === 0}
          onPick={prototype.clear}
        />
        {stats.map((each) => (
          <MenuPick
            key={each.projectId ?? NO_PROJECT}
            itemProps={buildItemProps(`pf-${each.projectId ?? NO_PROJECT}`)}
            kind="toggle"
            name={each.name}
            mark={<Swatch tint={each.tint} />}
            isOn={projectIds.has(each.projectId)}
            count={each.live}
            onPick={() => prototype.toggle(each.projectId)}
          />
        ))}
      </div>
    </>
  );
}

/** The strip over the list while variant A's filter is on, so a hidden row is never a surprise. */
export function FilterStrip({
  stats,
  projectIds,
}: {
  readonly stats: readonly ProjectStat[];
  readonly projectIds: ReadonlySet<string | null>;
}): JSX.Element | null {
  if (projectIds.size === 0) return null;
  const hiddenRows = stats
    .filter((each) => !projectIds.has(each.projectId))
    .reduce((sum, each) => sum + each.live, 0);
  return (
    <div className="pf-strip">
      <span className="pf-strip-text">
        Only <b>{describeFilter(stats, projectIds)}</b>
        <span className="pf-strip-hidden"> · {hiddenRows} hidden</span>
      </span>
      <button type="button" className="link" onClick={prototype.clear}>
        Clear
      </button>
    </div>
  );
}

/* ------------------------------------------------------------------ B */

/** Variant B: a chip per project. A click shows only that project; ⌘, Ctrl or Shift adds it. */
export function ProjectChips({
  stats,
  projectIds,
}: {
  readonly stats: readonly ProjectStat[];
  readonly projectIds: ReadonlySet<string | null>;
}): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  const key = [...projectIds].join(",");
  useEffect(() => {
    ref.current
      ?.querySelector(".pf-chip.is-on")
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [key]);
  return (
    <div ref={ref} className="pf-chips" role="toolbar" aria-label="Filter by project">
      <button
        type="button"
        className={joinClassNames("pf-chip", projectIds.size === 0 && "is-on")}
        aria-pressed={projectIds.size === 0}
        onClick={prototype.clear}
      >
        All
      </button>
      {stats.map((each) => {
        const on = projectIds.has(each.projectId);
        return (
          <button
            key={each.projectId ?? NO_PROJECT}
            type="button"
            className={joinClassNames("pf-chip", on && "is-on")}
            aria-pressed={on}
            title={`${each.name}: ${String(each.live)} threads. ⌘-click to add.`}
            onClick={(event) =>
              isAdditive(event) ? prototype.toggle(each.projectId) : prototype.solo(each.projectId)
            }
          >
            <Swatch tint={each.tint} />
            <span className="pf-chip-name">{each.name}</span>
            {each.waiting > 0 && (
              <i className="pf-need" aria-label={`${String(each.waiting)} need you`} />
            )}
          </button>
        );
      })}
    </div>
  );
}

/* ------------------------------------------------------------------ C */

/** Variant C: the sidebar is about one project, or all of them, picked at its top. */
export function ProjectScope({
  stats,
  projectIds,
}: {
  readonly stats: readonly ProjectStat[];
  readonly projectIds: ReadonlySet<string | null>;
}): JSX.Element {
  const { triggerProps, menuProps, buildItemProps, close } = usePopoverMenu();
  const current =
    projectIds.size === 1 ? stats.find((each) => projectIds.has(each.projectId)) : undefined;
  const othersWaiting = stats
    .filter((each) => each !== current)
    .reduce((sum, each) => sum + each.waiting, 0);
  return (
    <>
      <button {...triggerProps} type="button" className="pf-scope" title="Pick a project">
        {current === undefined ? (
          <span className="pf-scope-all" aria-hidden="true" />
        ) : (
          <Swatch tint={current.tint} />
        )}
        <span className="pf-scope-name">{current?.name ?? "All projects"}</span>
        {current !== undefined && othersWaiting > 0 && (
          <span
            className="pf-scope-elsewhere"
            title={`${String(othersWaiting)} waiting in other projects`}
          >
            +{othersWaiting}
          </span>
        )}
        <ChevronDownIcon size={12} />
      </button>
      <ToolMenu menuProps={menuProps} label="Project" edge="start">
        <MenuPick
          itemProps={buildItemProps("pf-all", { checked: current === undefined })}
          kind="choice"
          name="All projects"
          isOn={current === undefined}
          mark={<span className="pf-scope-all" />}
          onPick={() => {
            close();
            prototype.clear();
          }}
        />
        <MenuLine />
        {stats.map((each) => (
          <MenuPick
            key={each.projectId ?? NO_PROJECT}
            itemProps={buildItemProps(`pf-${each.projectId ?? NO_PROJECT}`, {
              checked: each === current,
            })}
            kind="choice"
            name={
              each.waiting > 0
                ? `${each.name}  ·  ${String(each.waiting)} ${each.waiting === 1 ? "needs" : "need"} you`
                : each.name
            }
            mark={<Swatch tint={each.tint} />}
            isOn={each === current}
            onPick={() => {
              close();
              if (each !== current) prototype.solo(each.projectId);
            }}
          />
        ))}
      </ToolMenu>
    </>
  );
}

/* ------------------------------------------------------------------ D */

const initials = (name: string): string =>
  name
    .split(/[-\s]+/u)
    .filter((part) => part !== "")
    .slice(0, 2)
    .map((part) => part[0]!.toUpperCase())
    .join("");

/** Variant D: a tile per project down the sidebar's left edge. ⌘, Ctrl or Shift adds a project. */
export function ProjectRail({
  stats,
  projectIds,
}: {
  readonly stats: readonly ProjectStat[];
  readonly projectIds: ReadonlySet<string | null>;
}): JSX.Element {
  return (
    <nav className="pf-rail" aria-label="Projects">
      <button
        type="button"
        className={joinClassNames("pf-tile pf-tile--all", projectIds.size === 0 && "is-on")}
        title="All projects"
        onClick={prototype.clear}
      >
        <span className="pf-scope-all" />
      </button>
      <span className="pf-rail-line" />
      {stats.map((each) => {
        const on = projectIds.has(each.projectId);
        return (
          <button
            key={each.projectId ?? NO_PROJECT}
            type="button"
            className={joinClassNames("pf-tile", `pf-tile--${each.tint ?? "none"}`, on && "is-on")}
            title={`${each.name}: ${String(each.live)} threads${each.waiting > 0 ? `, ${String(each.waiting)} need you` : ""}`}
            aria-pressed={on}
            onClick={(event) =>
              isAdditive(event) ? prototype.toggle(each.projectId) : prototype.solo(each.projectId)
            }
          >
            {each.projectId === null ? "–" : initials(each.name)}
            {each.waiting > 0 && <i className="pf-tile-badge">{each.waiting}</i>}
          </button>
        );
      })}
    </nav>
  );
}

/* ------------------------------------------------------------------ E */

/** The Work pages the rail can hold a shortcut to. */
const PAGES = [
  { key: "inbox", name: "Inbox", to: "/inbox", Icon: InboxIcon },
  { key: "office", name: "The office", to: "/office", Icon: OfficeIcon },
  { key: "notifications", name: "Notifications", to: "/notifications", Icon: BellIcon },
  { key: "workflows", name: "Workflows", to: "/workflows", Icon: WorkflowsIcon },
  { key: "discussions", name: "Discussions", to: "/discussions", Icon: DiscussionsIcon },
  { key: "wiki", name: "Wiki", to: "/wiki", Icon: WikiIcon },
  { key: "fleet", name: "Fleet", to: "/fleet", Icon: FleetIcon },
] as const;

const projectKey = (projectId: string | null): string => `project:${projectId ?? NO_PROJECT}`;

/** What the rail holds until the user changes it: every project with a thread, then the Inbox. */
const defaultRail = (stats: readonly ProjectStat[]): readonly string[] => [
  ...stats.filter((each) => each.projectId !== null).map((each) => projectKey(each.projectId)),
  "page:inbox",
];

/**
 * Variant E: the rail replaces the Threads | Work switch. From the top: Work
 * (the Work face, with the Inbox's count and the failed-run dot the switch
 * carried), All threads, then what the user pinned, in their order: projects,
 * which filter the threads, and Work pages, which open the page. The last
 * button customizes it; a tile is dragged to move it.
 */
export function ConfigurableRail({
  stats,
  projects,
  projectIds,
  face,
  onFace,
  rail: railChoice,
}: {
  readonly stats: readonly ProjectStat[];
  readonly projects: readonly Project[];
  readonly projectIds: ReadonlySet<string | null>;
  readonly face: SidebarFace;
  readonly onFace: (face: SidebarFace) => void;
  readonly rail: readonly string[] | null;
}): JSX.Element {
  const { client } = useRouteContext({ from: "/_connected/_shell" }).controller;
  const { waiting } = useSuspenseQuery(inboxCountQuery(client)).data;
  const { hasFailedRun } = useFailedRun();
  const { triggerProps, menuProps, buildItemProps } = usePopoverMenu();
  const dragged = useRef<string | null>(null);
  const rail = railChoice ?? defaultRail(stats);
  const togglePin = (key: string): void =>
    prototype.setRail(rail.includes(key) ? rail.filter((each) => each !== key) : [...rail, key]);
  const drop = (onto: string): void => {
    const from = dragged.current;
    dragged.current = null;
    if (from === null || from === onto) return;
    const next = rail.filter((each) => each !== from);
    next.splice(next.indexOf(onto), 0, from);
    prototype.setRail(next);
  };
  const dragProps = (key: string) => ({
    draggable: true,
    onDragStart: () => {
      dragged.current = key;
    },
    onDragOver: (event: DragEvent) => event.preventDefault(),
    onDrop: () => drop(key),
  });
  const onThreads = face === "threads";
  const allProjects: ReadonlyArray<{ readonly projectId: string | null; readonly name: string }> = [
    ...projects.map((project) => ({ projectId: project.id, name: project.name })),
    { projectId: null, name: "No project" },
  ];

  return (
    <nav className="pf-rail pf-rail--work" aria-label="Rail">
      <button
        type="button"
        className={joinClassNames("pf-tile pf-tile--icon", face === "orchestration" && "is-on")}
        title={`Work${waiting > 0 ? `: ${String(waiting)} waiting in the Inbox` : ""}${hasFailedRun ? ", a run failed" : ""}`}
        onClick={() => onFace("orchestration")}
      >
        <OverviewIcon />
        {/* The Inbox's count, as the Threads | Work switch drew it, unless the Inbox has a tile of its own. */}
        {waiting > 0 && !rail.includes("page:inbox") && (
          <i className="pf-tile-badge pf-tile-badge--count">{waiting}</i>
        )}
        {hasFailedRun && <i className="pf-tile-fail" />}
      </button>
      <button
        type="button"
        className={joinClassNames(
          "pf-tile pf-tile--icon",
          onThreads && projectIds.size === 0 && "is-on",
        )}
        title="All threads"
        onClick={() => {
          onFace("threads");
          prototype.clear();
        }}
      >
        <ChatIcon />
      </button>
      <span className="pf-rail-line" />
      {rail.map((key) => {
        if (key.startsWith("page:")) {
          const page = PAGES.find((each) => `page:${each.key}` === key);
          if (page === undefined) return null;
          return (
            <Link
              key={key}
              to={page.to}
              className="pf-tile pf-tile--icon"
              activeProps={SELECTED_LINK_PROPS}
              title={page.name}
              {...dragProps(key)}
            >
              <page.Icon />
              {page.key === "inbox" && waiting > 0 && (
                <i className="pf-tile-badge pf-tile-badge--count">{waiting}</i>
              )}
            </Link>
          );
        }
        const id = key.slice("project:".length);
        const projectId = id === NO_PROJECT ? null : id;
        const name = allProjects.find((each) => each.projectId === projectId)?.name;
        if (name === undefined) return null;
        const stat = stats.find((each) => each.projectId === projectId);
        const tint = projectId === null ? null : pickProjectTint(projectId, projects);
        const on = onThreads && projectIds.has(projectId);
        return (
          <button
            key={key}
            type="button"
            className={joinClassNames("pf-tile", `pf-tile--${tint ?? "none"}`, on && "is-on")}
            title={`${name}${stat === undefined ? "" : `: ${String(stat.live)} threads`}${(stat?.waiting ?? 0) > 0 ? `, ${String(stat?.waiting)} need you` : ""}`}
            aria-pressed={on}
            onClick={(event) => {
              onFace("threads");
              if (isAdditive(event)) prototype.toggle(projectId);
              else if (!(on && projectIds.size === 1)) prototype.solo(projectId);
              else prototype.clear();
            }}
            {...dragProps(key)}
          >
            {projectId === null ? "–" : initials(name)}
            {(stat?.waiting ?? 0) > 0 && <i className="pf-tile-badge">{stat?.waiting}</i>}
          </button>
        );
      })}
      <span className="pf-rail-spacer" />
      <button
        {...triggerProps}
        type="button"
        className="pf-tile pf-tile--icon pf-tile--add"
        title="Customize the rail"
      >
        <PlusIcon />
      </button>
      <ToolMenu menuProps={menuProps} label="Customize the rail" edge="start">
        <MenuHeading>Projects</MenuHeading>
        {allProjects.map((each) => (
          <MenuPick
            key={projectKey(each.projectId)}
            itemProps={buildItemProps(projectKey(each.projectId))}
            kind="toggle"
            name={each.name}
            mark={
              <Swatch
                tint={each.projectId === null ? null : pickProjectTint(each.projectId, projects)}
              />
            }
            isOn={rail.includes(projectKey(each.projectId))}
            onPick={() => togglePin(projectKey(each.projectId))}
          />
        ))}
        <MenuLine />
        <MenuHeading>Work pages</MenuHeading>
        {PAGES.map((page) => (
          <MenuPick
            key={page.key}
            itemProps={buildItemProps(`page:${page.key}`)}
            kind="toggle"
            name={page.name}
            mark={<page.Icon size={14} />}
            isOn={rail.includes(`page:${page.key}`)}
            onPick={() => togglePin(`page:${page.key}`)}
          />
        ))}
        <MenuLine />
        <p className="pf-rail-hint">Drag a tile in the rail to move it.</p>
      </ToolMenu>
    </nav>
  );
}

/* ------------------------------------------------------------ switcher */

/** The prototype's own bar, over the main pane's top: not part of any design. */
export function PrototypeSwitcher({
  current,
}: {
  readonly current: PrototypeState;
}): JSX.Element | null {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea, [contenteditable]") !== null && target !== null) return;
      if (event.key === "ArrowLeft" && event.altKey) prototype.cycle(-1);
      if (event.key === "ArrowRight" && event.altKey) prototype.cycle(1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  if (!current.bar) return null;
  const name = VARIANTS.find((each) => each.key === current.variant)!.name;
  const grouping = current.grouping ?? "state";
  return createPortal(
    <div className="pf-bar" role="toolbar" aria-label="Prototype">
      <button type="button" onClick={() => prototype.cycle(-1)} title="Previous (⌥←)">
        ←
      </button>
      <span className="pf-bar-name">{name}</span>
      <button type="button" onClick={() => prototype.cycle(1)} title="Next (⌥→)">
        →
      </button>
      <span className="pf-bar-sep" />
      <button
        type="button"
        className={grouping === "state" ? "is-on" : undefined}
        onClick={() => prototype.setGrouping("state")}
      >
        By state
      </button>
      <button
        type="button"
        className={grouping === "project" ? "is-on" : undefined}
        onClick={() => prototype.setGrouping("project")}
      >
        By project
      </button>
    </div>,
    document.body,
  );
}
