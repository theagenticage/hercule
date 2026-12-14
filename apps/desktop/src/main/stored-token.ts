/**
 * The login token the renderer's client uses, stored between launches in the
 * settings file, encrypted with the key of the system's key store (the
 * Keychain on macOS, the keyring on Linux). Spec 17 (§Auth and the
 * token) owns the rules:
 *
 * - The token is never stored in plain text. When the key store cannot
 *   encrypt it, nothing is stored, and the user signs in again at the next
 *   launch.
 * - The token is encrypted together with the controller URL it was stored
 *   for, and read back only while that URL is the saved one. Otherwise a
 *   program that edits the settings file could change the saved URL, and the
 *   app would send the token to a server of that program's choosing.
 * - Sign Out in the menu is enabled exactly while the renderer holds a token:
 *   every read and every write sets it. While the user is signed out, the Go
 *   menu, the dock badge, the waiting notifications and the urgent signals'
 *   notifications are empty too: they are about threads, assistants and
 *   signals the app can no longer open, after a sign-out or a switch to
 *   another controller.
 *
 * This module imports no Electron, so it is unit tested with fakes of the
 * services it uses.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { AppSettings, NoControllerSaved } from "./app-settings";
import { MainWindow } from "./main-window";
import { MainMenu } from "./menu";
import { SafeStorage } from "./safe-storage";
import { TurnResultNotifications } from "./turn-result-notifications";
import { UrgentSignalNotifications } from "./urgent-signal-notifications";
import { WaitingNotifications } from "./waiting-notifications";

/**
 * Returns the text the sheet shows when the key store, named `keyStoreName`,
 * cannot encrypt the token. `advice` is a sentence that says what the user
 * can do about it, or null.
 */
const buildKeyStoreWarning = (keyStoreName: string, advice: string | null): string =>
  `Hercule could not save your sign-in to the ${keyStoreName}, so you will need to sign in again next time.` +
  (advice === null ? "" : ` ${advice}`);

/** What the key store encrypts: the login token and the controller URL it was stored for, as JSON. */
const TokenForController = Schema.fromJsonString(
  Schema.Struct({ controllerUrl: Schema.String, token: Schema.NonEmptyString }),
);
const encodeTokenForController = Schema.encodeSync(TokenForController);
const decodeTokenForController = Schema.decodeUnknownOption(TokenForController);

/**
 * Builds the token service on the settings file, the key store, the menu, the
 * window, the waiting notifications, the urgent signals' notifications and
 * the turn ends' notifications.
 */
const make = Effect.gen(function* () {
  const settings = yield* AppSettings;
  const safeStorage = yield* SafeStorage;
  const menu = yield* MainMenu;
  const window = yield* MainWindow;
  const notifications = yield* WaitingNotifications;
  const urgentSignalNotifications = yield* UrgentSignalNotifications;
  const turnResultNotifications = yield* TurnResultNotifications;

  /**
   * Tells the menu, the waiting notifications, the urgent signals'
   * notifications and the turn ends' notifications whether the user is
   * signed in. Signed in, Sign Out is
   * enabled and the app may ask to notify. Signed out, Sign Out is disabled,
   * and the Go menu, the dock badge and every notification are emptied.
   */
  const reflectSignedIn = (signedIn: boolean): Effect.Effect<void> =>
    Effect.all(
      [
        menu.setSignedIn(signedIn),
        notifications.setSignedIn(signedIn),
        urgentSignalNotifications.setSignedIn(signedIn),
        turnResultNotifications.setSignedIn(signedIn),
      ],
      { discard: true },
    );

  /**
   * Logs that the stored token is removed and why, `reason`, removes it, and
   * returns null. A removal that fails is logged too: the token is then
   * removed at the next read.
   */
  const removeStoredToken = (reason: string): Effect.Effect<null> =>
    Effect.logWarning(`Removing the stored login token, because ${reason}.`).pipe(
      Effect.andThen(settings.saveEncryptedToken(null)),
      Effect.catch((error) =>
        Effect.logWarning(`Could not remove the stored login token: ${error.message}`),
      ),
      Effect.as(null),
    );

  /**
   * Returns the stored token, decrypted, or null when none is stored. Removes
   * the stored token, logs why, and returns null, so that the user signs in
   * again, when:
   *
   * - no controller URL is saved;
   * - the key store cannot decrypt the token, because its key changed or
   *   access was denied;
   * - the token was stored for another controller URL than the saved one.
   *
   * Returns null and keeps the stored token when the key store cannot be used
   * at all this time, such as a locked keyring that was not unlocked; see
   * `KeyStoreError`.
   */
  const decryptStoredToken: Effect.Effect<string | null> = Effect.gen(function* () {
    const encrypted = yield* settings.readEncryptedToken;
    if (encrypted === null) return null;
    const controllerUrl = yield* settings.readControllerUrl;
    if (controllerUrl === null) return yield* removeStoredToken("no controller URL is saved");
    const decrypted = yield* Effect.result(safeStorage.decrypt(encrypted));
    if (Result.isFailure(decrypted)) {
      // A key store that cannot be used this time, such as a locked keyring
      // that was not unlocked, has not lost the key. Keeping the token lets
      // the next launch, with the keyring unlocked, read it.
      if (decrypted.failure.unavailable) {
        yield* Effect.logWarning(
          `Could not read the stored login token: ${decrypted.failure.message}`,
        );
        return null;
      }
      return yield* removeStoredToken(
        `the ${safeStorage.keyStoreName} could not decrypt it: ${decrypted.failure.message}`,
      );
    }
    const stored = decodeTokenForController(decrypted.success);
    if (Option.isNone(stored)) {
      return yield* removeStoredToken("it does not name the controller it was stored for");
    }
    if (stored.value.controllerUrl !== controllerUrl) {
      return yield* removeStoredToken(
        `it was stored for ${stored.value.controllerUrl}, and the saved controller is ${controllerUrl}`,
      );
    }
    return stored.value.token;
  });

  /**
   * Encrypts `token` together with `controllerUrl`, the saved controller URL,
   * and stores it. When the key store cannot encrypt it, stores nothing,
   * removes the token stored before, and shows the user a warning sheet.
   */
  const encryptAndStore = (controllerUrl: string, token: string): Effect.Effect<void> =>
    safeStorage.encrypt(encodeTokenForController({ controllerUrl, token })).pipe(
      Effect.matchEffect({
        onFailure: (error) =>
          Effect.logWarning(
            `Did not store the login token, because the ${safeStorage.keyStoreName} could not encrypt it: ${error.message}`,
          ).pipe(
            // The token stored for the previous login stays no longer: the
            // next launch with a working key store would sign the user in as
            // that account, and not as the one they just signed in as.
            Effect.andThen(settings.saveEncryptedToken(null)),
            Effect.andThen(
              window.showWarning(buildKeyStoreWarning(safeStorage.keyStoreName, error.advice)),
            ),
          ),
        onSuccess: settings.saveEncryptedToken,
      }),
      // The settings file is in the app's own folder, so a write that fails
      // is a defect. A saved controller URL is never removed, so the one
      // this token was read with is still saved.
      Effect.catchTags({ PlatformError: Effect.die, NoControllerSaved: Effect.die }),
    );

  return {
    /**
     * Returns the stored login token, or null when none is stored, and
     * enables Sign Out exactly when a token is returned; see
     * reflectSignedIn. A token that cannot be used, such as one stored for
     * another controller URL, is removed and reads as null; see
     * decryptStoredToken.
     */
    read: Effect.tap(decryptStoredToken, (token) => reflectSignedIn(token !== null)),

    /**
     * Stores `token`, encrypted, or removes the stored token when `token` is
     * null, and enables Sign Out exactly when `token` is not null; see
     * reflectSignedIn. When the key store cannot encrypt the token, stores
     * nothing, removes the token stored before, and shows the user a warning
     * sheet; the user stays signed in
     * until the app quits.
     *
     * Fails with NoControllerSaved, and changes nothing, when a token is given
     * and no controller URL is saved.
     */
    write: (token: string | null): Effect.Effect<void, NoControllerSaved> =>
      // The page does not wait for a write, so a sign-in and the sign-out
      // after it can both be under way. The menu and the notifications change
      // before the slow save, in the order the writes came, so that a
      // sign-in whose save ends last cannot enable Sign Out again.
      Effect.gen(function* () {
        if (token === null) {
          yield* reflectSignedIn(false);
          return yield* settings
            .saveEncryptedToken(null)
            .pipe(Effect.catchTag("PlatformError", Effect.die));
        }
        const controllerUrl = yield* settings.readControllerUrl;
        if (controllerUrl === null) return yield* new NoControllerSaved("a login token");
        yield* reflectSignedIn(true);
        yield* encryptAndStore(controllerUrl, token);
      }),
  };
});

/** The stored login token. */
export class StoredToken extends Context.Service<StoredToken, Effect.Success<typeof make>>()(
  "hercule/desktop/StoredToken",
) {}

/** Builds the token service; see `make`. */
export const StoredTokenLayer: Layer.Layer<
  StoredToken,
  never,
  | AppSettings
  | SafeStorage
  | MainMenu
  | MainWindow
  | WaitingNotifications
  | UrgentSignalNotifications
  | TurnResultNotifications
> = Layer.effect(StoredToken)(make);
