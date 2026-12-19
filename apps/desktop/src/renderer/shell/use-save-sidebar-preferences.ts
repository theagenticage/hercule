import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef } from "react";
import { useRouteContext } from "@tanstack/react-router";
import { readErrorMessage } from "@hercule/client-core";
import type { SettingsPatch } from "@hercule/contract";
import { useDoneMoves } from "../app/done-moves";
import { settingsQuery } from "../app/queries";

/** The `ui.sidebar.*` settings a save can write, each named by its key. */
export type SidebarPreferencesChange = Pick<
  NonNullable<SettingsPatch["user"]>,
  | "ui.sidebar.grouping"
  | "ui.sidebar.show"
  | "ui.sidebar.workingOpen"
  | "ui.sidebar.snoozedOpen"
  | "ui.sidebar.projects"
  | "ui.sidebar.rail"
>;

/** What a save remembers from the start: its number, and the settings it changed as they were. */
interface SaveContext {
  readonly id: number;
  readonly before: Record<string, unknown>;
}

/** The mutation key every save of a sidebar choice carries, so the saves can be counted. */
const MUTATION_KEY = ["sidebar-choice"] as const;

/**
 * Returns the function that saves one of the user's sidebar choices
 * (`SidebarPreferencesChange`) as a user setting, so it follows the user to every
 * device. It keeps its identity across renders.
 *
 * - The cached settings change at once, so the sidebar draws the choice
 *   before the controller has answered. A read already on its way is
 *   cancelled, because it could carry the older value back.
 * - Saves run one after another, in the order they were made, in the scope
 *   every settings save shares.
 * - When a save fails, its own setting goes back to the value it had, unless
 *   a later save of the same setting is still on its way, and the sidebar's
 *   toast names the error.
 * - Once the last save of a run of saves has settled, the settings are read
 *   again, so the sidebar shows what the controller holds. Settings have no
 *   live topic, so nothing else would carry a save's result into the cache.
 */
export function useSaveSidebarPreferences(): (choice: SidebarPreferencesChange) => void {
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  const queryClient = useQueryClient();
  const { toasts } = useDoneMoves();
  const { queryKey } = settingsQuery(client);
  const setUser = (values: Record<string, unknown>): void => {
    queryClient.setQueryData(queryKey, (cached) =>
      cached === undefined ? cached : { ...cached, user: { ...cached.user, ...values } },
    );
  };
  const saves = useRef(0);
  const { mutate } = useMutation({
    mutationKey: MUTATION_KEY,
    scope: { id: "settings" },
    mutationFn: (choice: SidebarPreferencesChange) =>
      client.settings.update({ payload: { user: choice } }),
    onMutate: async (choice) => {
      await queryClient.cancelQueries({ queryKey });
      const before: Record<string, unknown> = { ...queryClient.getQueryData(queryKey)?.user };
      setUser(choice);
      saves.current += 1;
      return { id: saves.current, before };
    },
    onError: (error, choice, context) => {
      toasts.showFailure(`Couldn't save the sidebar choice: ${readErrorMessage(error)}`, null);
      if (context === undefined) return;
      // A later save is one made after this one and still on its way: it owns the keys it sets.
      const later = queryClient
        .getMutationCache()
        .findAll({ mutationKey: MUTATION_KEY, status: "pending" })
        .filter(
          (mutation) => ((mutation.state.context as SaveContext | undefined)?.id ?? 0) > context.id,
        );
      const own = Object.keys(choice).filter(
        (key) =>
          !later.some((mutation) => key in (mutation.state.variables as SidebarPreferencesChange)),
      );
      setUser(Object.fromEntries(own.map((key) => [key, context.before[key]])));
    },
    onSettled: async () => {
      // This save is still counted while it settles.
      if (queryClient.isMutating({ mutationKey: MUTATION_KEY }) > 1) return;
      await queryClient.invalidateQueries({ queryKey });
    },
  });
  return mutate;
}
