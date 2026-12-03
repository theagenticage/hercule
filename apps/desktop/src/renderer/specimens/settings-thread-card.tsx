/**
 * The Settings > Thread card specimen: the app's real shell with Settings
 * open on the Thread card section, with GitHub, Linear and Sentry active and
 * the user's GitHub issues hidden from the card. `capture:ui` captures it and
 * `ui:metrics` measures it.
 *
 * The page takes its theme from `?theme=`.
 */
// The fixed clock comes first: the app's age clock reads the time as soon as
// its module loads, and the sidebar shows ages.
import "./fixed-clock";
import {
  SETTINGS_ASSISTANTS_RECORDS,
  SETTINGS_ASSISTANTS_SCREEN,
} from "./settings-assistants-fixture";
import { mountThreadCardSettingsSpecimen } from "./shell-page";
import { markSheetReady } from "./sheet-page";
import { CARD_PLUGINS } from "./thread-card-fixture";

// The sidebar holds the first four threads, as on Settings > Appearance.
await mountThreadCardSettingsSpecimen(
  {
    ...SETTINGS_ASSISTANTS_RECORDS,
    threads: SETTINGS_ASSISTANTS_RECORDS.threads.slice(0, 4),
    plugins: CARD_PLUGINS,
  },
  { connections: SETTINGS_ASSISTANTS_SCREEN.connections, hiddenKinds: ["github/issue"] },
);
await markSheetReady();
