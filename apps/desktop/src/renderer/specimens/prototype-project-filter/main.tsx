/**
 * PROTOTYPE, throwaway: never merge. The real shell and sidebar, drawn from
 * world.ts, with the variants of shell/project-filter.prototype.tsx. Open
 * with `?variant=current|menu|chips|scope|rail|workrail`; `&grouping=project` groups
 * by project, `&projects=p-ops,p-webshop` starts filtered, `&bar=0` hides
 * the switcher, `&theme=<name>` picks a theme.
 */
import "../fixed-clock";
import { FIX_THREAD_ID } from "../sidebar-fixture";
import { mountSidebarSpecimen } from "../shell-page";
import { PROTOTYPE_RECORDS } from "./world";

await mountSidebarSpecimen(PROTOTYPE_RECORDS, `/threads/${FIX_THREAD_ID}`);
