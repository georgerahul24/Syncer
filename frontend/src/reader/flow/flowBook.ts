/**
 * Turns an EPUB's chapters into plain HTML that FlowReader puts straight
 * into the page, one <section> per chapter, all in one scroll.
 *
 * Positions and highlights stay in the EPUB's own address format (CFI), the
 * same one the Scroll and Pages readers use, so every saved position and
 * highlight works in all three and devices on either reader keep syncing.
 * The trick that makes that exact: each chapter is kept twice. A parsed
 * copy (`doc`) is built the same way epub.js builds its chapter iframes,
 * and epub.js computes and resolves CFIs against it. What's shown is a deep
 * clone of that copy's <body>, never edited afterwards (highlights use the
 * CSS Custom Highlight API, which doesn't touch the DOM). So any node on
 * screen has a twin at the same child-index path in the copy, and a CFI
 * maps between the two by walking that path.
 */
import { EpubCFI } from 'epubjs';
import type Book from 'epubjs/types/book';
import type Section from 'epubjs/types/section';

export interface FlowChapter {
  index: number;
  section: Section;
  /** The parsed copy CFIs are computed against. */
  doc: Document;
  /** The <section> on screen. Its children mirror doc.body's. */
  el: HTMLElement;
}

export function spineSections(epubBook: Book): Section[] {
  return (epubBook.spine as unknown as { spineItems: Section[] }).spineItems;
}

// ---------------------------------------------------------------------------
// Book stylesheets
//
// A book's CSS is written for a page of its own. Put into ours unchanged it
// would restyle the app (a book's `body { background: white }`, `p { margin:
// 0 }` and so on). So every rule is rewritten to apply only inside the
// chapters that link that stylesheet: `p` becomes `.bk-s3 p`, and
// `html`/`body` become the chapter itself.
// ---------------------------------------------------------------------------

/** Splits a selector list on its top-level commas. */
function splitSelectors(list: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of list) {
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth--;
    if (ch === ',' && depth === 0) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

function scopeSelector(selector: string, scope: string): string {
  // `html body p`, `html > body`, `:root` and `body.x > p` all start at the
  // document; here the chapter section plays both html and body.
  const rest = selector.replace(/^(?:html|:root)(?=$|[\s>+~.#[:])\s*>?\s*/i, '');
  const startsAtRoot = rest !== selector;
  const body = rest.match(/^body(?=$|[\s>+~.#[:])/i);
  if (body) return scope + rest.slice(4);
  if (startsAtRoot && rest === '') return scope;
  return `${scope} ${startsAtRoot ? rest : selector}`;
}

function scopeRules(rules: CSSRuleList, scope: string): string {
  let out = '';
  for (const rule of Array.from(rules)) {
    if (rule instanceof CSSStyleRule) {
      const style = rule.style;
      // A fixed element would sit on top of the app's own controls.
      if (style.position === 'fixed') style.position = 'absolute';
      const selectors = splitSelectors(rule.selectorText)
        .map((s) => scopeSelector(s, scope))
        .join(', ');
      out += `${selectors} { ${style.cssText} }\n`;
    } else if (rule instanceof CSSMediaRule) {
      out += `@media ${rule.conditionText} { ${scopeRules(rule.cssRules, scope)} }\n`;
    } else if (typeof CSSSupportsRule !== 'undefined' && rule instanceof CSSSupportsRule) {
      out += `@supports ${rule.conditionText} { ${scopeRules(rule.cssRules, scope)} }\n`;
    } else if (rule instanceof CSSFontFaceRule || rule instanceof CSSKeyframesRule) {
      out += rule.cssText + '\n';
    }
    // @import, @page, @namespace and the rest have no place in a scroll.
  }
  return out;
}

export function scopeCss(cssText: string, scope: string): string {
  try {
    const sheet = new CSSStyleSheet();
    // replaceSync ignores @import (with a console warning) which is fine:
    // epub.js has already inlined resource URLs as blob: URLs.
    sheet.replaceSync(cssText);
    return scopeRules(sheet.cssRules, scope);
  } catch {
    return '';
  }
}

/**
 * Collects a book's stylesheets, each scoped once and shared by every
 * chapter that links it, and writes them into one <style> element.
 */
export class BookStyles {
  private byKey = new Map<string, Promise<string>>();
  private css = new Map<string, string>();
  private next = 1;

  constructor(private styleEl: HTMLStyleElement) {}

  /** Returns the scope class for a stylesheet, loading it the first time. */
  private add(key: string, loadText: () => Promise<string>): Promise<string> {
    let pending = this.byKey.get(key);
    if (!pending) {
      const cls = `bk-s${this.next++}`;
      pending = loadText()
        .then((text) => {
          this.css.set(cls, scopeCss(text, `.${cls}`));
          this.styleEl.textContent = Array.from(this.css.values()).join('\n');
          return cls;
        })
        .catch(() => cls);
      this.byKey.set(key, pending);
    }
    return pending;
  }

  /** Every stylesheet a chapter uses, as the classes to put on it. */
  async classesFor(doc: Document): Promise<string[]> {
    const pending: Promise<string>[] = [];
    for (const el of Array.from(doc.querySelectorAll('link[rel~="stylesheet" i][href], style'))) {
      if (el instanceof HTMLLinkElement) {
        const href = el.getAttribute('href')!;
        pending.push(this.add(href, () => fetch(href).then((r) => r.text())));
      } else {
        const text = el.textContent ?? '';
        if (text.trim()) pending.push(this.add(`inline:${text}`, async () => text));
      }
    }
    return Promise.all(pending);
  }
}

// ---------------------------------------------------------------------------
// Chapters
// ---------------------------------------------------------------------------

/**
 * Loads a chapter and fills its <section>. The copy is parsed exactly the way
 * the other readers' iframes parse a chapter: epub.js serializes it (with
 * resource URLs already swapped for blob: URLs), and the HTML parser reads
 * that back. That way a CFI means the same node here as there.
 */
export async function renderChapter(epubBook: Book, section: Section, el: HTMLElement, styles: BookStyles): Promise<Document> {
  const html: string = await (section as unknown as { render: (request: unknown) => Promise<string> }).render(
    epubBook.load.bind(epubBook)
  );
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const classes = await styles.classesFor(doc);

  const body = doc.body;
  const frag = document.createDocumentFragment();
  for (const node of Array.from(body.childNodes)) frag.appendChild(document.importNode(node, true));
  // A stylesheet inside <body> would apply to the whole app. It's collected
  // (scoped) above; here it's only switched off, not removed, so the child
  // indexes CFIs count still line up with the copy.
  for (const s of Array.from(frag.querySelectorAll('style, link[rel~="stylesheet" i]'))) s.setAttribute('media', 'not all');

  // Full-page pictures (calibre covers especially) are an <svg> sized 100%
  // by 100% of a page, often told to stretch to fill it. In a scroll there
  // is no page box, so give the picture its own proportions instead, at
  // most one screen tall. Only the style changes, which CFIs don't count.
  for (const svg of Array.from(frag.querySelectorAll('svg[viewBox]'))) {
    const [, , w, h] = (svg.getAttribute('viewBox') ?? '').split(/[\s,]+/).map(Number);
    if (!(w > 0 && h > 0)) continue;
    const s = (svg as SVGSVGElement).style;
    s.width = `min(100%, calc(var(--flow-page-h) * ${w / h}))`;
    s.height = 'auto';
    s.aspectRatio = `${w} / ${h}`;
    s.display = 'block';
    s.margin = '0 auto';
  }

  el.className = ['flow-chapter', ...classes, ...Array.from(body.classList)].join(' ');
  const bodyStyle = body.getAttribute('style');
  if (bodyStyle) el.setAttribute('style', bodyStyle);
  const dir = body.getAttribute('dir') || doc.documentElement.getAttribute('dir');
  if (dir) el.setAttribute('dir', dir);
  el.replaceChildren(frag);
  return doc;
}

// ---------------------------------------------------------------------------
// Positions
// ---------------------------------------------------------------------------

function pathFrom(root: Node, node: Node): number[] | null {
  const path: number[] = [];
  let cur: Node | null = node;
  while (cur && cur !== root) {
    const parent: Node | null = cur.parentNode;
    if (!parent) return null;
    path.unshift(Array.prototype.indexOf.call(parent.childNodes, cur));
    cur = parent;
  }
  return cur === root ? path : null;
}

function walk(root: Node, path: number[]): Node | null {
  let cur: Node | null = root;
  for (const i of path) {
    cur = cur?.childNodes[i] ?? null;
    if (!cur) return null;
  }
  return cur;
}

/** The copy's twin of a node on screen, or the reverse. */
function twin(fromRoot: Node, toRoot: Node, node: Node): Node | null {
  const path = pathFrom(fromRoot, node);
  return path ? walk(toRoot, path) : null;
}

function clampOffset(node: Node, offset: number) {
  const max = node.nodeType === Node.TEXT_NODE ? (node as Text).length : node.childNodes.length;
  return Math.max(0, Math.min(offset, max));
}

/** CFI of a point or range on screen inside one chapter. */
export function cfiFromScreen(ch: FlowChapter, start: Node, startOffset: number, end?: Node, endOffset?: number): string | null {
  const s = twin(ch.el, ch.doc.body, start);
  if (!s) return null;
  const range = ch.doc.createRange();
  range.setStart(s, clampOffset(s, startOffset));
  if (end) {
    const e = twin(ch.el, ch.doc.body, end);
    if (!e) return null;
    range.setEnd(e, clampOffset(e, endOffset ?? 0));
  } else range.collapse(true);
  try {
    return new EpubCFI(range, ch.section.cfiBase).toString();
  } catch {
    return null;
  }
}

/** The on-screen range a CFI points at, if its chapter is shown. */
export function rangeFromCfi(ch: FlowChapter, cfi: string): Range | null {
  let copyRange: Range | null = null;
  try {
    copyRange = new EpubCFI(cfi).toRange(ch.doc);
  } catch {
    return null;
  }
  if (!copyRange) return null;
  const s = twin(ch.doc.body, ch.el, copyRange.startContainer);
  if (!s) return null;
  const e = twin(ch.doc.body, ch.el, copyRange.endContainer);
  const range = document.createRange();
  try {
    range.setStart(s, clampOffset(s, copyRange.startOffset));
    if (e) range.setEnd(e, clampOffset(e, copyRange.endOffset));
    else range.collapse(true);
  } catch {
    return null;
  }
  return range;
}

/** Spine index a CFI belongs to, or -1. */
export function spineIndexOfCfi(cfi: string): number {
  try {
    return new EpubCFI(cfi).spinePos;
  } catch {
    return -1;
  }
}
