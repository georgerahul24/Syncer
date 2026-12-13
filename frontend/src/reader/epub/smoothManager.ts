/**
 * The view manager behind "Smooth" mode: the whole book as one endless
 * scroll, chapters stacked one after another with no break between them.
 *
 * It is epub.js's own 'continuous' manager with one part replaced. That
 * manager loads the chapters around the reader and unloads the far ones,
 * which is what we want. The part that broke it is how it keeps the page
 * still while that happens. When a chapter is added or grows ABOVE the
 * reader (scrolling back, or right after a jump, when the previous chapter
 * loads in), everything below moves down, so it has to scroll down by the
 * same amount to keep the text in place. epub.js does that by adding up the
 * size changes it is told about, one view at a time. A chapter reports its
 * height in several steps as images and fonts load, and any step it misses
 * or counts twice leaves the reader pushed off by that much. In practice
 * that showed up as a jump landing a chapter early and the page being
 * pulled back and forth near chapter edges.
 *
 * So the bookkeeping is gone and the page is kept still by looking instead
 * of counting. After any layout change (a chapter added, removed or
 * resized), find the chapter the reader is in, see how far it moved, and
 * scroll by exactly that. It does not matter what changed, in how many
 * steps, or in what order: the text being read always ends up where it was.
 * This is the same idea as the browser's own scroll anchoring, which Safari
 * does not have.
 */
// epub.js ships no types for its managers; the class is plain JS.
// @ts-expect-error untyped module
import ContinuousViewManagerJs from 'epubjs/src/managers/continuous';

// The parts of the base class this file touches.
interface ContinuousViewManagerBase {
  name: string;
  ignore: boolean;
  onScroll(): void;
  container: HTMLElement;
  views: { indexOf(view: unknown): number; remove(view: unknown): void; all(): EpubView[] };
  request: unknown;
  q: { enqueue(task: () => unknown): Promise<unknown> };
  render(element: HTMLElement, size: unknown): void;
  destroy(): void;
}
const ContinuousViewManager = ContinuousViewManagerJs as new (options: unknown) => ContinuousViewManagerBase;

interface EpubView {
  element: HTMLElement;
  displayed: boolean;
  display(request: unknown): Promise<EpubView>;
  show(): void;
  hide(): void;
}

// How far outside the screen a chapter still counts as near, and so is
// loaded ahead of time.
const NEAR_PX = 1200;
// How many chapters to keep on each side of the ones on screen. Further
// ones are removed so a long session doesn't pile up every chapter read.
const KEEP_AROUND = 2;

interface Placed {
  top: number;
  height: number;
}

export default class SmoothViewManager extends ContinuousViewManager {
  // Where each chapter sat at the last check, in scroll-content pixels.
  private placed = new Map<HTMLElement, Placed>();
  private resizeObserver?: ResizeObserver;
  private trimTimer?: ReturnType<typeof setTimeout>;
  private mutationObserver?: MutationObserver;

  constructor(options: unknown) {
    super(options);
    this.name = 'smooth';
  }

  render(element: HTMLElement, size: unknown) {
    super.render(element, size);
    const scroller = this.container;
    // Chromium, and newer WebKit, have scroll anchoring of their own. On top
    // of keepStill it would correct every change twice and throw the reader
    // a chapter ahead, so it is off and keepStill does the job everywhere.
    scroller.style.setProperty('overflow-anchor', 'none');
    this.resizeObserver = new ResizeObserver(() => this.keepStill());
    this.mutationObserver = new MutationObserver((records) => {
      for (const r of records) {
        r.addedNodes.forEach((n) => n instanceof HTMLElement && this.resizeObserver?.observe(n));
        r.removedNodes.forEach((n) => n instanceof HTMLElement && this.resizeObserver?.unobserve(n));
      }
      this.keepStill();
    });
    this.mutationObserver.observe(scroller, { childList: true });
    for (const child of Array.from(scroller.children)) this.resizeObserver.observe(child);
  }

  private viewElements(): HTMLElement[] {
    return Array.from(this.container.children) as HTMLElement[];
  }

  private remember() {
    this.placed.clear();
    for (const el of this.viewElements()) this.placed.set(el, { top: el.offsetTop, height: el.offsetHeight });
  }

  private keepStill() {
    const scroller: HTMLElement | undefined = this.container;
    if (!scroller) return;
    const scrollTop = scroller.scrollTop;
    // The chapter the reader was in, judged by where things were BEFORE this
    // change. The scroll position itself is current, so scrolling that
    // happened since the last check doesn't count as movement. Failing
    // that (the reader was in a gap), the first chapter below them.
    let anchor: HTMLElement | null = null;
    let before = 0;
    for (const [el, p] of this.placed) {
      if (!el.isConnected) continue;
      if (p.top <= scrollTop && scrollTop < p.top + p.height) {
        anchor = el;
        before = p.top;
        break;
      }
      if (!anchor && p.top > scrollTop) {
        anchor = el;
        before = p.top;
      }
    }
    if (anchor) {
      const moved = anchor.offsetTop - before;
      if (Math.abs(moved) >= 1) scroller.scrollTop = scrollTop + moved;
    }
    this.remember();
  }

  // epub.js skips the scroll event after any scroll it makes itself, by
  // setting `ignore`. But when that scroll didn't move anything (a jump to
  // where it already was), no event comes to clear the flag, so the reader's
  // next real scroll is the one skipped, and with it the check that loads the
  // next chapter. Near the end of what's loaded that left the reader stuck.
  // Every scroll here is checked.
  onScroll() {
    this.ignore = false;
    super.onScroll();
  }

    private near(el: HTMLElement) {
    const top = this.container.scrollTop;
    const bottom = top + this.container.clientHeight;
    return el.offsetTop < bottom + NEAR_PX && el.offsetTop + el.offsetHeight > top - NEAR_PX;
  }

  // epub.js's version unloads every chapter it judges to be off screen and
  // loads it again when it comes back. In WebKit it misjudged and unloaded
  // the chapter being read, which came back at a different height for a
  // moment and threw the reader into the next chapter. Here chapters near
  // the screen are loaded and never unloaded; far ones are removed outright
  // by trim below, and keepStill makes that invisible.
  update() {
    const loading: Promise<unknown>[] = [];
    for (const view of this.views.all()) {
      if (!this.near(view.element)) continue;
      if (view.displayed) view.show();
      else loading.push(view.display(this.request).then((v) => v.show(), () => view.hide()));
    }
    clearTimeout(this.trimTimer);
    this.trimTimer = setTimeout(() => this.q.enqueue(() => this.trim()), 250);
    return Promise.all(loading).then(() => undefined);
  }

  trim() {
    // A copy: erase() removes from the live list, and removing from the
    // list being walked would skip every other chapter.
    const views = [...this.views.all()];
    const nearIdx = views.map((v, i) => (this.near(v.element) ? i : -1)).filter((i) => i >= 0);
    if (!nearIdx.length) return Promise.resolve();
    const first = nearIdx[0] - KEEP_AROUND;
    const last = nearIdx[nearIdx.length - 1] + KEEP_AROUND;
    views.forEach((v, i) => {
      if (i < first || i > last) this.erase(v);
    });
    return Promise.resolve();
  }

  // epub.js's own compensation, replaced by keepStill above. Leaving either
  // in would move the page twice.
  counter() {}

  // Also guarded: a trim queued before a jump can run after the jump has
  // already cleared every view, and removing one twice throws ("node is not
  // a child"), which used to leave the reader stuck.
  erase(view: unknown) {
    if (this.views.indexOf(view) > -1) this.views.remove(view);
  }

  destroy() {
    clearTimeout(this.trimTimer);
    this.resizeObserver?.disconnect();
    this.mutationObserver?.disconnect();
    this.placed.clear();
    super.destroy();
  }
}
