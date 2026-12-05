import { defineConfig, type Plugin } from "vite";
import react, { reactCompilerPreset } from "@vitejs/plugin-react";
import babel from "@rolldown/plugin-babel";
import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";

/**
 * The modules `@pierre/diffs` loads with `import()` only for an engine or a
 * theme this app never uses: its Shiki backend, Shiki's core, and the theme
 * catalogs of Pierre and of `@pierre/highlights`. The app tokenizes every
 * diff with the highlights engine and its own theme of custom properties
 * (src/screens/changes/diff-view.tsx), which reach none of them. Left in,
 * they ship Shiki, every grammar and every theme as lazy chunks, about
 * 10.8 MB, that never load, and that the compiled binary would embed.
 */
const UNUSED_DIFF_MODULES = new Set([
  "./backends/shiki.js",
  "shiki/core",
  "@pierre/theming/themes",
  "@pierre/highlights/themes/loader",
]);

/** The module that stands in for each of `UNUSED_DIFF_MODULES`. */
const UNUSED_DIFF_MODULE_ID = "\0unused-diff-module";

/**
 * Resolves each of `UNUSED_DIFF_MODULES`, when `@pierre/diffs` imports it, to
 * a module that fails as it loads, so the build leaves the module out. Should
 * a change make the library load one, its `import()` rejects with the reason
 * and the diff draws plain, instead of the app shipping Shiki unnoticed. The
 * desktop renderer's build has the same plugin
 * (apps/desktop/vite.renderer.config.ts); the two configs are separate
 * TypeScript programs, so each keeps its copy, and a change to the list goes
 * in both.
 */
const leaveOutUnusedDiffModules = (): Plugin => ({
  name: "hercule:leave-out-unused-diff-modules",
  // Before Vite's own resolver, which would otherwise resolve the modules first.
  enforce: "pre",
  resolveId(source, importer) {
    return UNUSED_DIFF_MODULES.has(source) && importer?.includes("/@pierre/diffs/") === true
      ? UNUSED_DIFF_MODULE_ID
      : undefined;
  },
  load(id) {
    return id === UNUSED_DIFF_MODULE_ID
      ? 'throw new Error("The app tokenizes diffs with @pierre/highlights and its own theme, so the build leaves out Shiki and the bundled themes (apps/web/vite.config.ts).");'
      : undefined;
  },
});

/**
 * Vite decides whether a build is a production build from `NODE_ENV`, not from
 * the build mode, and React picks its production or development build from the
 * same variable. So in a shell where `NODE_ENV` is anything but "production" -
 * a test runner sets "test" - the bundle includes React's development runtime:
 * development warnings, the slow reconciler, and 64 kB gzipped on the first
 * paint. A build of this app is always a production build, so this config sets
 * `NODE_ENV` for every build instead of relying on each caller. The dev server
 * is not affected.
 */
export default defineConfig(({ command }) => {
  if (command === "build") process.env.NODE_ENV = "production";

  return {
    plugins: [
      // The router plugin rewrites route files, so it runs before React's.
      // `autoCodeSplitting` puts every route's loader and component in a chunk
      // of their own: the generated tree keeps only the route definitions, and
      // the chunk is fetched when the route is first visited or preloaded. The
      // plugin's default keeps the loader in the entry chunk, and with it every
      // read a loader makes; splitting it too keeps the first paint to what
      // the root route's entry guard reads. Loader and component share one
      // chunk, so a route costs one fetch, as before.
      // Tests sit beside the route files they test, and the plugin would
      // otherwise report a file with no `Route` export as an unreadable route.
      tanstackRouter({
        target: "react",
        autoCodeSplitting: true,
        codeSplittingOptions: {
          defaultBehavior: [["loader", "component"], ["errorComponent"], ["notFoundComponent"]],
        },
        routeFileIgnorePattern: "\\.test\\.tsx?$",
      }),
      react(),
      babel({ presets: [reactCompilerPreset()] }),
      tailwindcss(),
      leaveOutUnusedDiffModules(),
    ],
    // Each route gets a chunk with the code that only that route uses. A
    // workspace package can still pull all its modules into the initial bundle
    // through its index, unless its package.json declares `sideEffects`, as
    // `@hercule/contract`, `@hercule/client-core` and `@hercule/ui` do.
    // scripts/check-bundle-budget.ts checks the initial bundle size on every
    // build.
    build: {
      rolldownOptions: {
        output: {
          // The two pages that edit a workflow load the text editor library
          // (CodeMirror) and the graph library. Together they are bigger than
          // the chunk size at which the build warns. So CodeMirror, the larger
          // one, gets its own chunk, and the warning limit stays the same for
          // every chunk. The graph library stays in the page chunk: a separate
          // chunk for it would also take in React, which the initial bundle
          // needs, so every page would then load the graph library.
          //
          // Every module the entry imports statically, directly or not, goes
          // into one chunk, the first-screen chunk, as the desktop renderer's
          // build does (apps/desktop/vite.renderer.config.ts). Without it, the
          // bundler gives each set of modules that the entry and a lazy chunk
          // share a chunk of its own, and the first paint pays for every
          // such file twice: each is compressed apart, and the files import
          // and export names from each other, which the minifier cannot
          // shorten across a file boundary. The Changes surface's chunk
          // shares enough with the entry that, measured without this group,
          // it split six more chunks off the first paint, 2.1 kB gzipped
          // larger in all.
          codeSplitting: {
            groups: [
              {
                name: "workflow-text-editor",
                test: /[\\/]node_modules[\\/](@codemirror|@lezer)[\\/]/,
              },
              { name: "first-screen", tags: ["$initial"] },
            ],
          },
        },
      },
    },
    // In development, Vite serves the app and a controller the developer
    // started serves the API. `/api` is proxied to the default `hercule serve`
    // port, so the app talks to one origin, as it does in production. The live
    // connection uses the same origin in production, so `/ws` is proxied too;
    // without it no screen would update live in development.
    server: {
      proxy: {
        "/api": "http://127.0.0.1:4937",
        "/ws": { target: "ws://127.0.0.1:4937", ws: true },
      },
    },
  };
});
