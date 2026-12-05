/**
 * What the command palette can find: the threads, the projects and the
 * commands, as `rankPaletteItems` takes them, each with what its row needs to
 * draw itself and to run.
 */
import { isWaitingOnUser, type GroupMember, type SessionDot } from "@hercule/client-core";
import {
  buildExcerptMarks,
  rankPaletteItems,
  type PaletteItem,
} from "@hercule/client-core/palette";
import type { Project, Session } from "@hercule/contract";
import { pickProjectTint, type ProjectTint } from "../project-tile";
import type { PaletteCommand } from "./palette-commands";
import type { PaletteRow } from "./palette-rows";
import type { ServerSection } from "./use-server-search";

/** A thread, with what its row draws: the mark of its state and when it was last active. */
export interface ThreadEntry extends PaletteItem {
  readonly kind: "thread";
  readonly sessionId: string;
  readonly dot: SessionDot;
  readonly done: boolean;
  /** When the thread was last active, as the controller wrote it. */
  readonly lastActivityAt: string;
}

/** A project, found by its name: its row starts a thread in it. */
export interface ProjectEntry extends PaletteItem {
  readonly kind: "project";
  readonly projectId: string;
  readonly tint: ProjectTint;
}

/** A command, with the action it runs. */
export interface CommandEntry extends PaletteItem {
  readonly kind: "command";
  readonly command: PaletteCommand;
}

export type PaletteEntry = ThreadEntry | ProjectEntry | CommandEntry;

/**
 * Returns the entries of the Threads among `sessions`.
 *
 * - Only Threads that are not archived are listed. `members` are the sessions
 *   of the sidebar's rows, which say what mark a thread draws and whether it
 *   waits on the user. A session with no member is drawn quiet.
 * - `opens` is when the user last opened each thread, by session id.
 */
export const buildThreadEntries = ({
  sessions,
  members,
  projects,
  opens,
}: {
  readonly sessions: readonly Session[];
  readonly members: ReadonlyMap<string, GroupMember>;
  readonly projects: readonly Project[];
  readonly opens: ReadonlyMap<string, number>;
}): ThreadEntry[] => {
  const projectNames = new Map(projects.map((project) => [project.id, project.name]));
  return sessions
    .filter((session) => session.kind === "thread" && session.archived === undefined)
    .map((session): ThreadEntry => {
      const member = members.get(session.id);
      const openedAt = opens.get(session.id);
      return {
        key: `thread:${session.id}`,
        kind: "thread",
        sessionId: session.id,
        title: session.title,
        role: session.role,
        projectName:
          session.projectId === null ? null : (projectNames.get(session.projectId) ?? null),
        activityAt: Date.parse(session.lastActivityAt),
        lastActivityAt: session.lastActivityAt,
        ...(openedAt === undefined ? {} : { openedAt }),
        waiting: member !== undefined && isWaitingOnUser(member),
        dot: member?.dot ?? "quiet",
        done: member?.done ?? session.done !== undefined,
      };
    });
};

/**
 * Returns the entries for `sessions`, `projects` and `commands`: the threads
 * of `buildThreadEntries`, then the projects, then the commands.
 */
export const buildPaletteEntries = ({
  sessions,
  members,
  projects,
  opens,
  commands,
}: {
  readonly sessions: readonly Session[];
  readonly members: ReadonlyMap<string, GroupMember>;
  readonly projects: readonly Project[];
  readonly opens: ReadonlyMap<string, number>;
  readonly commands: readonly PaletteCommand[];
}): PaletteEntry[] => [
  ...buildThreadEntries({ sessions, members, projects, opens }),
  ...projects.map((project): ProjectEntry => ({
    key: `project:${project.id}`,
    kind: "project",
    projectId: project.id,
    title: project.name,
    tint: pickProjectTint(project.id, projects),
  })),
  ...commands.map((command): CommandEntry => ({
    key: `command:${command.key}`,
    kind: "command",
    title: command.title,
    ...(command.keywords === undefined ? {} : { keywords: command.keywords }),
    ...(command.suggested === undefined ? {} : { suggested: command.suggested }),
    command,
  })),
];

/** The most rows "Older threads" shows. */
const OLDER_THREADS_CAP = 8;

/** The sidebar's rows say nothing of an older thread, which has none, so it draws quiet. */
const NO_MEMBERS: ReadonlyMap<string, GroupMember> = new Map();

/** A heading of the list, with the rows under it. */
export interface ListGroup {
  readonly label: string;
  readonly rows: readonly PaletteRow[];
  /** True when the rows answer words other than the ones typed, so they are not to be selected or run by key. */
  readonly isStale: boolean;
}

/** What the palette read when it opened, that the rows of the server sections draw from. */
export interface ServerSnapshot {
  readonly now: number;
  readonly projects: readonly Project[];
  readonly members: ReadonlyMap<string, GroupMember>;
  readonly opens: ReadonlyMap<string, number>;
  /** The keys of every entry the palette ranks itself, so a thread it lists is not listed again. */
  readonly localKeys: ReadonlySet<string>;
}

/** Returns the group `label` with `rows`, or no group when there are no rows. */
const buildGroup = (label: string, rows: readonly PaletteRow[], isStale = false): ListGroup[] =>
  rows.length === 0 ? [] : [{ label, rows, isStale }];

/**
 * Returns the groups of the list for `sections`, top to bottom, leaving out
 * the sections with no rows.
 *
 * - Older threads are ranked against `query` like the palette's own threads,
 *   and a thread already in `snapshot.localKeys` is left out.
 * - A passage's row is keyed by its Thread and its position, because it opens
 *   that position: another passage of the same Thread is another row.
 */
export const buildServerGroups = (
  sections: readonly ServerSection[],
  snapshot: ServerSnapshot,
  query: string,
): ListGroup[] =>
  sections.flatMap((section): ListGroup[] => {
    switch (section.source) {
      case "olderThreads": {
        const matches = rankPaletteItems(
          buildThreadEntries({
            sessions: section.rows,
            members: NO_MEMBERS,
            projects: snapshot.projects,
            opens: snapshot.opens,
          }).filter((entry) => !snapshot.localKeys.has(entry.key)),
          query,
          snapshot.now,
        )
          .flatMap((ranked) => ranked.matches)
          .slice(0, OLDER_THREADS_CAP);
        return buildGroup(
          "Older threads",
          matches.map((match): PaletteRow => ({ kind: "match", key: match.item.key, match })),
        );
      }
      case "transcripts":
        return buildGroup(
          "In transcripts",
          section.rows.map((passage): PaletteRow => {
            const member = snapshot.members.get(passage.sessionId);
            return {
              kind: "passage",
              key: `passage:${passage.sessionId}:${String(passage.position)}`,
              passage,
              thread: { dot: member?.dot ?? "quiet", done: member?.done ?? false },
              excerpt: buildExcerptMarks(passage.excerpt, section.text),
            };
          }),
          section.isStale,
        );
      case "tasks":
        return buildGroup(
          "Tasks",
          section.rows.map((task): PaletteRow => ({
            kind: "task",
            key: `task:${task.id}`,
            task,
            projectName:
              snapshot.projects.find((project) => project.id === task.projectId)?.name ?? null,
          })),
          section.isStale,
        );
      case "inbox":
        return buildGroup(
          "Inbox",
          section.rows.map((thing): PaletteRow => ({
            kind: "thing",
            key: `thing:${thing.ref}`,
            thing,
          })),
          section.isStale,
        );
    }
  });
