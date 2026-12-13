import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATA_DIR, DATABASE_PATH } from '../config.js';

fs.mkdirSync(DATA_DIR, { recursive: true });

export const db = new Database(DATABASE_PATH);

// Sensible self-hosted defaults: WAL allows concurrent readers while a
// write is in flight, which matters once the WebSocket layer and REST API
// are both hitting the DB from the same process. better-sqlite3 is
// synchronous, so within this single Node process writes are already
// serialized by the event loop — WAL just improves cross-connection/tooling
// behavior (e.g. reading the file while the app runs).
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('synchronous = NORMAL');

const here = path.dirname(fileURLToPath(import.meta.url));
const schema = fs.readFileSync(path.join(here, 'schema.sql'), 'utf-8');
db.exec(schema);

// Columns added after the first release. CREATE TABLE IF NOT EXISTS leaves
// an existing table alone, so older databases get them here instead.
function addColumn(table: string, column: string, definition: string) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}
// Which series a book is part of and its number in it (see books/series.ts).
// seriesSource says where that came from: 'epub', 'wikidata',
// 'openlibrary', 'manual', or 'none' once a lookup found nothing.
// seriesCheckedAt is NULL until a lookup has run.
addColumn('books', 'series', 'TEXT');
addColumn('books', 'seriesIndex', 'REAL');
addColumn('books', 'seriesSource', 'TEXT');
addColumn('books', 'seriesCheckedAt', 'TEXT');

// reader_sessions is a live mirror of the in-memory WebSocket registry in
// sync/hub.ts (see that file), not durable state — a fresh process starts
// with zero live connections by definition, so any row still here is left
// over from a previous run that didn't shut down cleanly (e.g. a crash).
db.exec('DELETE FROM reader_sessions');
