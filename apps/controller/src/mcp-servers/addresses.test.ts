import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { buildDefaultServerName, findPluginOnOrigin, parseServerAddress } from "./addresses";

interface Refusal {
  readonly code: string;
  readonly details: {
    readonly issues: ReadonlyArray<{
      readonly path: ReadonlyArray<string>;
      readonly message: string;
    }>;
  };
}

/** Runs an effect that must fail with a `Validation` error and returns its envelope. */
const readRefusal = async (effect: Effect.Effect<unknown, { readonly error: unknown }>) =>
  (await Effect.runPromise(Effect.flip(effect))).error as Refusal;

const read = (input: string) => Effect.runPromise(parseServerAddress(input));

describe("parseServerAddress", () => {
  it("normalizes addresses, keys, origins, trailing host dots, and percent-escapes", async () => {
    expect(await read("  https://Mcp.Example.com:443/Mcp/?a=B  ")).toEqual({
      url: "https://mcp.example.com/Mcp/?a=B",
      normalizedUrl: "https://mcp.example.com/Mcp?a=B",
      origin: "https://mcp.example.com",
    });

    for (const [input, written] of [
      ["https:example.com/mcp", "https://example.com/mcp"],
      ["https://example.com", "https://example.com/"],
      ["HTTP://Example.com:80/a/../mcp", "http://example.com/mcp"],
      ["https://example.com/mcp?", "https://example.com/mcp"],
      ["https://example.com/mcp/?", "https://example.com/mcp/"],
      ["https://api.githubcopilot.com/mcp/", "https://api.githubcopilot.com/mcp/"],
    ] as const) {
      expect((await read(input)).url, `url: ${input}`).toBe(written);
    }

    expect((await read("https://example.com/mcp?")).normalizedUrl).toBe(
      (await read("https://example.com/mcp")).normalizedUrl,
    );

    for (const [input, key] of [
      ["https://a.com", "https://a.com"],
      ["https://a.com/", "https://a.com"],
      ["HTTPS://A.COM:443", "https://a.com"],
      ["http://a.com:80/x/", "http://a.com/x"],
      ["https://x.com/mcp/", "https://x.com/mcp"],
      ["https://x.com/mcp", "https://x.com/mcp"],
      ["https://x.com/a/../mcp", "https://x.com/mcp"],
      ["https://x.com:8443/mcp", "https://x.com:8443/mcp"],
    ] as const) {
      expect((await read(input)).normalizedUrl, `key: ${input}`).toBe(key);
    }

    const lower = (await read("https://x.com/mcp?token=abc")).normalizedUrl;
    expect((await read("https://x.com/MCP?token=abc")).normalizedUrl).not.toBe(lower);
    expect((await read("https://x.com/mcp?token=ABC")).normalizedUrl).not.toBe(lower);
    expect((await read("https://x.com/mcp?b=1&a=2")).normalizedUrl).not.toBe(
      (await read("https://x.com/mcp?a=2&b=1")).normalizedUrl,
    );

    for (const [input, key] of [
      ["https://mcp.sentry.dev./mcp", "https://mcp.sentry.dev/mcp"],
      ["https://mcp.sentry.dev.:8443/mcp", "https://mcp.sentry.dev:8443/mcp"],
      ["https://MCP.Sentry.Dev./mcp/", "https://mcp.sentry.dev/mcp"],
      ["https://mcp.sentry.dev../mcp", "https://mcp.sentry.dev/mcp"],
      ["https://mcp.sentry.dev...:8443/mcp", "https://mcp.sentry.dev:8443/mcp"],
    ] as const) {
      const address = await read(input);
      expect(address.normalizedUrl, `trailing dot: ${input}`).toBe(key);
      expect(new URL(address.url).hostname, `trailing dot host: ${input}`).toBe(
        new URL(key).hostname,
      );
      expect(address.origin, `trailing dot origin: ${input}`).toBe(new URL(key).origin);
    }

    const unreserved = await read("https://x.com/%6Dcp/%41%2d%2E%5f%7e/%39");
    expect(unreserved.url).toBe("https://x.com/mcp/A-._~/9");
    expect(unreserved.normalizedUrl).toBe("https://x.com/mcp/A-._~/9");

    const reserved = await read("https://x.com/a%2fb/%e2%82%ac/%20/%25");
    expect(reserved.url).toBe("https://x.com/a%2Fb/%E2%82%AC/%20/%25");
    expect(reserved.normalizedUrl).toBe("https://x.com/a%2Fb/%E2%82%AC/%20/%25");

    expect((await read("https://x.com/mcp?a=%6d%2f")).normalizedUrl).toBe(
      "https://x.com/mcp?a=%6d%2f",
    );

    expect((await read("https://x.com/mcp//")).normalizedUrl).toBe("https://x.com/mcp/");
    expect((await read("https://x.com//mcp")).normalizedUrl).toBe("https://x.com//mcp");
    expect((await read("https://x.com/mcp//")).normalizedUrl).not.toBe(
      (await read("https://x.com/mcp")).normalizedUrl,
    );
  });

  it("refuses invalid addresses on source.url without echoing passwords", async () => {
    for (const [what, input, words] of [
      ["text that is no address", "mcp.example.com", "This is not an address"],
      ["another scheme", "ftp://example.com/mcp", "must start with http:// or https://"],
      [
        "a host and port with no scheme",
        "localhost:3000/mcp",
        "must start with http:// or https://",
      ],
      ["a user name", "https://me@example.com/mcp", "user name or a password"],
      ["a password", "https://me:secret@example.com/mcp", "user name or a password"],
      ["a fragment", "https://example.com/mcp#top", "#fragment"],
      ["an empty fragment", "https://example.com/mcp#", "#fragment"],
    ] as const) {
      const error = await readRefusal(parseServerAddress(input));
      expect(error.code, what).toBe("validation");
      expect(error.details.issues, what).toHaveLength(1);
      expect(error.details.issues[0]!.path, what).toEqual(["source", "url"]);
      expect(error.details.issues[0]!.message, what).toContain(words);
    }

    const pwError = await readRefusal(parseServerAddress("https://me:hunter2@example.com/mcp"));
    expect(JSON.stringify(pwError)).not.toContain("hunter2");
  });
});

describe("buildDefaultServerName", () => {
  const readDefaultName = async (input: string) =>
    Effect.runPromise(buildDefaultServerName(await read(input)));

  it("derives valid default names, truncates to 16 chars, and refuses reserved or empty labels", async () => {
    for (const [input, name] of [
      ["https://mcp.notion.com/mcp", "notion"],
      ["https://www.example.com", "example"],
      ["https://api.githubcopilot.com/mcp/", "githubcopilot"],
      ["https://mcp.api.www.linear.app/sse", "linear"],
      ["https://My-Server.example.com", "my_server"],
      ["https://example.com", "example"],
      ["http://localhost:8080/mcp", "localhost"],
      ["http://192.168.0.1/mcp", "192"],
      ["http://[::1]:3000/mcp", "1"],
      ["https://abcdefghijklmnopqrstuvwxyz.example.com", "abcdefghijklmnop"],
      ["https://abcdefghijklmno-pqrs.example.com", "abcdefghijklmno"],
    ] as const) {
      expect(await readDefaultName(input), input).toBe(name);
    }

    for (const [what, input] of [
      ["a host that is hercule", "https://hercule.example.com"],
      ["a host with no label left", "https://api"],
    ] as const) {
      const error = await readRefusal(buildDefaultServerName(await read(input)));
      expect(error.code, what).toBe("validation");
      expect(error.details.issues[0]!.path, what).toEqual(["source", "name"]);
      expect(error.details.issues[0]!.message, what).toContain(
        "Give the server a name of your own with --name",
      );
    }
  });
});

describe("findPluginOnOrigin", () => {
  const contributions = [
    { id: "a/a", origin: "https://mcp.a.com" },
    { id: "b/b", origin: "https://mcp.b.com:8443" },
    { id: "c/c", origin: "https://mcp.b.com:8443" },
  ];

  it("matches exact origin (scheme, host, port) including normalized trailing-dot hosts", async () => {
    expect(findPluginOnOrigin("https://mcp.b.com:8443", contributions)?.id).toBe("b/b");

    const address = await read("https://mcp.a.com./mcp");
    expect(findPluginOnOrigin(address.origin, contributions)?.id).toBe("a/a");

    for (const origin of [
      "https://mcp.b.com",
      "http://mcp.a.com",
      "https://a.com",
      "https://mcp.a.com:8443",
    ]) {
      expect(findPluginOnOrigin(origin, contributions), origin).toBeUndefined();
    }
  });
});
