import { parseGlobalOptions } from "@hercule/home";
import { VERSION } from "@hercule/home/version";
import { Result } from "effect";

export type Role = "controller" | "promote" | "runner" | "service" | "cli";

/**
 * What the dispatcher can load: one of the five roles, or `git-credential`,
 * the one runner verb with an entrypoint of its own. git runs that verb for
 * every request, so it loads only the credential helper and never the runner
 * daemon.
 */
type Entrypoint = Role | "git-credential";

/** What every entrypoint exports. Daemon roles return a promise. */
type EntrypointModule = { run: (argv: readonly string[]) => void | Promise<void> };

/**
 * One binary, five roles. Each entrypoint is reached by a dynamic import, so
 * starting as a runner never evaluates the controller's module graph, and a
 * short verb loads only what it uses.
 */
const ENTRYPOINTS: Record<Entrypoint, () => Promise<EntrypointModule>> = {
  controller: () => import("@hercule/controller"),
  promote: () => import("@hercule/controller/promote"),
  runner: () => import("@hercule/runner"),
  "git-credential": () =>
    import("@hercule/runner/git-credential").then((helper) => ({
      run: helper.runCredentialAction,
    })),
  service: () => import("@hercule/service"),
  cli: () => import("@hercule/cli"),
};

/**
 * Decides which entrypoint handles this invocation, and returns it with the
 * arguments it receives.
 *
 * `hercule serve` is the controller, and `hercule promote` is a role of its
 * own; `hercule runner`, `hercule runner --local`, `hercule runner join` and
 * `hercule runner set-controller` are the runner; `hercule service` installs
 * and controls the OS service unit. Every other verb,
 * `hercule runner join-token create` included, is the CLI, which talks to the
 * controller over HTTP only. The role keeps the global options; only the verb
 * is consumed. `promote` writes this machine's Home (the database and the
 * Master Key), so it cannot live in the CLI, and it must not boot a
 * controller, so it is not `serve` either.
 *
 * `hercule git-credential` is a runner verb, but it goes to the credential
 * helper alone: git runs it for each request, and the helper asks the runner
 * daemon's socket rather than the public API. The helper reads no Home, so it
 * receives only the words after the verb, with the global options removed. A
 * flag after the verb, such as `--local`, therefore never reaches the runner
 * role, which would read it as `hercule runner --local` and start a daemon.
 *
 * `hercule github-token` is not routed here. `main.ts` handles it before it
 * imports this module, so the `gh` shim, which runs it on every `gh` call,
 * never loads the dispatcher and the code behind it.
 *
 * `--home <dir>` and `-c key=value` may come before the verb, so the verb is
 * wherever `parseGlobalOptions` found it. The role runs the same parser on the
 * same line, so there is no second copy of the rule here.
 */
function route(
  argv: readonly string[],
  options: { readonly rest: ReadonlyArray<string>; readonly verbIndex: number },
): { entrypoint: Entrypoint; args: readonly string[] } {
  const withoutVerb = [...argv.slice(0, options.verbIndex), ...argv.slice(options.verbIndex + 1)];
  const subcommand = options.rest[1];
  switch (options.rest[0]) {
    case "serve":
      return { entrypoint: "controller", args: withoutVerb };
    case "promote":
      return { entrypoint: "promote", args: withoutVerb };
    case "service":
      return { entrypoint: "service", args: withoutVerb };
    case "git-credential":
      return { entrypoint: "git-credential", args: options.rest.slice(1) };
    case "runner":
      // Needed as long as `hercule runner` is both the daemon and a CLI noun:
      // help for either is one screen, and the CLI renders it.
      if (subcommand === "--help" || subcommand === "-h") return { entrypoint: "cli", args: argv };
      // The daemon forms take no subcommand, and `join` and `set-controller`
      // write the runner's own files rather than calling an operation. The
      // rest, such as `runner join-token create`, are CLI verbs.
      return subcommand === undefined ||
        subcommand.startsWith("-") ||
        subcommand === "join" ||
        subcommand === "set-controller"
        ? { entrypoint: "runner", args: withoutVerb }
        : { entrypoint: "cli", args: argv };
    default:
      return { entrypoint: "cli", args: argv };
  }
}

export async function dispatch(argv: readonly string[]): Promise<void> {
  const parsed = parseGlobalOptions(argv);
  if (Result.isFailure(parsed)) {
    // A malformed global option cannot be routed on: the verb's position
    // depends on how many tokens the option took.
    console.error(`hercule: ${parsed.failure.option}: ${parsed.failure.message}`);
    process.exitCode = 1;
    return;
  }
  if (parsed.success.rest[0] === "--version") {
    console.log(VERSION);
    return;
  }
  const { entrypoint, args } = route(argv, parsed.success);
  const loaded = await ENTRYPOINTS[entrypoint]();
  await loaded.run(args);
}

export { spawnOwnBinary } from "./spawn";
export { VERSION };
