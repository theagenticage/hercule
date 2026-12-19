/**
 * PROTOTYPE, throwaway: never merge. Serves the sidebar project filter
 * prototype (src/renderer/specimens/prototype-project-filter/) from source
 * and prints its address: `pnpm --filter @hercule/desktop
 * prototype:project-filter`. Needs no controller and no build. Stop it with
 * Ctrl-C. Listens on 127.0.0.1, on `PROTOTYPE_PORT` (60791 by default).
 */
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const port = Number(process.env.PROTOTYPE_PORT ?? 60791);
const path = "specimens/prototype-project-filter/index.html";

const server = await createServer({
  configFile: `${packageDir}/vite.renderer.config.ts`,
  server: { host: "127.0.0.1", port, strictPort: true, watch: null, hmr: false },
  optimizeDeps: { entries: [path] },
  logLevel: "warn",
});
await server.listen();
process.stdout.write(
  `\nProject filter prototype: http://127.0.0.1:${String(port)}/${path}?variant=menu\n`,
);
process.stdout.write(
  "Variants: current, menu, chips, scope, rail, workrail. The bar at the top switches them (or Alt+←/→).\n\n",
);
const stop = (): void => void server.close().then(() => process.exit(0));
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
