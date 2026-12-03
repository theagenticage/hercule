/**
 * Reading stdin for a command that takes a field from it, without ever
 * waiting at a terminal.
 */
import { buildShellExample } from "./commands/help";
import type { Command } from "./commands/tree";
import { UsageError } from "./exit";
import type { Io } from "./io";

/**
 * Returns the function that reads stdin. When stdin is a terminal, the
 * function throws a usage error instead.
 *
 * A command that reads a field from stdin must never sit waiting with a
 * blinking cursor, looking stuck. Instead it names the fields it wants and
 * shows the caller's command line with the missing pipe added. The error is
 * thrown only when stdin is read, so a command that would not read stdin is
 * unaffected.
 */
export const buildStdinReader = (
  command: Command,
  tokens: ReadonlyArray<string>,
  io: Io,
): (() => Promise<string>) => {
  if (!io.isTty()) return io.stdin;
  return () => {
    const fields = command.payload.filter((field) => field.stdin);
    const names = fields.map((field) => field.name);
    const subject =
      names.length === 1
        ? `${names[0]} is read from stdin, and stdin is a terminal.`
        : `${names.join(" and ")} are read from stdin, and stdin is a terminal.`;
    const pronoun = names.length === 1 ? "it" : "them";
    // A secret must not be typed on the command line, where the shell keeps it in its history.
    const instruction = fields.some((field) => field.secret)
      ? `Give ${pronoun} from a file, or pipe ${pronoun} in from a password manager, so no secret is typed on the command line:`
      : `Pipe ${pronoun} in:`;
    throw new UsageError(
      [
        `${subject} ${instruction}`,
        ...buildShellExample(command, tokens, names.map((name) => `<${name}>`).join("\n")),
      ].join("\n"),
      command.spelling,
    );
  };
};
