import { useEffect, useState } from "react";
import { useLocation, useRouteContext } from "@tanstack/react-router";
import { decideScreenFace, type SidebarFace } from "../app/sidebar-face";

/**
 * Returns the face the sidebar shows and the function that shows another.
 * The shell holds it, because the menu's View › Threads and View › Work, the
 * switch and the palette's Show Threads and Show Work all change it.
 *
 * The face is set again each time a screen with a face of its own opens,
 * while rendering, so the sidebar never draws the old face beside the new
 * screen. The whole address is compared, not only the path, because a new
 * Draft Thread opens at "/" with other search parameters.
 *
 * View › Threads and View › Work show their face and nothing else: a hidden
 * sidebar stays hidden.
 */
export function useSidebarFace(): readonly [SidebarFace, (face: SidebarFace) => void] {
  const { bridge } = useRouteContext({ from: "/_connected" });
  const { pathname, href } = useLocation();
  const [face, setFace] = useState<SidebarFace>(() => decideScreenFace(pathname) ?? "threads");
  const [faceHref, setFaceHref] = useState(href);
  if (faceHref !== href) {
    setFaceHref(href);
    const screenFace = decideScreenFace(pathname);
    if (screenFace !== null) setFace(screenFace);
  }
  useEffect(
    () =>
      bridge.menu.onCommand((command) => {
        if (command === "showThreadsFace") setFace("threads");
        if (command === "showOrchestrationFace") setFace("orchestration");
      }),
    [bridge],
  );
  return [face, setFace];
}
