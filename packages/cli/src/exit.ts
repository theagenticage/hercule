/**
 * The CLI's exit codes, one per kind of failure.
 *
 * The codes are part of the CLI's contract with the scripts and agents that
 * drive it, so they are named here and printed by `hercule --help`: a caller can
 * retry a connection failure and must not retry a usage error.
 */
export const EXIT = {
  /** The operation succeeded. */
  ok: 0,
  /**
   * The controller returned an error envelope, `workflow validate` found
   * errors, or a skill folder command refused a skill.
   */
  api: 1,
  /** The command line was wrong: unknown command, missing argument, bad value. */
  usage: 2,
  /**
   * The controller could not be reached, or the local state this command needs
   * is missing: no credential resolved, no setup URL written.
   */
  connection: 3,
} as const;

/** The command line was wrong. Nothing was sent. */
export class UsageError extends Error {
  override readonly name = "UsageError";
  /**
   * The command whose `--help` to suggest, for example `profile create`; absent
   * for a top-level mistake.
   */
  readonly help: string | undefined;
  /**
   * Every problem the command line has, one line each, in the order the
   * caller typed what caused them. One problem is the message itself; with
   * more, the message only says the command line is not valid, as the
   * controller's `validation` error does, and the lines carry the problems.
   */
  readonly problems: ReadonlyArray<string>;

  constructor(message: string, help?: string, problems: ReadonlyArray<string> = [message]) {
    super(message);
    this.help = help;
    this.problems = problems;
  }

  /**
   * Returns the error for a command line with these problems. One problem
   * reads exactly as a lone `UsageError` of that message does.
   */
  static ofProblems(problems: ReadonlyArray<string>, help?: string): UsageError {
    return new UsageError(
      problems.length === 1 ? problems[0]! : "the command line is not valid",
      help,
      problems,
    );
  }
}
