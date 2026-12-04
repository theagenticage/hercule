/** Returns "1 comment" or "N comments". */
export const countComments = (count: number): string =>
  `${String(count)} ${count === 1 ? "comment" : "comments"}`;
