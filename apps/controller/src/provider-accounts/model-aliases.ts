/**
 * Finds the exact model each alias in a Model Catalog stands for.
 *
 * Before a harness reported exact model ids, the catalog listed Claude Code's
 * aliases (`opus`) as models, and Model Profiles stored them. An alias moves
 * when the vendor releases a model, so every catalog read replaces the aliases
 * the profiles hold with what this module returns.
 */
import type { CatalogModel } from "@hercule/protocol";

type NamedModel = Pick<CatalogModel, "slug" | "aliases" | "name">;

/**
 * Returns the exact slug for each alias in `current`, by alias.
 *
 * When `previous`, the catalog's last list, held the alias as a model, the
 * slug is that of the model with the same name, because the name is what the
 * user saw when they chose it. The alias itself can already stand for another
 * model, when the two lists come from machines with different versions of the
 * harness. When no model has that name, or the previous list did not hold the
 * alias, the slug is the model the alias stands for now.
 */
export const findAliasReplacements = (
  previous: ReadonlyArray<NamedModel>,
  current: ReadonlyArray<NamedModel>,
): ReadonlyMap<string, string> => {
  const replacements = new Map<string, string>();
  for (const model of current) {
    for (const alias of model.aliases ?? []) {
      if (current.some((one) => one.slug === alias)) continue;
      const old = previous.find((one) => one.slug === alias);
      const sameName = current.find((one) => one.name === old?.name);
      replacements.set(alias, (sameName ?? model).slug);
    }
  }
  return replacements;
};
