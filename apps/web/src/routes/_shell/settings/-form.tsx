import { queryKeys, readErrorMessage } from "@hercule/client-core";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { HerculeClient } from "@hercule/client-core";
import type { SettingsPatch } from "@hercule/contract";
import { settingsQuery } from "../../../app/queries";

/**
 * Returns a `save` function that sends a settings patch, plus the save's
 * state: whether it is saving, whether it saved, and the error message if it
 * failed.
 *
 * Saves run one at a time, in the order they were made, across every screen.
 * A patch that changes a list, such as the entity kinds a thread's card
 * hides, is given as a function, which runs when its save does, after every
 * save before it has answered: it reads the saved list then, so two changes
 * made quickly never undo each other.
 *
 * The response holds all settings, so it replaces the cached copy directly and
 * no screen has to refetch what it just wrote. Two reads are marked stale,
 * because they report facts worked out from controller settings:
 *
 * - the controller's own read, such as the model text generation now uses;
 * - every trigger list, whose start triggers report the spawn bound they run
 *   under, which is the default bound unless their source sets one.
 */
export function useSaveSettings(client: HerculeClient): {
  readonly save: (patch: SettingsPatch | (() => SettingsPatch)) => void;
  readonly saving: boolean;
  readonly saved: boolean;
  readonly failure: string | null;
} {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: (patch: SettingsPatch | (() => SettingsPatch)) =>
      client.settings.update({ payload: typeof patch === "function" ? patch() : patch }),
    scope: { id: "settings" },
    onSuccess: (updated) => {
      queryClient.setQueryData(settingsQuery(client).queryKey, updated);
      void queryClient.invalidateQueries({ queryKey: queryKeys.controller() });
      void queryClient.invalidateQueries({ queryKey: queryKeys.triggers() });
    },
  });

  return {
    save: mutation.mutate,
    saving: mutation.isPending,
    saved: mutation.isSuccess,
    failure: mutation.error === null ? null : readErrorMessage(mutation.error),
  };
}
