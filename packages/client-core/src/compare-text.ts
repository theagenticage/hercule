/**
 * Compares two strings by code unit, returning a negative, zero or positive
 * number as `sort` expects. Unlike `localeCompare` it never depends on the
 * machine's locale, so ties break the same everywhere.
 */
export const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
