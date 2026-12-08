/**
 * Tests the CORS wrapper against a stub application, so each case shows
 * exactly which headers the wrapper adds and whether the request reached the
 * application at all. `cors.integration.test.ts` runs the same rules
 * through the real controller.
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { DESKTOP_APP_ORIGIN } from "@hercule/contract";
import { withCors } from "./cors";

/**
 * Sends one request through `withCors` around a stub application that
 * answers `200` with a fixed header, plus `appHeaders`. Returns the response
 * and whether the stub ran.
 */
const sendThroughCors = async (
  method: string,
  headers: Record<string, string>,
  appHeaders: Record<string, string> = {},
) => {
  let reached = false;
  const stub = Effect.sync(() => {
    reached = true;
    return HttpServerResponse.text("from the app", {
      headers: { "x-from-app": "yes", ...appHeaders },
    });
  });
  const request = HttpServerRequest.fromWeb(
    new Request("http://controller.test/api/v1/auth/login", { method, headers }),
  );
  const response = await Effect.runPromise(
    withCors(stub).pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request)),
  );
  return { response, reached };
};

/** Returns the names of the CORS headers on a response, sorted. */
const listCorsHeaders = (response: HttpServerResponse.HttpServerResponse): Array<string> =>
  Object.keys(response.headers)
    .filter((name) => name.startsWith("access-control-"))
    .sort();

const PREFLIGHT_HEADERS = {
  "access-control-request-method": "POST",
  "access-control-request-headers": "authorization, content-type",
};

describe("withCors", () => {
  it("sets desktop origin header, omits it for other/no origin, and merges Vary: origin without duplication", async () => {
    const desktop = await sendThroughCors("GET", { origin: DESKTOP_APP_ORIGIN });
    expect(desktop.reached).toBe(true);
    expect(desktop.response.status).toBe(200);
    expect(desktop.response.headers["x-from-app"]).toBe("yes");
    expect(desktop.response.headers["access-control-allow-origin"]).toBe(DESKTOP_APP_ORIGIN);
    expect(listCorsHeaders(desktop.response)).toEqual(["access-control-allow-origin"]);
    expect(desktop.response.headers.vary).toBe("origin");

    for (const headers of [{ origin: "https://evil.example" }, { origin: "null" }, {}]) {
      const { response, reached } = await sendThroughCors("GET", headers);
      expect(reached).toBe(true);
      expect(response.status).toBe(200);
      expect(response.headers["x-from-app"]).toBe("yes");
      expect(listCorsHeaders(response), JSON.stringify(headers)).toEqual([]);
      expect(response.headers.vary).toBe("origin");
    }

    for (const headers of [{ origin: DESKTOP_APP_ORIGIN }, {}]) {
      const merged = await sendThroughCors("GET", headers, { vary: "accept-encoding" });
      expect(merged.response.headers.vary, JSON.stringify(headers)).toBe("accept-encoding, origin");
      const listed = await sendThroughCors("GET", headers, { vary: "Accept-Encoding, Origin" });
      expect(listed.response.headers.vary, JSON.stringify(headers)).toBe("Accept-Encoding, Origin");
    }
  });

  it("answers desktop preflight with 204 and passes non-desktop or non-preflight OPTIONS to the app", async () => {
    const preflight = await sendThroughCors("OPTIONS", {
      origin: DESKTOP_APP_ORIGIN,
      ...PREFLIGHT_HEADERS,
    });
    expect(preflight.reached).toBe(false);
    expect(preflight.response.status).toBe(204);
    expect(preflight.response.body._tag).toBe("Empty");
    expect(listCorsHeaders(preflight.response)).toEqual([
      "access-control-allow-headers",
      "access-control-allow-methods",
      "access-control-allow-origin",
      "access-control-max-age",
    ]);
    expect(preflight.response.headers["access-control-allow-origin"]).toBe(DESKTOP_APP_ORIGIN);
    expect(preflight.response.headers["access-control-allow-methods"]).toBe(
      "DELETE, GET, PATCH, POST, PUT",
    );
    expect(preflight.response.headers["access-control-allow-headers"]).toBe(
      "authorization, content-type",
    );
    expect(preflight.response.headers["access-control-max-age"]).toBe("7200");

    const evilPreflight = await sendThroughCors("OPTIONS", {
      origin: "https://evil.example",
      ...PREFLIGHT_HEADERS,
    });
    expect(evilPreflight.reached).toBe(true);
    expect(evilPreflight.response.headers["x-from-app"]).toBe("yes");
    expect(listCorsHeaders(evilPreflight.response)).toEqual([]);

    const plainOptions = await sendThroughCors("OPTIONS", { origin: DESKTOP_APP_ORIGIN });
    expect(plainOptions.reached).toBe(true);
    expect(plainOptions.response.headers["access-control-allow-origin"]).toBe(DESKTOP_APP_ORIGIN);
    expect(listCorsHeaders(plainOptions.response)).toEqual(["access-control-allow-origin"]);
  });
});
