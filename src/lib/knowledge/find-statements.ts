/**
 * What the Knowledge screen's search box finds among the statements.
 *
 * The box filters topics by name; this is the other half: the statements
 * themselves, by their words and, when the user has downloaded the model for
 * it, by what they mean. Pure: the backend is a parameter.
 *
 * Nothing here is for a model, so no audience is named: this is the user
 * reading their own library on their own screen.
 */

import type { ClaimHit } from "./types";

/** Shorter than this is a letter or two, and matches half the library. */
export const FIND_MIN_CHARS = 3;
/** Statements listed at most. The topics are the way in; this is a shortcut. */
export const FIND_LIMIT = 10;
/**
 * How many of them the search by words may fill while the search by meaning
 * is in use. Without this a common word would fill the list, and the
 * statements that say it differently would never be seen.
 */
export const FIND_WORD_SLOTS = 6;

export interface FoundStatement {
  hit: ClaimHit;
  /** Found by what it says, not by a word it shares with the query. */
  byMeaning: boolean;
}

export interface FindStatementsApi {
  knowledgeSearch: (query: string, limit: number, matchAny?: boolean) => Promise<ClaimHit[]>;
  knowledgeSearchMeaning: (query: string, limit: number) => Promise<ClaimHit[]>;
}

/** Two hits are the same statement when they quote the same place in the
 *  same source and say the same thing. */
function keyOf(hit: ClaimHit): string {
  return `${hit.source.id}\u0000${hit.start}\u0000${hit.text}`;
}

/** The query as it is searched for, or `null` when it is too short. */
export function findQuery(input: string): string | null {
  const query = input.replace(/\s+/g, " ").trim();
  return query.length >= FIND_MIN_CHARS ? query : null;
}

/** The statements that have every word of `query`. */
export async function findByWords(api: FindStatementsApi, query: string, byMeaningToo: boolean): Promise<FoundStatement[]> {
  const limit = byMeaningToo ? FIND_WORD_SLOTS : FIND_LIMIT;
  return (await api.knowledgeSearch(query, limit, false)).slice(0, limit).map((hit) => ({ hit, byMeaning: false }));
}

/**
 * `found` with the statements that mean something like `query` after it,
 * until there are {@link FIND_LIMIT}. One that was found by its words already
 * stays where it is.
 */
export async function addByMeaning(
  api: FindStatementsApi,
  query: string,
  found: FoundStatement[],
): Promise<FoundStatement[]> {
  const seen = new Set(found.map((entry) => keyOf(entry.hit)));
  const all = [...found];
  // Asked for the whole list: what the words found is usually found again.
  for (const hit of await api.knowledgeSearchMeaning(query, FIND_LIMIT + found.length)) {
    if (all.length >= FIND_LIMIT) break;
    const key = keyOf(hit);
    if (seen.has(key)) continue;
    seen.add(key);
    all.push({ hit, byMeaning: true });
  }
  return all;
}
