/**
 * The learner model: what one person has met, been told, and shown they know.
 *
 * Nothing here knows about any particular language; that comes from the pack.
 * Nothing here is reachable by a chat model except through `tools.ts`.
 */
import { createHash } from "node:crypto";
import { tx, type Db } from "./db.ts";
import { dehydrate, revive, type Card, type MemoryModel, type Seed } from "./memory.ts";
import type { PackRegistry } from "./pack.ts";
import type {
  CharInfo,
  EvidenceKind,
  EvidenceSource,
  Grade,
  ItemRef,
  Knowledge,
  LanguagePack,
  LexEntry,
} from "./types.ts";

/** Recall probability at or above which an item counts as known. */
export const KNOWN_AT = 0.85;
/** Writes this close together belong to the same chat session. */
const SESSION_GAP_MS = 2 * 60 * 60 * 1000;
const EXAMPLE_MAX = 160;

export interface TutorItem {
  label: string;
  reading?: string | null;
  gloss?: string | null;
}

export interface GrammarPoint {
  pattern: string;
  label?: string | null;
  structure?: string | null;
  explanation?: string | null;
  nuance?: string | null;
  register?: string | null;
  examples?: { text: string; translation?: string | null }[];
}

export interface AnalyzedItem {
  ref: ItemRef;
  itemId: number | null;
  count: number;
  example: string | null;
  knowledge: Knowledge;
}

export interface Analysis {
  lang: string;
  hasPack: boolean;
  /** Token counts. Coverage is measured over `lexical` only. */
  tokens: { lexical: number; unresolved: number; names: number; function: number };
  /**
   * Share of lexical tokens the learner can probably read right now.
   * `low` counts review evidence only; `high` also trusts the learner's own
   * unverified claims. null when there is no pack to tokenize with.
   */
  coverage: { low: number; high: number } | null;
  items: AnalyzedItem[];
  chars: { info: CharInfo; itemId: number | null; knowledge: Knowledge }[];
  /** Content words the dictionary does not have: names, slang, misreadings. */
  unresolved: string[];
}

export interface CaptureInput {
  text: string;
  lang?: string;
  name?: string | null;
  origin?: string | null;
  items?: TutorItem[];
  grammar?: GrammarPoint[];
  client?: string | null;
}

export interface NoteInput {
  body: string;
  kind?: string;
  title?: string | null;
  items?: string[];
  lang?: string;
  author?: "tutor" | "learner";
  corpusId?: number | null;
  client?: string | null;
}

export interface Observation {
  item: string;
  type: "lookup" | "known" | "unknown";
  detail?: string | null;
}

interface ItemRow {
  id: number;
  lang: string;
  kind: string;
  key: string;
  label: string;
  reading: string | null;
  gloss: string | null;
  data: string | null;
  status: string;
  first_seen_at: number;
}

export interface LearnerOptions {
  db: Db;
  packs: PackRegistry;
  memory: MemoryModel;
  defaultLang?: string;
  now?: () => number;
}

export class Learner {
  readonly db: Db;
  readonly packs: PackRegistry;
  readonly memory: MemoryModel;
  readonly defaultLang: string;
  private clock: () => number;

  constructor(opts: LearnerOptions) {
    this.db = opts.db;
    this.packs = opts.packs;
    this.memory = opts.memory;
    this.defaultLang = opts.defaultLang ?? "ja";
    this.clock = opts.now ?? Date.now;
  }

  now(): number {
    return this.clock();
  }

  pack(lang: string): LanguagePack | null {
    return this.packs.get(lang);
  }

  // ── items ────────────────────────────────────────────────────────────

  upsertItem(lang: string, ref: ItemRef, at: number, data?: unknown): { id: number; created: boolean } {
    const res = this.db
      .prepare(
        `INSERT INTO items (lang, kind, key, label, reading, gloss, data, first_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (lang, key) DO NOTHING`,
      )
      .run(lang, ref.kind, ref.key, ref.label, ref.reading ?? null, ref.gloss ?? null, data ? JSON.stringify(data) : null, at);
    const row = this.db.prepare("SELECT id FROM items WHERE lang = ? AND key = ?").get(lang, ref.key) as { id: number };
    const created = Number(res.changes) > 0;
    if (!created && data) {
      this.db.prepare("UPDATE items SET data = ? WHERE id = ?").run(JSON.stringify(data), row.id);
    }
    return { id: row.id, created };
  }

  private itemByKey(lang: string, key: string): ItemRow | null {
    return (this.db.prepare("SELECT * FROM items WHERE lang = ? AND key = ?").get(lang, key) as ItemRow | undefined) ?? null;
  }

  /**
   * Finds the item a tutor is talking about from a key or a written form.
   * With `create`, a form the dictionary knows is added to the learner's
   * items. Strings nothing recognises are never turned into items.
   */
  resolveItem(lang: string, text: string, create: boolean): ItemRow | null {
    const s = text.trim();
    if (!s) return null;
    const byKey = this.itemByKey(lang, s);
    if (byKey) return byKey;
    const byLabel = this.db
      .prepare("SELECT * FROM items WHERE lang = ? AND label = ? ORDER BY status = 'active' DESC, id LIMIT 1")
      .get(lang, s) as ItemRow | undefined;
    if (byLabel) return byLabel;
    const pack = this.pack(lang);
    const ref = pack?.resolve(s) ?? (pack && [...s].length === 1 ? pack.char(s)?.ref : null) ?? null;
    if (!ref) return null;
    const existing = this.itemByKey(lang, ref.key);
    if (existing || !create) return existing;
    this.upsertItem(lang, ref, this.now());
    return this.itemByKey(lang, ref.key);
  }

  // ── knowledge ────────────────────────────────────────────────────────

  /** What the model believes about one item right now. */
  knowledge(item: ItemRow | null, at: number = this.now()): Knowledge {
    if (!item) return { status: "new", p: null };
    if (item.status !== "active") return { status: "ignored", p: null };
    const cards = this.db.prepare("SELECT card FROM memory WHERE item_id = ?").all(item.id) as { card: string }[];
    if (cards.length) {
      // An item is only as known as its weakest skill.
      const p = Math.min(...cards.map((c) => this.memory.recall(revive(c.card), at)));
      return { status: p >= KNOWN_AT ? "known" : "learning", p };
    }
    const claim = this.db
      .prepare(
        `SELECT outcome FROM evidence
          WHERE item_id = ? AND kind = 'claim' AND voided_at IS NULL ORDER BY at DESC, id DESC LIMIT 1`,
      )
      .get(item.id) as { outcome: string } | undefined;
    return { status: claim?.outcome === "known" ? "claimed" : "met", p: null };
  }

  // ── analysis ─────────────────────────────────────────────────────────

  /** Measures a text against the learner's state. Writes nothing. */
  analyze(text: string, lang: string = this.defaultLang, extra: TutorItem[] = []): Analysis {
    const pack = this.pack(lang);
    const at = this.now();
    const byKey = new Map<string, AnalyzedItem>();
    const order: AnalyzedItem[] = [];
    const tokens = { lexical: 0, unresolved: 0, names: 0, function: 0 };
    const unresolved = new Set<string>();
    const seenChars = new Set<string>();
    const chars: Analysis["chars"] = [];

    const add = (ref: ItemRef, example: string | null, counted: boolean): AnalyzedItem => {
      let a = byKey.get(ref.key);
      if (!a) {
        const row = this.itemByKey(lang, ref.key);
        a = { ref, itemId: row?.id ?? null, count: 0, example, knowledge: this.knowledge(row, at) };
        byKey.set(ref.key, a);
        order.push(a);
      }
      if (counted) a.count++;
      return a;
    };

    if (pack) {
      for (const sentence of pack.sentences(text)) {
        const example = sentence.length > EXAMPLE_MAX ? `${sentence.slice(0, EXAMPLE_MAX)}…` : sentence;
        for (const t of pack.analyze(sentence)) {
          if (t.cls === "word" && t.ref) {
            tokens.lexical++;
            add(t.ref, example, true);
            for (const info of pack.chars(t.surface)) {
              if (seenChars.has(info.ref.label)) continue;
              seenChars.add(info.ref.label);
              const row = this.itemByKey(lang, info.ref.key);
              chars.push({ info, itemId: row?.id ?? null, knowledge: this.knowledge(row, at) });
            }
          } else if (t.cls === "unknown") {
            tokens.lexical++;
            tokens.unresolved++;
            unresolved.add(t.surface);
          } else if (t.cls === "name") tokens.names++;
          else if (t.cls === "function") tokens.function++;
        }
      }
    }

    for (const it of extra) {
      const label = it.label.trim();
      if (!label) continue;
      const ref = pack?.resolve(label, it.reading) ?? customRef(it);
      const a = add({ ...ref, gloss: ref.gloss ?? it.gloss ?? null }, firstSentenceWith(pack, text, label), false);
      if (a.count === 0) a.count = 1;
      unresolved.delete(label);
    }

    let coverage: Analysis["coverage"] = null;
    if (pack && tokens.lexical > 0) {
      let low = 0;
      let claimed = 0;
      for (const a of order) {
        if (a.knowledge.p != null) low += a.knowledge.p * a.count;
        else if (a.knowledge.status === "claimed") claimed += a.count;
      }
      coverage = { low: low / tokens.lexical, high: (low + claimed) / tokens.lexical };
    }
    return { lang, hasPack: !!pack, tokens, coverage, items: order, chars, unresolved: [...unresolved] };
  }

  // ── sessions ─────────────────────────────────────────────────────────

  /** The chat session a write belongs to. Writes within two hours share one. */
  touchSession(client?: string | null): number {
    const at = this.now();
    const last = this.db.prepare("SELECT id, last_at FROM sessions ORDER BY last_at DESC, id DESC LIMIT 1").get() as
      | { id: number; last_at: number }
      | undefined;
    if (last && at - last.last_at < SESSION_GAP_MS) {
      this.db.prepare("UPDATE sessions SET last_at = ?, client = coalesce(client, ?) WHERE id = ?").run(at, client ?? null, last.id);
      return last.id;
    }
    const res = this.db.prepare("INSERT INTO sessions (started_at, last_at, client) VALUES (?, ?, ?)").run(at, at, client ?? null);
    return Number(res.lastInsertRowid);
  }

  // ── evidence ─────────────────────────────────────────────────────────

  addEvidence(e: {
    itemId: number;
    kind: EvidenceKind;
    source: EvidenceSource;
    at?: number;
    skill?: string;
    outcome?: string | null;
    sessionId?: number | null;
    corpusId?: number | null;
    context?: unknown;
  }): number {
    const res = this.db
      .prepare(
        `INSERT INTO evidence (at, item_id, skill, kind, outcome, source, session_id, corpus_id, context)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        e.at ?? this.now(),
        e.itemId,
        e.skill ?? "-",
        e.kind,
        e.outcome ?? null,
        e.source,
        e.sessionId ?? null,
        e.corpusId ?? null,
        e.context === undefined ? null : JSON.stringify(e.context),
      );
    return Number(res.lastInsertRowid);
  }

  /** A graded card. Appends to the ledger and moves memory. */
  recordReview(itemId: number, skill: string, grade: Grade, source: EvidenceSource, at: number = this.now()): Card {
    return tx(this.db, () => {
      this.addEvidence({ itemId, kind: "review", source, at, skill, outcome: grade });
      const row = this.db.prepare("SELECT card FROM memory WHERE item_id = ? AND skill = ?").get(itemId, skill) as
        | { card: string }
        | undefined;
      const card = this.memory.review(row ? revive(row.card) : this.memory.newCard(at), grade, at);
      this.putCard(itemId, skill, card);
      return card;
    });
  }

  private putCard(itemId: number, skill: string, card: Card): void {
    this.db
      .prepare(
        `INSERT INTO memory (item_id, skill, card, due_at, stability, reps) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (item_id, skill) DO UPDATE SET
           card = excluded.card, due_at = excluded.due_at, stability = excluded.stability, reps = excluded.reps`,
      )
      .run(itemId, skill, dehydrate(card), card.dueAt.getTime(), card.stability, card.reps);
  }

  /**
   * Throws memory away and replays the ledger through the memory model.
   * This is what makes the model swappable: change it, rebuild, compare.
   */
  rebuildMemory(): { cards: number; reviews: number } {
    return tx(this.db, () => {
      this.db.exec("DELETE FROM memory");
      const rows = this.db
        .prepare(
          `SELECT item_id, skill, kind, outcome, at, context FROM evidence
            WHERE kind IN ('review', 'seed') AND voided_at IS NULL ORDER BY at, id`,
        )
        .all() as { item_id: number; skill: string; kind: string; outcome: string | null; at: number; context: string | null }[];
      const cards = new Map<string, { itemId: number; skill: string; card: Card }>();
      let reviews = 0;
      for (const r of rows) {
        const id = `${r.item_id}/${r.skill}`;
        if (r.kind === "seed") {
          cards.set(id, { itemId: r.item_id, skill: r.skill, card: this.memory.seed(JSON.parse(r.context ?? "{}") as Seed) });
          continue;
        }
        const prev = cards.get(id)?.card ?? this.memory.newCard(r.at);
        cards.set(id, { itemId: r.item_id, skill: r.skill, card: this.memory.review(prev, r.outcome as Grade, r.at) });
        reviews++;
      }
      for (const c of cards.values()) this.putCard(c.itemId, c.skill, c.card);
      return { cards: cards.size, reviews };
    });
  }

  // ── capture ──────────────────────────────────────────────────────────

  /**
   * Saves a text the learner brought in: the source, the words and characters
   * in it, and the sentence each one appeared in. Capturing records what was
   * met; it does not schedule anything for review.
   */
  capture(input: CaptureInput) {
    const lang = input.lang ?? this.defaultLang;
    const text = input.text.trim();
    if (!text) throw new Error("capture needs the text that was captured");
    const hash = createHash("sha256").update(text.replace(/\s+/g, " ")).digest("hex");
    const dup = this.db.prepare("SELECT id, name, at FROM corpora WHERE lang = ? AND hash = ?").get(lang, hash) as
      | { id: number; name: string | null; at: number }
      | undefined;
    if (dup) return { duplicate: true as const, captureId: dup.id, name: dup.name, capturedAt: dup.at };

    // Measured before anything is written, so the result can say what was new.
    const before = this.analyze(text, lang, input.items ?? []);
    const at = this.now();

    return tx(this.db, () => {
      const sessionId = this.touchSession(input.client);
      const corpusId = Number(
        this.db
          .prepare(
            `INSERT INTO corpora (at, lang, kind, name, origin, text, hash, session_id)
             VALUES (?, ?, 'capture', ?, ?, ?, ?, ?)`,
          )
          .run(at, lang, input.name?.trim() || null, input.origin ?? null, text, hash, sessionId).lastInsertRowid,
      );
      const link = this.db.prepare(
        "INSERT INTO corpus_items (corpus_id, item_id, count, example) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING",
      );
      const met = (ref: ItemRef, count: number, example: string | null, data?: unknown) => {
        const { id, created } = this.upsertItem(lang, ref, at, data);
        link.run(corpusId, id, count, example);
        this.addEvidence({ itemId: id, kind: "encounter", source: "tutor", at, sessionId, corpusId });
        return created;
      };

      const fresh: AnalyzedItem[] = [];
      for (const a of before.items) if (met(a.ref, a.count, a.example)) fresh.push(a);
      const freshChars: CharInfo[] = [];
      for (const c of before.chars) if (met(c.info.ref, 1, null)) freshChars.push(c.info);

      let grammarSaved = 0;
      for (const g of input.grammar ?? []) {
        const pattern = g.pattern.trim();
        if (!pattern) continue;
        met(
          { kind: "grammar", key: `grammar:${pattern}`, label: pattern, gloss: g.label ?? null },
          1,
          g.examples?.[0]?.text ?? null,
          g,
        );
        grammarSaved++;
      }

      const count = (s: Knowledge["status"]) => before.items.filter((a) => a.knowledge.status === s).length;
      return {
        duplicate: false as const,
        captureId: corpusId,
        name: input.name?.trim() || null,
        hasPack: before.hasPack,
        coverageBefore: before.coverage,
        words: {
          total: before.items.length,
          new: fresh.length,
          metBefore: count("met") + count("claimed"),
          learning: count("learning"),
          known: count("known"),
        },
        newWords: fresh,
        newChars: freshChars,
        grammarSaved,
        unresolved: before.unresolved,
      };
    });
  }

  // ── notes and observations ───────────────────────────────────────────

  addNote(n: NoteInput): { id: number; linked: string[]; unlinked: string[] } {
    const lang = n.lang ?? this.defaultLang;
    const body = n.body.trim();
    if (!body) throw new Error("a note needs a body");
    return tx(this.db, () => {
      const sessionId = this.touchSession(n.client);
      const id = Number(
        this.db
          .prepare(
            `INSERT INTO notes (at, lang, kind, title, body, author, session_id, corpus_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(this.now(), lang, n.kind ?? "note", n.title?.trim() || null, body, n.author ?? "tutor", sessionId, n.corpusId ?? null)
          .lastInsertRowid,
      );
      const linked: string[] = [];
      const unlinked: string[] = [];
      for (const s of n.items ?? []) {
        const item = this.resolveItem(lang, s, true);
        if (!item) {
          unlinked.push(s);
          continue;
        }
        this.db.prepare("INSERT INTO note_items (note_id, item_id) VALUES (?, ?) ON CONFLICT DO NOTHING").run(id, item.id);
        linked.push(item.label);
      }
      return { id, linked, unlinked };
    });
  }

  /**
   * Things the tutor noticed in conversation. Recorded as evidence with the
   * tutor or the learner as source; none of it moves memory yet.
   */
  observe(observations: Observation[], lang: string = this.defaultLang, client?: string | null) {
    return tx(this.db, () => {
      const sessionId = this.touchSession(client);
      const recorded: string[] = [];
      const unresolved: string[] = [];
      for (const o of observations) {
        const item = this.resolveItem(lang, o.item, true);
        if (!item) {
          unresolved.push(o.item);
          continue;
        }
        if (o.type === "lookup") {
          this.addEvidence({ itemId: item.id, kind: "lookup", source: "tutor", sessionId, context: o.detail ? { detail: o.detail } : undefined });
        } else {
          this.addEvidence({
            itemId: item.id,
            kind: "claim",
            source: "self",
            outcome: o.type,
            sessionId,
            context: o.detail ? { detail: o.detail } : undefined,
          });
        }
        recorded.push(item.label);
      }
      return { recorded, unresolved };
    });
  }

  summarizeSession(summary: string, client?: string | null): number {
    const id = this.touchSession(client);
    const prev = this.db.prepare("SELECT summary FROM sessions WHERE id = ?").get(id) as { summary: string | null };
    const next = prev.summary ? `${prev.summary}\n${summary.trim()}` : summary.trim();
    this.db.prepare("UPDATE sessions SET summary = ? WHERE id = ?").run(next, id);
    return id;
  }

  // ── reading back ─────────────────────────────────────────────────────

  private notesFor(itemId: number, limit = 5) {
    return this.db
      .prepare(
        `SELECT n.id, n.at, n.kind, n.title, n.body FROM notes n JOIN note_items ni ON ni.note_id = n.id
          WHERE ni.item_id = ? ORDER BY n.at DESC LIMIT ?`,
      )
      .all(itemId, limit) as { id: number; at: number; kind: string; title: string | null; body: string }[];
  }

  private sightings(itemId: number, limit = 3) {
    return this.db
      .prepare(
        `SELECT c.id, c.name, c.at, ci.example FROM corpus_items ci JOIN corpora c ON c.id = ci.corpus_id
          WHERE ci.item_id = ? ORDER BY c.at DESC LIMIT ?`,
      )
      .all(itemId, limit) as { id: number; name: string | null; at: number; example: string | null }[];
  }

  /** Everything known about one item: dictionary, learner state, notes, sightings. */
  describe(lang: string, ref: ItemRef, entry?: LexEntry | null) {
    const row = this.itemByKey(lang, ref.key);
    return {
      ref,
      entry: entry ?? this.pack(lang)?.entry(ref.key) ?? null,
      knowledge: this.knowledge(row),
      firstSeenAt: row?.first_seen_at ?? null,
      data: row?.data ? (JSON.parse(row.data) as unknown) : null,
      notes: row ? this.notesFor(row.id) : [],
      sightings: row ? this.sightings(row.id) : [],
    };
  }

  lookup(query: string, lang: string = this.defaultLang, limit = 5) {
    const pack = this.pack(lang);
    const results = (pack?.search(query, limit) ?? []).map((e) => this.describe(lang, e.ref, e));
    // The learner's own items the dictionary does not have: grammar, custom words.
    const seen = new Set(results.map((r) => r.ref.key));
    const own = this.db
      .prepare("SELECT * FROM items WHERE lang = ? AND (label = ? OR label LIKE ? ESCAPE '\\') ORDER BY label = ? DESC LIMIT ?")
      .all(lang, query, `%${escapeLike(query)}%`, query, limit) as unknown as ItemRow[];
    for (const row of own) {
      if (seen.has(row.key) || results.length >= limit + 3) continue;
      results.push(this.describe(lang, rowRef(row)));
    }
    const top = results[0]?.ref.label ?? query;
    const chars = (pack?.chars(top) ?? []).map((info) => {
      const row = this.itemByKey(lang, info.ref.key);
      return { info, knowledge: this.knowledge(row), wordsMet: row ? this.wordsContaining(lang, info.ref.label) : [] };
    });
    return { lang, hasPack: !!pack, query, results, chars };
  }

  private wordsContaining(lang: string, ch: string, limit = 6): string[] {
    return (
      this.db
        .prepare("SELECT label FROM items WHERE lang = ? AND kind = 'word' AND status = 'active' AND label LIKE ? LIMIT ?")
        .all(lang, `%${ch}%`, limit) as { label: string }[]
    ).map((r) => r.label);
  }

  /** Search what has been written down: notes, session summaries, captured texts. */
  /** One note in full. */
  note(id: number) {
    const n = this.db.prepare("SELECT id, at, kind, title, body FROM notes WHERE id = ?").get(id) as
      | { id: number; at: number; kind: string; title: string | null; body: string }
      | undefined;
    return n ? { ...n, items: this.noteItems(n.id) } : null;
  }

  /** One captured text in full. */
  captureText(id: number) {
    const c = this.db.prepare("SELECT id, at, name, origin, text FROM corpora WHERE id = ? AND kind = 'capture'").get(id) as
      | { id: number; at: number; name: string | null; origin: string | null; text: string | null }
      | undefined;
    return c ?? null;
  }

  recall(query: string | null, limit = 8) {
    const like = query?.trim() ? `%${escapeLike(query.trim())}%` : null;
    const notes = this.db
      .prepare(
        `SELECT id, at, kind, title, body FROM notes
          WHERE ? IS NULL OR title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\' ORDER BY at DESC LIMIT ?`,
      )
      .all(like, like, like, limit) as { id: number; at: number; kind: string; title: string | null; body: string }[];
    const sessions = this.db
      .prepare(
        `SELECT id, started_at, client, summary FROM sessions
          WHERE summary IS NOT NULL AND (? IS NULL OR summary LIKE ? ESCAPE '\\') ORDER BY started_at DESC LIMIT ?`,
      )
      .all(like, like, limit) as { id: number; started_at: number; client: string | null; summary: string }[];
    const captures = this.db
      .prepare(
        `SELECT c.id, c.at, c.name, c.origin, substr(c.text, 1, 240) AS excerpt,
                (SELECT count(*) FROM corpus_items ci WHERE ci.corpus_id = c.id) AS items
           FROM corpora c
          WHERE c.kind = 'capture' AND (? IS NULL OR c.name LIKE ? ESCAPE '\\' OR c.text LIKE ? ESCAPE '\\')
          ORDER BY c.at DESC LIMIT ?`,
      )
      .all(like, like, like, limit) as { id: number; at: number; name: string | null; origin: string | null; excerpt: string; items: number }[];
    return {
      notes: notes.map((n) => ({ ...n, items: this.noteItems(n.id) })),
      sessions,
      captures,
    };
  }

  private noteItems(noteId: number): string[] {
    return (
      this.db
        .prepare("SELECT i.label FROM note_items ni JOIN items i ON i.id = ni.item_id WHERE ni.note_id = ?")
        .all(noteId) as { label: string }[]
    ).map((r) => r.label);
  }

  /** Where the learner stands. The first thing a tutor should read. */
  briefing(lang: string = this.defaultLang) {
    const at = this.now();
    const pack = this.pack(lang);
    const items = this.db.prepare("SELECT * FROM items WHERE lang = ?").all(lang) as unknown as ItemRow[];
    const byKind: Record<string, Record<string, number>> = {};
    for (const row of items) {
      const k = this.knowledge(row, at).status;
      const bucket = (byKind[row.kind] ??= {});
      bucket[k] = (bucket[k] ?? 0) + 1;
    }
    const one = (sql: string, ...args: (string | number)[]) => (this.db.prepare(sql).get(...args) as { n: number }).n;
    return {
      lang,
      pack: pack ? { name: pack.name, ...pack.info, attribution: pack.attribution } : null,
      memoryModel: this.memory.version,
      items: byKind,
      due: one("SELECT count(*) AS n FROM memory m JOIN items i ON i.id = m.item_id WHERE i.lang = ? AND i.status = 'active' AND m.due_at <= ?", lang, at),
      reviews: one("SELECT count(*) AS n FROM evidence WHERE kind = 'review' AND voided_at IS NULL"),
      captures: one("SELECT count(*) AS n FROM corpora WHERE kind = 'capture' AND lang = ?", lang),
      notes: one("SELECT count(*) AS n FROM notes"),
      recent: this.recall(null, 4),
    };
  }

  // ── corrections ──────────────────────────────────────────────────────

  /** Take items out of rotation, bring them back, or mark them as mistakes. */
  setStatus(lang: string, texts: string[], status: "active" | "set_aside" | "removed", reason?: string | null) {
    const changed: string[] = [];
    const missing: string[] = [];
    tx(this.db, () => {
      for (const t of texts) {
        const item = this.resolveItem(lang, t, false);
        if (!item) {
          missing.push(t);
          continue;
        }
        this.db.prepare("UPDATE items SET status = ?, status_reason = ? WHERE id = ?").run(status, reason ?? null, item.id);
        changed.push(item.label);
      }
    });
    return { changed, missing };
  }

  /**
   * Undoes a capture: the source, its evidence, and any item that exists only
   * because of it. Items with other evidence or notes are kept.
   */
  deleteCapture(captureId: number): { deleted: boolean; itemsRemoved: number } {
    return tx(this.db, () => {
      const corpus = this.db.prepare("SELECT id FROM corpora WHERE id = ? AND kind = 'capture'").get(captureId);
      if (!corpus) return { deleted: false, itemsRemoved: 0 };
      const itemIds = (this.db.prepare("SELECT item_id FROM corpus_items WHERE corpus_id = ?").all(captureId) as { item_id: number }[]).map(
        (r) => r.item_id,
      );
      this.db.prepare("DELETE FROM evidence WHERE corpus_id = ?").run(captureId);
      this.db.prepare("DELETE FROM corpora WHERE id = ?").run(captureId);
      let itemsRemoved = 0;
      for (const id of itemIds) {
        const used = this.db
          .prepare(
            `SELECT (SELECT count(*) FROM evidence WHERE item_id = ?) + (SELECT count(*) FROM note_items WHERE item_id = ?)
                  + (SELECT count(*) FROM corpus_items WHERE item_id = ?) AS n`,
          )
          .get(id, id, id) as { n: number };
        if (used.n > 0) continue;
        // A word the learner set aside or removed is a decision, not a leftover: keep it.
        const gone = this.db.prepare("DELETE FROM items WHERE id = ? AND status = 'active'").run(id);
        itemsRemoved += Number(gone.changes);
      }
      return { deleted: true, itemsRemoved };
    });
  }

  deleteNote(noteId: number): boolean {
    return Number(this.db.prepare("DELETE FROM notes WHERE id = ?").run(noteId).changes) > 0;
  }
}

function customRef(it: TutorItem): ItemRef {
  const label = it.label.trim();
  const reading = it.reading?.trim() || null;
  return { kind: "word", key: `custom:${label}${reading ? `|${reading}` : ""}`, label, reading, gloss: it.gloss ?? null };
}

function rowRef(row: ItemRow): ItemRef {
  return { kind: row.kind, key: row.key, label: row.label, reading: row.reading, gloss: row.gloss };
}

function firstSentenceWith(pack: LanguagePack | null, text: string, label: string): string | null {
  const sentences = pack ? pack.sentences(text) : text.split(/(?<=[.!?。！？])\s+|\n+/);
  const hit = sentences.find((s) => s.includes(label));
  if (!hit) return null;
  return hit.length > EXAMPLE_MAX ? `${hit.slice(0, EXAMPLE_MAX)}…` : hit.trim();
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, "\\$&");
}
