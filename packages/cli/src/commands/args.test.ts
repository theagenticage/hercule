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

describe("stdin fields", () => {
  it("reads required stdin fields stripping one trailing LF or CRLF, with or without marker", async () => {
    expect(
      (
        await parseArguments(
          taskCreate,
          ["--title", "Fix the flaky login test"],
          stubStdin("It fails one run in five.\n"),
        )
      ).payload["description"],
    ).toBe("It fails one run in five.");
    expect(
      (await parseArguments(taskCreate, ["--title", "x"], stubStdin("one\n\ntwo\n"))).payload[
        "description"
      ],
    ).toBe("one\n\ntwo");
    expect(
      (await parseArguments(taskCreate, ["--title", "x"], stubStdin("one\r\ntwo\r\n"))).payload[
        "description"
      ],
    ).toBe("one\r\ntwo");

    const withoutMarker = await parseArguments(sessionInput, [ID], stubStdin("Carry on.\n"));
    expect(withoutMarker.payload["text"]).toBe("Carry on.");
    expect(withoutMarker.positionals).toEqual([ID]);

    const withMarker = await parseArguments(
      sessionInput,
      [ID, "--text-stdin"],
      stubStdin("Carry on.\n"),
    );
    expect(withMarker.payload["text"]).toBe("Carry on.");
  });

  it("reads optional stdin fields only when their marker is given", async () => {
    const omitted = await parseArguments(
      taskUpdate,
      [ID, "--status", "in-progress"],
      refuseStdinRead,
    );
    expect("description" in omitted.payload).toBe(false);
    expect(omitted.payload).toEqual({ status: "in-progress" });

    const included = await parseArguments(
      taskUpdate,
      [ID, "--description-stdin"],
      stubStdin("Reproduced: the redirect races the session cookie.\n"),
    );
    expect(included.payload["description"]).toBe(
      "Reproduced: the redirect races the session cookie.",
    );
  });

  it("rejects stdin fields given inline and names the stdin form", async () => {
    await expect(
      parseArguments(taskUpdate, [ID, "--description", "inline"], refuseStdinRead),
    ).rejects.toThrow(/--description-stdin/);
    await expect(
      parseArguments(taskUpdate, [ID, "--description", "inline"], refuseStdinRead),
    ).rejects.toThrow(UsageError);
    await expect(
      parseArguments(taskUpdate, [ID, "--description-stdin=inline"], refuseStdinRead),
    ).rejects.toThrow(UsageError);
    await expect(
      parseArguments(setPassword, ["--current", "old"], refuseStdinRead),
    ).rejects.toThrow(/--current-stdin/);
  });

  it("reads multi-line stdin fields in schema order (user set-password and model-profile update)", async () => {
    expect((await parseArguments(setPassword, [], stubStdin("old\nnew\n"))).payload).toEqual({
      current: "old",
      next: "new",
    });
    expect(
      (
        await parseArguments(
          setPassword,
          ["--next-stdin", "--current-stdin"],
          stubStdin("old\nnew\n"),
        )
      ).payload,
    ).toEqual({ current: "old", next: "new" });
    expect((await parseArguments(setPassword, [], stubStdin("old\r\nnew\r\n"))).payload).toEqual({
      current: "old",
      next: "new",
    });
    await expect(parseArguments(setPassword, [], stubStdin("only-one\n"))).rejects.toThrow(
      /1 line\(s\), but 2 fields/,
    );

    const flags = ["--expected-revision", "3", "--name", "Main", "--default-entry", "null"];
    const section = { providerAccountId: "a1", harnessId: null, entries: [] };
    const dismissed = { providerAccountId: "a1", model: "m1" };
    const updated = await parseArguments(
      modelProfileUpdate,
      [ID, ...flags],
      stubStdin(`${JSON.stringify([section])}\n${JSON.stringify([dismissed])}\n`),
    );
    expect(updated.payload).toEqual({
      expectedRevision: 3,
      name: "Main",
      defaultEntry: null,
      accounts: [section],
      dismissedNewModels: [dismissed],
    });

    const empty = await parseArguments(modelProfileUpdate, [ID, ...flags], stubStdin("[]\n[]\n"));
    expect(empty.payload["accounts"]).toEqual([]);
    expect(empty.payload["dismissedNewModels"]).toEqual([]);

    await expect(
      parseArguments(modelProfileUpdate, [ID, ...flags, "--accounts", "[]"], refuseStdinRead),
    ).rejects.toThrow(/--accounts-stdin/);
    await expect(
      parseArguments(modelProfileUpdate, [ID, ...flags], stubStdin("[]\n")),
    ).rejects.toThrow(/1 line\(s\), but 2 fields/);
  });
});

describe("parseArguments", () => {
  it("parses spaced and = flags, --sort keys, and refuses unknown or out-of-set flags", async () => {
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

    expect((await parseArguments(profileList, ["--sort", "name"], refuseStdinRead)).sort).toEqual([
      { field: "name" },
    ]);
    expect(
      (await parseArguments(profileList, ["--sort", "name:desc"], refuseStdinRead)).sort,
    ).toEqual([{ field: "name", direction: "desc" }]);
    expect(
      (
        await parseArguments(
          taskList,
          ["--sort", "priority:desc", "--sort", "createdAt"],
          refuseStdinRead,
        )
      ).sort,
    ).toEqual([{ field: "priority", direction: "desc" }, { field: "createdAt" }]);

    await expect(
      parseArguments(profileCreate, ["--name", "a", "--grant", "task.fly"], refuseStdinRead),
    ).rejects.toThrow(UsageError);
    await expect(parseArguments(profileList, ["-x"], refuseStdinRead)).rejects.toThrow(
      /unknown flag -x/,
    );
    await expect(parseArguments(profileList, ["-x"], refuseStdinRead)).rejects.toThrow(UsageError);

    const signalList = lookUpCommand("signal", "list");
    await expect(
      parseArguments(signalList, ["--sort", "createdAt"], refuseStdinRead),
    ).rejects.toThrow(/unknown flag --sort/);
    expect(
      (await parseArguments(signalList, ["--view", "done", "--limit", "5"], refuseStdinRead)).limit,
    ).toBe(5);
  });

  it("enforces fixed and repeated positional argument counts", async () => {
    await expect(parseArguments(profileList, ["extra"], refuseStdinRead)).rejects.toThrow(
      /takes 0 argument/,
    );
    const signalDone = lookUpCommand("signal", "done");
    expect(
      (await parseArguments(signalDone, ["a1", "b2", "c3"], refuseStdinRead)).positionals,
    ).toEqual(["a1", "b2", "c3"]);
    await expect(parseArguments(signalDone, [], refuseStdinRead)).rejects.toThrow(
      /takes 1 or more argument/,
    );
  });

  it("maps null only on nullable fields and preserves literal 'null' or normal values otherwise", async () => {
    expect(
      (await parseArguments(taskUpdate, [ID, "--project", "null"], refuseStdinRead)).payload[
        "projectId"
      ],
    ).toBeNull();
    expect(
      (await parseArguments(taskUpdate, [ID, "--title", "null"], refuseStdinRead)).payload["title"],
    ).toBe("null");
    expect(
      (await parseArguments(projectUpdate, [ID, "--name", "null"], refuseStdinRead)).payload[
        "name"
      ],
    ).toBe("null");
    const full = "0199e0e7-0000-7000-8000-000000000001";
    expect(
      (await parseArguments(taskUpdate, [ID, "--project", full], refuseStdinRead)).payload[
        "projectId"
      ],
    ).toBe(full);
  });
});

describe("--image and --context", () => {
  const sessionSpawn = lookUpCommand("session", "spawn");
  const sessionContinue = lookUpCommand("session", "continue");
  const context = '{"kind":"entity","entityId":"7b41d0a5-0000-7000-8000-000000000011"}';

  it("collects --image in order on input/spawn/continue, rejects it on input update, and skips tty stdin", async () => {
    expect(
      (
        await parseArguments(
          sessionInput,
          [ID, "--image", "b.png", "--image=a.jpg"],
          stubStdin("Look at these.\n"),
        )
      ).payload,
    ).toEqual({ text: "Look at these.", attachments: ["b.png", "a.jpg"] });

    expect(
      (await parseArguments(sessionSpawn, ["--image", "a.png"], stubStdin("x"))).payload[
        "attachments"
      ],
    ).toEqual(["a.png"]);
    expect(
      (
        await parseArguments(
          sessionContinue,
          [ID, "--mode", "fork", "--image", "a.png"],
          stubStdin("x"),
        )
      ).payload["attachments"],
    ).toEqual(["a.png"]);

    await expect(
      parseArguments(
        lookUpCommand("input", "update"),
        [ID, "0193f3a9-2e5c-7b41-9a6d-1f3a9c2e77b0", "--image", "a.png"],
        stubStdin("x"),
      ),
    ).rejects.toThrow("unknown flag --image");

    expect(
      (await parseArguments(sessionInput, [ID, "--image", "a.png"], refuseStdinRead, true)).payload,
    ).toEqual({ text: "", attachments: ["a.png"] });
    expect(
      (await parseArguments(sessionInput, [ID, "--image", "a.png"], stubStdin(""))).payload,
    ).toEqual({ text: "", attachments: ["a.png"] });
    await expect(parseArguments(sessionInput, [ID], refuseStdinRead, true)).rejects.toThrow(
      "stdin was read",
    );
  });

  it("lets --context stand in for prompt on tty and still reads piped stdin", async () => {
    const tty = await parseArguments(sessionSpawn, ["--context", context], refuseStdinRead, true);
    expect(tty.payload["prompt"]).toBe("");
    expect(tty.payload["context"]).toEqual([JSON.parse(context)]);

    const piped = await parseArguments(sessionSpawn, ["--context", context], stubStdin(""));
    expect(piped.payload["prompt"]).toBe("");

    await expect(parseArguments(sessionSpawn, [], refuseStdinRead, true)).rejects.toThrow(
      "stdin was read",
    );
  });
});

describe("signal content on stdin", () => {
  const signalRaise = lookUpCommand("signal", "raise");
  const signalAct = lookUpCommand("signal", "act");
  const raising = ["--kind", "fyi", "--title", "Shipped", "--reason", "Tagged", "--event-id", "7"];

  it("reads blocks and reply text from stdin only when marked", async () => {
    const withBlocks = await parseArguments(
      signalRaise,
      [...raising, "--blocks-stdin"],
      stubStdin('[{"type":"text","markdown":"Release notes"}]\n'),
    );
    expect(withBlocks.payload["blocks"]).toEqual([{ type: "text", markdown: "Release notes" }]);
    expect(withBlocks.payload["eventIds"]).toEqual([7]);

    const withoutBlocks = await parseArguments(signalRaise, raising, refuseStdinRead);
    expect(withoutBlocks.payload).not.toHaveProperty("blocks");

    const act = await parseArguments(
      signalAct,
      [ID, "--action", "reply", "--text-stdin"],
      stubStdin("Thanks, merging now.\n"),
    );
    expect(act.payload).toEqual({ actionId: "reply", text: "Thanks, merging now." });
  });
});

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

  it("collects key=value flags, preserves '=' in values, and keeps plain record stdin fields as JSON", async () => {
    const args = await parseMatches("repo=acme/webshop", "author=dependabot[bot]");
    expect(args.positionals).toEqual([KIND]);
    expect(args.payload).toEqual({ match: { repo: "acme/webshop", author: "dependabot[bot]" } });

    const eq = await parseArguments(
      ignoreRuleCreate,
      [KIND, "--match=title=a=b", "--match", "body="],
      refuseStdinRead,
    );
    expect(eq.payload["match"]).toEqual({ title: "a=b", body: "" });

    const setCredentials = lookUpCommand("connection", "set-credentials");
    const creds = await parseArguments(setCredentials, [ID], stubStdin('{"pat":"ghp_yyy"}\n'));
    expect(creds.payload["credentials"]).toEqual({ pat: "ghp_yyy" });
  });

  it("refuses malformed, duplicate, or missing named-value flags", async () => {
    await expect(parseMatches("repo")).rejects.toThrow(
      new UsageError('--match: "repo" is not written <field>=<value>', HELP),
    );
    await expect(parseMatches("=acme/webshop")).rejects.toThrow(
      new UsageError('--match: "=acme/webshop" is not written <field>=<value>', HELP),
    );
    await expect(parseMatches("repo=acme/webshop", "repo=acme/shop")).rejects.toThrow(
      new UsageError("--match: repo is given twice", HELP),
    );
    await expect(parseMatches()).rejects.toThrow(/missing required --match/);
  });
});

describe("runner metrics", () => {
  const runnerMetrics = lookUpCommand("runner", "metrics");
  const SINCE = "2026-11-01T09:00:00Z";

  it("handles optional runner positional, default resolution, and kebab-case resolution validation", async () => {
    expect(
      (await parseArguments(runnerMetrics, [ID, "--since", SINCE], refuseStdinRead)).positionals,
    ).toEqual([ID]);
    const without = await parseArguments(runnerMetrics, ["--since", SINCE], refuseStdinRead);
    expect(without.positionals).toEqual([]);
    expect(without.query["resolution"]).toBe("hour");
    await expect(
      parseArguments(runnerMetrics, [ID, "extra", "--since", SINCE], refuseStdinRead),
    ).rejects.toThrow(/takes 0 to 1 argument\(s\): \[<runner-id>\]/);

    expect(
      (
        await parseArguments(
          runnerMetrics,
          ["--since", SINCE, "--resolution", "five-minutes"],
          refuseStdinRead,
        )
      ).query["resolution"],
    ).toBe("fiveMinutes");
    await expect(
      parseArguments(runnerMetrics, ["--since", SINCE, "--resolution", "minute"], refuseStdinRead),
    ).rejects.toThrow(/is not one of five-minutes, hour/);
  });
});

describe("mcp-server create and set-token", () => {
  const mcpServerCreate = lookUpCommand("mcp-server", "create");
  const setToken = lookUpCommand("mcp-server", "set-token");

  it("builds plugin or url sources and reads tokens only from stdin", async () => {
    expect(
      (
        await parseArguments(
          mcpServerCreate,
          ["--plugin", "sentry/sentry", "--connection", ID, "--name", "work_sentry"],
          refuseStdinRead,
        )
      ).payload,
    ).toEqual({
      source: {
        kind: "plugin",
        contributionId: "sentry/sentry",
        connectionId: ID,
        name: "work_sentry",
      },
    });

    expect(
      (
        await parseArguments(
          mcpServerCreate,
          ["--url", "https://mcp.example.com/mcp", "--name", "example", "--token-stdin"],
          stubStdin("s3cret-t0ken\n"),
        )
      ).payload,
    ).toEqual({
      source: {
        kind: "url",
        url: "https://mcp.example.com/mcp",
        name: "example",
        token: "s3cret-t0ken",
      },
    });

    expect(
      (
        await parseArguments(
          mcpServerCreate,
          ["--url", "https://mcp.example.com/mcp"],
          refuseStdinRead,
        )
      ).payload,
    ).toEqual({
      source: { kind: "url", url: "https://mcp.example.com/mcp" },
    });

    const tokenArgs = await parseArguments(setToken, [ID], stubStdin("s3cret-t0ken\n"));
    expect(tokenArgs.positionals).toEqual([ID]);
    expect(tokenArgs.payload).toEqual({ token: "s3cret-t0ken" });
  });

  it("refuses inline --token, mixed forms, missing required flags, and --source", async () => {
    await expect(
      parseArguments(
        mcpServerCreate,
        ["--url", "https://mcp.example.com/mcp", "--token", "s3cret-t0ken"],
        refuseStdinRead,
      ),
    ).rejects.toThrow("--token does not exist");
    await expect(
      parseArguments(setToken, [ID, "--token", "s3cret-t0ken"], refuseStdinRead),
    ).rejects.toThrow("--token does not exist");

    const mixed = parseArguments(
      mcpServerCreate,
      ["--url", "https://mcp.example.com/mcp", "--plugin", "sentry/sentry", "--token-stdin"],
      refuseStdinRead,
    );
    await expect(mixed).rejects.toThrow(UsageError);
    await expect(mixed).rejects.toThrow("cannot be given with");

    await expect(
      parseArguments(mcpServerCreate, ["--plugin", "sentry/sentry"], refuseStdinRead),
    ).rejects.toThrow(new UsageError("missing required --connection", "mcp-server create"));
    await expect(
      parseArguments(mcpServerCreate, ["--token-stdin"], refuseStdinRead),
    ).rejects.toThrow("no flag says which form to use");
    await expect(parseArguments(mcpServerCreate, ["--name", "x"], refuseStdinRead)).rejects.toThrow(
      "no flag says which form to use: give --plugin and --connection, or --url",
    );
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

describe("a secret JSON field on stdin", () => {
  const startOAuth = lookUpCommand("connection", "start-oauth");
  const TOKEN = "xoxe-1-secret-token-0123456789";
  const flags = ["--type", "slack/slack", "--redirect-uri", "http://127.0.0.1:53682/callback"];

  it("reads client values JSON from stdin and refuses malformed JSON without quoting the secret", async () => {
    const args = await parseArguments(
      startOAuth,
      [...flags, "--client-values-stdin"],
      stubStdin(`{"configurationToken":"${TOKEN}"}\n`),
    );
    expect(args.payload["clientValues"]).toEqual({ configurationToken: TOKEN });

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
