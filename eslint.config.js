import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";
import reactHooks from "eslint-plugin-react-hooks";
import prettier from "eslint-config-prettier/flat";
import css from "@eslint/css";
import { transitionProperties } from "./apps/desktop/scripts/eslint-transition-rule.ts";

/** Imports banned everywhere, each one encoding a spec or ADR rule. */
const bannedEverywhere = [
  {
    name: "zod",
    message: "Effect Schema is the only schema language in Hercule (ADR 0031).",
  },
  {
    name: "cluster",
    message: "cluster.fork() is broken under `bun build --compile` (spec 15 section 11).",
  },
  {
    name: "node:cluster",
    message: "cluster.fork() is broken under `bun build --compile` (spec 15 section 11).",
  },
];

/**
 * `fork()` is broken under `bun build --compile` (spec 15 section 11), and no
 * import form of it can be banned reliably: a default import reaches it as
 * `cp.fork`. So the module itself is banned. Role code starts another process
 * only through `packages/hercule/src/spawn.ts`, the one role file allowed to
 * import it. Tooling and test harnesses that never ship inside the binary are
 * exempt; the exemption block below lists them.
 */
const childProcessMessage =
  "Use spawnOwnBinary() from @hercule/hercule; fork() is broken under `bun build --compile` (spec 15 section 11).";

const bannedChildProcess = ["child_process", "node:child_process"].map((name) => ({
  name,
  message: childProcessMessage,
}));

/** `no-restricted-imports` sees static imports only; these are the other two forms. */
const bannedChildProcessCalls = [
  {
    selector: "ImportExpression[source.value=/^(node:)?child_process$/]",
    message: childProcessMessage,
  },
  {
    selector: "CallExpression[callee.name='require'][arguments.0.value=/^(node:)?child_process$/]",
    message: childProcessMessage,
  },
];

/**
 * Effect compiles a schema into a parser the first time it decodes, encodes or
 * checks with it, and keeps that parser in a `WeakMap` keyed by the schema
 * object. So `Schema.decodeUnknownEffect(ModuleSchema)` inside a function is
 * cheap: the schema is one object and is compiled once. A schema built in the
 * call, such as `Schema.decodeUnknownEffect(Schema.fromJsonString(X))(text)`,
 * is a new object on every call and is compiled again each time. This selector
 * matches a call to a function of Effect's Schema module that parses a value
 * with a schema, whose first argument is itself a call, inside any function
 * (declaration, expression, generator or arrow). Those functions are:
 * - `decode` and `encode`, each with an optional `Unknown`, and each ending in
 *   `Effect`, `Exit`, `Option`, `Promise`, `Result` or `Sync`
 *   (`decodeUnknownEffect`, `encodeSync`, ...)
 * - `is` and `asserts`
 *
 * Builders such as `decodeTo`, `encodeTo`, `decode`, `encode` and `encodeKeys`
 * are not matched: they build a new schema and compile nothing, so using them
 * inside a function is no worse than any other schema builder.
 * Every file imports Effect's Schema module under the name `Schema`, so the
 * callee is matched by that name.
 */
const inlineSchemaCalls = [
  {
    selector:
      ":function CallExpression[callee.object.name='Schema'][callee.property.name=/^(is|asserts|(decode|encode)(Unknown)?(Effect|Exit|Option|Promise|Result|Sync))$/][arguments.0.type='CallExpression']",
    message:
      "This builds a new schema on every call, and Effect compiles it again each time. Build the schema once at module level and use that.",
  },
];

/** What the browser packages may not import, on top of the bans everywhere. */
const noEffectMessage =
  "The React codebase writes no Effect code; go through @hercule/contract or @hercule/client-core (spec 14).";

const bannedInTheBrowser = [
  ...bannedEverywhere,
  ...bannedChildProcess,
  { name: "effect", message: noEffectMessage },
];

const effectPattern = { group: ["effect/*"], message: noEffectMessage };

/**
 * A `-` file is local to its own folder, so `./-name` is the only way to reach
 * one: the patterns cover every specifier that climbs out of a folder or
 * descends into one to get at it.
 */
const routeLocalPattern = {
  group: ["../**/-*", "./*/**/-*", "**/routes/-*", "**/routes/**/-*"],
  message:
    "A `-` route file is local to its own folder and is imported only as `./-name`. Shared presentation goes in the app's screens/ folder, generic presentation in @hercule/ui.",
};

/** The shell is the frame; a screen imports presentation, not the frame. */
const shellPattern = {
  group: ["**/shell", "**/shell/*"],
  message:
    "Screens import presentation from @hercule/ui or the app's screens/ folder, never from the shell. Only a layout route mounts the shell.",
};

/** The folder of the workflow editor, the one module that holds its libraries. */
const workflowEditor = "apps/web/src/screens/workflow-editor";

/**
 * The selectors of a dynamic `import()` whose source matches a regular
 * expression: a source written as a string, and a source written as a
 * template literal, whose text before its first `${}` is matched.
 * `no-restricted-imports` sees static imports only, so a fence also rejects
 * an `import()` that matches these selectors. A regular expression here writes a slash as `\x2F`,
 * because the selector syntax ends a regular expression at a slash.
 */
const buildImportCalls = (source, message) => [
  { selector: `ImportExpression[source.value=${source}]`, message },
  { selector: `ImportExpression[source.quasis.0.value.raw=${source}]`, message },
];

/**
 * Each library that draws or edits a workflow sits behind a facade, so that
 * it can be replaced there without a change anywhere else. A fence rejects an
 * import of the library's packages everywhere but in its facade, in a static
 * import and in a dynamic `import()` alike. The fence of the copy of T3 Code's
 * ACP client, further down, is held the same way.
 */
const fenceLibrary = (scopes, message) => ({
  pattern: { group: scopes.map((scope) => `${scope}/*`), message },
  calls: buildImportCalls(`/^(${scopes.join("|")})\\x2F/`, message),
});
const codeMirrorFence = fenceLibrary(
  ["@codemirror", "@lezer"],
  `The editor library is imported only in ${workflowEditor}/text-editor/, so that it can be replaced there alone. Use the TextEditor of that folder.`,
);
const reactFlowFence = fenceLibrary(
  ["@xyflow"],
  `The graph library is imported only in ${workflowEditor}/graph-view/, so that it can be replaced there alone. Use the GraphView of that folder.`,
);
/** The one file that imports the layout engine, which both apps draw workflow graphs with. */
const graphLayout = "packages/client-core/src/graph-layout.ts";
const dagreFence = fenceLibrary(
  ["@dagrejs"],
  `The layout engine is imported only in ${graphLayout}, so that it can be replaced there alone. Use computeGraphLayout from @hercule/client-core/graph-layout.`,
);
/**
 * The ACP client of `packages/acp` is a copy of T3 Code's, replaced as a whole
 * on every sync, so its API can change under us. Only `src/connection.ts`
 * imports the copy and turns what it returns into the package's own types.
 * Everyone else, tests of the package included, imports `@hercule/acp`, and
 * `@hercule/acp/testing` for the fake harness. The fence matches the text of
 * the specifier, so a relative path, an absolute path and a path through
 * `node_modules` are all refused, and so is an import of a type. It also
 * refuses every other subpath of `@hercule/acp`, which would reach the copy
 * through the package.
 */
const acpFenceMessage =
  "The copy of T3 Code's ACP client is imported only in packages/acp/src/connection.ts, so that a sync with T3 Code can break that one file and nothing else learns the library's types. Import from @hercule/acp, and from @hercule/acp/testing for the fake harness; export from the package's index.ts what you need.";
const acpFenceSpecifiers = "vendor/effect-acp|^@hercule/acp/(?!testing$)";
const acpFenceSource = `/${acpFenceSpecifiers.replaceAll("/", "\\x2F")}/`;
const acpFence = {
  pattern: { regex: acpFenceSpecifiers, message: acpFenceMessage },
  calls: [
    ...buildImportCalls(acpFenceSource, acpFenceMessage),
    {
      selector: `CallExpression[callee.name='require'][arguments.0.value=${acpFenceSource}]`,
      message: acpFenceMessage,
    },
    {
      selector: `TSImportType[source.value=${acpFenceSource}]`,
      message: acpFenceMessage,
    },
  ],
};

/**
 * The syntax highlighter of both apps is one large module, loaded lazily
 * through the store beside it (`@hercule/client-core/syntax`). A static
 * import anywhere else would put it in that file's chunk, maybe the first
 * screen's, and a namespace `import()` would keep the library's bundled
 * colour themes, which neither app uses. So the fence refuses every import of
 * the package outside its facade, and every `import()` of it, the facade's
 * own included.
 */
const syntaxHighlighter = "packages/client-core/src/syntax/highlighter.ts";
const highlightsFenceMessage = `@pierre/highlights is imported only in ${syntaxHighlighter}, by name and statically. Colour a code block with readSyntaxRuns from @hercule/client-core/syntax, through the app's useSyntaxRuns.`;
const highlightsFence = {
  pattern: {
    group: ["@pierre/highlights", "@pierre/highlights/*"],
    message: highlightsFenceMessage,
  },
  calls: buildImportCalls("/^@pierre\\x2Fhighlights(\\x2F|$)/", highlightsFenceMessage),
};

/**
 * The facade imports the library by name: a namespace import keeps every
 * export, the bundled colour themes among them, in the highlighter's chunk.
 */
const highlightsNamespaceImport = {
  selector:
    "ImportDeclaration[source.value=/^@pierre\\x2Fhighlights(\\x2F|$)/] > ImportNamespaceSpecifier",
  message:
    "Import what you use from @pierre/highlights by name: a namespace import keeps the library's bundled colour themes in the highlighter's chunk.",
};

/**
 * Each app's diff library is imported only in its adapter, which builds the
 * options of every diff in one function. The library keeps one highlighter
 * for the whole page, and the first options that ask for one pick its
 * engine; the adapter always picks the highlights engine, the one the code
 * blocks use, where any other file could pick the library's default, a
 * Shiki the app does not ship. The adapter imports the library statically
 * and is itself loaded lazily, so the fence refuses every `import()` of it,
 * the adapter's own included.
 */
const diffView = "apps/desktop/src/renderer/screens/changes/diff-view.tsx";
const webDiffView = "apps/web/src/screens/changes/diff-view.tsx";
const diffsFenceMessage = `@pierre/diffs is imported only in ${diffView} and ${webDiffView}, statically. Draw a diff with the app's DiffView.`;
const diffsFence = {
  pattern: { group: ["@pierre/diffs", "@pierre/diffs/*"], message: diffsFenceMessage },
  calls: buildImportCalls("/^@pierre\\x2Fdiffs(\\x2F|$)/", diffsFenceMessage),
};
/**
 * The diff library's worker pool is refused everywhere, the adapter
 * included: the app tokenizes on the main thread and starts no worker (ADR
 * 0060).
 */
const diffsWorkerFenceMessage =
  "Neither app starts a worker: diffs are tokenized on the main thread (ADR 0060), so @pierre/diffs/worker is never imported.";
const diffsWorkerFence = {
  pattern: {
    group: ["@pierre/diffs/worker", "@pierre/diffs/worker/*"],
    message: diffsWorkerFenceMessage,
  },
  calls: buildImportCalls("/^@pierre\\x2Fdiffs\\x2Fworker/", diffsWorkerFenceMessage),
};

const libraryFences = [
  codeMirrorFence,
  reactFlowFence,
  dagreFence,
  acpFence,
  highlightsFence,
  diffsFence,
  diffsWorkerFence,
];
const libraryPatterns = libraryFences.map((fence) => fence.pattern);
const libraryCalls = libraryFences.flatMap((fence) => fence.calls);

/**
 * The rules of a facade: every ban of the base block, which a block's options
 * replace, except the fence of the library that this facade is the one file
 * to import.
 */
const buildFacadeRules = (facadeFence) => {
  const fences = libraryFences.filter((fence) => fence !== facadeFence);
  return {
    "no-restricted-imports": [
      "error",
      {
        paths: [...bannedEverywhere, ...bannedChildProcess],
        patterns: fences.map((fence) => fence.pattern),
      },
    ],
    "no-restricted-syntax": [
      "error",
      ...bannedChildProcessCalls,
      ...inlineSchemaCalls,
      ...fences.flatMap((fence) => fence.calls),
    ],
  };
};

const highlighterFacadeRules = buildFacadeRules(highlightsFence);

/** The workflow editor is one module: the rest of the app reaches it through its index only. */
const workflowEditorFenceMessage =
  "The workflow editor is reached through its folder's index only, so its insides can change without a change anywhere else. Import from the folder.";
const workflowEditorFencePattern = {
  group: ["**/workflow-editor/*"],
  message: workflowEditorFenceMessage,
};
const workflowEditorFenceCalls = buildImportCalls(
  "/workflow-editor\\x2F/",
  workflowEditorFenceMessage,
);

/**
 * The web app reads a workflow's YAML only through @hercule/client-core, so a
 * text is parsed once, and the same way the controller parses it.
 */
const yamlMessage =
  "Parse a workflow's text with parseWorkflowSourceWithRanges from @hercule/client-core, which parses it once and as the controller does.";
const yamlPath = { name: "yaml", message: yamlMessage };
const yamlPattern = { group: ["yaml/*"], message: yamlMessage };
const yamlCalls = buildImportCalls("/^yaml(\\x2F|$)/", yamlMessage);

/**
 * The imports a browser file may not make. `allowed` is the fence of the one
 * library that a facade of the workflow editor may import, and `more` are
 * patterns that only some files are held to.
 */
const browserImports = ({ allowed, more = [] } = {}) => [
  "error",
  {
    paths: [...bannedInTheBrowser, yamlPath],
    patterns: [
      effectPattern,
      routeLocalPattern,
      workflowEditorFencePattern,
      yamlPattern,
      ...libraryFences.filter((fence) => fence !== allowed).map((fence) => fence.pattern),
      ...more,
    ],
  },
];

/**
 * The dynamic imports and calls a browser file may not make, beside
 * `browserImports`. `allowed` and `more` work as they do there.
 */
const browserSyntax = ({ allowed, more = [] } = {}) => [
  "error",
  ...bannedChildProcessCalls,
  ...inlineSchemaCalls,
  ...workflowEditorFenceCalls,
  ...yamlCalls,
  ...libraryFences.filter((fence) => fence !== allowed).flatMap((fence) => fence.calls),
  ...more,
];

/**
 * Vite turns these two forms into imports while it builds, so the imports
 * appear in no file's text, and neither eslint nor dep-lint can check what
 * they reach. The desktop app, whose layers dep-lint holds to a list of what
 * each may link, uses neither.
 */
const viteGlobSyntax = {
  selector: "MemberExpression[object.type='MetaProperty'][property.name=/^glob/]",
  message:
    "Vite turns `import.meta.glob` into one import per matching file, which neither eslint nor dep-lint can see, so the desktop app does not use it. Import each file by name.",
};
const viteAssetUrlSyntax = {
  selector:
    "NewExpression[callee.name='URL'][arguments.1.object.type='MetaProperty'][arguments.1.property.name='url']",
  message:
    "Vite turns `new URL(path, import.meta.url)` into an import of that file, which neither eslint nor dep-lint can see, so the desktop renderer does not use it. Import the file with a `?url` suffix instead.",
};

/**
 * The desktop renderer's specimen sheets are a development tool for
 * `pnpm compare:bureau`, `capture:ui` and `ui:metrics`, served by the dev
 * server alone. A renderer file
 * outside them that imported them would put them in the release app.
 */
const specimensMessage =
  "The specimen sheets are a development tool that never ships, so no renderer file outside specimens/ imports them. Import the component the sheet draws instead.";
const specimensPattern = { group: ["**/specimens", "**/specimens/*"], message: specimensMessage };
/**
 * The desktop renderer's icons folder lists every icon for the specimen
 * sheet and the tests. App code imports each icon from its own module: an
 * icon reached through the list ships with the first screen, even when only a
 * dialog loaded later draws it.
 */
const iconListPattern = {
  // A regular expression rather than a group: a group of `**/icons` would also
  // refuse every module inside the folder, as a `.gitignore` line does.
  regex: "(^|/)icons(/index)?$",
  message:
    "Import each icon from its own module, such as `../icons/plus`. The icons folder's index lists every icon for the specimen sheet and the tests, and an icon reached through it ships with the first screen even when only a dialog loaded later draws it.",
};
const specimensCalls = buildImportCalls("/(^|\\x2F)specimens(\\x2F|$)/", specimensMessage);

/**
 * The desktop renderer draws with React elements only, never with a string
 * of markup, so no text can reach the page as HTML. The selectors refuse
 * every way the DOM offers to parse a string as HTML into the page:
 * - React's `dangerouslySetInnerHTML`;
 * - assigning `innerHTML` or `outerHTML`, by name or as `["innerHTML"]`;
 * - calling `insertAdjacentHTML`, `setHTMLUnsafe` or
 *   `createContextualFragment`, by name or as `["insertAdjacentHTML"]`;
 * - `document.write` and `document.writeln`.
 */
const markupMessage =
  "The desktop renderer never sets markup from a string, so no text can reach the page as HTML. Build the element with JSX.";
const markupProperties = "/^(innerHTML|outerHTML)$/";
const markupMethods = "/^(insertAdjacentHTML|setHTMLUnsafe|createContextualFragment)$/";
const markupSyntax = [
  "JSXAttribute[name.name='dangerouslySetInnerHTML']",
  `AssignmentExpression[left.computed=false][left.property.name=${markupProperties}]`,
  `AssignmentExpression[left.computed=true][left.property.value=${markupProperties}]`,
  `CallExpression[callee.computed=false][callee.property.name=${markupMethods}]`,
  `CallExpression[callee.computed=true][callee.property.value=${markupMethods}]`,
  "CallExpression[callee.object.name='document'][callee.property.name=/^(write|writeln)$/]",
].map((selector) => ({ selector, message: markupMessage }));
const desktopRendererSyntax = [viteGlobSyntax, viteAssetUrlSyntax, ...specimensCalls];

/** Every file ESLint reads as JavaScript or TypeScript, as opposed to the CSS it also lints. */
const scriptFiles = ["**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}"];

export default tseslint.config(
  {
    // The generated files are build output that happens to be TypeScript.
    ignores: [
      "**/dist/**",
      "**/node_modules/**",
      // Agent worktrees are whole copies of this repository.
      ".claude/**",
      // A plan folder is one ticket's local working state, never part of the tree.
      "docs/plans/**",
      // The Crew Bureau design book and the two folders its pages link to,
      // copied byte for byte from the design prototype (spec 17). Their
      // scripts are the book's and are never edited here.
      "docs/design/**",
      // The Android app's Gradle state and build output, which hold generated reports.
      "apps/android/.gradle/**",
      "apps/android/**/build/**",
      "packages/home/src/version.ts",
      "apps/controller/src/http/bundle.ts",
      "apps/web/src/routeTree.gen.ts",
      "apps/desktop/src/renderer/routeTree.gen.ts",
      "apps/desktop/out/**",
      "apps/runner/src/harnesses/codex/generated/**",
      // Copied unchanged from T3 Code (packages/acp/README.md), so that a sync
      // is a plain copy. Its own tests run in our suite; its style is not ours.
      "packages/acp/vendor/**",
      "/hercule",
    ],
  },
  {
    // The script rules below must not reach the stylesheets, which are parsed
    // as CSS (see the `**/*.css` block near the end).
    files: scriptFiles,
    extends: [
      js.configs.recommended,
      // The rules that need type information run in oxlint (.oxlintrc.json),
      // which runs them many times faster than ESLint, so ESLint builds no
      // TypeScript program.
      tseslint.configs.recommended,
    ],
  },
  {
    files: scriptFiles,
    rules: {
      "no-restricted-imports": [
        "error",
        { paths: [...bannedEverywhere, ...bannedChildProcess], patterns: libraryPatterns },
      ],
      "no-restricted-syntax": [
        "error",
        ...bannedChildProcessCalls,
        ...inlineSchemaCalls,
        ...libraryCalls,
      ],
      // `import { type X } from "./x"` keeps an import of `./x` after the types
      // are removed, because the repository compiles with verbatimModuleSyntax.
      // `import type { X }` removes the import with them.
      "@typescript-eslint/no-import-type-side-effects": "error",
    },
  },
  {
    // The controller upgrades a request to a WebSocket only through
    // `ListenerDrain.serveSocket`, which is the one place that knows every
    // open socket. A socket upgraded anywhere else is not closed when the
    // controller stops, and holds the stop up until the drain deadline. The
    // rule's options replace the base block's, so its selectors are repeated.
    files: ["apps/controller/src/**/*.ts"],
    ignores: ["apps/controller/src/http/drain.ts", "**/*.test.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...bannedChildProcessCalls,
        ...inlineSchemaCalls,
        ...libraryCalls,
        {
          selector: "MemberExpression[property.name=/^upgrade(With)?$/]",
          message:
            "Upgrade a request to a WebSocket with ListenerDrain.serveSocket, so the controller can close the socket when it stops.",
        },
      ],
    },
  },
  {
    // The pre-paint theme scripts are plain browser JavaScript that no build
    // touches, so they are linted as what they are rather than ignored.
    files: ["apps/web/public/**/*.js", "apps/desktop/src/renderer/public/**/*.js"],
    languageOptions: {
      globals: globals.browser,
    },
  },
  {
    files: [
      "apps/web/**/*.{ts,tsx}",
      "packages/ui/**/*.{ts,tsx}",
      "apps/desktop/src/renderer/**/*.{ts,tsx}",
    ],
    languageOptions: {
      globals: globals.browser,
    },
    extends: [reactHooks.configs.flat["recommended-latest"]],
    rules: {
      // Spec 14: the compiler-aware react-hooks rules are CI-blocking. `todo`,
      // `invariant` and `syntax` report every function the React Compiler
      // cannot compile, which `recommended-latest` leaves off; without them a
      // bailout is silent and the function ships unmemoized.
      "react-hooks/exhaustive-deps": "error",
      "react-hooks/incompatible-library": "error",
      "react-hooks/unsupported-syntax": "error",
      "react-hooks/todo": "error",
      "react-hooks/invariant": "error",
      "react-hooks/syntax": "error",
      "no-restricted-imports": browserImports(),
      "no-restricted-syntax": browserSyntax(),
    },
  },
  {
    files: ["apps/desktop/src/renderer/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": browserImports({ more: [specimensPattern, iconListPattern] }),
      "no-restricted-syntax": browserSyntax({ more: [...desktopRendererSyntax, ...markupSyntax] }),
    },
  },
  {
    // The reference sheet draws the Bureau book's pieces, which the book's
    // crew.js returns as strings of markup.
    files: ["apps/desktop/src/renderer/specimens/reference.ts"],
    rules: {
      "no-restricted-syntax": browserSyntax({ more: desktopRendererSyntax }),
    },
  },
  {
    // The diff library's adapter. Its `import()` of the library stays
    // refused, and so does the library's worker.
    files: [diffView],
    rules: {
      "no-restricted-imports": browserImports({
        allowed: diffsFence,
        more: [specimensPattern, iconListPattern],
      }),
      "no-restricted-syntax": browserSyntax({
        more: [...desktopRendererSyntax, ...markupSyntax],
      }),
    },
  },
  {
    // The web app's diff library adapter. Its `import()` of the library stays
    // refused, and so does the library's worker.
    files: [webDiffView],
    rules: {
      "no-restricted-imports": browserImports({ allowed: diffsFence }),
      "no-restricted-syntax": browserSyntax(),
    },
  },
  {
    // The drag-region test reads every stylesheet the window loads, and a
    // glob keeps that list complete as stylesheets are added. No build of
    // the app includes a test, so the glob hides nothing from dep-lint.
    files: ["apps/desktop/src/renderer/app/router.integration.test.tsx"],
    rules: {
      "no-restricted-syntax": browserSyntax({
        more: [viteAssetUrlSyntax, ...specimensCalls, ...markupSyntax],
      }),
    },
  },
  {
    // A screen composes presentation; it does not reach into the frame around
    // it. Only the layout routes below mount the shell.
    files: ["apps/web/src/routes/**/*.tsx"],
    rules: {
      "no-restricted-imports": browserImports({ more: [shellPattern] }),
    },
  },
  {
    // The desktop app's screens keep the specimen ban beside the shell's,
    // because a rule's options here replace the ones above.
    files: ["apps/desktop/src/renderer/routes/**/*.tsx"],
    rules: {
      "no-restricted-imports": browserImports({
        more: [shellPattern, specimensPattern, iconListPattern],
      }),
    },
  },
  {
    files: ["apps/web/src/routes/_shell.tsx", "apps/web/src/routes/_shell/settings.tsx"],
    rules: {
      "no-restricted-imports": browserImports(),
    },
  },
  {
    // The desktop app's layout route mounts the shell, so it may import it,
    // but it keeps the specimen and icon-list bans.
    files: ["apps/desktop/src/renderer/routes/_connected/_shell.tsx"],
    rules: {
      "no-restricted-imports": browserImports({ more: [specimensPattern, iconListPattern] }),
    },
  },
  {
    // The specimen sheets draw every icon, and never ship.
    files: ["apps/desktop/src/renderer/specimens/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": browserImports({ more: [specimensPattern] }),
    },
  },
  {
    files: [`${workflowEditor}/text-editor/**/*.{ts,tsx}`],
    rules: {
      "no-restricted-imports": browserImports({ allowed: codeMirrorFence }),
      "no-restricted-syntax": browserSyntax({ allowed: codeMirrorFence }),
    },
  },
  {
    files: [`${workflowEditor}/graph-view/**/*.{ts,tsx}`],
    rules: {
      "no-restricted-imports": browserImports({ allowed: reactFlowFence }),
      "no-restricted-syntax": browserSyntax({ allowed: reactFlowFence }),
    },
  },
  {
    // The layout engine's facade. It keeps every ban of the base block, because
    // a rule's options here replace the ones there.
    files: [graphLayout],
    rules: buildFacadeRules(dagreFence),
  },
  {
    // The syntax highlighter's facade, and its test, which checks the facade
    // against the library's list of scopes. It keeps every ban of the base
    // block, because a rule's options here replace the ones there, and its
    // `import()` of the library and a namespace import stay refused.
    files: [syntaxHighlighter, syntaxHighlighter.replace(/\.ts$/, ".test.ts")],
    rules: {
      ...highlighterFacadeRules,
      "no-restricted-syntax": [
        ...highlighterFacadeRules["no-restricted-syntax"],
        ...highlightsFence.calls,
        highlightsNamespaceImport,
      ],
    },
  },
  {
    // The one file that imports the copy of T3 Code's ACP client.
    files: ["packages/acp/src/connection.ts"],
    rules: buildFacadeRules(acpFence),
  },
  {
    // The desktop app's Node code: main, and the build tooling around it.
    files: [
      "apps/desktop/src/main/**/*.ts",
      "apps/desktop/scripts/**/*.ts",
      "apps/desktop/vite.*.config.ts",
    ],
    languageOptions: {
      globals: globals.node,
    },
  },
  {
    // The desktop app's code outside the renderer. It keeps the rules every
    // file follows, because a rule's options here replace the ones above.
    files: ["apps/desktop/src/{main,preload,ipc}/**/*.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...bannedChildProcessCalls,
        ...inlineSchemaCalls,
        ...libraryCalls,
        viteGlobSyntax,
      ],
    },
  },
  {
    // The preload is only the bridge between the window and main: one function
    // per IPC channel, and nothing else (spec 17). It needs `electron` for that,
    // and the IPC contract's types to type each function. Anything more is
    // logic that belongs in main or the renderer.
    files: ["apps/desktop/src/preload/**/*.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "^(?!electron$|\\.\\./ipc(/|$))",
              message:
                "The preload imports only `electron`, types from ../ipc and the code in ../ipc/platform, because it holds nothing but the bridge (spec 17). Move this code to main or the renderer.",
            },
            {
              // The platform folder imports nothing, so it is the one part of ../ipc the preload may run.
              regex: "^\\.\\./ipc(?!/platform(/|$))(/|$)",
              allowTypeImports: true,
              message:
                "The preload uses only the IPC contract's types (spec 17). Write `import type`.",
            },
          ],
        },
      ],
    },
  },
  {
    // `spawn()` is the sanctioned way to start another role. Build scripts,
    // and the test that runs install.sh, are tooling that never ships inside
    // the binary. The desktop end-to-end suite runs on Node, never inside the
    // binary, and starts a second copy of the packaged app itself, because
    // Playwright cannot start one that exits at once. The skill folder test
    // runs `mkfifo`, because Node cannot create a named pipe itself. The
    // HTTPS stand-in runs `openssl`, because Node cannot make a certificate.
    // The container image's script runs `docker`.
    files: [
      "packages/hercule/src/spawn.ts",
      "scripts/**/*.ts",
      "install.test.ts",
      "packages/client-core/src/skill-folder.test.ts",
      "apps/desktop/scripts/**/*.ts",
      "apps/desktop/container/*.ts",
      "e2e/desktop/**/*.ts",
      "e2e/https-stand-in.ts",
    ],
    rules: {
      "no-restricted-imports": ["error", { paths: bannedEverywhere, patterns: libraryPatterns }],
      "no-restricted-syntax": ["error", ...inlineSchemaCalls, ...libraryCalls],
    },
  },
  {
    // The desktop app's main process runs on Electron's Node, never inside the
    // compiled binary, so the binary's broken `fork()` cannot reach it.
    // `run-program.ts` is the one file in main that starts programs: the
    // installed Hercule binary, the user's login shell, and git.
    files: ["apps/desktop/src/main/run-program.ts"],
    rules: {
      "no-restricted-imports": ["error", { paths: bannedEverywhere, patterns: libraryPatterns }],
    },
  },
  {
    // The renderer's stylesheets are linted with one rule of our own, which
    // refuses a transition of a layout property (spec 17 §Performance, rule 2).
    // `@eslint/css`'s own rules are off: none of them is part of this project.
    files: ["apps/desktop/src/renderer/**/*.css"],
    language: "css/css",
    plugins: { css, desktop: { rules: { "transition-properties": transitionProperties } } },
    rules: { "desktop/transition-properties": "error" },
  },
  {
    // Hard-enforced anti-flake rules (docs/testing-doctrine.md P1, P5, P7).
    files: ["**/*.test.{ts,tsx}"],
    rules: {
      "no-restricted-properties": [
        "error",
        {
          property: "waitForTimeout",
          message:
            "Fixed sleeps via waitForTimeout are banned (docs/testing-doctrine.md P1/P5). Wait for an observable condition or use expect.poll.",
        },
        {
          object: "it",
          property: "only",
          message: "Committed .only hides the rest of the suite (docs/testing-doctrine.md P7).",
        },
        {
          object: "test",
          property: "only",
          message: "Committed .only hides the rest of the suite (docs/testing-doctrine.md P7).",
        },
        {
          object: "describe",
          property: "only",
          message: "Committed .only hides the rest of the suite (docs/testing-doctrine.md P7).",
        },
      ],
    },
  },
  {
    files: ["**/*.js"],
    extends: [tseslint.configs.disableTypeChecked],
  },
  prettier,
);
