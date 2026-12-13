import { useEffect, useRef, useState } from 'react';
import type Book from 'epubjs/types/book';
import type { ReaderComponentProps } from '../types';
import type { AnnotationColor, EpubAnnotationLocation, EpubLocation } from '../../types';
import HighlightPopup, { COLORS, COLOR_VAR } from '../HighlightPopup';
import EpubSearchOverlay from '../epub/EpubSearchOverlay';
import { useReadingSessionTracker } from '../analytics/useReadingSessionTracker';
import { clampPadding, useViewportSize } from '../padding';
import { runWhenIdle } from '../../utils/idle';
import { useDismissOnOutside } from '../../hooks/useDismissOnOutside';
import { openEpub, locationsReady } from '../epub/openEpub';
import { FONT_STACKS, READING_THEMES, TEXT_ELEMENTS } from '../epub/themes';
import { BookStyles, cfiFromScreen, rangeFromCfi, renderChapter, spineIndexOfCfi, spineSections, type FlowChapter } from './flowBook';
import epubStyles from '../epub/EpubReader.module.css';
import styles from './FlowReader.module.css';

/**
 * Smooth mode: the whole book as one page that scrolls from the first
 * chapter to the last with nothing in between.
 *
 * Unlike the Scroll and Pages readers (../epub/EpubReader.tsx) this doesn't
 * use epub.js to show the book at all, only to read the file. Each chapter
 * is converted to plain HTML (flowBook.ts) and put straight into this page,
 * one <section> after another, so scrolling is just the browser scrolling.
 * No iframes means none of WebKit's iframe quirks, and no chapter loading
 * machinery to fight. Positions and highlights are the same CFIs the other
 * readers use (see flowBook.ts for how they map), so everything syncs.
 */

interface PendingSelection {
  cfiRange: string;
  chapterHref: string;
  text: string;
  x: number;
  y: number;
}

// What the next reported position is: a jump we made for the user (publish
// at once), one we made for them (initial/remote position, a highlight
// peek: never publish), or plain scrolling (publish, debounced).
type Intent = 'discrete' | 'suppress' | null;

export default function FlowReader({
  book,
  fileUrl,
  settings,
  annotations,
  initialPosition,
  remoteUpdate,
  onLocalPositionChange,
  onCreateAnnotation,
  onOutlineLoaded,
  outlineTarget,
  onOutlineTargetHandled,
  focusAnnotationId,
  onFocusHandled,
  searchOpen,
  onSearchOpenChange,
  controlsVisible,
  onActivity,
  onError,
}: ReaderComponentProps) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const bookStyleRef = useRef<HTMLStyleElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);

  const epubBookRef = useRef<Book | null>(null);
  const chaptersRef = useRef<(FlowChapter | null)[]>([]);
  const sectionElsRef = useRef<HTMLElement[]>([]);
  const loadingRef = useRef(new Map<number, Promise<FlowChapter | null>>());
  const annotationsRef = useRef(annotations);
  annotationsRef.current = annotations;
  const intentRef = useRef<Intent>(null);
  const intentTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const appliedRevisionRef = useRef<number | null>(null);
  const appliedRemoteRevisionRef = useRef<number | null>(null);
  // The text node at the top of the screen and where it sat, in scroll
  // content pixels. See keepStill.
  const anchorRef = useRef<{ node: Node; top: number } | null>(null);

  const [ready, setReady] = useState(false);
  const [progress, setProgress] = useState(0);
  const [selection, setSelection] = useState<PendingSelection | null>(null);
  const [bookForSearch, setBookForSearch] = useState<Book | null>(null);

  useReadingSessionTracker(book.id, progress);
  useDismissOnOutside(popupRef, () => setSelection(null), !!selection);

  const viewport = useViewportSize();
  const pad = clampPadding(settings.padding, viewport.width, viewport.height);

  // ------------------------------------------------------------------------
  // Chapters
  // ------------------------------------------------------------------------

  function chapterAt(el: Node | null): FlowChapter | null {
    const section = (el instanceof Element ? el : el?.parentElement)?.closest('.flow-chapter');
    if (!section) return null;
    return chaptersRef.current.find((c) => c?.el === section) ?? null;
  }

  function ensureChapter(index: number): Promise<FlowChapter | null> {
    const done = chaptersRef.current[index];
    if (done) return Promise.resolve(done);
    let pending = loadingRef.current.get(index);
    if (pending) return pending;
    const epubBook = epubBookRef.current;
    const el = sectionElsRef.current[index];
    const section = epubBook ? spineSections(epubBook)[index] : undefined;
    if (!epubBook || !el || !section || !bookStyleRef.current) return Promise.resolve(null);
    const styles = bookStylesRef.current!;
    pending = renderChapter(epubBook, section, el, styles)
      .then((doc) => {
        if (epubBookRef.current !== epubBook) return null;
        const ch: FlowChapter = { index, section, doc, el };
        chaptersRef.current[index] = ch;
        // Right away, in the same task that filled the chapter, so a chapter
        // landing above is corrected before it is ever painted.
        keepStill();
        refreshHighlights();
        return ch;
      })
      .catch((err) => {
        console.error('flow reader: chapter failed to load', index, err);
        return null;
      });
    loadingRef.current.set(index, pending);
    return pending;
  }
  const bookStylesRef = useRef<BookStyles | null>(null);

  // ------------------------------------------------------------------------
  // Where the reader is
  // ------------------------------------------------------------------------

  const textNodesCache = useRef(new WeakMap<HTMLElement, Text[]>());
  function textNodes(el: HTMLElement): Text[] {
    let nodes = textNodesCache.current.get(el);
    if (!nodes) {
      nodes = [];
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
        acceptNode: (n) => (n.nodeValue && n.nodeValue.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT),
      });
      for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n as Text);
      textNodesCache.current.set(el, nodes);
    }
    return nodes;
  }

  function rectOf(node: Node, start?: number, end?: number): DOMRect {
    const range = document.createRange();
    if (start == null) range.selectNodeContents(node);
    else {
      range.setStart(node, start);
      range.setEnd(node, end ?? start);
    }
    return range.getBoundingClientRect();
  }

  /** The first character at the top of the screen. */
  function topPoint(): { ch: FlowChapter; node: Node; offset: number } | null {
    const scroller = scrollerRef.current;
    if (!scroller) return null;
    const top = scroller.getBoundingClientRect().top + 1;
    const ch = chaptersRef.current.find((c) => c && c.el.getBoundingClientRect().bottom > top);
    if (!ch) return null;
    const nodes = textNodes(ch.el);
    // Text runs top to bottom, so the first node still showing is found by
    // halving.
    let lo = 0;
    let hi = nodes.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (rectOf(nodes[mid]).bottom > top) hi = mid;
      else lo = mid + 1;
    }
    const node = nodes[lo];
    if (!node) return { ch, node: ch.el, offset: 0 };
    lo = 0;
    hi = node.length - 1;
    if (rectOf(node).top < top) {
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (rectOf(node, mid, mid + 1).bottom > top) hi = mid;
        else lo = mid + 1;
      }
    }
    return { ch, node, offset: Math.max(0, lo) };
  }

  /** Where a node sits, in scroll content pixels. */
  function contentTop(node: Node): number {
    const scroller = scrollerRef.current!;
    const rect = node.nodeType === Node.TEXT_NODE ? rectOf(node) : (node as Element).getBoundingClientRect();
    return rect.top - scroller.getBoundingClientRect().top + scroller.scrollTop;
  }

  // Always settles any pending move first. Otherwise a re-measure that
  // happens to land between a chapter appearing above and the correction
  // for it would take the shifted spot as the new normal, and the page
  // would drift back a chapter for each one that loaded.
  function recordAnchor() {
    keepStill();
    const p = topPoint();
    anchorRef.current = p ? { node: p.node, top: contentTop(p.node) } : null;
  }

  // Keeps the text being read where it is when anything above it changes
  // height: a chapter loading in above, an image finishing, a font
  // arriving, the font size changing. Measure where the anchor moved and
  // scroll by exactly that, whatever the cause. Safari has no scroll
  // anchoring of its own, and Chromium's is switched off (see the
  // stylesheet) so this is the only one.
  function keepStill() {
    const scroller = scrollerRef.current;
    const anchor = anchorRef.current;
    if (!scroller || !anchor || !anchor.node.isConnected) return;
    const now = contentTop(anchor.node);
    const moved = now - anchor.top;
    if (Math.abs(moved) >= 1) scroller.scrollTop += moved;
    anchor.top = now;
  }

  function setIntent(intent: Intent) {
    intentRef.current = intent;
    if (intentTimerRef.current) clearTimeout(intentTimerRef.current);
    // A jump to where the reader already is scrolls nothing, so no report
    // would ever consume this. Don't let it swallow the next real scroll.
    intentTimerRef.current = setTimeout(() => (intentRef.current = null), 1000);
  }

  function report() {
    const epubBook = epubBookRef.current;
    const p = topPoint();
    if (!epubBook || !p) return;
    const cfi = cfiFromScreen(p.ch, p.node, p.offset);
    if (!cfi) return;
    let pct: number;
    if (locationsReady(epubBook)) pct = epubBook.locations.percentageFromCfi(cfi);
    else {
      const rect = p.ch.el.getBoundingClientRect();
      const top = scrollerRef.current!.getBoundingClientRect().top;
      const within = rect.height ? Math.min(1, Math.max(0, (top - rect.top) / rect.height)) : 0;
      pct = (p.ch.index + within) / spineSections(epubBook).length;
    }
    setProgress(Math.round(pct * 1000) / 1000);

    const intent = intentRef.current;
    intentRef.current = null;
    if (intent === 'suppress') return;
    const loc: EpubLocation = { cfi, chapterHref: p.ch.section.href, scrollOffset: 0 };
    onLocalPositionChange('epub-cfi', loc, pct, intent === 'discrete' ? { immediate: true } : undefined);
  }

  // ------------------------------------------------------------------------
  // Jumps
  // ------------------------------------------------------------------------

  function scrollToNode(node: Node, offset: number | undefined, intent: Intent) {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    // A jump replaces the anchor outright; the old one must not nudge it.
    anchorRef.current = null;
    let top: number;
    if (node.nodeType === Node.TEXT_NODE && offset != null) {
      const text = node as Text;
      const o = Math.min(offset, Math.max(0, text.length - 1));
      const rect = rectOf(text, o, Math.min(text.length, o + 1));
      top = rect.top - scroller.getBoundingClientRect().top + scroller.scrollTop;
    } else top = contentTop(node);
    setIntent(intent);
    scroller.scrollTop = Math.max(0, Math.round(top));
    recordAnchor();
  }

  async function jumpToCfi(cfi: string, intent: Intent) {
    const index = spineIndexOfCfi(cfi);
    if (index < 0) return;
    const ch = await ensureChapter(index);
    if (!ch) return;
    const range = rangeFromCfi(ch, cfi);
    if (range) scrollToNode(range.startContainer, range.startOffset, intent);
    else scrollToNode(ch.el, undefined, intent);
  }

  async function jumpToHref(index: number, fragment: string, intent: Intent) {
    const ch = await ensureChapter(index);
    if (!ch) return;
    const target = fragment ? ch.el.querySelector(`[id="${CSS.escape(fragment)}"]`) : null;
    scrollToNode(target ?? ch.el, undefined, intent);
  }

  function jumpToBookHref(href: string, intent: Intent) {
    const epubBook = epubBookRef.current;
    if (!epubBook) return;
    const [path, fragment = ''] = href.split('#');
    const section = epubBook.spine.get(path) ?? epubBook.spine.get(href);
    if (section) jumpToHref(section.index, decodeURIComponent(fragment), intent);
  }

  // ------------------------------------------------------------------------
  // Highlights: drawn with the CSS Custom Highlight API, so the chapter DOM
  // is never edited (see flowBook.ts for why that matters).
  // ------------------------------------------------------------------------

  function refreshHighlights() {
    const registry = (CSS as unknown as { highlights?: Map<string, unknown> }).highlights;
    const HighlightCtor = (window as unknown as { Highlight?: new (...ranges: Range[]) => { add(r: Range): void } }).Highlight;
    if (!registry || !HighlightCtor) return;
    const byColor = new Map<AnnotationColor, { add(r: Range): void }>();
    for (const c of COLORS) byColor.set(c, new HighlightCtor());
    // A new highlight can briefly be in the list twice (the optimistic copy
    // and the saved one). Drawn twice it would look darker.
    const seen = new Set<string>();
    for (const a of annotationsRef.current) {
      if (a.locationType !== 'epub') continue;
      const cfi = (a.location as EpubAnnotationLocation).cfiRange;
      const key = `${cfi}:${a.color}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const ch = chaptersRef.current[spineIndexOfCfi(cfi)];
      if (!ch) continue;
      const range = rangeFromCfi(ch, cfi);
      if (range && !range.collapsed) byColor.get(a.color)?.add(range);
    }
    for (const [c, h] of byColor) registry.set(`flow-${c}`, h);
  }

  // ------------------------------------------------------------------------
  // Opening the book
  // ------------------------------------------------------------------------

  useEffect(() => {
    let cancelled = false;
    setReady(false);
    chaptersRef.current = [];
    loadingRef.current = new Map();
    appliedRevisionRef.current = null;
    appliedRemoteRevisionRef.current = null;
    anchorRef.current = null;

    const { epubBook, close } = openEpub(book.id, fileUrl, {
      onOutline: (toc) => !cancelled && onOutlineLoaded(toc),
      onError: (message) => !cancelled && onError(message),
    });
    epubBookRef.current = epubBook;
    setBookForSearch(epubBook);
    bookStylesRef.current = new BookStyles(bookStyleRef.current!);

    epubBook.opened
      .then(async () => {
        if (cancelled || !contentRef.current) return;
        const sections = spineSections(epubBook);
        const els = sections.map((_, i) => {
          const el = document.createElement('section');
          el.className = 'flow-chapter';
          el.dataset.spine = String(i);
          return el;
        });
        sectionElsRef.current = els;
        chaptersRef.current = new Array(sections.length).fill(null);
        contentRef.current.replaceChildren(...els);

        const startCfi = initialPosition ? (initialPosition.location as EpubLocation).cfi : undefined;
        let start = startCfi ? spineIndexOfCfi(startCfi) : -1;
        if (start < 0) start = Math.max(0, sections.findIndex((s) => s.linear));
        await ensureChapter(start);
        if (cancelled) return;
        if (startCfi) await jumpToCfi(startCfi, 'suppress');
        if (cancelled) return;
        if (initialPosition) appliedRevisionRef.current = initialPosition.revision;
        setReady(true);
        scrollerRef.current?.focus({ preventScroll: true });

        // The rest of the book, nearest chapters first, one at a time in
        // spare moments so opening stays fast and scrolling stays smooth.
        // keepStill holds the page still as chapters land above.
        const order: number[] = [];
        for (let d = 1; d < sections.length; d++) {
          if (start + d < sections.length) order.push(start + d);
          if (start - d >= 0) order.push(start - d);
        }
        const step = () => {
          if (cancelled) return;
          const next = order.shift();
          if (next == null) return;
          ensureChapter(next).then(() => runWhenIdle(step, 300));
        };
        step();
      })
      .catch(() => {
        if (!cancelled) onError('This EPUB could not be opened. It may be corrupted or invalid.');
      });

    return () => {
      cancelled = true;
      close();
      epubBookRef.current = null;
      chaptersRef.current = [];
      sectionElsRef.current = [];
      contentRef.current?.replaceChildren();
      if (bookStyleRef.current) bookStyleRef.current.textContent = '';
      const registry = (CSS as unknown as { highlights?: Map<string, unknown> }).highlights;
      for (const c of COLORS) registry?.delete(`flow-${c}`);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [book.id, fileUrl]);

  // Scrolling: keep the anchor fresh every frame, report once it settles.
  useEffect(() => {
    const scroller = scrollerRef.current;
    const content = contentRef.current;
    if (!ready || !scroller || !content) return;
    let frame = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onScroll = () => {
      onActivity();
      if (!frame)
        frame = requestAnimationFrame(() => {
          frame = 0;
          recordAnchor();
        });
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => runWhenIdle(report, 500), 300);
    };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    const resizeObserver = new ResizeObserver(() => keepStill());
    resizeObserver.observe(content);
    return () => {
      scroller.removeEventListener('scroll', onScroll);
      resizeObserver.disconnect();
      cancelAnimationFrame(frame);
      if (timer) clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready]);

  // A later authoritative position (a reconnect reconciled state).
  useEffect(() => {
    if (!ready || !initialPosition) return;
    if (appliedRevisionRef.current === initialPosition.revision) return;
    appliedRevisionRef.current = initialPosition.revision;
    jumpToCfi((initialPosition.location as EpubLocation).cfi, 'suppress');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, initialPosition]);

  // A position from another device: jump there, never republish it.
  useEffect(() => {
    if (!ready || !remoteUpdate) return;
    if (appliedRemoteRevisionRef.current === remoteUpdate.revision) return;
    appliedRemoteRevisionRef.current = remoteUpdate.revision;
    jumpToCfi((remoteUpdate.location as EpubLocation).cfi, 'suppress');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, remoteUpdate]);

  useEffect(() => {
    if (!ready || !outlineTarget) return;
    if (outlineTarget.href) jumpToBookHref(outlineTarget.href, 'discrete');
    onOutlineTargetHandled();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, outlineTarget, onOutlineTargetHandled]);

  // Looking at a highlight from the panel is a peek, not "I'm reading here".
  useEffect(() => {
    if (!focusAnnotationId) return;
    const target = annotations.find((a) => a.id === focusAnnotationId && a.locationType === 'epub');
    if (target && ready) jumpToCfi((target.location as EpubAnnotationLocation).cfiRange, 'suppress');
    onFocusHandled();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusAnnotationId, annotations, onFocusHandled, ready]);

  useEffect(() => {
    if (ready) refreshHighlights();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [annotations, ready]);

  // Picking text to highlight. Waits for the selection to hold still, so a
  // tap that briefly selects a word doesn't pop the picker up.
  useEffect(() => {
    const content = contentRef.current;
    if (!ready || !content) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const check = () => {
      const sel = document.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount) return;
      const range = sel.getRangeAt(0);
      if (!content.contains(range.commonAncestorContainer)) return;
      const ch = chapterAt(range.startContainer);
      if (!ch || chapterAt(range.endContainer) !== ch) return;
      const text = sel.toString().trim();
      if (!text) return;
      const cfiRange = cfiFromScreen(ch, range.startContainer, range.startOffset, range.endContainer, range.endOffset);
      if (!cfiRange) return;
      const rect = range.getBoundingClientRect();
      setSelection({ cfiRange, chapterHref: ch.section.href, text, x: rect.left + rect.width / 2, y: rect.top });
    };
    const onSelectionChange = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(check, 550);
    };
    const onPointerDown = () => setSelection(null);
    // Links inside the book: within the book they scroll to the target,
    // anything else opens outside the app.
    const onClick = (e: MouseEvent) => {
      const a = (e.target as Element | null)?.closest?.('a[href]');
      if (!a || !content.contains(a)) return;
      e.preventDefault();
      const href = a.getAttribute('href') ?? '';
      if (/^(https?:|mailto:)/i.test(href)) {
        window.open(href, '_blank', 'noopener');
        return;
      }
      const ch = chapterAt(a);
      if (!ch) return;
      if (href.startsWith('#')) {
        jumpToHref(ch.index, decodeURIComponent(href.slice(1)), 'discrete');
        return;
      }
      const url = new URL(href, `https://book.invalid/${ch.section.href}`);
      jumpToBookHref(decodeURIComponent(url.pathname.slice(1)) + url.hash, 'discrete');
    };
    document.addEventListener('selectionchange', onSelectionChange);
    content.addEventListener('pointerdown', onPointerDown);
    content.addEventListener('click', onClick);
    return () => {
      if (timer) clearTimeout(timer);
      document.removeEventListener('selectionchange', onSelectionChange);
      content.removeEventListener('pointerdown', onPointerDown);
      content.removeEventListener('click', onClick);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready]);

  function confirmHighlight(color: AnnotationColor) {
    if (!selection) return;
    onCreateAnnotation({
      type: 'highlight',
      color,
      locationType: 'epub',
      location: { cfiRange: selection.cfiRange, chapterHref: selection.chapterHref },
      selectedText: selection.text,
    });
    document.getSelection()?.removeAllRanges();
    setSelection(null);
  }

  // Theme and type. Written as one stylesheet scoped to this reader, with
  // the same weight as the other readers give theirs (themes.ts): the
  // chapter, which stands in for the book's <body>, gets font, size and
  // line height outright, and body text inherits the size.
  const paper = READING_THEMES[settings.theme] ?? READING_THEMES.paper;
  // The paper's grain goes on the content so it scrolls with the text, like
  // a real page, instead of staying put behind it.
  const paperExtras =
    (paper.texture ? `background-image: ${paper.texture}; background-repeat: repeat;` : '') +
    Object.entries(paper.extra ?? {})
      .map(([k, v]) => `${k}: ${v};`)
      .join(' ');
  const font = FONT_STACKS[settings.fontFamily] ?? FONT_STACKS.georgia;
  const scope = `.${styles.content}`;
  const readerCss = `
${scope} { color: ${paper.color}; font-family: ${font}; font-size: ${settings.fontSize}px; line-height: ${settings.lineHeight}; ${paperExtras} }
${scope} .flow-chapter { font-family: ${font} !important; font-size: ${settings.fontSize}px !important; line-height: ${settings.lineHeight} !important; color: ${paper.color} !important; background: transparent !important; }
${scope} .flow-chapter :is(${TEXT_ELEMENTS}) { font-size: inherit !important; }
${COLORS.map((c) => `::highlight(flow-${c}) { background-color: color-mix(in srgb, ${COLOR_VAR[c]} 40%, transparent); }`).join('\n')}
`;
  const pageHeight = Math.max(200, viewport.height - pad.top - pad.bottom);

  return (
    // No texture on the wrapper here: the content carries it (see above).
    <div className={epubStyles.wrap} data-theme={settings.theme} style={{ backgroundImage: 'none' }}>
      <style>{readerCss}</style>
      <style ref={bookStyleRef} />
      <div className={epubStyles.viewport}>
        <div ref={scrollerRef} className={styles.scroller} tabIndex={-1}>
          <div
            ref={contentRef}
            className={styles.content}
            style={{
              padding: `${pad.top}px ${pad.right}px ${pad.bottom}px ${pad.left}px`,
              ['--flow-page-h' as string]: `${pageHeight}px`,
            }}
          />
        </div>
        {!ready && <div className={epubStyles.centered}>Opening book…</div>}
        {selection && (
          <div ref={popupRef}>
            <HighlightPopup x={selection.x} y={selection.y} onPick={confirmHighlight} />
          </div>
        )}
      </div>

      <div className={`${epubStyles.progressRow} ${controlsVisible ? '' : epubStyles.progressHidden}`}>
        <div className={epubStyles.progressTrack}>
          <div className={epubStyles.progressFill} style={{ width: `${Math.round(progress * 100)}%` }} />
        </div>
        <span className={epubStyles.progressLabel}>{Math.round(progress * 100)}%</span>
      </div>

      <EpubSearchOverlay
        book={bookForSearch}
        annotations={annotations}
        open={searchOpen}
        onClose={() => onSearchOpenChange(false)}
        onJump={(cfi) => jumpToCfi(cfi, 'discrete')}
      />
    </div>
  );
}
