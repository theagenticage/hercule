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
import { useEffect, useRef, useSyncExternalStore, type JSX, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import type { GroupRow } from "@hercule/client-core";
import type { Project, SidebarGrouping, SidebarShow } from "@hercule/contract";
import { joinClassNames } from "../app/join-class-names";
import { ChevronDownIcon } from "../icons/chevron-down";
import { MenuHeading, MenuLine, MenuPick, ToolMenu } from "../screens/desk/tool-menu";
import { pickProjectTint, type ProjectTint } from "../screens/project-tile";
import { usePopoverMenu } from "../screens/use-popover-menu";
import "./project-filter.prototype.css";

export type FilterVariant = "current" | "menu" | "chips" | "scope" | "rail";

export const VARIANTS: ReadonlyArray<{ readonly key: FilterVariant; readonly name: string }> = [
  { key: "current", name: "Today's sidebar" },
  { key: "menu", name: "A: In the Arrange menu" },
  { key: "chips", name: "B: Project chips" },
  { key: "scope", name: "C: Project scope at the top" },
  { key: "rail", name: "D: Project rail" },
];

/** `null` in a set stands for the threads in no project. An empty set is every project. */
export interface PrototypeState {
  readonly variant: FilterVariant;
  readonly projectIds: ReadonlySet<string | null>;
  readonly grouping: SidebarGrouping | null;
  readonly show: SidebarShow | null;
  readonly bar: boolean;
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
};
const listeners = new Set<() => void>();

const writeUrl = (): void => {
  const url = new URL(location.href);
  url.searchParams.set("variant", state.variant);
  if (state.projectIds.size === 0) url.searchParams.delete("projects");
  else
    url.searchParams.set("projects", [...state.projectIds].map((id) => id ?? NO_PROJECT).join(","));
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
