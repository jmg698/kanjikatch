import { DatabaseSync } from "node:sqlite";
import type { CharInfo, ItemRef, LexEntry, LexSense } from "../../types.ts";

export interface EntryRow {
  seq: number;
  headword: string;
  reading: string;
  kanji: string[];
  kana: string[];
  senses: LexSense[];
  pos: string[];
  common: boolean;
  band: number | null;
  uk: boolean;
}

/** A dictionary form that matched, with how it matched. */
export interface FormHit {
  entry: EntryRow;
  isKanji: boolean;
  rare: boolean;
}

const KANJI = /[㐀-䶿一-鿿豈-﫿々]/;
const KANJI_G = /[㐀-䶿一-鿿豈-﫿]/g;

export const hasKanji = (s: string) => KANJI.test(s);
export const kanjiIn = (s: string) => [...new Set(s.match(KANJI_G) ?? [])];

/** Read-only access to the built Japanese pack. */
export class JaLexicon {
  readonly meta: Record<string, string>;
  private db: DatabaseSync;
  private cache = new Map<string, FormHit[]>();

  constructor(path: string) {
    this.db = new DatabaseSync(path, { readOnly: true });
    this.meta = Object.fromEntries(
      (this.db.prepare("SELECT key, value FROM meta").all() as { key: string; value: string }[]).map((r) => [
        r.key,
        r.value,
      ]),
    );
  }

  close(): void {
    this.db.close();
  }

  private row(r: Record<string, unknown>): EntryRow {
    return {
      seq: r.seq as number,
      headword: r.headword as string,
      reading: r.reading as string,
      kanji: JSON.parse(r.kanji as string),
      kana: JSON.parse(r.kana as string),
      senses: JSON.parse(r.senses as string),
      pos: (r.pos as string).split(" ").filter(Boolean),
      common: r.common === 1,
      band: (r.band as number | null) ?? null,
      uk: r.uk === 1,
    };
  }

  /** Every entry that has `form` as one of its written or kana forms. */
  byForm(form: string): FormHit[] {
    const cached = this.cache.get(form);
    if (cached) return cached;
    const rows = this.db
      .prepare(
        `SELECT e.*, f.is_kanji AS f_kanji, f.rare AS f_rare
           FROM forms f JOIN entries e ON e.seq = f.seq
          WHERE f.form = ?`,
      )
      .all(form) as Record<string, unknown>[];
    const hits = rows.map((r) => ({ entry: this.row(r), isKanji: r.f_kanji === 1, rare: r.f_rare === 1 }));
    if (this.cache.size > 50_000) this.cache.clear();
    this.cache.set(form, hits);
    return hits;
  }

  bySeq(seq: number): EntryRow | null {
    const r = this.db.prepare("SELECT * FROM entries WHERE seq = ?").get(seq) as Record<string, unknown> | undefined;
    return r ? this.row(r) : null;
  }

  /** Exact form first, then forms starting with the query, then English glosses. */
  search(query: string, limit: number): EntryRow[] {
    const q = query.trim();
    if (!q) return [];
    const seen = new Set<number>();
    const out: EntryRow[] = [];
    const push = (rows: EntryRow[]) => {
      for (const r of rows) {
        if (out.length >= limit) return;
        if (!seen.has(r.seq)) {
          seen.add(r.seq);
          out.push(r);
        }
      }
    };
    push(this.byForm(q).map((h) => h.entry).sort(rankEntries));
    if (out.length < limit && /[぀-ヿ㐀-鿿]/.test(q)) {
      const rows = this.db
        .prepare(
          `SELECT DISTINCT e.* FROM forms f JOIN entries e ON e.seq = f.seq
            WHERE f.form >= ? AND f.form < ? AND f.rare = 0
            ORDER BY e.common DESC, e.band IS NULL, e.band, length(f.form) LIMIT ?`,
        )
        .all(q, q + "￿", limit * 2) as Record<string, unknown>[];
      push(rows.map((r) => this.row(r)));
    }
    if (out.length < limit && /^[\x20-\x7E]+$/.test(q) && q.length >= 2) {
      // English: a gloss that is exactly the query, or the query followed by a
      // parenthesised qualifier ("grasp (of the situation, ...)").
      const esc = q.toLowerCase().replace(/[\\%_]/g, "\\$&");
      const rows = this.db
        .prepare(
          `SELECT * FROM entries
            WHERE lower(senses) LIKE ? ESCAPE '\\' OR lower(senses) LIKE ? ESCAPE '\\'
            ORDER BY common DESC, band IS NULL, band LIMIT 80`,
        )
        .all(`%"${esc}"%`, `%"${esc} (%`) as Record<string, unknown>[];
      const needle = q.toLowerCase();
      const position = (e: EntryRow) => {
        for (const [si, sense] of e.senses.entries()) {
          for (const [gi, gloss] of sense.gloss.entries()) {
            const g = gloss.toLowerCase();
            if (g === needle || g.startsWith(`${needle} (`)) return si * 10 + gi;
          }
        }
        return 999;
      };
      push(
        rows
          .map((r) => this.row(r))
          .sort((a, b) => Number(b.common) - Number(a.common) || position(a) - position(b) || rankEntries(a, b)),
      );
    }
    return out;
  }

  char(ch: string): CharInfo | null {
    const r = this.db.prepare("SELECT * FROM chars WHERE ch = ?").get(ch) as Record<string, unknown> | undefined;
    if (!r) return null;
    const meanings = JSON.parse(r.meanings as string) as string[];
    const on = JSON.parse(r.on_readings as string) as string[];
    const kun = JSON.parse(r.kun_readings as string) as string[];
    return {
      ref: {
        kind: "char",
        key: `kanji:${ch}`,
        label: ch,
        reading: [...on.slice(0, 2), ...kun.slice(0, 2)].join("、") || null,
        gloss: meanings.slice(0, 3).join("; ") || null,
        band: (r.freq as number | null) != null ? Math.ceil((r.freq as number) / 500) : null,
        common: r.freq != null,
      },
      meanings,
      readings: { on, kun },
      parts: JSON.parse(r.parts as string),
      strokes: (r.strokes as number | null) ?? null,
      grade: (r.grade as number | null) ?? null,
    };
  }
}

export function rankEntries(a: EntryRow, b: EntryRow): number {
  return Number(b.common) - Number(a.common) || (a.band ?? 99) - (b.band ?? 99) || a.seq - b.seq;
}

export function entryRef(e: EntryRow): ItemRef {
  const first = e.senses[0];
  return {
    kind: "word",
    key: `jmdict:${e.seq}`,
    label: e.headword,
    reading: e.reading,
    gloss: first ? first.gloss.slice(0, 3).join("; ") : null,
    band: e.band,
    common: e.common,
  };
}

export function toLexEntry(e: EntryRow): LexEntry {
  return { ref: entryRef(e), forms: e.kanji, readings: e.kana, senses: e.senses };
}
