import { describe, expect, it } from "vitest";
import * as HttpApi from "effect/http-api/HttpApi";
import * as OpenApi from "effect/http-api/OpenApi";
import { api } from "./api";
import { ALL_GRANTS } from "./grants";
import { ALL_OPERATIONS, isOperationId, OPERATIONS, type OperationId } from "./operations";

/** Lists every endpoint in the declaration, with its id written the way the operation table writes it. */
const listDeclaredEndpoints = (): ReadonlyArray<{ id: string; method: string; path: string }> => {
  const found: Array<{ id: string; method: string; path: string }> = [];
  HttpApi.reflect(api, {
    onGroup: () => {},
    onEndpoint: ({ endpoint, group }) => {
      found.push({
        id: `${group.identifier}.${endpoint.identifier}`,
        method: endpoint.method,
        path: endpoint.path,
      });
    },
  });
  return found;
};

describe("the operation table", () => {
  it("requires only grants that exist in the vocabulary", () => {
    const markers = new Set(["unauthenticated", "setup-token", "authenticated"]);
    const grants = new Set<string>(ALL_GRANTS);
    for (const operation of ALL_OPERATIONS) {
      if (markers.has(operation.requires)) continue;
      expect(grants, `${operation.id} requires ${operation.requires}`).toContain(
        operation.requires,
      );
    }
  });

  it("routes every operation under the versioned prefix", () => {
    for (const operation of ALL_OPERATIONS) {
      expect(operation.path.startsWith("/api/v1/"), operation.id).toBe(true);
    }
  });

  it("spells every method in capitals", () => {
    // A browser puts a call's method in capitals when it is DELETE, GET, HEAD,
    // OPTIONS, POST or PUT in any case, and sends any other method, PATCH
    // included, as the client spells it. The controller's CORS answer and the
    // desktop app's connect check both take the methods from this table, and a
    // preflight's answer must list a method exactly as the browser sends it.
    // With every method in capitals, the browser sends each one as the table
    // spells it.
    for (const operation of ALL_OPERATIONS) {
      expect(operation.method, operation.id).toBe(operation.method.toUpperCase());
    }
  });

  it("gives no two operations the same method and path", () => {
    const seen = new Map<string, OperationId>();
    for (const operation of ALL_OPERATIONS) {
      const route = `${operation.method} ${operation.path}`;
      expect(seen.get(route), `${operation.id} collides on ${route}`).toBeUndefined();
      seen.set(route, operation.id);
    }
  });
});

describe("the HttpApi declaration", () => {
  it("has exactly one endpoint per operation, on the route the table names", () => {
    const endpoints = listDeclaredEndpoints();
    expect(endpoints.length).toBe(ALL_OPERATIONS.length);

    for (const endpoint of endpoints) {
      expect(isOperationId(endpoint.id), `${endpoint.id} is not in the operation table`).toBe(true);
      if (!isOperationId(endpoint.id)) continue;
      const row = OPERATIONS[endpoint.id];
      expect({ method: endpoint.method, path: endpoint.path }).toEqual({
        method: row.method,
        path: row.path,
      });
    }

    const ids = new Set(endpoints.map((endpoint) => endpoint.id));
    for (const operation of ALL_OPERATIONS) {
      expect(ids, `${operation.id} has no endpoint`).toContain(operation.id);
    }
  });

  it("generates an OpenAPI document", () => {
    const document = OpenApi.fromApi(api);
    expect(Object.keys(document.paths).length).toBeGreaterThan(0);
  });

  it("documents the full schema of a workflow save's definition, although the request schema accepts any JSON value there", () => {
    /** The parts of a JSON Schema this test reads. */
    interface SchemaPart {
      readonly properties?: Record<string, SchemaPart>;
      readonly required?: ReadonlyArray<string>;
    }
    const create = OpenApi.fromApi(api).paths["/api/v1/workflows"]?.post as
      | { requestBody: { content: Record<string, { schema: SchemaPart }> } }
      | undefined;
    const definition =
      create?.requestBody.content["application/json"]?.schema.properties?.["definition"];
    expect(Object.keys(definition?.properties ?? {})).toEqual([
      "name",
      "description",
      "inputs",
      "triggers",
      "steps",
      "edges",
      "workspace",
    ]);
    expect(definition?.required).toEqual(["name", "steps"]);
  });
});
