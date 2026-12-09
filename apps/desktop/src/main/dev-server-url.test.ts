import { describe, expect, it } from "vitest";
import { buildDevServerUrl } from "./dev-server-url";

const DEV_SERVER = "http://127.0.0.1:5173/";

describe("buildDevServerUrl", () => {
  it("forwards renderer origin paths to the dev server without allowing host escape", () => {
    const forwarded: ReadonlyArray<readonly [string, string]> = [
      ["app://hercule/", "http://127.0.0.1:5173/"],
      ["app://hercule/@vite/client", "http://127.0.0.1:5173/@vite/client"],
      [
        "app://hercule/src/main.tsx?t=1727600000000",
        "http://127.0.0.1:5173/src/main.tsx?t=1727600000000",
      ],
      ["app://hercule/index.html#top", "http://127.0.0.1:5173/index.html"],
      ["app://hercule//elsewhere.example/x", "http://127.0.0.1:5173//elsewhere.example/x"],
      ["app://hercule/\\\\elsewhere.example/x", "http://127.0.0.1:5173///elsewhere.example/x"],
      [
        "app://hercule/%2F%2Felsewhere.example/x",
        "http://127.0.0.1:5173/%2F%2Felsewhere.example/x",
      ],
      ["app://hercule/..//elsewhere.example", "http://127.0.0.1:5173//elsewhere.example"],
      ["app://hercule/@elsewhere.example", "http://127.0.0.1:5173/@elsewhere.example"],
    ];
    for (const [requestUrl, target] of forwarded) {
      expect(buildDevServerUrl(DEV_SERVER, requestUrl), requestUrl).toBe(target);
    }
  });

  it("refuses URLs outside the renderer origin", () => {
    for (const requestUrl of [
      "app://elsewhere/",
      "app://hercule.example/",
      "https://example.com/",
      "not a url",
    ]) {
      expect(buildDevServerUrl(DEV_SERVER, requestUrl), requestUrl).toBeNull();
    }
  });
});
