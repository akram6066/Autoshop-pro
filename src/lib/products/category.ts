/**
 * The category a person typed into "+ Add new category…", resolved against the ones that already
 * exist. A name that matches an existing category ignoring case and surrounding spaces resolves
 * to THAT category, so "tyres" never becomes a second "Tyres".
 */
export interface ResolvedCategory {
  /** What was typed, trimmed. Empty when nothing was typed. */
  typed: string;
  /** The existing category it matches, if any. */
  existing: { name: string } | undefined;
  /** The name to use for the product: the existing spelling, else what was typed. */
  name: string;
}

export function resolveCategoryName(
  typedRaw: string,
  categories: ReadonlyArray<{ name: string }>,
): ResolvedCategory {
  const typed = typedRaw.trim();
  const existing = typed
    ? categories.find(
        (c) => c.name.trim().toLowerCase() === typed.toLowerCase(),
      )
    : undefined;
  return { typed, existing, name: existing?.name ?? typed };
}
