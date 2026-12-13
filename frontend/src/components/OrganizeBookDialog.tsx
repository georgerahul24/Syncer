import { useEffect, useState } from 'react';
import type { Book, Folder } from '../types';
import Dialog from './Dialog';
import styles from './OrganizeBookDialog.module.css';

export default function OrganizeBookDialog({
  book,
  folders,
  onClose,
  onSetFolder,
  onAddTag,
  onRemoveTag,
  onSetSeries,
  onFindSeries,
}: {
  book: Book;
  folders: Folder[];
  onClose: () => void;
  onSetFolder: (folderId: string | null) => void;
  onAddTag: (name: string) => void;
  onRemoveTag: (tagId: string) => void;
  onSetSeries: (series: string | null, seriesIndex: number | null) => void;
  onFindSeries: () => void;
}) {
  const [tagDraft, setTagDraft] = useState('');
  const [seriesDraft, setSeriesDraft] = useState(book.series ?? '');
  const [indexDraft, setIndexDraft] = useState(book.seriesIndex == null ? '' : String(book.seriesIndex));
  // Follow the book when a lookup (or a save) changes it underneath us.
  useEffect(() => {
    setSeriesDraft(book.series ?? '');
    setIndexDraft(book.seriesIndex == null ? '' : String(book.seriesIndex));
  }, [book.series, book.seriesIndex]);

  function saveSeries() {
    const name = seriesDraft.trim() || null;
    const n = parseFloat(indexDraft);
    const index = name && Number.isFinite(n) && n > 0 ? n : null;
    if (name === (book.series ?? null) && index === (book.seriesIndex ?? null)) return;
    onSetSeries(name, index);
  }

  const seriesSourceText =
    book.seriesSource === 'goodreads'
      ? 'Found on Goodreads.'
      : book.seriesSource === 'wikidata'
        ? 'Found on Wikidata.'
      : book.seriesSource === 'openlibrary'
        ? 'Found on Open Library.'
          : book.seriesSource === 'epub'
            ? 'From the book file.'
            : book.seriesSource === 'manual'
              ? 'Set by you.'
              : book.seriesSource === 'none'
                ? 'No series found online.'
                : 'Looking it up…';

  function submitTag() {
    const name = tagDraft.trim();
    if (name) onAddTag(name);
    setTagDraft('');
  }

  return (
    <Dialog width={360} onClose={onClose}>
      <h2 className={styles.title}>Organize &ldquo;{book.title}&rdquo;</h2>

      <div className={styles.group}>
        <div className={styles.label}>Folder</div>
        <select className={styles.select} value={book.folderId ?? ''} onChange={(e) => onSetFolder(e.target.value || null)}>
          <option value="">None</option>
          {folders.map((f) => (
            <option key={f.id} value={f.id}>
              {f.name}
            </option>
          ))}
        </select>
      </div>

      <div className={styles.group}>
        <div className={styles.label}>Series</div>
        <div className={styles.tagInputRow}>
          <input
            className={styles.tagInput}
            placeholder="Not in a series"
            value={seriesDraft}
            onChange={(e) => setSeriesDraft(e.target.value)}
            onBlur={saveSeries}
            onKeyDown={(e) => e.key === 'Enter' && saveSeries()}
            aria-label="Series name"
          />
          <input
            className={`${styles.tagInput} ${styles.seriesIndex}`}
            placeholder="#"
            inputMode="decimal"
            value={indexDraft}
            onChange={(e) => setIndexDraft(e.target.value.replace(/[^0-9.]/g, ''))}
            onBlur={saveSeries}
            onKeyDown={(e) => e.key === 'Enter' && saveSeries()}
            aria-label="Number in series"
          />
        </div>
        <div className={styles.seriesHint}>
          {seriesSourceText}{' '}
          <button type="button" className={styles.linkButton} onClick={onFindSeries}>
            Find automatically
          </button>
        </div>
      </div>

      <div className={styles.group}>
        <div className={styles.label}>Tags</div>
        <div className={styles.tagList}>
          {book.tags.map((t) => (
            <span key={t.id} className={styles.tagPill}>
              {t.name}
              <button type="button" className={styles.tagRemove} onClick={() => onRemoveTag(t.id)} aria-label={`Remove tag ${t.name}`}>
                ✕
              </button>
            </span>
          ))}
          {book.tags.length === 0 && <span style={{ fontSize: '0.8rem', color: 'var(--color-text-tertiary)' }}>No tags yet</span>}
        </div>
        <div className={styles.tagInputRow}>
          <input
            className={styles.tagInput}
            placeholder="Add a tag…"
            value={tagDraft}
            onChange={(e) => setTagDraft(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && submitTag()}
          />
          <button type="button" className={styles.addTagButton} onClick={submitTag}>
            Add
          </button>
        </div>
      </div>

      <div className={styles.footer}>
        <button type="button" className={styles.doneButton} onClick={onClose}>
          Done
        </button>
      </div>
    </Dialog>
  );
}
