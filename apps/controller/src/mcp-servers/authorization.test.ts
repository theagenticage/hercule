/**
 * Tests discovery and registration (`discoverAuthorization`,
 * `registerClient`) through the requests they send and what they return,
 * against a stub HTTP client that records every request and answers from a
 * table. The two documents and the registration answer are validated inside
 * them, so their rules are tested here with documents that break one rule at a
 * time, not through the helpers. Four things have a test of their own: the
 * challenge grammar, the cancelling of a body nobody reads (it needs a real
 * socket), the address of the authorization endpoint, and the requests
 * themselves against a fake authorization server in
 * `oauth-sign-in.integration.test.ts`.
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as UrlParams from "effect/http/UrlParams";
import {
  buildAuthorizationUrl,
  discoverAuthorization,
  parseBearerChallenge,
  registerClient,
  type DiscoveredAuthorization,
} from "./authorization";

const SERVER = "https://mcp.example.com/mcp";
const ISSUER = "https://auth.example.com";
const PRM_URL = "https://mcp.example.com/.well-known/oauth-protected-resource/mcp";
const AS_URL = `${ISSUER}/.well-known/oauth-authorization-server`;
const REDIRECT_URI = "http://127.0.0.1:50123/callback";

/** A protected resource metadata document for `SERVER` that names `ISSUER`. */
const PRM = { resource: SERVER, authorization_servers: [ISSUER] };

/** A valid authorization server metadata document, which a test breaks one rule of. */
const AS = {
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/authorize`,
  token_endpoint: `${ISSUER}/token`,
  registration_endpoint: `${ISSUER}/register`,
  code_challenge_methods_supported: ["plain", "S256"],
  token_endpoint_auth_methods_supported: ["none", "client_secret_post", 4],
  authorization_response_iss_parameter_supported: true,
};

/**
 * What the stub web answers, by `"<METHOD> <address>"`: a `Response`, a
 * JSON value, or a function receiving each POST JSON body and returning one.
 * Any other request gets 404.
 */
type StubAnswer =
  | ((body: Record<string, unknown> | undefined) => unknown)
  | Response
  | Record<string, unknown>
  | string
  | number
  | undefined;

type Answers = Record<string, StubAnswer>;

type RegistrationAnswerInput = StubAnswer;

/** Builds a stub HTTP client over `answers`, and the list of `"<METHOD> <address>"` and JSON POST bodies it received. */
const stubWeb = (answers: Answers) => {
  const requests: Array<string> = [];
  const postedBodies: Array<Record<string, unknown>> = [];
  const client = HttpClient.make((request) => {
    // The client keeps the query apart from the address.
    const query = UrlParams.toString(request.urlParams);
    const key = `${request.method} ${request.url}${query === "" ? "" : `?${query}`}`;
    requests.push(key);
    let parsedBody: Record<string, unknown> | undefined;
    if (request.method === "POST") {
      if (request.body._tag !== "Uint8Array") {
        throw new Error(`expected Uint8Array POST body, got ${request.body._tag}`);
      }
      parsedBody = JSON.parse(new TextDecoder().decode(request.body.body)) as Record<
        string,
        unknown
      >;
      postedBodies.push(parsedBody);
    }
    const rawAnswer = answers[key];
    const answer = typeof rawAnswer === "function" ? rawAnswer(parsedBody) : rawAnswer;
    const response =
      answer instanceof Response
        ? new Response(answer.clone().body, {
            status: answer.status,
            statusText: answer.statusText,
            headers: answer.headers,
          })
        : answer === undefined
          ? new Response("not found", { status: 404 })
          : Response.json(answer);
    return Effect.succeed(HttpClientResponse.fromWeb(request, response));
  });
  return {
    requests,
    postedBodies,
    /** The metadata requests only, which are the GETs. */
    get metadataRequests() {
      return requests.filter((key) => key.startsWith("GET ")).map((key) => key.slice(4));
    },
    run: <A, E>(effect: Effect.Effect<A, E, HttpClient.HttpClient>) =>
      Effect.runPromise(
        Effect.result(effect.pipe(Effect.provideService(HttpClient.HttpClient, client))),
      ),
  };
};

/** Discovers `server` against `answers`, and returns the outcome (`success` or `failure`) with the requests. */
const discover = async (answers: Answers, server = SERVER) => {
  const web = stubWeb(answers);
  const outcome = await web.run(discoverAuthorization(server));
  return { outcome, web };
};

/** Returns the message of a failed outcome. Fails the test when the outcome is a success. */
const failureMessage = (outcome: { readonly _tag: string }): string => {
  const { failure } = outcome as { failure?: { message: string } };
  if (failure === undefined) throw new Error("the outcome is not a failure");
  return failure.message;
};

/** Discovers against a web that serves `prm` and `as`, and returns the failure's tag, which the test expects. */
const discoveryFailure = async (
  prm: StubAnswer,
  as: StubAnswer,
  server = SERVER,
): Promise<string> => {
  const { outcome } = await discover({ [`GET ${PRM_URL}`]: prm, [`GET ${AS_URL}`]: as }, server);
  if (outcome._tag !== "Failure") throw new Error("discovery did not fail");
  return (outcome.failure as { _tag: string })._tag;
};

/** Returns a copy of the object without the key, as a server that never sends the field. */
const leaveOut = (object: Record<string, unknown>, key: string): Record<string, unknown> =>
  Object.fromEntries(Object.entries(object).filter(([name]) => name !== key));

describe("parseBearerChallenge", () => {
  it("parses Bearer challenges across quoted, unquoted, mixed-case, and multi-scheme headers", () => {
    const cases: ReadonlyArray<
      readonly [
        string,
        string | undefined,
        { resourceMetadata: string | undefined; scope: string | undefined },
      ]
    > = [
      [
        "a challenge that names its metadata and a scope",
        'Bearer realm="mcp", resource_metadata="https://a.example/meta", scope="read write"',
        { resourceMetadata: "https://a.example/meta", scope: "read write" },
      ],
      ["a bare Bearer challenge", "Bearer", { resourceMetadata: undefined, scope: undefined }],
      [
        "a Basic challenge that carries the parameter",
        'Basic realm="x", resource_metadata="https://a.example/meta"',
        { resourceMetadata: undefined, scope: undefined },
      ],
      [
        "a Basic challenge and then a Bearer challenge",
        'Basic realm="x", Bearer error="invalid_token", resource_metadata="https://a.example/meta"',
        { resourceMetadata: "https://a.example/meta", scope: undefined },
      ],
      [
        "a parameter name inside another parameter's quoted text",
        'Bearer error_description="resource_metadata=x, scope=y"',
        { resourceMetadata: undefined, scope: undefined },
      ],
      [
        "unquoted values and mixed case names",
        "Bearer Resource_Metadata=https://a.example/meta, SCOPE=read",
        { resourceMetadata: "https://a.example/meta", scope: "read" },
      ],
      [
        "an escaped quote in a quoted value",
        'Bearer scope="a\\"b"',
        { resourceMetadata: undefined, scope: 'a"b' },
      ],
      [
        "an unquoted address that holds an equals sign",
        "Bearer resource_metadata=https://a.example/meta?x=1",
        { resourceMetadata: "https://a.example/meta?x=1", scope: undefined },
      ],
      ["no header", undefined, { resourceMetadata: undefined, scope: undefined }],
    ];
    for (const [name, header, expected] of cases) {
      expect(parseBearerChallenge(header), name).toEqual(expected);
    }
  });

  it("reads no challenge from a header over 8 KiB, and a hostile 64 KiB header in a few milliseconds", () => {
    const tooLong = `Bearer scope="read", ${"a".repeat(8 * 1024)}`;
    expect(parseBearerChallenge(tooLong)).toEqual({
      resourceMetadata: undefined,
      scope: undefined,
    });

    // Shapes that make a backtracking pattern run in quadratic time.
    for (const hostile of [
      `Bearer ${"a".repeat(8000)}"=`,
      `Bearer ${"a=".repeat(4000)}"`,
      `Bearer ${' a "'.repeat(2000)}`,
      `Bearer x="${"\\".repeat(8000)}`,
    ]) {
      const started = performance.now();
      parseBearerChallenge(hostile);
      expect(performance.now() - started).toBeLessThan(50);
    }
  });
});

describe("discoverAuthorization", () => {
  it("discovers endpoints, resource, scopes, auth methods, flags, and Bearer challenge overrides", async () => {
    const full = await discover({
      [`GET ${PRM_URL}`]: { ...PRM, scopes_supported: ["read", 3, "write"] },
      [`GET ${AS_URL}`]: AS,
    });
    expect(full.outcome).toMatchObject({
      _tag: "Success",
      success: {
        issuer: ISSUER,
        authorizationEndpoint: `${ISSUER}/authorize`,
        tokenEndpoint: `${ISSUER}/token`,
        registrationEndpoint: `${ISSUER}/register`,
        resource: SERVER,
        scope: "read write",
        sendsIssuer: true,
        grantTypesSupported: undefined,
        tokenEndpointAuthMethods: ["none", "client_secret_post"],
      },
    });

    for (const flag of [undefined, "true"]) {
      const { outcome } = await discover({
        [`GET ${PRM_URL}`]: PRM,
        [`GET ${AS_URL}`]: {
          ...leaveOut(AS, "registration_endpoint"),
          authorization_response_iss_parameter_supported: flag,
        },
      });
      expect(outcome, String(flag)).toMatchObject({
        success: { sendsIssuer: false, registrationEndpoint: undefined },
      });
    }

    const challenged = await discover({
      [`POST ${SERVER}`]: new Response(null, {
        status: 401,
        headers: {
          "www-authenticate": `Bearer resource_metadata="https://mcp.example.com/meta", scope="admin"`,
        },
      }),
      "GET https://mcp.example.com/meta": { ...PRM, scopes_supported: ["read"] },
      [`GET ${AS_URL}`]: AS,
    });
    expect(challenged.outcome).toMatchObject({ success: { scope: "admin" } });
    expect(challenged.web.metadataRequests[0]).toBe("https://mcp.example.com/meta");

    const omitted = await discover({
      [`GET ${PRM_URL}`]: PRM,
      [`GET ${AS_URL}`]: leaveOut(
        leaveOut(AS, "grant_types_supported"),
        "token_endpoint_auth_methods_supported",
      ),
    });
    expect(omitted.outcome).toMatchObject({
      _tag: "Success",
      success: { grantTypesSupported: undefined, tokenEndpointAuthMethods: undefined },
    });

    const listed = await discover({
      [`GET ${PRM_URL}`]: PRM,
      [`GET ${AS_URL}`]: {
        ...AS,
        grant_types_supported: ["authorization_code", 1],
        token_endpoint_auth_methods_supported: ["client_secret_basic", 4],
      },
    });
    expect(listed.outcome).toMatchObject({
      _tag: "Success",
      success: {
        grantTypesSupported: ["authorization_code"],
        tokenEndpointAuthMethods: ["client_secret_basic"],
      },
    });
  });

  it("probes protected resource and authorization server well-known metadata URLs in order", async () => {
    const prmCases: ReadonlyArray<readonly [string, string, ReadonlyArray<string>]> = [
      [
        "a server with a path and a query, path first",
        "https://mcp.example.com/a/mcp?k=1#top",
        [
          "https://mcp.example.com/.well-known/oauth-protected-resource/a/mcp?k=1",
          "https://mcp.example.com/.well-known/oauth-protected-resource",
        ],
      ],
      [
        "a server with a query and no path, the query first",
        "https://mcp.example.com/?tenant=1",
        [
          "https://mcp.example.com/.well-known/oauth-protected-resource?tenant=1",
          "https://mcp.example.com/.well-known/oauth-protected-resource",
        ],
      ],
      [
        "a server with no path, once",
        "https://mcp.example.com",
        ["https://mcp.example.com/.well-known/oauth-protected-resource"],
      ],
    ];
    for (const [name, server, expected] of prmCases) {
      const { outcome, web } = await discover({}, server);
      expect(outcome, name).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "AuthorizationUnsupported", message: "it publishes no OAuth metadata" },
      });
      expect(web.metadataRequests, name).toEqual(expected);
    }

    const asCases: ReadonlyArray<readonly [string, string, ReadonlyArray<string>]> = [
      [
        "an issuer with no path, in the two forms",
        ISSUER,
        [
          `${ISSUER}/.well-known/oauth-authorization-server`,
          `${ISSUER}/.well-known/openid-configuration`,
        ],
      ],
      [
        "an issuer with a path, in the three forms",
        `${ISSUER}/tenant/`,
        [
          `${ISSUER}/.well-known/oauth-authorization-server/tenant`,
          `${ISSUER}/.well-known/openid-configuration/tenant`,
          `${ISSUER}/tenant/.well-known/openid-configuration`,
        ],
      ],
    ];
    for (const [name, issuer, expected] of asCases) {
      const { outcome, web } = await discover({
        [`GET ${PRM_URL}`]: { resource: SERVER, authorization_servers: [issuer] },
      });
      expect(outcome, name).toMatchObject({ failure: { _tag: "AuthorizationUnreadable" } });
      expect(failureMessage(outcome), name).toContain("is not there");
      expect(web.metadataRequests.slice(1), name).toEqual(expected);
    }
  });

  it("accepts valid resource identifiers at the origin, parent paths, URL-normalized forms, and without query", async () => {
    const atOrigin = await discover(
      {
        "GET https://mcp.example.com/.well-known/oauth-protected-resource": {
          resource: "https://mcp.example.com/",
          authorization_servers: [ISSUER],
        },
        [`GET ${AS_URL}`]: AS,
      },
      "https://mcp.example.com/a/mcp",
    );
    expect(atOrigin.outcome).toMatchObject({ success: { resource: "https://mcp.example.com/" } });

    const normalized = await discover(
      {
        "GET https://mcp.example.com/.well-known/oauth-protected-resource": {
          resource: "https://mcp.example.com",
          authorization_servers: [ISSUER],
        },
        [`GET ${AS_URL}`]: AS,
      },
      "https://mcp.example.com",
    );
    expect(normalized.outcome).toMatchObject({ _tag: "Success" });

    // Slack's server at https://mcp.slack.com/mcp points its challenge at the origin metadata.
    const challengedOrigin = await discover({
      [`POST ${SERVER}`]: new Response(null, {
        status: 401,
        headers: {
          "www-authenticate": `Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource"`,
        },
      }),
      "GET https://mcp.example.com/.well-known/oauth-protected-resource": {
        resource: "https://mcp.example.com",
        authorization_servers: [ISSUER],
      },
      [`GET ${AS_URL}`]: AS,
    });
    expect(challengedOrigin.outcome).toMatchObject({
      success: { resource: "https://mcp.example.com" },
    });

    const server = "https://mcp.example.com/a/mcp?k=1";
    for (const [name, resource] of [
      ["the origin", "https://mcp.example.com/"],
      ["a parent path", "https://mcp.example.com/a"],
      ["a parent path with a trailing slash", "https://mcp.example.com/a/"],
      ["the server's address without its query", "https://mcp.example.com/a/mcp"],
    ] as const) {
      const { outcome } = await discover(
        {
          "GET https://mcp.example.com/.well-known/oauth-protected-resource/a/mcp?k=1": {
            resource,
            authorization_servers: [ISSUER],
          },
          [`GET ${AS_URL}`]: AS,
        },
        server,
      );
      expect(outcome, name).toMatchObject({ success: { resource } });
    }
  });

  it("refuses invalid protected resource and authorization server metadata, redirects, bad bodies, and server errors", async () => {
    const badPrms: ReadonlyArray<readonly [string, StubAnswer]> = [
      ["another address", { ...PRM, resource: "https://evil.example/mcp" }],
      ["a sibling path", { ...PRM, resource: "https://mcp.example.com/other/mcp" }],
      [
        "a path that is a prefix but not a whole segment",
        { ...PRM, resource: "https://mcp.example.com/mc" },
      ],
      ["a path below the server's", { ...PRM, resource: `${SERVER}/tools` }],
      ["another port", { ...PRM, resource: "https://mcp.example.com:8443/mcp" }],
      ["another scheme", { ...PRM, resource: "http://mcp.example.com/mcp" }],
      ["a fragment", { ...PRM, resource: `${SERVER}#x` }],
      ["a query that the server's address lacks", { ...PRM, resource: `${SERVER}?k=1` }],
      ["a query on a parent path", { ...PRM, resource: "https://mcp.example.com/?k=1" }],
      ["no resource", leaveOut(PRM, "resource")],
      ["an address that is not one", { ...PRM, resource: "nope" }],
      ["no authorization server", { ...PRM, authorization_servers: [] }],
      ["a first authorization server that is not text", { ...PRM, authorization_servers: [7] }],
      ["a body that is not an object", "text"],
    ];
    for (const [name, prm] of badPrms) {
      expect(await discoveryFailure(prm, AS), `PRM: ${name}`).toBe("AuthorizationUnreadable");
    }

    const mismatchedQuery = await discover(
      {
        [`GET ${PRM_URL}?k=1`]: { ...PRM, resource: `${SERVER}?k=2` },
        [`GET ${AS_URL}`]: AS,
      },
      `${SERVER}?k=1`,
    );
    expect(mismatchedQuery.outcome).toMatchObject({ failure: { _tag: "AuthorizationUnreadable" } });

    const badAs: ReadonlyArray<readonly [string, StubAnswer]> = [
      ["another issuer", { ...AS, issuer: "https://evil.example" }],
      ["no token endpoint", leaveOut(AS, "token_endpoint")],
      ["a token endpoint on http", { ...AS, token_endpoint: "http://auth.example.com/token" }],
      ["a file address as an endpoint", { ...AS, token_endpoint: "file:///etc/passwd" }],
      [
        "an authorization endpoint with a user name",
        { ...AS, authorization_endpoint: "https://u@auth.example.com/a" },
      ],
      [
        "a registration endpoint on http",
        { ...AS, registration_endpoint: "http://auth.example.com/register" },
      ],
      ["a body that is not an object", 3],
    ];
    for (const [name, as] of badAs) {
      expect(await discoveryFailure(PRM, as), `AS: ${name}`).toBe("AuthorizationUnreadable");
    }

    const issuerWithQuery = `${ISSUER}?a=1`;
    const queryIssuer = await discover({
      [`GET ${PRM_URL}`]: { ...PRM, authorization_servers: [issuerWithQuery] },
      [`GET ${ISSUER}/.well-known/oauth-authorization-server`]: { ...AS, issuer: issuerWithQuery },
    });
    expect(queryIssuer.outcome).toMatchObject({ failure: { _tag: "AuthorizationUnreadable" } });

    const notJson = await discover({ [`GET ${PRM_URL}`]: new Response("<html>no</html>") });
    const tooLarge = await discover({
      [`GET ${PRM_URL}`]: new Response("x".repeat(1024 * 1024 + 1)),
    });
    expect(notJson.outcome).toMatchObject({ failure: { _tag: "AuthorizationUnreadable" } });
    expect(failureMessage(tooLarge.outcome)).toContain("more than 1048576 bytes");

    const redirect = await discover({
      [`GET ${PRM_URL}`]: new Response(null, {
        status: 302,
        headers: { location: "https://elsewhere.example/" },
      }),
    });
    const failing = await discover({ [`GET ${PRM_URL}`]: new Response(null, { status: 503 }) });
    expect(failureMessage(redirect.outcome)).toContain("redirect");
    expect(failing.outcome).toMatchObject({ failure: { _tag: "AuthorizationUnreadable" } });
    expect(redirect.web.metadataRequests).toEqual([PRM_URL]);
  });

  it("reports unsupported when the authorization server lacks required PKCE, response, grant, or auth methods", async () => {
    const unsupportedCases: ReadonlyArray<readonly [string, StubAnswer]> = [
      ["no PKCE methods", leaveOut(AS, "code_challenge_methods_supported")],
      ["only the plain PKCE method", { ...AS, code_challenge_methods_supported: ["plain"] }],
      ["no code response type", { ...AS, response_types_supported: ["token"] }],
      [
        "no authorization_code grant type",
        { ...AS, grant_types_supported: ["client_credentials"] },
      ],
      [
        "explicitly empty client auth methods",
        { ...AS, token_endpoint_auth_methods_supported: [] },
      ],
      [
        "only unsupported client auth methods",
        { ...AS, token_endpoint_auth_methods_supported: ["private_key_jwt"] },
      ],
    ];
    for (const [name, as] of unsupportedCases) {
      expect(await discoveryFailure(PRM, as), name).toBe("AuthorizationUnsupported");
    }
  });

  it("enforces http origin rules for an http MCP server and https issuers", async () => {
    const HTTP_SERVER = "http://127.0.0.1:9/mcp";
    const HTTP_ISSUER = "http://127.0.0.1:9";
    const httpAs = {
      ...AS,
      issuer: HTTP_ISSUER,
      authorization_endpoint: `${HTTP_ISSUER}/authorize`,
      token_endpoint: `${HTTP_ISSUER}/token`,
      registration_endpoint: `${HTTP_ISSUER}/register`,
    };
    const answers = (as: StubAnswer, issuer = HTTP_ISSUER): Answers => ({
      "GET http://127.0.0.1:9/.well-known/oauth-protected-resource/mcp": {
        resource: HTTP_SERVER,
        authorization_servers: [issuer],
      },
      [`GET ${issuer}/.well-known/oauth-authorization-server`]: as,
    });

    const sameOrigin = await discover(answers(httpAs), HTTP_SERVER);
    expect(sameOrigin.outcome).toMatchObject({
      success: { tokenEndpoint: `${HTTP_ISSUER}/token` },
    });

    for (const [name, issuer] of [
      ["another port", "http://127.0.0.1:77"],
      ["another host", "http://127.0.0.2:9"],
    ] as const) {
      const as = {
        ...AS,
        issuer,
        authorization_endpoint: `${issuer}/a`,
        token_endpoint: `${issuer}/t`,
        registration_endpoint: `${issuer}/r`,
      };
      const { outcome } = await discover(answers(as, issuer), HTTP_SERVER);
      expect(outcome, name).toMatchObject({
        failure: {
          message: "the authorization server is http, and only the MCP server's own origin may be",
        },
      });
    }

    for (const key of ["authorization_endpoint", "token_endpoint", "registration_endpoint"]) {
      const { outcome } = await discover(
        {
          "GET http://127.0.0.1:9/.well-known/oauth-protected-resource/mcp": {
            resource: HTTP_SERVER,
            authorization_servers: [ISSUER],
          },
          [`GET ${AS_URL}`]: { ...AS, [key]: "http://127.0.0.1:9/endpoint" },
        },
        HTTP_SERVER,
      );
      expect(failureMessage(outcome), key).toContain("but its authorization server is https");
    }
  });
});

describe("registerClient", () => {
  const AUTHORIZATION: DiscoveredAuthorization = {
    issuer: ISSUER,
    authorizationEndpoint: `${ISSUER}/authorize`,
    tokenEndpoint: `${ISSUER}/token`,
    registrationEndpoint: `${ISSUER}/register`,
    sendsIssuer: false,
    grantTypesSupported: ["authorization_code", "refresh_token"],
    tokenEndpointAuthMethods: ["none", "client_secret_post"],
    resource: SERVER,
    scope: undefined,
  };
  const registerWithWeb = async (
    answer: RegistrationAnswerInput,
    authorization = AUTHORIZATION,
    redirectUri = REDIRECT_URI,
  ) => {
    const web = stubWeb({ [`POST ${ISSUER}/register`]: answer });
    const outcome = await web.run(registerClient(authorization, redirectUri));
    return { outcome, web };
  };
  const register = (
    answer: RegistrationAnswerInput,
    authorization = AUTHORIZATION,
    redirectUri = REDIRECT_URI,
  ) => registerWithWeb(answer, authorization, redirectUri).then(({ outcome }) => outcome);

  it("sends the attempt's exact redirectUri and native application_type, omitting discovered scope", async () => {
    const { outcome, web } = await registerWithWeb(
      { client_id: "c1" },
      { ...AUTHORIZATION, scope: "read write" },
      REDIRECT_URI,
    );
    expect(outcome).toMatchObject({ _tag: "Success" });
    expect(web.postedBodies).toEqual([
      {
        client_name: "Hercule",
        redirect_uris: [REDIRECT_URI],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        application_type: "native",
      },
    ]);
  });

  it("tries public PKCE first even when none is omitted from metadata (Keycloak/Auth0)", async () => {
    const { outcome, web } = await registerWithWeb(
      { client_id: "c1", token_endpoint_auth_method: "none" },
      {
        ...AUTHORIZATION,
        tokenEndpointAuthMethods: ["client_secret_basic", "client_secret_post"],
      },
    );

    expect(outcome).toMatchObject({
      _tag: "Success",
      success: { clientId: "c1", authMethod: "none" },
    });
    expect(web.postedBodies).toHaveLength(1);
    expect(web.postedBodies[0]).toMatchObject({ token_endpoint_auth_method: "none" });
  });

  it("falls back on HTTP 400 invalid_client_metadata to confidential auth and authorization_code-only grants", async () => {
    const basicOnly = await registerWithWeb(
      (body) =>
        body?.token_endpoint_auth_method === "client_secret_basic"
          ? {
              client_id: "c1",
              client_secret: "s",
              token_endpoint_auth_method: "client_secret_basic",
            }
          : new Response(JSON.stringify({ error: "invalid_client_metadata" }), { status: 400 }),
      { ...AUTHORIZATION, tokenEndpointAuthMethods: ["client_secret_basic"] },
    );
    expect(basicOnly.outcome).toMatchObject({
      _tag: "Success",
      success: { clientId: "c1", clientSecret: "s", authMethod: "client_secret_basic" },
    });
    expect(
      basicOnly.web.postedBodies.map((body) => ({
        authMethod: body.token_endpoint_auth_method,
        grantTypes: body.grant_types,
      })),
    ).toEqual([
      { authMethod: "none", grantTypes: ["authorization_code", "refresh_token"] },
      { authMethod: "client_secret_basic", grantTypes: ["authorization_code", "refresh_token"] },
    ]);

    const prefersPost = await registerWithWeb(
      (body) =>
        body?.token_endpoint_auth_method === "none"
          ? new Response(JSON.stringify({ error: "invalid_client_metadata" }), { status: 400 })
          : {
              client_id: "c2",
              client_secret: "s",
              token_endpoint_auth_method: body?.token_endpoint_auth_method,
            },
      {
        ...AUTHORIZATION,
        tokenEndpointAuthMethods: ["client_secret_basic", "client_secret_post"],
      },
    );
    expect(prefersPost.outcome).toMatchObject({
      _tag: "Success",
      success: { authMethod: "client_secret_post" },
    });

    const authCodeOnly = await registerWithWeb(
      (body) =>
        Array.isArray(body?.grant_types) && body.grant_types.includes("refresh_token")
          ? new Response(JSON.stringify({ error: "invalid_client_metadata" }), { status: 400 })
          : { client_id: "c3" },
      { ...AUTHORIZATION, grantTypesSupported: ["authorization_code"] },
    );
    expect(authCodeOnly.outcome).toMatchObject({
      _tag: "Success",
      success: { clientId: "c3", authMethod: "none" },
    });
    expect(authCodeOnly.web.postedBodies.map((body) => body.grant_types)).toEqual([
      ["authorization_code", "refresh_token"],
      ["authorization_code"],
    ]);

    const omittedMetadataDefaults = await registerWithWeb(
      (body) =>
        body?.token_endpoint_auth_method === "client_secret_basic" &&
        Array.isArray(body?.grant_types) &&
        body.grant_types.length === 1
          ? { client_id: "c4", client_secret: "s" }
          : new Response(JSON.stringify({ error: "invalid_client_metadata" }), { status: 400 }),
      {
        ...AUTHORIZATION,
        grantTypesSupported: undefined,
        tokenEndpointAuthMethods: undefined,
      },
    );
    expect(omittedMetadataDefaults.outcome).toMatchObject({
      _tag: "Success",
      success: { clientId: "c4", clientSecret: "s", authMethod: "client_secret_basic" },
    });
    expect(
      omittedMetadataDefaults.web.postedBodies.map((body) => ({
        authMethod: body.token_endpoint_auth_method,
        grantTypes: body.grant_types,
      })),
    ).toEqual([
      { authMethod: "none", grantTypes: ["authorization_code", "refresh_token"] },
      { authMethod: "client_secret_basic", grantTypes: ["authorization_code", "refresh_token"] },
      { authMethod: "none", grantTypes: ["authorization_code"] },
      { authMethod: "client_secret_basic", grantTypes: ["authorization_code"] },
    ]);
  });

  it("does not retry non-metadata errors and refuses unsupported auth methods or missing endpoints", async () => {
    for (const [name, response] of [
      [
        "400 invalid_redirect_uri",
        new Response(JSON.stringify({ error: "invalid_redirect_uri" }), { status: 400 }),
      ],
      ["401 Unauthorized", new Response("denied", { status: 401 })],
      ["403 Forbidden", new Response("denied", { status: 403 })],
    ] as const) {
      const { outcome, web } = await registerWithWeb(response, {
        ...AUTHORIZATION,
        grantTypesSupported: ["authorization_code"],
        tokenEndpointAuthMethods: ["client_secret_basic"],
      });
      expect(outcome, name).toMatchObject({ failure: { _tag: "AuthorizationUnsupported" } });
      expect(web.postedBodies, name).toHaveLength(1);
    }

    for (const methods of [["private_key_jwt"], []] as const) {
      const { outcome, web } = await registerWithWeb(
        { client_id: "c1" },
        { ...AUTHORIZATION, tokenEndpointAuthMethods: methods },
      );
      expect(outcome, JSON.stringify(methods)).toMatchObject({
        failure: { _tag: "AuthorizationUnsupported" },
      });
      expect(web.requests, JSON.stringify(methods)).toEqual([]);
    }

    expect(
      await stubWeb({}).run(
        registerClient({ ...AUTHORIZATION, registrationEndpoint: undefined }, REDIRECT_URI),
      ),
    ).toMatchObject({ failure: { _tag: "AuthorizationUnsupported" } });
    expect(await register(new Response("no", { status: 400 }))).toMatchObject({
      failure: { _tag: "AuthorizationUnsupported" },
    });
    expect(await register(new Response("no", { status: 503 }))).toMatchObject({
      failure: { _tag: "AuthorizationUnreadable" },
    });
  });

  it("normalizes returned client auth methods, secrets, and echoed redirect_uris", async () => {
    expect(await register({ client_id: "c1" })).toMatchObject({
      success: { clientId: "c1", authMethod: "none" },
    });

    const publicWithSecret = await register({
      client_id: "c1",
      client_secret: "s",
      token_endpoint_auth_method: "none",
    });
    expect(publicWithSecret).toMatchObject({ success: { clientId: "c1", authMethod: "none" } });
    expect((publicWithSecret as { success: object }).success).not.toHaveProperty("clientSecret");

    expect(
      await register(
        { client_id: "c1", client_secret: "s", token_endpoint_auth_method: "client_secret_post" },
        { ...AUTHORIZATION, tokenEndpointAuthMethods: ["none", "client_secret_post"] },
      ),
    ).toMatchObject({ success: { clientSecret: "s", authMethod: "client_secret_post" } });

    const fallbackBasic = await registerWithWeb(
      (body) =>
        body?.token_endpoint_auth_method === "client_secret_basic"
          ? { client_id: "c2", client_secret: "s" }
          : new Response(JSON.stringify({ error: "invalid_client_metadata" }), { status: 400 }),
      { ...AUTHORIZATION, tokenEndpointAuthMethods: ["client_secret_basic"] },
    );
    expect(fallbackBasic.outcome).toMatchObject({
      _tag: "Success",
      success: { clientId: "c2", clientSecret: "s", authMethod: "client_secret_basic" },
    });

    expect(
      await register(
        { client_id: "c3", client_secret: "s" },
        { ...AUTHORIZATION, tokenEndpointAuthMethods: undefined },
      ),
    ).toMatchObject({ success: { clientSecret: "s", authMethod: "client_secret_basic" } });

    for (const [name, redirectUris] of [
      ["exact match", [REDIRECT_URI]],
      ["RFC 8252 portless loopback normalization", ["http://127.0.0.1/callback"]],
      ["exact match alongside other URIs", ["http://x.example/cb", REDIRECT_URI]],
    ] as const) {
      expect(await register({ client_id: "c1", redirect_uris: redirectUris }), name).toMatchObject({
        _tag: "Success",
      });
    }
  });

  it("refuses malformed or mismatched registration responses", async () => {
    const badAnswers: ReadonlyArray<readonly [string, RegistrationAnswerInput]> = [
      ["no client id", { client_secret: "s" }],
      ["an empty client id", { client_id: "" }],
      [
        "redirect addresses that lose the registered one",
        { client_id: "c1", redirect_uris: ["http://other.example/cb"] },
      ],
      [
        "a loopback redirect address with a different port",
        { client_id: "c1", redirect_uris: ["http://127.0.0.1:9999/callback"] },
      ],
      [
        "a loopback redirect address with a different path",
        { client_id: "c1", redirect_uris: ["http://127.0.0.1/other"] },
      ],
      [
        "a loopback redirect address with explicit port 80",
        { client_id: "c1", redirect_uris: ["http://127.0.0.1:80/callback"] },
      ],
      [
        "a loopback redirect address with user info and dot segments",
        { client_id: "c1", redirect_uris: ["http://user@127.0.0.1/extra/../callback"] },
      ],
      [
        "grant_types missing authorization_code",
        { client_id: "c1", grant_types: ["client_credentials"] },
      ],
      ["response_types missing code", { client_id: "c1", response_types: [] }],
      [
        "a method Hercule does not speak",
        { client_id: "c1", client_secret: "s", token_endpoint_auth_method: "private_key_jwt" },
      ],
      [
        "a method excluded by discovery",
        { client_id: "c1", client_secret: "s", token_endpoint_auth_method: "client_secret_basic" },
      ],
      [
        "a method that needs a secret, and no secret",
        { client_id: "c1", token_endpoint_auth_method: "client_secret_post" },
      ],
      ["a body that is not an object", undefined],
    ];
    for (const [name, answer] of badAnswers) {
      expect(
        await register(answer === undefined ? new Response("[]") : answer),
        name,
      ).toMatchObject({ failure: { _tag: "AuthorizationUnreadable" } });
    }

    const inferredExcluded = await register(
      { client_id: "c1", client_secret: "s" },
      { ...AUTHORIZATION, tokenEndpointAuthMethods: ["none"] },
    );
    expect(inferredExcluded).toMatchObject({ failure: { _tag: "AuthorizationUnreadable" } });

    const missingSecretAfterConfidential = await registerWithWeb(
      (body) =>
        body?.token_endpoint_auth_method === "client_secret_basic"
          ? { client_id: "c1" }
          : new Response(JSON.stringify({ error: "invalid_client_metadata" }), { status: 400 }),
      { ...AUTHORIZATION, tokenEndpointAuthMethods: ["client_secret_basic"] },
    );
    expect(missingSecretAfterConfidential.outcome).toMatchObject({
      failure: { _tag: "AuthorizationUnreadable" },
    });
  });

  it("retries independent auth-method and code-only fallbacks when metadata lists both none and confidential methods with refresh_token", async () => {
    const basicFallback = await registerWithWeb(
      (body) =>
        body?.token_endpoint_auth_method === "client_secret_basic"
          ? {
              client_id: "c1",
              client_secret: "s",
              token_endpoint_auth_method: "client_secret_basic",
            }
          : new Response(JSON.stringify({ error: "invalid_client_metadata" }), { status: 400 }),
      {
        ...AUTHORIZATION,
        grantTypesSupported: ["authorization_code", "refresh_token"],
        tokenEndpointAuthMethods: ["none", "client_secret_basic"],
      },
    );
    expect(basicFallback.outcome).toMatchObject({
      _tag: "Success",
      success: { clientId: "c1", clientSecret: "s", authMethod: "client_secret_basic" },
    });
    expect(
      basicFallback.web.postedBodies.map((body) => ({
        authMethod: body.token_endpoint_auth_method,
        grantTypes: body.grant_types,
      })),
    ).toEqual([
      { authMethod: "none", grantTypes: ["authorization_code", "refresh_token"] },
      { authMethod: "client_secret_basic", grantTypes: ["authorization_code", "refresh_token"] },
    ]);

    const codeOnlyFallback = await registerWithWeb(
      (body) =>
        Array.isArray(body?.grant_types) && body.grant_types.length === 1
          ? { client_id: "c2", token_endpoint_auth_method: "none" }
          : new Response(JSON.stringify({ error: "invalid_client_metadata" }), { status: 400 }),
      {
        ...AUTHORIZATION,
        grantTypesSupported: ["authorization_code", "refresh_token"],
        tokenEndpointAuthMethods: ["none", "client_secret_basic"],
      },
    );
    expect(codeOnlyFallback.outcome).toMatchObject({
      _tag: "Success",
      success: { clientId: "c2", authMethod: "none" },
    });
    expect(
      codeOnlyFallback.web.postedBodies.map((body) => ({
        authMethod: body.token_endpoint_auth_method,
        grantTypes: body.grant_types,
      })),
    ).toEqual([
      { authMethod: "none", grantTypes: ["authorization_code", "refresh_token"] },
      { authMethod: "client_secret_basic", grantTypes: ["authorization_code", "refresh_token"] },
      { authMethod: "none", grantTypes: ["authorization_code"] },
    ]);
  });
});

describe("buildAuthorizationUrl", () => {
  const request = {
    authorizationEndpoint: "https://auth.example.com/authorize?audience=mcp",
    clientId: "c 1",
    redirectUri: "http://127.0.0.1:50000/callback",
    codeChallenge: "challenge",
    state: "state",
    resource: "https://mcp.example.com/mcp",
    scope: "read write",
  };

  it("sets authorization code parameters, keeps endpoint query, omits absent scope, and overrides conflicting params", () => {
    const url = new URL(buildAuthorizationUrl(request));
    expect(`${url.origin}${url.pathname}`).toBe("https://auth.example.com/authorize");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      audience: "mcp",
      response_type: "code",
      client_id: "c 1",
      redirect_uri: "http://127.0.0.1:50000/callback",
      code_challenge: "challenge",
      code_challenge_method: "S256",
      state: "state",
      resource: "https://mcp.example.com/mcp",
      scope: "read write",
    });

    const withoutScope = new URL(buildAuthorizationUrl({ ...request, scope: undefined }));
    expect(withoutScope.searchParams.has("scope")).toBe(false);

    const overridden = new URL(
      buildAuthorizationUrl({
        ...request,
        authorizationEndpoint: "https://auth.example.com/authorize?state=evil&response_type=token",
      }),
    );
    expect(overridden.searchParams.getAll("state")).toEqual(["state"]);
    expect(overridden.searchParams.getAll("response_type")).toEqual(["code"]);
  });
});

describe("the body of an answer that discovery does not read", () => {
  /** How the test server answers: a body that never ends, or one that is a few bytes. */
  interface Answer {
    readonly status: number;
    readonly headers?: Record<string, string>;
    /** The size of each chunk of a body that never ends. A body with no `endless` is empty. */
    readonly endless?: number;
  }

  /**
   * Starts a server that answers a POST (the probe of the MCP server) and a
   * GET (a metadata request) as `answers` say, and records which endless
   * bodies the client cancelled.
   */
  const startServer = (answers: { readonly post: Answer; readonly get: Answer }) => {
    const cancelled = { post: false, get: false };
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request) => {
        const kind = request.method === "POST" ? "post" : "get";
        const { endless, ...init } = answers[kind];
        if (endless === undefined) return new Response(null, init);
        const chunk = new Uint8Array(endless);
        let timer: ReturnType<typeof setInterval> | undefined;
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(chunk);
              timer = setInterval(() => controller.enqueue(chunk), 20);
            },
            cancel() {
              cancelled[kind] = true;
              clearInterval(timer);
            },
          }),
          init,
        );
      },
    });
    return {
      cancelled,
      url: `http://127.0.0.1:${String(server.port)}/mcp`,
      stop: () => server.stop(true),
    };
  };

  /**
   * Waits until the server saw the body cancelled, and gives up after 300
   * milliseconds. A client that only gives up its connection later (when its
   * runtime notices, almost a second on Bun) fails this on purpose.
   */
  const waitForCancel = async (read: () => boolean): Promise<boolean> => {
    for (let waited = 0; waited < 300 && !read(); waited += 10) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return read();
  };

  const discover = (url: string) =>
    Effect.runPromise(
      Effect.flip(discoverAuthorization(url)).pipe(Effect.provide(FetchHttpClient.layer)),
    );

  it("cancels unread endless bodies for probe, redirect, server error, and oversize responses", async () => {
    const cases: ReadonlyArray<{
      readonly name: string;
      readonly answers: { readonly post: Answer; readonly get: Answer };
      readonly expectedTag: string;
      readonly kind: "post" | "get";
    }> = [
      {
        name: "probe",
        answers: { post: { status: 200, endless: 1 }, get: { status: 404 } },
        expectedTag: "AuthorizationUnsupported",
        kind: "post",
      },
      {
        name: "redirect",
        answers: {
          post: { status: 302, headers: { location: "http://127.0.0.1:1/elsewhere" }, endless: 1 },
          get: { status: 404 },
        },
        expectedTag: "AuthorizationUnreadable",
        kind: "post",
      },
      {
        name: "server error",
        answers: { post: { status: 503, endless: 1 }, get: { status: 404 } },
        expectedTag: "AuthorizationUnreadable",
        kind: "post",
      },
      {
        name: "body over the limit",
        answers: { post: { status: 401 }, get: { status: 200, endless: 1024 * 1024 + 1 } },
        expectedTag: "AuthorizationUnreadable",
        kind: "get",
      },
    ];
    for (const { name, answers, expectedTag, kind } of cases) {
      const server = startServer(answers);
      try {
        expect((await discover(server.url))._tag, name).toBe(expectedTag);
        expect(await waitForCancel(() => server.cancelled[kind]), name).toBe(true);
      } finally {
        await server.stop();
      }
    }
  });
});
