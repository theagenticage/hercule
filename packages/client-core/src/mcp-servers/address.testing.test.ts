/**
 * Pins the cases of the controller's address tests (`addresses.test.ts` in the
 * controller's `mcp-servers` folder) on the fake controller's copy of the
 * rules, so the fake refuses and merges the same spellings the controller does.
 */
import { describe, expect, it } from "vitest";
import { readServerAddress, type FakeServerAddress } from "./address.testing";

const read = (input: string): FakeServerAddress => {
  const reading = readServerAddress(input);
  if ("refusal" in reading) throw new Error(`refused: ${reading.refusal}`);
  return reading;
};

describe("readServerAddress", () => {
  it("normalizes URLs, keys, origins, bare queries, and trailing dots on hosts", () => {
    expect(read("  https://Mcp.Example.com:443/Mcp/?a=B  ")).toEqual({
      url: "https://mcp.example.com/Mcp/?a=B",
      normalizedUrl: "https://mcp.example.com/Mcp?a=B",
      origin: "https://mcp.example.com",
    });

    const urlCases: Array<[string, string]> = [
      ["https:example.com/mcp", "https://example.com/mcp"],
      ["https://example.com", "https://example.com/"],
      ["HTTP://Example.com:80/a/../mcp", "http://example.com/mcp"],
      ["https://example.com/mcp?", "https://example.com/mcp"],
      ["https://example.com/mcp/?", "https://example.com/mcp/"],
      ["https://api.githubcopilot.com/mcp/", "https://api.githubcopilot.com/mcp/"],
    ];
    for (const [input, written] of urlCases) {
      expect(read(input).url, input).toBe(written);
    }

    expect(read("https://example.com/mcp?").normalizedUrl).toBe(
      read("https://example.com/mcp").normalizedUrl,
    );

    const keyCases: Array<[string, string]> = [
      ["https://a.com", "https://a.com"],
      ["https://a.com/", "https://a.com"],
      ["HTTPS://A.COM:443", "https://a.com"],
      ["http://a.com:80/x/", "http://a.com/x"],
      ["https://x.com/mcp/", "https://x.com/mcp"],
      ["https://x.com/mcp", "https://x.com/mcp"],
      ["https://x.com/a/../mcp", "https://x.com/mcp"],
      ["https://x.com:8443/mcp", "https://x.com:8443/mcp"],
    ];
    for (const [input, key] of keyCases) {
      expect(read(input).normalizedUrl, input).toBe(key);
    }

    const dotCases: Array<[string, string]> = [
      ["https://mcp.sentry.dev./mcp", "https://mcp.sentry.dev/mcp"],
      ["https://mcp.sentry.dev.:8443/mcp", "https://mcp.sentry.dev:8443/mcp"],
      ["https://MCP.Sentry.Dev./mcp/", "https://mcp.sentry.dev/mcp"],
      ["https://mcp.sentry.dev../mcp", "https://mcp.sentry.dev/mcp"],
      ["https://mcp.sentry.dev...:8443/mcp", "https://mcp.sentry.dev:8443/mcp"],
    ];
    for (const [input, key] of dotCases) {
      const address = read(input);
      expect(address.normalizedUrl, input).toBe(key);
      expect(new URL(address.url).hostname, input).toBe(new URL(key).hostname);
      expect(address.origin, input).toBe(new URL(key).origin);
    }
  });

  it("preserves path/query case, normalizes path percent-escapes, and handles slashes", () => {
    const lower = read("https://x.com/mcp?token=abc").normalizedUrl;
    expect(read("https://x.com/MCP?token=abc").normalizedUrl).not.toBe(lower);
    expect(read("https://x.com/mcp?token=ABC").normalizedUrl).not.toBe(lower);
    expect(read("https://x.com/mcp?b=1&a=2").normalizedUrl).not.toBe(
      read("https://x.com/mcp?a=2&b=1").normalizedUrl,
    );

    const unreserved = read("https://x.com/%6Dcp/%41%2d%2E%5f%7e/%39");
    expect(unreserved.url).toBe("https://x.com/mcp/A-._~/9");
    expect(unreserved.normalizedUrl).toBe("https://x.com/mcp/A-._~/9");

    const reserved = read("https://x.com/a%2fb/%e2%82%ac/%20/%25");
    expect(reserved.url).toBe("https://x.com/a%2Fb/%E2%82%AC/%20/%25");
    expect(reserved.normalizedUrl).toBe("https://x.com/a%2Fb/%E2%82%AC/%20/%25");

    expect(read("https://x.com/mcp?a=%6d%2f").normalizedUrl).toBe("https://x.com/mcp?a=%6d%2f");
    expect(read("https://x.com/mcp//").normalizedUrl).toBe("https://x.com/mcp/");
    expect(read("https://x.com//mcp").normalizedUrl).toBe("https://x.com//mcp");
    expect(read("https://x.com/mcp//").normalizedUrl).not.toBe(
      read("https://x.com/mcp").normalizedUrl,
    );
  });

  it("refuses invalid schemes, credentials, and fragments without echoing passwords", () => {
    const refusalCases: Array<[string, string, string]> = [
      ["text that is no address", "mcp.example.com", "This is not an address"],
      ["another scheme", "ftp://example.com/mcp", "must start with http:// or https://"],
      ["host and port with no scheme", "localhost:3000/mcp", "must start with http:// or https://"],
      ["a user name", "https://me@example.com/mcp", "user name or a password"],
      ["a password", "https://me:secret@example.com/mcp", "user name or a password"],
      ["a fragment", "https://example.com/mcp#top", "#fragment"],
      ["an empty fragment", "https://example.com/mcp#", "#fragment"],
    ];
    for (const [label, input, words] of refusalCases) {
      const reading = readServerAddress(input);
      expect("refusal" in reading && reading.refusal, label).toContain(words);
    }

    expect(JSON.stringify(readServerAddress("https://me:hunter2@example.com/mcp"))).not.toContain(
      "hunter2",
    );
  });
});
