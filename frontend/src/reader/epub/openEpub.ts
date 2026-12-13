import ePub from 'epubjs';
import type Book from 'epubjs/types/book';
import type { TocItem } from '../../types';
import { navItemsToToc } from './toc';
import { sanitizeChapter } from './sanitize';
import { readString, writeString } from '../../utils/storage';
import { runWhenIdle } from '../../utils/idle';

/**
 * Opens an EPUB with everything both readers need (EpubReader for Scroll and
 * Pages, FlowReader for Smooth): the book's scripts stripped from every
 * chapter, the table of contents reported, and book-wide locations for an
 * exact percentage. Returns the book and a function that closes it.
 */
export function openEpub(
  bookId: string,
  fileUrl: string,
  { onOutline, onError }: { onOutline: (toc: TocItem[]) => void; onError: (message: string) => void }
): { epubBook: Book; close: () => void } {
  let closed = false;

  // `openAs: 'epub'` is required even though this is a local blob: URL —
  // arguably more so. epub.js's input-type detection (Book#determineType)
  // looks at the URL's file extension to decide between unzipping a packed
  // archive and treating the URL as an already-exploded directory of
  // files, and a blob: URL has no extension at all. Without it, epub.js
  // silently picks "directory" and GETs paths like META-INF/container.xml
  // relative to the blob URL — all of which fail — and the book never
  // finishes opening, since that isn't a rejection epub.js surfaces.
  const epubBook = ePub(fileUrl, { openAs: 'epub' } as any); // eslint-disable-line @typescript-eslint/no-explicit-any
  // Strip the book's own scripts before any chapter is shown. Registered
  // right away: sections share the spine's hooks object, and the first
  // chapter loads as soon as a reader asks for it.
  epubBook.spine.hooks.content.register((doc: Document) => sanitizeChapter(doc));

  epubBook.loaded.navigation
    .then((nav) => {
      if (!closed) onOutline(navItemsToToc(nav.toc));
    })
    .catch(() => {});

  // Book-wide locations give an exact % but generating them walks the
  // entire book's text on the main thread — on a long book that is seconds
  // of work, and it used to land exactly while the reader was starting to
  // scroll, as stutter. So it runs once per book per device: the result is
  // saved and every later open just loads it. The first open defers the
  // walk until the reader has been idle for a moment, and the readers
  // estimate progress until it's done.
  const locationsKey = `syncer:epub-locations:${bookId}`;
  let generateTimer: ReturnType<typeof setTimeout> | undefined;
  epubBook.ready
    .then(() => {
      if (closed) return;
      const saved = readString(locationsKey);
      if (saved) {
        epubBook.locations.load(saved);
        return;
      }
      generateTimer = setTimeout(() => {
        runWhenIdle(() => {
          if (closed) return;
          epubBook.locations
            .generate(1600)
            // If the quota is full it's just regenerated next time.
            .then(() => writeString(locationsKey, epubBook.locations.save()))
            .catch(() => {});
        }, 5000);
      }, 3000);
    })
    .catch(() => {});

  epubBook.opened.catch(() => {
    if (!closed) onError('This EPUB could not be opened. It may be corrupted or invalid.');
  });

  return {
    epubBook,
    close: () => {
      closed = true;
      clearTimeout(generateTimer);
      epubBook.destroy();
    },
  };
}

/** True once book-wide locations exist, so percentageFromCfi is exact. */
export function locationsReady(epubBook: Book): boolean {
  // `.total` isn't in epub.js's bundled Locations type. `length()` is no
  // good here: it's already > 0 while generate() is still running.
  return ((epubBook.locations as unknown as { total?: number }).total ?? 0) > 0;
}
