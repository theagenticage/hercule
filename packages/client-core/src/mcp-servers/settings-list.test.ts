import { describe, expect, it } from "vitest";
import { buildProject } from "../threads/workspaces.testing";
import {
  buildMcpServerSettingsRows,
  buildUrlServerSettingsRows,
  describeNamingProjects,
} from "./settings-list";
import {
  CONNECTIONS,
  LINEAR,
  OFFERING_PLUGINS,
  SENTRY_HOBBY,
  SENTRY_HOBBY_CONNECTION,
  SENTRY_PLUGIN,
  buildConnection,
  buildServer,
} from "./testing";

const WEBSHOP = { ...buildProject("p-shop", "webshop"), mcpServerIds: ["s-hobby", "s-linear"] };
const BLOG = { ...buildProject("p-blog", "blog"), mcpServerIds: ["s-linear"] };

describe("buildMcpServerSettingsRows", () => {
  it("orders offered connections, represents off/on rows with projects, and omits unoffered connections", () => {
    const ordered = buildMcpServerSettingsRows({
      servers: [],
      connections: [...CONNECTIONS].reverse(),
      plugins: OFFERING_PLUGINS,
      projects: [],
    });
    expect(ordered.map((row) => [row.typeName, row.connection.label])).toEqual([
      ["Linear", "acme"],
      ["Sentry", "hobby"],
      ["Sentry", "work"],
    ]);

    const [offLinear] = buildMcpServerSettingsRows({
      servers: [],
      connections: CONNECTIONS,
      plugins: OFFERING_PLUGINS,
      projects: [WEBSHOP],
    });
    expect(offLinear).toMatchObject({
      view: null,
      name: "linear",
      secondLine: "Linear Connection · switch it on to see its tools",
      statusWord: "off",
      projects: [],
    });

    const joined = buildMcpServerSettingsRows({
      servers: [SENTRY_HOBBY, LINEAR],
      connections: CONNECTIONS,
      plugins: OFFERING_PLUGINS,
      projects: [WEBSHOP, BLOG],
    });
    const hobby = joined.find((row) => row.connection.label === "hobby");
    const work = joined.find((row) => row.connection.label === "work");
    const linear = joined.find((row) => row.typeName === "Linear");
    expect(hobby?.view?.server.id).toBe("s-hobby");
    expect(hobby?.projects.map((project) => project.name)).toEqual(["webshop"]);
    expect(hobby?.secondLine).toBe("Sentry Connection · 2 tools");
    expect(work?.view).toBeNull();
    expect(linear?.projects.map((project) => project.name)).toEqual(["webshop", "blog"]);

    expect(
      buildMcpServerSettingsRows({
        servers: [],
        connections: [buildConnection("c-gh", "github/github", "octocat")],
        plugins: [SENTRY_PLUGIN],
        projects: [],
      }),
    ).toEqual([]);
  });

  it("decodes plugin offers once and builds views without re-searching connections", () => {
    let decoded = 0;
    const [contribution] = SENTRY_PLUGIN.contributions.filter(
      (each) => each.extensionPoint === "mcp-server",
    );
    const definition = { ...(contribution!.definition as object) };
    Object.defineProperty(definition, "displayName", {
      enumerable: true,
      get: () => {
        decoded += 1;
        return "Sentry";
      },
    });
    const counted = {
      ...SENTRY_PLUGIN,
      contributions: [{ ...contribution!, definition }],
    };

    const rows = buildMcpServerSettingsRows({
      servers: [SENTRY_HOBBY],
      connections: CONNECTIONS,
      plugins: [counted],
      projects: [],
    });
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.view !== null)?.view?.server.id).toBe("s-hobby");
    expect(decoded).toBe(1);

    let searches = 0;
    const connections = [...CONNECTIONS];
    connections.find = () => {
      searches += 1;
      return undefined;
    };
    const noSearchRows = buildMcpServerSettingsRows({
      servers: [SENTRY_HOBBY],
      connections,
      plugins: OFFERING_PLUGINS,
      projects: [],
    });
    const hobby = noSearchRows.find((row) => row.connection.label === "hobby");
    expect(searches).toBe(0);
    expect(hobby?.view).toMatchObject({ connection: SENTRY_HOBBY_CONNECTION, account: "hobby" });
    expect(hobby?.typeName).toBe(hobby?.view?.typeName);
  });
});

const urlServer = (id: string, name: string, url: string) =>
  buildServer(id, name, "", {
    source: { kind: "url", url, signIn: "none", signInOffered: null },
  });

describe("buildUrlServerSettingsRows and describeNamingProjects", () => {
  it("filters and orders URL servers by name then address, attaches projects, and handles empty results", () => {
    const ordered = buildUrlServerSettingsRows({
      servers: [
        SENTRY_HOBBY,
        urlServer("s-b2", "docs", "https://b.example.com/mcp"),
        urlServer("s-z", "zeta", "https://z.example.com/mcp"),
        urlServer("s-b1", "docs", "https://a.example.com/mcp"),
        LINEAR,
      ],
      projects: [],
    });
    expect(ordered.map((row) => row.view.server.id)).toEqual(["s-b1", "s-b2", "s-z"]);

    const docs = urlServer("s-docs", "docs", "https://docs.example.com/mcp");
    const [row] = buildUrlServerSettingsRows({
      servers: [docs, LINEAR],
      projects: [
        { ...buildProject("p-shop", "webshop"), mcpServerIds: ["s-docs", "s-linear"] },
        BLOG,
      ],
    });
    expect(row?.view).toMatchObject({
      pluginId: null,
      secondLine: "https://docs.example.com/mcp · 2 tools",
      statusWord: "ready",
    });
    expect(row?.projects.map((project) => project.name)).toEqual(["webshop"]);

    expect(buildUrlServerSettingsRows({ servers: [SENTRY_HOBBY], projects: [WEBSHOP] })).toEqual(
      [],
    );
  });

  it("formats naming projects as none, tiles (1-2), or count with tooltip (3+)", () => {
    const names = ["a", "b", "c"].map((name) => buildProject(`p-${name}`, name));
    expect(describeNamingProjects([])).toEqual({ kind: "none", text: "None" });
    expect(describeNamingProjects(names.slice(0, 2))).toEqual({
      kind: "tiles",
      projects: names.slice(0, 2),
    });
    expect(describeNamingProjects(names)).toEqual({
      kind: "count",
      text: "3 projects",
      tooltip: "a, b and c",
    });
  });
});
