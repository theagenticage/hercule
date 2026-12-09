import { describe, expect, it } from "vitest";
import { APP_SCHEME, isOnRendererOrigin, RENDERER_URL } from "./renderer-origin";

describe("isOnRendererOrigin", () => {
  it("accepts only app://hercule URLs and rejects other hosts, ports, schemes, or invalid strings", () => {
    expect(APP_SCHEME).toBe("app");
    expect(RENDERER_URL).toBe("app://hercule/");
    for (const url of ["app://hercule", "app://hercule/", "app://hercule/assets/index.js?x=1#y"]) {
      expect(isOnRendererOrigin(url), url).toBe(true);
    }
    for (const url of [
      "app://other/",
      "app://hercule.example.com/",
      "app://hercule:8080/",
      "http://hercule/",
      "https://hercule.example.com/",
      "file:///Applications/Hercule.app",
      "null",
      "",
    ]) {
      expect(isOnRendererOrigin(url), url).toBe(false);
    }
  });
});
