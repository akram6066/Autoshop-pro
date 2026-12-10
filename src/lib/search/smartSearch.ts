/**
 * One forgiving text matcher for every search box in the app. Pure: no I/O, so it is unit-tested.
 *
 * What "smart" means here:
 *  - Any order, any mix of fields: "205/55 michelin" and "michelin 205/55" find the same thing.
 *    Every word you type must match somewhere (AND), so more words narrow the list.
 *  - Case, accents and punctuation do not matter: "Café", "205 55 16", "205-55-r16" and
 *    "20555r16" all find "205/55R16".
 *  - Phone numbers match in any format: "0712 345", "+254712345" and "712345678" find the same
 *    number.
 *  - Ranking: names that START with what you typed come before names that merely contain it.
 *  - Typos: only when nothing matches exactly, a word of 4+ letters is allowed one slip
 *    ("mishelin" finds "Michelin"). Numbers and sizes are never fuzzy.
 */

/** Lower-case and strip accents ("Café" -> "cafe"). */
export function fold(s: string | null | undefined): string {
  return (s ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

/** Letters and digits only, for punctuation-insensitive comparison. */
export function compact(s: string): string {
  return fold(s).replace(/[^a-z0-9]/g, "");
}

/** The words of a query, folded. Commas count as spaces. */
export function searchTerms(query: string | null | undefined): string[] {
  return fold(query)
    .trim()
    .split(/[\s,]+/)
    .filter(Boolean);
}

/**
 * Local-format phone digits: "+254 712 345 678", "254712345678" and "0712345678" all become
 * "0712345678". Anything that is not a plausible phone number comes back as plain digits.
 */
export function phoneCanon(s: string | null | undefined): string {
  const digits = (s ?? "").replace(/\D/g, "");
  if (digits.startsWith("254") && digits.length >= 11)
    return `0${digits.slice(3)}`;
  if (digits.length === 9 && /^[17]/.test(digits)) return `0${digits}`;
  return digits;
}

/** The two forms of a phone number worth searching: as stored, and in local format. */
export function phoneFields(phone: string | null | undefined): string[] {
  return phone ? [phone, phoneCanon(phone)] : [];
}

/** True when `a` and `b` differ by at most one insert, delete, replace or swap of neighbours. */
function withinOneEdit(a: string, b: string): boolean {
  if (a === b) return true;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  let i = 0;
  while (i < la && i < lb && a[i] === b[i]) i++;
  if (i === la || i === lb) return true; // one is a prefix of the other (length differs by 1)
  if (la === lb) {
    if (a.slice(i + 1) === b.slice(i + 1)) return true; // replace
    return (
      a[i] === b[i + 1] &&
      a[i + 1] === b[i] &&
      a.slice(i + 2) === b.slice(i + 2)
    ); // swap
  }
  return la > lb
    ? a.slice(i + 1) === b.slice(i)
    : a.slice(i) === b.slice(i + 1);
}

export interface MatchOptions {
  /** Allow one typo in words of 4+ letters. Only used as a fallback when nothing matches exactly. */
  fuzzy?: boolean;
}

/** Does the (already folded) haystack satisfy one term? */
function termMatches(
  hay: string,
  hayCompact: string,
  hayWords: string[],
  term: string,
  fuzzy: boolean,
): boolean {
  if (hay.includes(term)) return true;
  const tc = compact(term);
  if (tc.length >= 2 && hayCompact.includes(tc)) return true;
  // A typed phone number: compare in local format ("+254712" -> "0712").
  if (/^\+?\d{3,}$/.test(term)) {
    const digits = term.replace(/\D/g, "");
    const local =
      digits.startsWith("254") && digits.length >= 6
        ? `0${digits.slice(3)}` // a partial international number, e.g. "254712345"
        : phoneCanon(term);
    if (local.length >= 3 && hayCompact.includes(local)) return true;
  }
  if (fuzzy && /^[a-z]{4,}$/.test(term)) {
    return hayWords.some(
      (w) =>
        withinOneEdit(term, w) || withinOneEdit(term, w.slice(0, term.length)),
    );
  }
  return false;
}

/** Does `haystack` satisfy EVERY term? An empty term list matches everything. */
export function textMatchesAll(
  terms: readonly string[],
  haystack: string,
  opts: MatchOptions = {},
): boolean {
  if (terms.length === 0) return true;
  const hay = fold(haystack);
  const hayCompact = compact(hay);
  const hayWords = hay.split(/[^a-z0-9]+/).filter(Boolean);
  return terms.every((t) =>
    termMatches(hay, hayCompact, hayWords, t, !!opts.fuzzy),
  );
}

/** Same, for a record: pass the fields worth searching. */
export function fieldsMatchAll(
  terms: readonly string[],
  fields: ReadonlyArray<string | null | undefined>,
  opts: MatchOptions = {},
): boolean {
  return textMatchesAll(terms, fields.filter(Boolean).join(" "), opts);
}

/**
 * Runs `test` strictly first. Only if that finds nothing, runs it again with typo tolerance, so
 * exact results are never polluted by fuzzy ones.
 */
export function withFuzzyFallback<T>(
  items: readonly T[],
  hasTerms: boolean,
  test: (item: T, opts: MatchOptions) => boolean,
): T[] {
  const strict = items.filter((i) => test(i, { fuzzy: false }));
  if (strict.length > 0 || !hasTerms) return strict;
  return items.filter((i) => test(i, { fuzzy: true }));
}

/**
 * How well `text` (the main label of a result) answers the query; higher is better.
 * Used only to order results that already matched.
 */
export function relevance(terms: readonly string[], text: string): number {
  if (terms.length === 0) return 0;
  const t = fold(text);
  const tc = compact(t);
  const words = t.split(/[^a-z0-9]+/).filter(Boolean);
  const whole = compact(terms.join(""));
  let score = 0;
  if (t === terms.join(" ")) score += 100;
  else if (tc.startsWith(whole)) score += 60;
  else if (tc.includes(whole)) score += 25;
  for (const term of terms) {
    if (words.some((w) => w === term)) score += 12;
    else if (words.some((w) => w.startsWith(term))) score += 8;
    else if (t.includes(term)) score += 3;
  }
  return score;
}

/** A stable sort, best match first. Items with equal scores keep their original order. */
export function sortByRelevance<T>(
  items: readonly T[],
  terms: readonly string[],
  label: (item: T) => string,
): T[] {
  if (terms.length === 0) return [...items];
  return items
    .map((item, index) => ({
      item,
      index,
      score: relevance(terms, label(item)),
    }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((x) => x.item);
}

/**
 * The common case in one call: filter a list of records by `query`, typo-tolerant as a fallback,
 * best match first. `fields` returns the searchable text of a record; `label` is its main text.
 */
export function smartFilter<T>(
  items: readonly T[],
  query: string,
  fields: (item: T) => ReadonlyArray<string | null | undefined>,
  label: (item: T) => string,
): T[] {
  const terms = searchTerms(query);
  if (terms.length === 0) return [...items];
  const matched = withFuzzyFallback(items, true, (item, opts) =>
    fieldsMatchAll(terms, fields(item), opts),
  );
  return sortByRelevance(matched, terms, label);
}
