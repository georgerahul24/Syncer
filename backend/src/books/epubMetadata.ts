import AdmZip from 'adm-zip';
import path from 'node:path';
import { resolveRelative, toArray, xmlParser as parser } from './parseUtil.js';

interface EpubMetadata {
  title: string | null;
  author: string | null;
  identifier: string | null;
  cover: { data: Buffer; ext: string } | null;
}

const MAX_XML_ENTRY_BYTES = 5 * 1024 * 1024; // guard against pathological/zip-bomb metadata files
const MAX_COVER_BYTES = 20 * 1024 * 1024;

function textOf(node: unknown): string | null {
  if (node == null) return null;
  if (typeof node === 'string') return node.trim() || null;
  if (typeof node === 'object' && '#text' in (node as any)) {
    const t = (node as any)['#text'];
    return typeof t === 'string' ? t.trim() || null : null;
  }
  return null;
}

function firstText(node: unknown): string | null {
  if (Array.isArray(node)) {
    for (const n of node) {
      const t = textOf(n);
      if (t) return t;
    }
    return null;
  }
  return textOf(node);
}

function readEntry(zip: AdmZip, entryPath: string): Buffer | null {
  const entry = zip.getEntry(entryPath);
  if (!entry || entry.isDirectory) return null;
  return entry.getData();
}

const EXT_BY_MIME: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

/**
 * Extracts just enough metadata for the library view: title, author,
 * identifier, and a cover image. The table of contents is intentionally
 * NOT parsed here — epub.js parses navigation itself client-side when the
 * reader opens the book, so duplicating it server-side would just be a
 * second, possibly-diverging parser (see pdfMetadata.ts for the same call
 * on the PDF side).
 *
 * The EPUB zip is only ever read into memory buffers keyed by our own
 * lookup logic; we never write a zip-entry-provided name to disk, so
 * zip-slip is not applicable here even though the archive is untrusted.
 */
function readPackage(zip: AdmZip) {
  const containerXml = readEntry(zip, 'META-INF/container.xml');
  if (!containerXml) throw new Error('Not a valid EPUB: missing META-INF/container.xml');
  const container = parser.parse(containerXml.toString('utf-8'));
  const rootfile = toArray(container?.container?.rootfiles?.rootfile)[0];
  const opfPath: string | undefined = rootfile?.['@_full-path'];
  if (!opfPath) throw new Error('Not a valid EPUB: no OPF rootfile declared');

  const opfBuf = readEntry(zip, opfPath);
  if (!opfBuf || opfBuf.length > MAX_XML_ENTRY_BYTES) throw new Error('Not a valid EPUB: unreadable package document');
  const opf = parser.parse(opfBuf.toString('utf-8'));
  const pkg = opf?.package ?? {};
  return { pkg, opfPath, metadata: pkg.metadata ?? {} };
}

export function extractEpubMetadata(filePath: string): EpubMetadata {
  const zip = new AdmZip(filePath);
  const { pkg, opfPath, metadata } = readPackage(zip);
  const manifestItems = toArray(pkg.manifest?.item);
  const opfDir = path.posix.dirname(opfPath) === '.' ? '' : path.posix.dirname(opfPath);

  const title = firstText(metadata.title);
  const creators = toArray(metadata.creator).map(textOf).filter((v): v is string => !!v);
  const author = creators.length ? creators.slice(0, 3).join(', ') : null;
  const identifier = firstText(metadata.identifier);

  let coverItem = manifestItems.find((item) => {
    const props = String(item?.['@_properties'] ?? '').split(/\s+/);
    return props.includes('cover-image');
  });
  if (!coverItem) {
    const coverMeta = toArray(metadata.meta).find((m: any) => m?.['@_name'] === 'cover');
    const coverId = coverMeta?.['@_content'];
    if (coverId) coverItem = manifestItems.find((item) => item?.['@_id'] === coverId);
  }

  let cover: EpubMetadata['cover'] = null;
  if (coverItem?.['@_href']) {
    const coverPath = resolveRelative(opfDir, coverItem['@_href']);
    const data = readEntry(zip, coverPath);
    const mime = String(coverItem['@_media-type'] ?? '');
    if (data && data.length > 0 && data.length <= MAX_COVER_BYTES && EXT_BY_MIME[mime]) {
      cover = { data, ext: EXT_BY_MIME[mime] };
    }
  }

  return { title, author, identifier, cover };
}

export interface EpubSeries {
  name: string;
  index: number | null;
}

/**
 * The series the book itself says it belongs to, if any. Calibre writes
 * `<meta name="calibre:series" content="…">` plus `calibre:series_index`;
 * EPUB 3 uses a `belongs-to-collection` meta refined by `group-position`.
 * Most store-bought EPUBs carry neither, which is why series.ts also looks
 * books up online.
 */
export function extractEpubSeries(filePath: string): EpubSeries | null {
  const { metadata } = readPackage(new AdmZip(filePath));
  const metas = toArray<any>(metadata.meta);
  const num = (v: unknown) => {
    const n = parseFloat(String(v ?? ''));
    return Number.isFinite(n) && n > 0 ? n : null;
  };

  const calibre = metas.find((m) => m?.['@_name'] === 'calibre:series');
  const calibreName = String(calibre?.['@_content'] ?? '').trim();
  if (calibreName) {
    const idx = metas.find((m) => m?.['@_name'] === 'calibre:series_index');
    return { name: calibreName, index: num(idx?.['@_content']) };
  }

  for (const m of metas) {
    if (m?.['@_property'] !== 'belongs-to-collection') continue;
    const name = textOf(m);
    if (!name) continue;
    const id = m['@_id'];
    const refines = (prop: string) =>
      id ? metas.find((r) => r?.['@_refines'] === `#${id}` && r?.['@_property'] === prop) : undefined;
    const type = textOf(refines('collection-type'));
    if (type && type !== 'series') continue;
    return { name, index: num(textOf(refines('group-position'))) };
  }
  return null;
}
