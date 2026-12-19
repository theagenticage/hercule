import {
  memo,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type JSX,
} from "react";
import { useSuspenseQuery } from "@tanstack/react-query";
import {
  DONE_SHELF_LIMIT,
  DONE_SHELF_STEP,
  planArchiveAll,
  type ArchivePlan,
  readSidebarPreferences,
} from "@hercule/client-core";
import { Link, useMatch, useRouteContext } from "@tanstack/react-router";
import { formatAccelerator, MENU_ACCELERATORS } from "../../ipc/menu-accelerators";
import { useAssistantRows } from "../app/assistant-rows";
import { useDoneMoves } from "../app/done-moves";
import { useUnreadLatchId } from "../app/unread-latch";
import { useSnoozeNow } from "../app/snooze";
import { useDraftThread } from "../app/draft-thread";
import { useUnsentKeys } from "../app/pending-submissions";
import { projectsQuery, settingsQuery, userQuery } from "../app/queries";
import { useSendOnChange } from "../app/send-on-change";
import { useOpenSessionId, useSessionPresentation } from "../app/session-presentation";
import { useWaiting, useWaitingRunSessions } from "../app/waiting";
import { ComposeIcon } from "../icons/compose";
import { OfficeIcon } from "../icons/office";
import { SearchIcon } from "../icons/search";
import { SidebarIcon } from "../icons/sidebar";
import { ArchiveDialog } from "../screens/archive-dialog";
import { ArrangeMenu } from "./arrange-menu";
import { AssistantsSection } from "./assistants-section";
import { DoneToastHost } from "./done-toast";
import { FaceSwitch } from "./face-switch";
import { LazyProjectProfileMenu } from "./lazy-project-profile-menu";
import { showSidebarFace, useSidebarFace } from "../app/sidebar-face";
import { LazySessionRowMenu } from "./lazy-session-row-menu";
import { buildSidebar, listGoMenuItems, type SectionKey } from "./sidebar-items";
import { SidebarFoot } from "./sidebar-foot";
import { SidebarList } from "./sidebar-list";
import { SystemSection } from "./system-section";
import { useHeldSidebarItems } from "./use-held-sidebar-items";
import { useSaveSidebarPreferences } from "./use-save-sidebar-preferences";
import { toggleSidebar } from "./use-sidebar-layout";
import { WorkSection } from "./work-section";
import {
  ArrangeMenuProjects,
  ConfigurableRail,
  buildProjectStats,
  FilterStrip,
  filterRowsByProject,
  ProjectChips,
  ProjectRail,
  ProjectScope,
  prototype,
  PrototypeSwitcher,
  shownProjectIds,
  useProjectFilterPrototype,
} from "./project-filter.prototype";
import "./sidebar.css";
import { SELECTED_LINK_PROPS } from "../screens/selected-link-props";

/** The plan used while nothing asks for the real one: no row, so nothing is archived. */
const NO_ARCHIVE_PLAN: ArchivePlan = { rows: [], skippedWorking: 0, leftOver: 0 };

/**
 * Renders the sidebar, as the Bureau book's crew.js draws it:
 *
 * - the top strip, where macOS draws the window's traffic lights, with the
 *   Hide the sidebar button;
 * - the face switch, Threads | Work;
 * - one row of actions: New thread, which calls `onNewThread`, then Search,
 *   the Office and Arrange threads as square icon buttons, where the book
 *   draws New thread and Search as two rows and has no Office button.
 *   Arrange threads is on the threads face only. It opens the menu of the
 *   grouping and of which rows show (`ArrangeMenu`), saved as the user's
 *   settings;
 * - the list: Waiting on you, with the threads and the assistants that wait
 *   on the user, then the face's own rows.
 *   - On the threads face, the user's grouping
 *     (`SidebarPreferences.grouping`). By state, the default: one Threads
 *     list of every group that is not working, the ones with a result the
 *     user has not seen first, each row naming its project on its second
 *     line, then the Working shelf, folded until its heading is pressed. By
 *     project: the groups of each project, waiting first, then unread, then
 *     the rest, then working. Either way the Draft Thread's row, while one is
 *     open, is first in its list. A group is the Threads and Agent
 *     sessions that work in one workspace. A group of several unfolds into a
 *     line for each session, by its dots or the arrow keys. A row whose
 *     composer holds unsent work is tinted. A row's Done button marks the
 *     group's Threads Done: the group leaves its project at once, and the
 *     toast over the list's bottom edge says "Marked done" with Undo. Then
 *     the Snoozed shelf, folded until its heading is pressed, whose rows wake
 *     when their time passes (`useSnoozeNow`). Then
 *     the Done shelf, closed until its heading is pressed, whose rows of
 *     several sessions unfold into their lines too. A shelf row has Reopen
 *     and Archive, and the open shelf's heading has "Archive all"; both ask
 *     for confirmation first (`ArchiveDialog`). Then the Assistants
 *     section, pinned under the list, while there is an assistant.
 *   - On the Hercule face, the System section;
 * - the foot: how many sessions are working, waiting and idle, the
 *   signed-in user and the Settings button.
 *
 * The list keeps the order of its rows while the pointer is over it, a press
 * began in it or the keyboard focus is inside it, so no row moves under the
 * user (`useHeldSidebarItems`). Everything else shows at once: a row's state
 * and marks, a row that arrives or leaves, Done, a choice in the menu, a
 * fold.
 *
 * The face (`useSidebarFace`) follows the screen, and the switch, View ›
 * Threads and View › Work in the menu and the palette change it without
 * leaving the screen.
 *
 * Search calls `onSearch`, which opens the command palette. The open thread
 * is marked in the list by its
 * links, which the router marks as the current page. The Office button is
 * marked the same way while the Office is open, and the Settings button
 * while Settings is open.
 *
 * A group's row opens the session last open in the group, else its lead.
 * Which groups are unfolded, and which session was last open in each, are
 * kept in memory only.
 *
 * While the Office is open, the row of a session with a colleague in the
 * Office opens the session in the Office's drawer instead of on its own
 * screen, so the user stays in the Office (`isSessionSeated` decides). Every
 * thread not marked Done has a colleague, asleep and away ones too; an Agent's
 * session has one while it works, waits or is idle; a Done thread has none
 * unless it waits, so its row still opens its own screen. A row, a line and a
 * shelf row each ask about the session they open. A run's waiting session,
 * under "From runs", opens in the drawer too.
 *
 * The lists it reads are in the cache before the shell renders, because the
 * shell's loader reads them, so nothing here waits in practice. A live push
 * updates the cache, and only the rows whose thread changed draw again.
 *
 * It also sends main the threads and the waiting assistants the threads face
 * shows, top to bottom, for the Go menu, each time they or their titles
 * change, whichever face is showing. The runs' waiting sessions are not sent:
 * the Go menu does not list them.
 */
export const Sidebar = memo(function Sidebar({
  onNewThread,
  onSearch,
}: {
  readonly onNewThread: () => void;
  readonly onSearch: () => void;
}): JSX.Element {
  const { bridge, controller } = useRouteContext({ from: "/_connected" });
  const { client } = controller;
  const face = useSidebarFace();
  const presentation = useSessionPresentation();
  const projects = useSuspenseQuery(projectsQuery(client)).data;
  const { username } = useSuspenseQuery(userQuery(client)).data;
  // The user's sidebar choices. The select keeps the same object while they
  // are unchanged, so another setting changing never draws the list again.
  const { data: savedPreferences } = useSuspenseQuery({
    ...settingsQuery(client),
    select: (settings) => readSidebarPreferences(settings.user),
  });
  // PROTOTYPE: the project filter's variants, on the prototype page only.
  const proto = useProjectFilterPrototype();
  const preferences =
    proto === null
      ? savedPreferences
      : {
          ...savedPreferences,
          grouping: proto.grouping ?? savedPreferences.grouping,
          show: proto.show ?? savedPreferences.show,
        };
  const assistantRows = useAssistantRows();
  const waiting = useWaiting();
  const waitingRunSessions = useWaitingRunSessions();
  const unsentKeys = useUnsentKeys(controller.pendingSubmissions);
  // The Draft Thread the new-thread screen shows, while that screen is open.
  // Its row reads the draft as the screen does, see `useDraftThread`.
  const draftSearch = useMatch({ from: "/_connected/_shell/", shouldThrow: false })?.search;
  const draft = useDraftThread(
    draftSearch === undefined
      ? null
      : { projectId: draftSearch.project ?? null, workspaceId: draftSearch.workspace ?? null },
  );

  // The open session: the one on its own screen, or the one in the Office's
  // drawer while the Office is open.
  const selectedId = useOpenSessionId();
  // The open session the user marked unread: its row keeps the unread mark.
  const unreadLatchId = useUnreadLatchId(controller.unreadLatch);
  const officeOpen =
    useMatch({ from: "/_connected/_shell/office", shouldThrow: false }) !== undefined;
  const listId = useId();

  // The sections whose "more" row the user pressed. Kept only while the
  // window is open: a restart shows every section capped again.
  const [expanded, setExpanded] = useState<ReadonlySet<SectionKey>>(() => new Set());
  // Passed to every "more" row, which is memoized, so it keeps one identity.
  // The Done shelf's length, or `null` while it is closed. Like the
  // sections, it is kept only while the window is open.
  const [doneShelfLimit, setDoneShelfLimit] = useState<number | null>(null);
  // The groups the user unfolded, the groups whose quiet sessions the user
  // showed, and the session last open in each group. Kept only while the
  // window is open. Opening a session never unfolds its group.
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(() => new Set());
  const [quietShown, setQuietShown] = useState<ReadonlySet<string>>(() => new Set());
  const [lastOpen, setLastOpen] = useState<ReadonlyMap<string, string>>(() => new Map());
  const toggleGroup = useCallback((groupKey: string, unfold: boolean) => {
    setUnfolded((current) => {
      if (current.has(groupKey) === unfold) return current;
      const next = new Set(current);
      if (unfold) next.add(groupKey);
      else next.delete(groupKey);
      return next;
    });
  }, []);
  const showQuiet = useCallback((groupKey: string) => {
    setQuietShown((current) => (current.has(groupKey) ? current : new Set(current).add(groupKey)));
  }, []);
  const expandSection = useCallback((section: SectionKey) => {
    if (section === "done") {
      setDoneShelfLimit((limit) => (limit ?? DONE_SHELF_LIMIT) + DONE_SHELF_STEP);
      return;
    }
    setExpanded((current) => new Set(current).add(section));
  }, []);
  const collapseSection = useCallback((section: SectionKey) => {
    setExpanded((current) => {
      if (!current.has(section)) return current;
      const next = new Set(current);
      next.delete(section);
      return next;
    });
  }, []);
  const toggleDoneShelf = useCallback(() => {
    setDoneShelfLimit((limit) => (limit === null ? DONE_SHELF_LIMIT : null));
  }, []);
  // The Working shelf's fold and the menu's choices are saved as settings.
  const savePreferences = useSaveSidebarPreferences();
  const setWorkingOpen = useCallback(
    (open: boolean) => {
      savePreferences({ "ui.sidebar.workingOpen": open });
    },
    [savePreferences],
  );
  const setSnoozedOpen = useCallback(
    (open: boolean) => {
      savePreferences({ "ui.sidebar.snoozedOpen": open });
    },
    [savePreferences],
  );
  // The time the rows are selected at: a snoozed row wakes when it passes.
  const now = useSnoozeNow(presentation.groupRows);
  // The project whose context menu is open, and where the user clicked.
  const [projectMenu, setProjectMenu] = useState<{
    readonly projectId: string;
    readonly x: number;
    readonly y: number;
  } | null>(null);
  const openProjectMenu = useCallback((projectId: string, x: number, y: number) => {
    setProjectMenu({ projectId, x, y });
  }, []);

  // The session whose row menu is open, and where the user clicked.
  const [rowMenu, setRowMenu] = useState<{
    readonly groupKey: string;
    readonly sessionId: string;
    readonly x: number;
    readonly y: number;
  } | null>(null);
  const openRowMenu = useCallback((groupKey: string, sessionId: string, x: number, y: number) => {
    setRowMenu({ groupKey, sessionId, x, y });
  }, []);

  // What the user asked to archive from the Done shelf, while the confirmation is open: a row's
  // group key, or every row of the shelf.
  const [archiving, setArchiving] = useState<{ readonly groupKey: string | null } | null>(null);
  const archiveRow = useCallback((groupKey: string) => {
    setArchiving({ groupKey });
  }, []);
  const archiveAll = useCallback(() => {
    setArchiving({ groupKey: null });
  }, []);
  const closeArchiveConfirmation = useCallback(() => {
    setArchiving(null);
  }, []);

  // What "Archive all" archives, worked out once for the items and the dialog, and only while
  // the Done shelf is open (its heading shows the button) or the confirmation is: it filters and
  // sorts all Done history, which a turn ending must not redo for a closed shelf.
  const needsArchiveAllPlan = doneShelfLimit !== null || archiving !== null;
  const archiveAllPlan = useMemo(
    () => (needsArchiveAllPlan ? planArchiveAll(presentation.groupRows) : NO_ARCHIVE_PLAN),
    [needsArchiveAllPlan, presentation.groupRows],
  );
  // The rows the confirmation asks about are read from the sidebar's rows as they are now, so a
  // row that changes while the dialog is open changes the dialog. It closes once none are left,
  // for instance when every row began to work.
  const archivePlan =
    archiving === null
      ? null
      : archiving.groupKey === null
        ? archiveAllPlan
        : {
            rows: presentation.groupRows.filter((row) => row.key === archiving.groupKey),
            skippedWorking: 0,
            leftOver: 0,
          };
  if (archivePlan !== null && archivePlan.rows.length === 0) setArchiving(null);

  // PROTOTYPE: the filter applies to the thread rows; Waiting on you is never filtered.
  const filterVariant = proto?.variant ?? "current";
  const filterIds =
    filterVariant === "current" || proto === null ? new Set<string | null>() : proto.projectIds;
  // Variant E: the rail's focus overrides the filter while it is on.
  const shownIds =
    filterVariant === "workrail" && proto !== null ? shownProjectIds(proto) : filterIds;
  const hasMenuFilter = filterVariant === "menu" || filterVariant === "workrail";
  const projectStats = proto === null ? [] : buildProjectStats(presentation.groupRows, projects);
  const shownPresentation =
    shownIds.size === 0
      ? presentation
      : {
          ...presentation,
          groupRows: filterRowsByProject(presentation.groupRows, shownIds, selectedId),
        };
  const chooseArrangement =
    proto === null
      ? savePreferences
      : (choice: Parameters<typeof savePreferences>[0]) => {
          const grouping = choice["ui.sidebar.grouping"];
          const show = choice["ui.sidebar.show"];
          if (grouping !== undefined && grouping !== null) prototype.setGrouping(grouping);
          if (show !== undefined && show !== null) prototype.setShow(show);
        };

  const { items: newestItems, openGroupKey } = buildSidebar({
    now,
    presentation: shownPresentation,
    archiveAll: archiveAllPlan,
    waiting,
    waitingRunSessions,
    projects,
    draft,
    unsentKeys,
    expanded,
    doneShelfLimit,
    selectedId,
    unreadLatchId,
    unfolded,
    quietShown,
    lastOpen,
    preferences,
  });
  // The row of a group opens the session last open in it, however that was
  // opened. The row already opens the open session while the group holds it,
  // so this only remembers it for after the user opens something else.
  useEffect(() => {
    if (selectedId === null || openGroupKey === null) return;
    setLastOpen((current) =>
      current.get(openGroupKey) === selectedId
        ? current
        : new Map(current).set(openGroupKey, selectedId),
    );
  }, [selectedId, openGroupKey]);
  // The list holds still while the user points at it, so the Go menu, the
  // keyboard and the virtual list all read the items it draws.
  const listRef = useRef<HTMLElement>(null);
  const items = useHeldSidebarItems(newestItems, listRef);
  useSendOnChange(listGoMenuItems(items), bridge.goMenu.set, "Could not update the Go menu:");

  // The toast reads its store on its own, so showing, fading or dismissing a
  // toast does not draw the sidebar again.
  const { markDone, reopen } = useDoneMoves();
  const listActions = useMemo(
    () => ({
      onExpand: expandSection,
      onCollapse: collapseSection,
      onMarkDone: markDone,
      onReopen: reopen,
      onArchive: archiveRow,
      onArchiveAll: archiveAll,
      onToggleDoneShelf: toggleDoneShelf,
      onWorkingOpenChange: setWorkingOpen,
      onSnoozedOpenChange: setSnoozedOpen,
      onToggleGroup: toggleGroup,
      onShowQuiet: showQuiet,
      onOpenProjectMenu: openProjectMenu,
      onOpenRowMenu: openRowMenu,
    }),
    [
      expandSection,
      collapseSection,
      markDone,
      reopen,
      archiveRow,
      archiveAll,
      toggleDoneShelf,
      setWorkingOpen,
      setSnoozedOpen,
      toggleGroup,
      showQuiet,
      openProjectMenu,
      openRowMenu,
    ],
  );
  return (
    <aside
      className={
        filterVariant === "rail"
          ? "side pf-has-rail"
          : filterVariant === "workrail"
            ? "side pf-has-rail pf-has-workrail"
            : "side"
      }
    >
      {filterVariant === "workrail" && proto !== null && (
        <ConfigurableRail
          stats={projectStats}
          projects={projects}
          focus={proto.focus}
          face={face}
          onFace={showSidebarFace}
          rail={proto.rail}
        />
      )}
      {proto !== null && <PrototypeSwitcher current={proto} />}
      {filterVariant === "rail" && face === "threads" && (
        <ProjectRail stats={projectStats} projectIds={filterIds} />
      )}
      <div className={filterVariant === "scope" ? "side-top pf-has-scope" : "side-top"}>
        {filterVariant === "scope" && face === "threads" && (
          <ProjectScope stats={projectStats} projectIds={filterIds} />
        )}
        <button
          type="button"
          className="icon-btn"
          title={`Hide the sidebar ${formatAccelerator(MENU_ACCELERATORS.toggleSidebar, bridge.platform)}`}
          onClick={toggleSidebar}
        >
          <SidebarIcon />
        </button>
      </div>
      {filterVariant !== "workrail" && (
        <FaceSwitch face={face} onChange={showSidebarFace} listId={listId} />
      )}
      {/* The space between a row's text and its key cap keeps the row's name
          "New thread ⌘N", not "New thread⌘N". A row is a flex box, which
          draws no space between its items, so the layout is the book's. The
          two icon buttons name their shortcut in their tooltip, as the
          other icon buttons of the sidebar name themselves. */}
      <div className="side-actions" data-platform={bridge.platform}>
        <button type="button" className="nav-row" onClick={onNewThread}>
          <ComposeIcon />
          <span>New thread</span>{" "}
          <kbd>{formatAccelerator(MENU_ACCELERATORS.newThread, bridge.platform)}</kbd>
        </button>
        <button
          type="button"
          className="icon-btn"
          title={`Search ${formatAccelerator(MENU_ACCELERATORS.openPalette, bridge.platform)}`}
          onClick={onSearch}
        >
          <SearchIcon />
        </button>
        {/* On a Mac the tooltip keeps the order it was drawn with, ⌘⇧O,
            though the menu writes ⇧⌘O. */}
        {filterVariant !== "workrail" && (
          <Link
            to="/office"
            className="icon-btn"
            title={`Office ${bridge.platform === "mac" ? "⌘⇧O" : formatAccelerator(MENU_ACCELERATORS.openOffice, bridge.platform)}`}
            activeProps={SELECTED_LINK_PROPS}
          >
            <OfficeIcon />
          </Link>
        )}
        {face === "threads" && (
          <ArrangeMenu
            preferences={preferences}
            onChoose={chooseArrangement}
            isFiltered={hasMenuFilter && filterIds.size > 0}
            renderExtra={
              hasMenuFilter
                ? (buildItemProps) => (
                    <ArrangeMenuProjects
                      stats={projectStats}
                      projectIds={filterIds}
                      buildItemProps={buildItemProps}
                    />
                  )
                : undefined
            }
          />
        )}
      </div>
      {filterVariant === "chips" && face === "threads" && (
        <ProjectChips stats={projectStats} projectIds={filterIds} />
      )}
      {hasMenuFilter && face === "threads" && (
        <FilterStrip
          stats={projectStats}
          projectIds={filterIds}
          focus={filterVariant === "workrail" ? proto?.focus : undefined}
        />
      )}
      {/* One list for both faces, so a focused row both faces show, such as
          a Waiting on you row, keeps its focus when the face changes. */}
      <SidebarList
        id={listId}
        scrollRef={listRef}
        label={face === "threads" ? "Threads" : "Work"}
        items={face === "threads" ? items : items.filter((item) => item.section === "waiting")}
        officeOpen={officeOpen}
        actions={listActions}
      >
        {face === "orchestration" ? (
          <>
            <WorkSection />
            <SystemSection />
          </>
        ) : (
          items.length === 0 &&
          (preferences.show === "all" ? (
            <p className="side-empty">No threads yet</p>
          ) : (
            // A filter that hides every thread is the state the filter aims
            // for, so the list says so, and offers the way back.
            <p className="side-empty">
              {preferences.show === "needsMe" ? "Nothing needs you" : "Every thread is working"}
              {" · "}
              <button
                type="button"
                className="link"
                onClick={() => savePreferences({ "ui.sidebar.show": "all" })}
              >
                Show everything
              </button>
            </p>
          ))
        )}
      </SidebarList>
      {projectMenu !== null && (
        <Suspense fallback={null}>
          <LazyProjectProfileMenu
            key={`${projectMenu.projectId}:${String(projectMenu.x)}:${String(projectMenu.y)}`}
            {...projectMenu}
            // A menu closes the moment the click that opens the next one
            // lands, and its close can arrive after the next menu has
            // opened. Closing clears only this menu, never the next one.
            onClose={() => {
              setProjectMenu((current) => (current === projectMenu ? null : current));
            }}
          />
        </Suspense>
      )}
      {rowMenu !== null && (
        <Suspense fallback={null}>
          <LazySessionRowMenu
            key={`${rowMenu.groupKey}:${rowMenu.sessionId}:${String(rowMenu.x)}:${String(rowMenu.y)}`}
            {...rowMenu}
            // As the project menu: closing clears only this menu, never the next one.
            onClose={() => {
              setRowMenu((current) => (current === rowMenu ? null : current));
            }}
          />
        </Suspense>
      )}
      {archivePlan !== null && archivePlan.rows.length > 0 && (
        <ArchiveDialog plan={archivePlan} onClose={closeArchiveConfirmation} />
      )}
      <DoneToastHost place="sidebar" />
      {face === "threads" && <AssistantsSection rows={assistantRows} officeOpen={officeOpen} />}
      <SidebarFoot
        working={presentation.counts.working}
        waiting={presentation.counts.waiting}
        idle={presentation.counts.idle}
        username={username}
      />
    </aside>
  );
});
