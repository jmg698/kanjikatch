import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type Db = DatabaseSync;

/**
 * Schema for the learner's own file. One file is one learner.
 *
 * `evidence` is the source of truth and is append-only (rows are voided,
 * never edited). `memory` is a cache that can be rebuilt from it.
 */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

  CREATE TABLE items (
    id INTEGER PRIMARY KEY,
    lang TEXT NOT NULL,
    kind TEXT NOT NULL,
    key TEXT NOT NULL,
    label TEXT NOT NULL,
    reading TEXT,
    gloss TEXT,
    data TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    status_reason TEXT,
    first_seen_at INTEGER NOT NULL,
    UNIQUE (lang, key)
  );
  CREATE INDEX items_label ON items (lang, label);

  CREATE TABLE sessions (
    id INTEGER PRIMARY KEY,
    started_at INTEGER NOT NULL,
    last_at INTEGER NOT NULL,
    client TEXT,
    summary TEXT
  );

  CREATE TABLE corpora (
    id INTEGER PRIMARY KEY,
    at INTEGER NOT NULL,
    lang TEXT NOT NULL,
    kind TEXT NOT NULL,
    name TEXT,
    origin TEXT,
    text TEXT,
    hash TEXT,
    session_id INTEGER REFERENCES sessions (id)
  );
  CREATE INDEX corpora_hash ON corpora (lang, hash);

  CREATE TABLE corpus_items (
    corpus_id INTEGER NOT NULL REFERENCES corpora (id) ON DELETE CASCADE,
    item_id INTEGER NOT NULL REFERENCES items (id) ON DELETE CASCADE,
    count INTEGER NOT NULL,
    example TEXT,
    PRIMARY KEY (corpus_id, item_id)
  );
  CREATE INDEX corpus_items_item ON corpus_items (item_id);

  CREATE TABLE evidence (
    id INTEGER PRIMARY KEY,
    at INTEGER NOT NULL,
    item_id INTEGER NOT NULL REFERENCES items (id) ON DELETE CASCADE,
    skill TEXT NOT NULL DEFAULT '-',
    kind TEXT NOT NULL,
    outcome TEXT,
    source TEXT NOT NULL,
    session_id INTEGER,
    corpus_id INTEGER,
    context TEXT,
    voided_at INTEGER
  );
  CREATE INDEX evidence_item ON evidence (item_id, at);
  CREATE INDEX evidence_kind ON evidence (kind, at);

  CREATE TABLE memory (
    item_id INTEGER NOT NULL REFERENCES items (id) ON DELETE CASCADE,
    skill TEXT NOT NULL,
    card TEXT NOT NULL,
    due_at INTEGER,
    stability REAL,
    reps INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (item_id, skill)
  );
  CREATE INDEX memory_due ON memory (due_at);

  CREATE TABLE notes (
    id INTEGER PRIMARY KEY,
    at INTEGER NOT NULL,
    lang TEXT,
    kind TEXT NOT NULL,
    title TEXT,
    body TEXT NOT NULL,
    author TEXT NOT NULL,
    session_id INTEGER,
    corpus_id INTEGER
  );

  CREATE TABLE note_items (
    note_id INTEGER NOT NULL REFERENCES notes (id) ON DELETE CASCADE,
    item_id INTEGER NOT NULL REFERENCES items (id) ON DELETE CASCADE,
    PRIMARY KEY (note_id, item_id)
  );
  CREATE INDEX note_items_item ON note_items (item_id);
  `,
];

export function openDb(path: string): Db {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  // The import and backup commands may run while the server has the file open.
  db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  if (path !== ":memory:") db.exec("PRAGMA journal_mode = WAL");
  migrate(db);
  return db;
}

function migrate(db: Db): void {
  const row = db.prepare("PRAGMA user_version").get() as { user_version: number };
  for (let v = row.user_version; v < MIGRATIONS.length; v++) {
    db.exec("BEGIN");
    try {
      db.exec(MIGRATIONS[v]!);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
}

const open = new WeakSet<Db>();

/** Run `fn` inside a transaction. Nested calls join the outer one. */
export function tx<T>(db: Db, fn: () => T): T {
  if (open.has(db)) return fn();
  db.exec("BEGIN IMMEDIATE");
  open.add(db);
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  } finally {
    open.delete(db);
  }
}

export function getMeta(db: Db, key: string): string | null {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function setMeta(db: Db, key: string, value: string): void {
  db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(
    key,
    value,
  );
}
