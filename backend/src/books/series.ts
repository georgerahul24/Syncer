import { db } from '../database/db.js';
import { SERIES_LOOKUP_ENABLED } from '../config.js';
import type { BookRow } from './access.js';
import { bookFilePath } from '../storage/fileStorage.js';
import { extractEpubSeries } from './epubMetadata.js';

/**
 * Works out which series each book belongs to and its number in it, so the
 * library can group a series together in reading order.
 *
 * In order of trust:
 *   1. The EPUB's own metadata (Calibre and EPUB 3 both have a field for it).
 *   2. Goodreads. Its official API closed in 2020, but the search box's own
 *      suggestion lookup is public and returns titles such as
 *      "Killer Spirit (The Squad, #2)". By far the best coverage, newer and
 *      YA series included, and one consistent spelling per series.
 *   3. Wikidata: "part of the series" with a series ordinal.
 *   4. Open Library: edition records carry a free-text series line such as
 *      "Throne of Glass, Book 7".
 * (Google Books has no series field in its public API.)
 *
 * Lookups run one book at a time in the background, about one a second, so
 * a big import never floods either service. A book is looked up once; a
 * network failure leaves it unchecked so the next server start tries again.
 * Anything the user sets by hand ('manual') is never overwritten.
 */

export interface SeriesInfo {
  name: string;
  index: number | null;
}

const USER_AGENT = 'Syncer/1.0 (self-hosted e-reader; series lookup)';
const TIMEOUT_MS = 12_000;
const GAP_MS = 1_000;

async function getJson(url: string, accept = 'application/json'): Promise<any> {
  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, Accept: accept },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`);
  return res.json();
}

/** Lowercase, no accents or punctuation, single spaces: for comparing titles. */
export function normalize(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * Titles to search for. Store titles often carry extras like
 * "Kingdom of Ash (Throne of Glass Book 7)" or "Dune: Deluxe Edition".
 */
export function searchTitles(title: string): string[] {
  const bare = title.replace(/\s*[([][^)\]]*[)\]]\s*/g, ' ').replace(/\s+/g, ' ').trim();
  const beforeColon = bare.split(/\s[:–—-]\s|:\s/)[0].trim();
  return [...new Set([bare, beforeColon].filter((t) => t.length > 1))];
}

/** Whether a candidate's authors plausibly include the book's author. */
function authorMatches(bookAuthor: string | null, candidates: string[]): boolean {
  if (!bookAuthor || candidates.length === 0) return true;
  const want = normalize(bookAuthor).split(' ').filter((w) => w.length >= 3);
  const have = normalize(candidates.join(' '));
  return want.length === 0 || want.some((w) => have.split(' ').includes(w));
}

function titleMatches(title: string, label: string, authorOk: boolean): boolean {
  const a = normalize(title);
  const b = normalize(label);
  if (!a || !b) return false;
  if (a === b) return true;
  // "Prisoner of Azkaban" vs "Harry Potter and the Prisoner of Azkaban":
  // fine when the author agrees too.
  return authorOk && Math.min(a.length, b.length) >= 8 && (a.includes(b) || b.includes(a));
}

function parseIndex(v: unknown): number | null {
  const n = parseFloat(String(v ?? ''));
  return Number.isFinite(n) && n > 0 && n < 1000 ? n : null;
}

// --- Goodreads --------------------------------------------------------------

// "Killer Spirit (The Squad, #2)", "Words of Radiance (The Stormlight
// Archive, #2)", "Heir of Fire (Throne of Glass, #3)".
const GOODREADS_TITLE = /^(.*\S)\s+\(([^()#]+?),?\s*#(\d+(?:\.\d+)?)(?:-\d+)?\)$/;

export async function lookupGoodreads(title: string, author: string | null): Promise<SeriesInfo | null> {
  const q = new URLSearchParams({ format: 'json', q: author ? `${title} ${author.split(',')[0]}` : title });
  const results = await getJson(`https://www.goodreads.com/book/auto_complete?${q}`);
  for (const r of Array.isArray(results) ? results : []) {
    const m = String(r?.title ?? '').match(GOODREADS_TITLE);
    if (!m) continue;
    const authorOk = authorMatches(author, r?.author?.name ? [r.author.name] : []);
    if (!authorOk || !titleMatches(title, m[1], authorOk)) continue;
    return { name: m[2].trim(), index: parseIndex(m[3]) };
  }
  return null;
}

// --- Wikidata ---------------------------------------------------------------

const WIKIDATA_QUERY = `SELECT ?item ?itemLabel ?seriesLabel ?ord (GROUP_CONCAT(DISTINCT ?authorLabel; separator="|") AS ?authors) WHERE {
  SERVICE wikibase:mwapi {
    bd:serviceParam wikibase:endpoint "www.wikidata.org"; wikibase:api "EntitySearch";
      mwapi:search "$TITLE"; mwapi:language "en"; mwapi:limit "15".
    ?item wikibase:apiOutputItem mwapi:item.
  }
  ?item p:P179 ?st. ?st ps:P179 ?series.
  OPTIONAL { ?st pq:P1545 ?ord }
  OPTIONAL { ?item wdt:P50 ?author. ?author rdfs:label ?authorLabel. FILTER(LANG(?authorLabel) = "en") }
  ?item rdfs:label ?itemLabel. FILTER(LANG(?itemLabel) = "en")
  ?series rdfs:label ?seriesLabel. FILTER(LANG(?seriesLabel) = "en")
} GROUP BY ?item ?itemLabel ?seriesLabel ?ord`;

export async function lookupWikidata(title: string, author: string | null): Promise<SeriesInfo | null> {
  // The title goes inside a SPARQL string literal: keep only characters
  // that can't end it or escape out of it.
  const safe = title.replace(/["\\\n\r]/g, ' ');
  const url = 'https://query.wikidata.org/sparql?query=' + encodeURIComponent(WIKIDATA_QUERY.replace('$TITLE', safe));
  const data = await getJson(url, 'application/sparql-results+json');
  const rows: any[] = data?.results?.bindings ?? [];

  let best: { info: SeriesInfo; score: number } | null = null;
  for (const r of rows) {
    const label = r.itemLabel?.value ?? '';
    const authors = String(r.authors?.value ?? '').split('|').filter(Boolean);
    const authorOk = authorMatches(author, authors);
    if (!authorOk || !titleMatches(title, label, authorOk)) continue;
    const index = parseIndex(r.ord?.value);
    const score = (normalize(label) === normalize(title) ? 2 : 0) + (index !== null ? 1 : 0) + (authors.length ? 1 : 0);
    if (!best || score > best.score) best = { info: { name: r.seriesLabel.value, index }, score };
  }
  return best?.info ?? null;
}

// --- Open Library -----------------------------------------------------------

/**
 * Splits a free-text series line into name and number:
 * "Throne of Glass, Book 7", "Throne of glass ; 7", "Discworld #12",
 * "The Expanse (Volume 3)", "Mistborn series".
 */
export function parseSeriesLine(line: string): SeriesInfo | null {
  const s = line.replace(/\s+/g, ' ').trim();
  const m = s.match(/^(.*?)[\s,;:.(#-]*(?:book|bk|vol|volume|no|number|part|tome)?\.?\s*#?\s*(\d+(?:\.\d+)?)\s*\)?$/i);
  const name = (m ? m[1] : s)
    .replace(/[\s,;:.(#-]+$/, '')
    .replace(/\s*\(?\bseries\)?$/i, '')
    .trim();
  if (name.length < 2 || /^\d+$/.test(name)) return null;
  return { name, index: m ? parseIndex(m[2]) : null };
}

export async function lookupOpenLibrary(title: string, author: string | null): Promise<SeriesInfo | null> {
  const q = new URLSearchParams({ title, limit: '3', fields: 'key,title,author_name' });
  if (author) q.set('author', author.split(',')[0]);
  const search = await getJson(`https://openlibrary.org/search.json?${q}`);

  for (const doc of search?.docs ?? []) {
    const authorOk = authorMatches(author, doc.author_name ?? []);
    if (!authorOk || !titleMatches(title, doc.title ?? '', authorOk) || !doc.key) continue;
    const editions = await getJson(`https://openlibrary.org${doc.key}/editions.json?limit=60`);

    // Editions disagree and some have no series line at all. Take the name
    // most of them agree on, and the most common number given for it.
    const votes = new Map<string, { name: string; count: number; indexes: Map<number, number> }>();
    for (const ed of editions?.entries ?? []) {
      for (const line of [].concat(ed.series ?? [])) {
        const parsed = typeof line === 'string' ? parseSeriesLine(line) : null;
        if (!parsed) continue;
        const key = normalize(parsed.name);
        const v = votes.get(key) ?? { name: parsed.name, count: 0, indexes: new Map() };
        v.count++;
        if (parsed.index !== null) v.indexes.set(parsed.index, (v.indexes.get(parsed.index) ?? 0) + 1);
        votes.set(key, v);
      }
    }
    const top = [...votes.values()].sort((a, b) => b.count - a.count || b.indexes.size - a.indexes.size)[0];
    if (top) {
      const index = [...top.indexes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
      return { name: top.name, index };
    }
  }
  return null;
}

// --- Putting it together ----------------------------------------------------

type Found = SeriesInfo & { source: 'epub' | 'goodreads' | 'wikidata' | 'openlibrary' };

export async function findSeries(book: BookRow): Promise<Found | null> {
  let embedded: SeriesInfo | null = null;
  if (book.format === 'epub') {
    try {
      embedded = extractEpubSeries(bookFilePath(book.userId, book.id, book.format));
    } catch {
      embedded = null;
    }
    if (embedded && embedded.index !== null) return { ...embedded, source: 'epub' };
  }

  const online = await findOnline(book.title, book.author);
  if (online && online.index !== null) return online;
  if (embedded) return { ...embedded, source: 'epub' };
  return online;
}

// Online answers already found this run, by title and author, so several
// copies or formats of one book cost one lookup. Failures aren't cached.
const answers = new Map<string, Found | null>();
let usedNetwork = false;

async function findOnline(title: string, author: string | null): Promise<Found | null> {
  const key = `${normalize(title)}|${normalize(author ?? '')}`;
  if (answers.has(key)) return answers.get(key)!;
  usedNetwork = true;
  const found = await askServices(title, author);
  answers.set(key, found);
  return found;
}

async function askServices(bookTitle: string, author: string | null): Promise<Found | null> {
  let failure: unknown = null;
  // A series without a number (Wikidata knows Prisoner of Azkaban is Harry
  // Potter but not that it's book 3) is kept while the next service is
  // asked, in case that one has the number.
  let partial: Found | null = null;
  for (const [source, lookup] of [
    ['goodreads', lookupGoodreads],
    ['wikidata', lookupWikidata],
    ['openlibrary', lookupOpenLibrary],
  ] as const) {
    for (const title of searchTitles(bookTitle)) {
      try {
        const found = await lookup(title, author);
        if (!found) continue;
        if (found.index !== null) {
          // Keep the first service's name so one series isn't split in two
          // by spelling ("Harry Potter" vs "Harry Potter series").
          return partial ? { ...partial, index: found.index } : { ...found, source };
        }
        partial ??= { ...found, source };
        break;
      } catch (err) {
        failure = err;
      }
    }
  }
  if (partial) return partial;
  // Nothing found, but a service was unreachable: say so, so the book is
  // retried later rather than marked as not in a series.
  if (failure) throw failure;
  return null;
}

// Book ids waiting for a lookup. New uploads go to the front, so a book
// you just added isn't stuck behind a startup backfill of a big library.
const queue: string[] = [];
let draining = false;

async function lookupOne(bookId: string) {
  const book = db.prepare(`SELECT * FROM books WHERE id = ?`).get(bookId) as BookRow | undefined;
  if (!book || book.seriesSource === 'manual') return;
  let found: Found | null;
  try {
    found = await findSeries(book);
  } catch (err) {
    console.warn(`[series] lookup for "${book.title}" failed, will retry next start:`, err instanceof Error ? err.message : err);
    return;
  }
  db.prepare(
    `UPDATE books SET series = ?, seriesIndex = ?, seriesSource = ?, seriesCheckedAt = ?
     WHERE id = ? AND (seriesSource IS NULL OR seriesSource != 'manual')`
  ).run(found?.name ?? null, found?.index ?? null, found?.source ?? 'none', new Date().toISOString(), book.id);
}

async function drain() {
  if (draining) return;
  draining = true;
  try {
    while (queue.length) {
      const id = queue.shift()!;
      usedNetwork = false;
      await lookupOne(id);
      // Only pause after a real network lookup, not a cached answer.
      if (queue.length && usedNetwork) await new Promise((r) => setTimeout(r, GAP_MS));
    }
  } finally {
    draining = false;
  }
}

/** Looks a book up in the background. Safe to call repeatedly. */
export function queueSeriesLookup(bookId: string, { front = true } = {}) {
  if (!SERIES_LOOKUP_ENABLED) return;
  const at = queue.indexOf(bookId);
  if (at !== -1) queue.splice(at, 1);
  if (front) queue.unshift(bookId);
  else queue.push(bookId);
  void drain();
}

// When the lookup gets better (a new source), books it previously found
// nothing for, or no number for, are worth one more try. Bump this then.
const LOOKUP_REVISED_AT = '2026-12-13T18:00:00.000Z';

/** At startup: every book not looked up yet, or worth looking up again. */
export function backfillSeries() {
  const rows = db
    .prepare(
      `SELECT id FROM books
       WHERE seriesCheckedAt IS NULL
          OR (seriesSource != 'manual' AND (series IS NULL OR seriesIndex IS NULL) AND seriesCheckedAt < ?)
       ORDER BY createdAt DESC`
    )
    .all(LOOKUP_REVISED_AT) as Array<{ id: string }>;
  for (const r of rows) queueSeriesLookup(r.id, { front: false });
}
