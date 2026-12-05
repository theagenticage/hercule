/**
 * What the command palette can find: the threads, the projects and the
 * commands, as `rankPaletteItems` takes them, each with what its row needs to
 * draw itself and to run.
 */
import { isWaitingOnUser, type GroupMember, type SessionDot } from "@hercule/client-core";
import type { PaletteItem } from "@hercule/client-core/palette";
import type { Project, Session } from "@hercule/contract";
import { pickProjectTint, type ProjectTint } from "../project-tile";
import type { PaletteCommand } from "./palette-commands";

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
