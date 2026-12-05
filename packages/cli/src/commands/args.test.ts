import { describe, expect, it } from "vitest";
import { UsageError } from "../exit";
import { parseArguments } from "./args";
import { findCommandByWords } from "./tree";

const lookUpCommand = (...words: ReadonlyArray<string>) => findCommandByWords(words)!;

const profileCreate = lookUpCommand("profile", "create");
const profileList = lookUpCommand("profile", "list");
const taskCreate = lookUpCommand("task", "create");
const taskList = lookUpCommand("task", "list");
const taskUpdate = lookUpCommand("task", "update");
const projectUpdate = lookUpCommand("project", "update");
const sessionInput = lookUpCommand("session", "input");
const setPassword = lookUpCommand("user", "set-password");
const modelProfileUpdate = lookUpCommand("model-profile", "update");

const refuseStdinRead = () => Promise.reject(new Error("stdin was read"));
const stubStdin = (text: string) => () => Promise.resolve(text);

const ID = "1f3a9c2e";

// Tests which fields are read from stdin, and which inline values are rejected.
describe("a required stdin field", () => {
  it("is all of stdin minus one trailing newline, without a marker", async () => {
    const args = await parseArguments(
      taskCreate,
      ["--title", "Fix the flaky login test"],
      stubStdin("It fails one run in five.\n"),
    );
    expect(args.payload["description"]).toBe("It fails one run in five.");
  });

  it("keeps the newlines inside a document", async () => {
    const args = await parseArguments(taskCreate, ["--title", "x"], stubStdin("one\n\ntwo\n"));
    expect(args.payload["description"]).toBe("one\n\ntwo");
  });

  it("strips a trailing CRLF, as saved on Windows, like a trailing newline", async () => {
    const args = await parseArguments(taskCreate, ["--title", "x"], stubStdin("one\r\ntwo\r\n"));
    expect(args.payload["description"]).toBe("one\r\ntwo");
  });

  it("is read without a marker on session input too", async () => {
    const args = await parseArguments(sessionInput, [ID], stubStdin("Carry on.\n"));
    expect(args.payload["text"]).toBe("Carry on.");
    expect(args.positionals).toEqual([ID]);
  });

  it("accepts its marker even though it is not needed", async () => {
    const args = await parseArguments(sessionInput, [ID, "--text-stdin"], stubStdin("Carry on.\n"));
    expect(args.payload["text"]).toBe("Carry on.");
  });
});

describe("an optional stdin field", () => {
  it("is absent when its marker is not given, and stdin is never read", async () => {
    const args = await parseArguments(taskUpdate, [ID, "--status", "in-progress"], refuseStdinRead);
    expect("description" in args.payload).toBe(false);
    expect(args.payload).toEqual({ status: "in-progress" });
  });

  it("is read only when its marker is given", async () => {
    const args = await parseArguments(
      taskUpdate,
      [ID, "--description-stdin"],
      stubStdin("Reproduced: the redirect races the session cookie.\n"),
    );
    expect(args.payload["description"]).toBe("Reproduced: the redirect races the session cookie.");
  });
});

describe("a stdin field given inline", () => {
  it("rejects --description <value> and names the stdin form", async () => {
    await expect(
      parseArguments(taskUpdate, [ID, "--description", "inline"], refuseStdinRead),
    ).rejects.toThrow(/--description-stdin/);
    await expect(
      parseArguments(taskUpdate, [ID, "--description", "inline"], refuseStdinRead),
    ).rejects.toThrow(UsageError);
  });

  it("rejects --description-stdin=<value>", async () => {
    await expect(
      parseArguments(taskUpdate, [ID, "--description-stdin=inline"], refuseStdinRead),
    ).rejects.toThrow(UsageError);
  });

  it("rejects an inline password and says why", async () => {
    await expect(
      parseArguments(setPassword, ["--current", "old"], refuseStdinRead),
    ).rejects.toThrow(/--current-stdin/);
  });
});

describe("user set-password", () => {
  it("reads the current password then the next one, with no marker given", async () => {
    const args = await parseArguments(setPassword, [], stubStdin("old\nnew\n"));
    expect(args.payload).toEqual({ current: "old", next: "new" });
  });

  it("assigns the two lines in schema order, whatever order the markers are in", async () => {
    const args = await parseArguments(
      setPassword,
      ["--next-stdin", "--current-stdin"],
      stubStdin("old\nnew\n"),
    );
    expect(args.payload).toEqual({ current: "old", next: "new" });
  });

  it("splits lines at CRLF, so neither password keeps a carriage return", async () => {
    const args = await parseArguments(setPassword, [], stubStdin("old\r\nnew\r\n"));
    expect(args.payload).toEqual({ current: "old", next: "new" });
  });

  it("rejects stdin that is not two lines", async () => {
    await expect(parseArguments(setPassword, [], stubStdin("only-one\n"))).rejects.toThrow(
      /1 line\(s\), but 2 fields/,
    );
  });
});

// Tests that a full-profile replace can send lists, including empty ones.
describe("model-profile update", () => {
  const flags = ["--expected-revision", "3", "--name", "Main", "--default-entry", "null"];

  it("reads the sections and the dismissed models as two JSON lists on stdin", async () => {
    const section = { providerAccountId: "a1", harnessId: null, entries: [] };
    const dismissed = { providerAccountId: "a1", model: "m1" };
    const args = await parseArguments(
      modelProfileUpdate,
      [ID, ...flags],
      stubStdin(`${JSON.stringify([section])}\n${JSON.stringify([dismissed])}\n`),
    );
    expect(args.payload).toEqual({
      expectedRevision: 3,
      name: "Main",
      defaultEntry: null,
      accounts: [section],
      dismissedNewModels: [dismissed],
    });
  });

  it("sends empty lists for both", async () => {
    const args = await parseArguments(modelProfileUpdate, [ID, ...flags], stubStdin("[]\n[]\n"));
    expect(args.payload["accounts"]).toEqual([]);
    expect(args.payload["dismissedNewModels"]).toEqual([]);
  });

  it("refuses a list given inline, and names the stdin form", async () => {
    await expect(
      parseArguments(modelProfileUpdate, [ID, ...flags, "--accounts", "[]"], refuseStdinRead),
    ).rejects.toThrow(/--accounts-stdin/);
  });

  it("refuses stdin that is not two lines", async () => {
    await expect(
      parseArguments(modelProfileUpdate, [ID, ...flags], stubStdin("[]\n")),
    ).rejects.toThrow(/1 line\(s\), but 2 fields/);
  });
});

describe("parseArguments", () => {
  it("accepts --flag value and --flag=value alike", async () => {
    const spaced = await parseArguments(
      profileCreate,
      ["--name", "a", "--grant", "task.read"],
      refuseStdinRead,
    );
    const joined = await parseArguments(
      profileCreate,
      ["--name=a", "--grant=task.read"],
      refuseStdinRead,
    );
    expect(spaced.payload).toEqual(joined.payload);
  });

  it("does not read stdin for a command that takes nothing from it", async () => {
    await expect(
      parseArguments(profileCreate, ["--name", "a", "--grant", "task.read"], refuseStdinRead),
    ).resolves.toBeDefined();
  });

  it("parses --sort into a list of one key, with a field and an optional direction", async () => {
    // Without a direction, none is set: the API reads a key with no direction as asc.
    expect((await parseArguments(profileList, ["--sort", "name"], refuseStdinRead)).sort).toEqual([
      { field: "name" },
    ]);
    expect(
      (await parseArguments(profileList, ["--sort", "name:desc"], refuseStdinRead)).sort,
    ).toEqual([{ field: "name", direction: "desc" }]);
  });

  it("parses each --sort into its own key, in the order written", async () => {
    const parsed = await parseArguments(
      taskList,
      ["--sort", "priority:desc", "--sort", "createdAt"],
      refuseStdinRead,
    );
    expect(parsed.sort).toEqual([{ field: "priority", direction: "desc" }, { field: "createdAt" }]);
  });

  it("rejects a value outside a field's closed set", async () => {
    await expect(
      parseArguments(profileCreate, ["--name", "a", "--grant", "task.fly"], refuseStdinRead),
    ).rejects.toThrow(UsageError);
  });

  it("rejects a short flag rather than counting it as an argument", async () => {
    await expect(parseArguments(profileList, ["-x"], refuseStdinRead)).rejects.toThrow(
      /unknown flag -x/,
    );
    await expect(parseArguments(profileList, ["-x"], refuseStdinRead)).rejects.toThrow(UsageError);
  });

  it("rejects the wrong number of positional arguments", async () => {
    await expect(parseArguments(profileList, ["extra"], refuseStdinRead)).rejects.toThrow(
      /takes 0 argument/,
    );
  });

  it("takes one or more words for a repeated positional, and refuses none", async () => {
    const signalDone = lookUpCommand("signal", "done");
    const args = await parseArguments(signalDone, ["a1", "b2", "c3"], refuseStdinRead);
    expect(args.positionals).toEqual(["a1", "b2", "c3"]);
    await expect(parseArguments(signalDone, [], refuseStdinRead)).rejects.toThrow(
      /takes 1 or more argument/,
    );
  });

  it("refuses --sort on a paged list with one fixed order", async () => {
    const signalList = lookUpCommand("signal", "list");
    await expect(
      parseArguments(signalList, ["--sort", "createdAt"], refuseStdinRead),
    ).rejects.toThrow(/unknown flag --sort/);
    const paged = await parseArguments(
      signalList,
      ["--view", "done", "--limit", "5"],
      refuseStdinRead,
    );
    expect(paged.limit).toBe(5);
  });

  it("sends null for a nullable field given null, and the text for a field that is not nullable", async () => {
    const detached = await parseArguments(taskUpdate, [ID, "--project", "null"], refuseStdinRead);
    expect(detached.payload["projectId"]).toBeNull();

    // A field that does not accept null gets the text "null".
    const titled = await parseArguments(taskUpdate, [ID, "--title", "null"], refuseStdinRead);
    expect(titled.payload["title"]).toBe("null");

    const named = await parseArguments(projectUpdate, [ID, "--name", "null"], refuseStdinRead);
    expect(named.payload["name"]).toBe("null");
  });

  it("still accepts a normal value for a nullable field", async () => {
    const full = "0199e0e7-0000-7000-8000-000000000001";
    const args = await parseArguments(taskUpdate, [ID, "--project", full], refuseStdinRead);
    expect(args.payload["projectId"]).toBe(full);
  });
});

// Tests `--image`, and how it changes the reading of the prompt from stdin.
describe("--image", () => {
  const sessionSpawn = lookUpCommand("session", "spawn");
  const sessionContinue = lookUpCommand("session", "continue");

  it("collects the paths in the order the flags were given", async () => {
    const args = await parseArguments(
      sessionInput,
      [ID, "--image", "b.png", "--image=a.jpg"],
      stubStdin("Look at these.\n"),
    );
    expect(args.payload).toEqual({ text: "Look at these.", attachments: ["b.png", "a.jpg"] });
  });

  it("is taken by session spawn and session continue too", async () => {
    const spawned = await parseArguments(sessionSpawn, ["--image", "a.png"], stubStdin("x"));
    expect(spawned.payload["attachments"]).toEqual(["a.png"]);
    const forked = await parseArguments(
      sessionContinue,
      [ID, "--mode", "fork", "--image", "a.png"],
      stubStdin("x"),
    );
    expect(forked.payload["attachments"]).toEqual(["a.png"]);
  });

  it("is unknown on input update, which keeps the images an input has", async () => {
    await expect(
      parseArguments(
        lookUpCommand("input", "update"),
        [ID, "0193f3a9-2e5c-7b41-9a6d-1f3a9c2e77b0", "--image", "a.png"],
        stubStdin("x"),
      ),
    ).rejects.toThrow("unknown flag --image");
  });

  it("sends empty text without reading stdin when stdin is a terminal", async () => {
    const args = await parseArguments(
      sessionInput,
      [ID, "--image", "a.png"],
      refuseStdinRead,
      true,
    );
    expect(args.payload).toEqual({ text: "", attachments: ["a.png"] });
  });

  it("still reads a pipe, and an empty pipe sends empty text", async () => {
    const args = await parseArguments(sessionInput, [ID, "--image", "a.png"], stubStdin(""));
    expect(args.payload).toEqual({ text: "", attachments: ["a.png"] });
  });

  it("leaves a terminal without --image to the reader, which refuses it", async () => {
    await expect(parseArguments(sessionInput, [ID], refuseStdinRead, true)).rejects.toThrow(
      "stdin was read",
    );
  });
});

// Tests `--context`, which stands in for the prompt the way `--image` does.
describe("--context", () => {
  const sessionSpawn = lookUpCommand("session", "spawn");
  const context = '{"kind":"entity","entityId":"7b41d0a5-0000-7000-8000-000000000011"}';

  it("sends empty text without reading stdin when stdin is a terminal", async () => {
    const args = await parseArguments(sessionSpawn, ["--context", context], refuseStdinRead, true);
    expect(args.payload["prompt"]).toBe("");
    expect(args.payload["context"]).toEqual([JSON.parse(context)]);
  });

  it("still reads a pipe, and an empty pipe sends empty text", async () => {
    const args = await parseArguments(sessionSpawn, ["--context", context], stubStdin(""));
    expect(args.payload["prompt"]).toBe("");
  });

  it("leaves a terminal without --context or --image to the reader, which refuses it", async () => {
    await expect(parseArguments(sessionSpawn, [], refuseStdinRead, true)).rejects.toThrow(
      "stdin was read",
    );
  });
});

// Tests the two signal fields that are content, and so come from stdin.
describe("signal content on stdin", () => {
  const signalRaise = lookUpCommand("signal", "raise");
  const signalAct = lookUpCommand("signal", "act");
  const raising = ["--kind", "fyi", "--title", "Shipped", "--reason", "Tagged", "--event-id", "7"];

  it("reads raise's blocks from stdin as a JSON list after --blocks-stdin", async () => {
    const args = await parseArguments(
      signalRaise,
      [...raising, "--blocks-stdin"],
      stubStdin('[{"type":"text","markdown":"Release notes"}]\n'),
    );
    expect(args.payload["blocks"]).toEqual([{ type: "text", markdown: "Release notes" }]);
    expect(args.payload["eventIds"]).toEqual([7]);
  });

  it("sends raise without blocks, and reads no stdin, when --blocks-stdin is not given", async () => {
    const args = await parseArguments(signalRaise, raising, refuseStdinRead);
    expect(args.payload).not.toHaveProperty("blocks");
  });

  it("reads act's typed reply from stdin as text after --text-stdin", async () => {
    const args = await parseArguments(
      signalAct,
      [ID, "--action", "reply", "--text-stdin"],
      stubStdin("Thanks, merging now.\n"),
    );
    expect(args.payload).toEqual({ actionId: "reply", text: "Thanks, merging now." });
  });
});

// A field whose CLI row asks for named values takes one `--<flag> <field>=<value>` per value.
describe("a field that takes named values", () => {
  const ignoreRuleCreate = lookUpCommand("ignore-rule", "create");
  const KIND = "github/review-requested";
  const HELP = "ignore-rule create";
  const parseMatches = (...matches: ReadonlyArray<string>) =>
    parseArguments(
      ignoreRuleCreate,
      [KIND, ...matches.flatMap((match) => ["--match", match])],
      refuseStdinRead,
    );

  it("collects each use of the flag into one object", async () => {
    const args = await parseMatches("repo=acme/webshop", "author=dependabot[bot]");
    expect(args.positionals).toEqual([KIND]);
    expect(args.payload).toEqual({ match: { repo: "acme/webshop", author: "dependabot[bot]" } });
  });

  it("splits at the first =, so a value may hold = itself, also in the --flag=value form", async () => {
    const args = await parseArguments(
      ignoreRuleCreate,
      [KIND, "--match=title=a=b", "--match", "body="],
      refuseStdinRead,
    );
    expect(args.payload["match"]).toEqual({ title: "a=b", body: "" });
  });

  it("refuses a value with no =, naming the flag and the form it takes", async () => {
    await expect(parseMatches("repo")).rejects.toThrow(
      new UsageError('--match: "repo" is not written <field>=<value>', HELP),
    );
  });

  it("refuses a value with no name before the =", async () => {
    await expect(parseMatches("=acme/webshop")).rejects.toThrow(
      new UsageError('--match: "=acme/webshop" is not written <field>=<value>', HELP),
    );
  });

  it("refuses a name given twice, rather than keep one of the two values", async () => {
    await expect(parseMatches("repo=acme/webshop", "repo=acme/shop")).rejects.toThrow(
      new UsageError("--match: repo is given twice", HELP),
    );
  });

  it("is required when the schema requires it", async () => {
    await expect(parseMatches()).rejects.toThrow(/missing required --match/);
  });

  // Only the row's opt-in makes a record field take named values, so the
  // stdin fields that hold a record still take one JSON object.
  it("leaves a record field whose row does not ask for named values as JSON", async () => {
    const setCredentials = lookUpCommand("connection", "set-credentials");
    const args = await parseArguments(setCredentials, [ID], stubStdin('{"pat":"ghp_yyy"}\n'));
    expect(args.payload["credentials"]).toEqual({ pat: "ghp_yyy" });
  });
});

// `runner metrics` is the one command with an optional positional (a query
// parameter), a flag with a default, and a closed set typed in kebab case.
describe("runner metrics", () => {
  const runnerMetrics = lookUpCommand("runner", "metrics");
  const SINCE = "2026-11-01T09:00:00Z";

  it("takes the runner as an optional positional, and sends every runner without it", async () => {
    const with_ = await parseArguments(runnerMetrics, [ID, "--since", SINCE], refuseStdinRead);
    expect(with_.positionals).toEqual([ID]);
    const without = await parseArguments(runnerMetrics, ["--since", SINCE], refuseStdinRead);
    expect(without.positionals).toEqual([]);
    await expect(
      parseArguments(runnerMetrics, [ID, "extra", "--since", SINCE], refuseStdinRead),
    ).rejects.toThrow(/takes 0 to 1 argument\(s\): \[<runner-id>\]/);
  });

  it("uses hour when --resolution is left out", async () => {
    const args = await parseArguments(runnerMetrics, ["--since", SINCE], refuseStdinRead);
    expect(args.query["resolution"]).toBe("hour");
  });

  it("types fiveMinutes as five-minutes, and refuses the schema's own spelling's near misses", async () => {
    const args = await parseArguments(
      runnerMetrics,
      ["--since", SINCE, "--resolution", "five-minutes"],
      refuseStdinRead,
    );
    expect(args.query["resolution"]).toBe("fiveMinutes");
    await expect(
      parseArguments(runnerMetrics, ["--since", SINCE, "--resolution", "minute"], refuseStdinRead),
    ).rejects.toThrow(/is not one of five-minutes, hour/);
  });
});

// `mcp-server create` sends one of two shapes of `source`, picked by the flags given.
describe("mcp-server create", () => {
  const mcpServerCreate = lookUpCommand("mcp-server", "create");

  it("builds a plugin source from its flags and the fixed kind", async () => {
    const args = await parseArguments(
      mcpServerCreate,
      ["--plugin", "sentry/sentry", "--connection", ID, "--name", "work_sentry"],
      refuseStdinRead,
    );
    expect(args.payload).toEqual({
      source: {
        kind: "plugin",
        contributionId: "sentry/sentry",
        connectionId: ID,
        name: "work_sentry",
      },
    });
  });

  it("builds a source by address, with a token read from stdin only when --token-stdin is given", async () => {
    const withToken = await parseArguments(
      mcpServerCreate,
      ["--url", "https://mcp.example.com/mcp", "--name", "example", "--token-stdin"],
      stubStdin("s3cret-t0ken\n"),
    );
    expect(withToken.payload).toEqual({
      source: {
        kind: "url",
        url: "https://mcp.example.com/mcp",
        name: "example",
        token: "s3cret-t0ken",
      },
    });

    const withoutToken = await parseArguments(
      mcpServerCreate,
      ["--url", "https://mcp.example.com/mcp"],
      refuseStdinRead,
    );
    expect(withoutToken.payload).toEqual({
      source: { kind: "url", url: "https://mcp.example.com/mcp" },
    });
  });

  it("has no --token flag that would put the token in argv", async () => {
    await expect(
      parseArguments(
        mcpServerCreate,
        ["--url", "https://mcp.example.com/mcp", "--token", "s3cret-t0ken"],
        refuseStdinRead,
      ),
    ).rejects.toThrow("--token does not exist");
  });

  it("refuses the flags of both forms before it reads stdin", async () => {
    const refused = parseArguments(
      mcpServerCreate,
      ["--url", "https://mcp.example.com/mcp", "--plugin", "sentry/sentry", "--token-stdin"],
      refuseStdinRead,
    );
    await expect(refused).rejects.toThrow(UsageError);
    await expect(refused).rejects.toThrow("cannot be given with");
  });

  it("reports a missing key of the picked form by its flag", async () => {
    await expect(
      parseArguments(mcpServerCreate, ["--plugin", "sentry/sentry"], refuseStdinRead),
    ).rejects.toThrow(new UsageError("missing required --connection", "mcp-server create"));
    await expect(
      parseArguments(mcpServerCreate, ["--token-stdin"], refuseStdinRead),
    ).rejects.toThrow("no flag says which form to use");
    await expect(parseArguments(mcpServerCreate, ["--name", "x"], refuseStdinRead)).rejects.toThrow(
      "no flag says which form to use: give --plugin and --connection, or --url",
    );
  });

  it("has no --source flag", async () => {
    // The line also names no form, so it has a second problem.
    await expect(
      parseArguments(mcpServerCreate, ["--source", "{}"], refuseStdinRead),
    ).rejects.toMatchObject({
      problems: [
        "unknown flag --source",
        "no flag says which form to use: give --plugin and --connection, or --url",
      ],
    });
  });
});

describe("mcp-server set-token", () => {
  const setToken = lookUpCommand("mcp-server", "set-token");

  it("reads the token from stdin and takes no flag for it", async () => {
    const args = await parseArguments(setToken, [ID], stubStdin("s3cret-t0ken\n"));
    expect(args.positionals).toEqual([ID]);
    expect(args.payload).toEqual({ token: "s3cret-t0ken" });
    await expect(
      parseArguments(setToken, [ID, "--token", "s3cret-t0ken"], refuseStdinRead),
    ).rejects.toThrow("--token does not exist");
  });
});

// Tests that a value the command marks secret is never quoted back in an error.
describe("a secret JSON field on stdin", () => {
  const startOAuth = lookUpCommand("connection", "start-oauth");
  const TOKEN = "xoxe-1-secret-token-0123456789";
  const flags = ["--type", "slack/slack", "--redirect-uri", "http://127.0.0.1:53682/callback"];

  it("reads a JSON object of client values from stdin", async () => {
    const args = await parseArguments(
      startOAuth,
      [...flags, "--client-values-stdin"],
      stubStdin(`{"configurationToken":"${TOKEN}"}\n`),
    );

    expect(args.payload["clientValues"]).toEqual({ configurationToken: TOKEN });
  });

  it("refuses malformed JSON with a fixed message that quotes nothing of it", async () => {
    const failure = await parseArguments(
      startOAuth,
      [...flags, "--client-values-stdin"],
      stubStdin(`{"configurationToken": ${TOKEN}`),
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(UsageError);
    const message = (failure as UsageError).message;
    expect(message).toContain("expected a JSON object on stdin");
    expect(message).not.toContain(TOKEN);
  });
});
