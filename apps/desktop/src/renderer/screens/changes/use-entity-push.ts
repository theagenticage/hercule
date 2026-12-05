/**
 * Reads a linked thing's source again when the controller says the thing
 * changed (spec 17 §Change views): its Review tab and the Changes overlay of
 * its review threads read the source only when opened, on Refresh, and on a
 * push that names the thing, never on a timer.
 */
import { useEffect, useEffectEvent } from "react";
import { useRouteContext } from "@tanstack/react-router";
import { useWindowVisible } from "../../app/window-visibility";

/**
 * Calls `onPush` with the id of each of `entityIds` an `externalEntity` push
 * names, while the window is visible. A push that names no id, such as the
 * controller's first push on a subscription, calls nothing: it says only
 * that something may have changed, and reading every open source again for
 * it would cost a request each for nothing. `entityIds` is compared by its
 * text, so a new array of the same ids subscribes nothing again.
 */
export function useEntityPush(
  entityIds: readonly string[],
  onPush: (entityId: string) => void,
): void {
  const { live } = useRouteContext({ from: "/_connected" }).controller;
  const visible = useWindowVisible();
  const handle = useEffectEvent(onPush);
  const watched = entityIds.join("\n");
  useEffect(() => {
    if (!visible || watched === "") return;
    const ids = new Set(watched.split("\n"));
    return live.subscribe("externalEntity", (_keys, push) => {
      for (const id of push.ids) if (ids.has(id)) handle(id);
    });
  }, [live, visible, watched]);
}
