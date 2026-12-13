import type { Book } from '../types';

/** "Book 7", "Book 4.5", or null when the number isn't known. */
export function seriesNumber(book: Book): string | null {
  return book.seriesIndex == null ? null : `Book ${Number(book.seriesIndex.toFixed(2))}`;
}

/**
 * "Book 7 · Throne of Glass" for a book card, or null when not in a series.
 * The number goes first so a long series name can't push it out of view.
 * Under a heading that already names the series, just "Book 7".
 */
export function seriesLabel(book: Book, { withName = true } = {}): string | null {
  if (!book.series) return null;
  const n = seriesNumber(book);
  if (!withName) return n;
  return n ? `${n} · ${book.series}` : book.series;
}

const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

/**
 * Alphabetical, except that a series sorts as one block under its own name,
 * in reading order: Throne of Glass 1, 2, 3… Books whose number isn't known
 * go after the numbered ones.
 */
export function compareBooks(a: Book, b: Book): number {
  const byName = collator.compare(a.series ?? a.title, b.series ?? b.title);
  if (byName !== 0) return byName;
  if (a.series && b.series) {
    const ai = a.seriesIndex ?? Infinity;
    const bi = b.seriesIndex ?? Infinity;
    if (ai !== bi) return ai - bi;
  }
  return collator.compare(a.title, b.title);
}

/**
 * Series with at least `min` books, each in reading order. The series you
 * read most recently comes first, so the one you're in the middle of is
 * always at the top. Series you haven't started follow, A to Z.
 */
export function groupBySeries(books: Book[], min = 2): Array<{ name: string; books: Book[] }> {
  const groups = new Map<string, { name: string; books: Book[] }>();
  for (const b of books) {
    if (!b.series) continue;
    const key = b.series.toLocaleLowerCase();
    if (!groups.has(key)) groups.set(key, { name: b.series, books: [] });
    groups.get(key)!.books.push(b);
  }
  return [...groups.values()]
    .filter((g) => g.books.length >= min)
    .map((g) => ({
      ...g,
      books: g.books.sort(compareBooks),
      lastRead: g.books.reduce((latest, b) => {
        const t = b.progress?.updatedAt ?? '';
        return t > latest ? t : latest;
      }, ''),
    }))
    .sort((a, b) => (a.lastRead !== b.lastRead ? (a.lastRead > b.lastRead ? -1 : 1) : collator.compare(a.name, b.name)))
    .map(({ name, books }) => ({ name, books }));
}
