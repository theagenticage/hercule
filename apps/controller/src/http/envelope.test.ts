import { describe, expect, it } from "vitest";
import { Cause, Schema } from "effect";
import * as HttpServerError from "effect/http/HttpServerError";
import type * as HttpServerResponse from "effect/http/HttpServerResponse";
import { HttpApiSchemaError } from "effect/http-api/HttpApiError";
import { createForbiddenError, createNotFoundError } from "@hercule/contract";
import { findApiError, buildErrorResponse } from "./envelope";

const decodeAccountFixture = Schema.decodeUnknownExit(
  Schema.Struct({ username: Schema.NonEmptyString, timezone: Schema.NonEmptyString }),
);

const createSchemaError = (kind: HttpApiSchemaError["kind"], input: unknown) => {
  const result = decodeAccountFixture(input, { errors: "all" });
  if (result._tag !== "Failure") throw new Error("the fixture is supposed to fail decoding");
  const cause = result.cause.reasons[0];
  if (cause?._tag !== "Fail") throw new Error("the fixture is supposed to fail, not die");
  return new HttpApiSchemaError({ kind, cause: cause.error });
};

const request = { method: "GET", url: "/nope" } as never;

const parseResponseBody = (response: HttpServerResponse.HttpServerResponse): unknown => {
  const body = "body" in response.body ? response.body.body : undefined;
  return JSON.parse(typeof body === "string" ? body : new TextDecoder().decode(body as Uint8Array));
};

describe("findApiError & buildErrorResponse", () => {
  it("maps schema, route, internal, and interrupt causes without leaking internals or schema library names", () => {
    const payloadError = findApiError(Cause.die(createSchemaError("Payload", { username: "" })));
    expect(payloadError?.error.code).toBe("validation");
    expect(payloadError?.error.message).toBe("the request body is not valid");
    const details = (payloadError as { error: { details: { issues: ReadonlyArray<unknown> } } })
      .error.details;
    expect(details.issues).toHaveLength(2);
    expect(details.issues[0]).toMatchObject({ path: ["username"] });
    expect(details.issues[1]).toEqual({ path: ["timezone"], message: "Missing key" });

    const serialized = JSON.stringify(findApiError(Cause.die(createSchemaError("Payload", {}))));
    expect(serialized.toLowerCase()).not.toContain("schema");
    expect(serialized.toLowerCase()).not.toContain("effect");

    expect(findApiError(Cause.die(createSchemaError("Query", {})))?.error.message).toBe(
      "the query string is not valid",
    );
    expect(findApiError(Cause.die(createSchemaError("Params", {})))?.error.message).toBe(
      "the path is not valid",
    );
    expect(findApiError(Cause.die(createSchemaError("Body", {})))?.error.code).toBe("internal");

    const routeNotFound = Cause.fail(
      new HttpServerError.HttpServerError({
        reason: new HttpServerError.RouteNotFound({ request }),
      }),
    );
    expect(findApiError(routeNotFound)?.error.code).toBe("not_found");

    const internal = findApiError(Cause.die(new Error("the disk is on fire")));
    expect(internal?.error.code).toBe("internal");
    expect(JSON.stringify(internal)).not.toContain("disk");

    expect(findApiError(Cause.interrupt())).toBeUndefined();
  });

  it("buildErrorResponse derives status from error code and writes the envelope body", () => {
    const forbidden = buildErrorResponse(createForbiddenError("secret.write"));
    expect(forbidden.status).toBe(403);
    expect(parseResponseBody(forbidden)).toEqual({
      error: {
        code: "forbidden",
        message: "missing grant secret.write",
        details: { grant: "secret.write" },
      },
    });
    expect(buildErrorResponse(createNotFoundError("no such profile")).status).toBe(404);
  });
});
