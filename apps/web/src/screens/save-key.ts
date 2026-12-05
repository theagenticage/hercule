/**
 * The words for the key chord that saves a form, as the browser's platform
 * presses it: ⌘ on a Mac, Ctrl elsewhere. The comment form's save takes
 * either; only the hint differs.
 */

/** What the browser says of the platform it runs on. */
export interface PlatformHints {
  readonly platform: string;
  readonly userAgentData?: { readonly platform: string } | undefined;
}

/**
 * Checks whether the browser runs on a Mac: the platform User-Agent Client
 * Hints name, where the browser has them (Chromium), else the older
 * `navigator.platform`, which every browser still fills.
 */
export const isMacPlatform = (hints: PlatformHints): boolean =>
  /mac/i.test(hints.userAgentData?.platform ?? hints.platform);

/** Returns the chord that saves a form, written out: "⌘ ↵" on a Mac, "Ctrl ↵" elsewhere. */
export const describeSaveKey = (hints: PlatformHints = navigator): string =>
  isMacPlatform(hints) ? "⌘ ↵" : "Ctrl ↵";
