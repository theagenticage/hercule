/**
 * The Notifications specimen: the app's real shell with Notifications open,
 * built from the records of notifications-fixture.ts. `capture:ui` captures
 * it and `ui:metrics` measures it. `?state=empty` shows the screen with no
 * notification, `?state=failed` the screen whose reads fail, and anything
 * else the populated screen.
 *
 * The page takes its theme from `?theme=whitehaven` or `?theme=orient-express`.
 */
// The fixed clock comes first: the app's age clock reads the time as soon as its module loads.
import "./fixed-clock";
import {
  FAILED_NOTIFICATIONS_RECORDS,
  NO_NOTIFICATIONS_RECORDS,
  NOTIFICATIONS_RECORDS,
} from "./notifications-fixture";
import { mountNotificationsSpecimen } from "./shell-page";
import { markSheetReady } from "./sheet-page";
import { SPECIMEN_RECORDS } from "./sidebar-fixture";

const state = new URLSearchParams(location.search).get("state");
await mountNotificationsSpecimen(
  SPECIMEN_RECORDS,
  state === "empty"
    ? NO_NOTIFICATIONS_RECORDS
    : state === "failed"
      ? FAILED_NOTIFICATIONS_RECORDS
      : NOTIFICATIONS_RECORDS,
);
await markSheetReady();
