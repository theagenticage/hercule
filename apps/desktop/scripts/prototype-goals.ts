/**
 * PROTOTYPE, throwaway (#1529). Serves the Goals prototype
 * (src/renderer/specimens/prototype-goals/) from source and prints its
 * address: `pnpm --filter @hercule/desktop prototype:goals`. Needs no
 * controller and no build. Stop it with Ctrl-C.
 *
 * It listens on 127.0.0.1 only, on `PROTOTYPE_PORT` (60791 by default). The
 * server does not watch files: reload the page after an edit.
 */
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const port = Number(process.env.PROTOTYPE_PORT ?? 60791);
const path = "specimens/prototype-goals/index.html";

const server = await createServer({
  configFile: `${packageDir}/vite.renderer.config.ts`,
  server: { host: "127.0.0.1", port, strictPort: true, watch: null, hmr: false },
  optimizeDeps: { entries: [path] },
  logLevel: "warn",
});
await server.listen();
process.stdout.write(`\nGoals prototype: http://127.0.0.1:${String(port)}/${path}\n`);
process.stdout.write(
  "Themes: add ?theme=orient-express (or nile, styles, end-house, blue-train). The bar at the foot of the sidebar steps through the story.\n\n",
);
const stop = (): void => void server.close().then(() => process.exit(0));
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
