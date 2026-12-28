/**
 * Imports the JSON export of the original KanjiKatch web app
 * (Settings → Export, or GET /api/account/export).
 *
 * Review history becomes review evidence and is replayed through the memory
 * model, so nothing about the old scheduler's state is trusted where the
 * history exists. Tracks that were reviewed but have no history rows are
 * carried over as seeds: stability is taken from the old interval, the usual
 * conversion from an SM-2 schedule.
 */
import { createHash } from "node:crypto";
import { getMeta, setMeta, tx } from "./db.ts";
import type { Learner } from "./learner.ts";
import type { Seed } from "./memory.ts";
import type { Grade, ItemRef } from "./types.ts";

const SOURCE = "import:kanjikatch" as const;
const DAY = 86_400_000;

interface LegacyItem {
  id: string;
  meanings?: string[] | null;
  firstSeenAt?: string | null;
  sourceImageIds?: string[] | null;
  notes?: string | null;
  reviewStatus?: string | null;
  flagReason?: string | null;
}

export interface LegacyExport {
  schemaVersion?: number;
  sourceImages?: { id: string; name?: string | null; sourceText?: string | null; uploadedAt?: string | null; isOnboardingSample?: boolean }[];
  kanji?: (LegacyItem & { character: string; readingsOn?: string[] | null; readingsKun?: string[] | null })[];
  vocabulary?: (LegacyItem & { word: string; reading?: string | null; enrichmentSourceSentence?: string | null })[];
  sentences?: { japanese: string; sourceImageId?: string | null }[];
  reviewHistory?: { itemType: string; itemId: string; questionType: string; quality: number; responseTimeMs?: number | null; reviewedAt: string }[];
  reviewTracks?: {
    itemType: string;
    itemId: string;
    questionType: string;
    nextReviewAt?: string | null;
    intervalDays?: number | null;
    easeFactor?: string | number | null;
    reviewCount?: number | null;
    timesCorrect?: number | null;
    lastReviewedAt?: string | null;
  }[];
  grammarPatterns?: (Record<string, unknown> & { pattern: string; label?: string | null; firstSeenAt?: string | null; sourceImageIds?: string[] | null })[];
  studyGuides?: { title: string; contentMd: string; createdAt?: string | null }[];
}

export interface ImportReport {
  sources: number;
  words: number;
  wordsInDictionary: number;
  wordsNotInDictionary: string[];
  characters: number;
  grammar: number;
  reviews: number;
  seededTracks: number;
  notes: number;
  cards: number;
}

/** SM-2 quality (1–5) as the old app recorded it: Again 1, Hard 3, Good 4, Easy 5. */
function grade(quality: number): Grade {
  if (quality <= 2) return "again";
  if (quality === 3) return "hard";
  if (quality === 4) return "good";
  return "easy";
}

const when = (iso: string | null | undefined, fallback: number) => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : fallback;
};

export function importLegacy(learner: Learner, data: LegacyExport, opts: { force?: boolean } = {}): ImportReport {
  const { db } = learner;
  const lang = "ja";
  const pack = learner.pack(lang);
  const now = learner.now();
  if (getMeta(db, SOURCE) && !opts.force) {
    throw new Error(`This learner file already has a KanjiKatch import (${getMeta(db, SOURCE)}). Importing again would duplicate it; pass --force only if that is what you want.`);
  }

  const report: ImportReport = {
    sources: 0,
    words: 0,
    wordsInDictionary: 0,
    wordsNotInDictionary: [],
    characters: 0,
    grammar: 0,
    reviews: 0,
    seededTracks: 0,
    notes: 0,
    cards: 0,
  };

  tx(db, () => {
    // Sources become corpora. Old captures kept either pasted text or nothing
    // but an image, so fall back to the sentences extracted from them.
    const corpusOf = new Map<string, number>();
    const sentencesOf = new Map<string, string[]>();
    for (const s of data.sentences ?? []) {
      if (!s.sourceImageId) continue;
      const list = sentencesOf.get(s.sourceImageId) ?? [];
      list.push(s.japanese);
      sentencesOf.set(s.sourceImageId, list);
    }
    for (const src of data.sourceImages ?? []) {
      const text = src.sourceText?.trim() || sentencesOf.get(src.id)?.join("\n") || null;
      const name = src.name?.trim() || null;
      const res = db
        .prepare("INSERT INTO corpora (at, lang, kind, name, origin, text, hash) VALUES (?, ?, 'capture', ?, ?, ?, ?)")
        .run(
          when(src.uploadedAt, now),
          lang,
          src.isOnboardingSample ? `${name ?? "Sample"} (guided sample)` : name,
          "import",
          text,
          text ? createHash("sha256").update(text.replace(/\s+/g, " ")).digest("hex") : `legacy:${src.id}`,
        );
      corpusOf.set(src.id, Number(res.lastInsertRowid));
      report.sources++;
    }

    const itemOf = new Map<string, number>();
    const add = (legacyKey: string, row: LegacyItem, ref: ItemRef, example: string | null, extra?: unknown) => {
      const at = when(row.firstSeenAt, now);
      const { id } = learner.upsertItem(lang, ref, at, extra);
      itemOf.set(legacyKey, id);
      if (row.reviewStatus && row.reviewStatus !== "active") {
        db.prepare("UPDATE items SET status = ?, status_reason = ? WHERE id = ?").run(row.reviewStatus, row.flagReason ?? null, id);
      }
      const sources = (row.sourceImageIds ?? []).map((s) => corpusOf.get(s)).filter((c): c is number => c != null);
      for (const corpusId of sources) {
        db.prepare("INSERT INTO corpus_items (corpus_id, item_id, count, example) VALUES (?, ?, 1, ?) ON CONFLICT DO NOTHING").run(
          corpusId,
          id,
          example,
        );
        learner.addEvidence({ itemId: id, kind: "encounter", source: SOURCE, at, corpusId });
      }
      if (!sources.length) learner.addEvidence({ itemId: id, kind: "encounter", source: SOURCE, at });
      if (row.notes?.trim()) {
        const noteId = Number(
          db
            .prepare("INSERT INTO notes (at, lang, kind, title, body, author) VALUES (?, ?, 'note', NULL, ?, 'learner')")
            .run(at, lang, row.notes.trim()).lastInsertRowid,
        );
        db.prepare("INSERT INTO note_items (note_id, item_id) VALUES (?, ?)").run(noteId, id);
        report.notes++;
      }
      return id;
    };

    for (const v of data.vocabulary ?? []) {
      const found = pack?.resolve(v.word, v.reading) ?? null;
      const reading = v.reading?.trim() || null;
      const ref: ItemRef = found ?? {
        kind: "word",
        key: `custom:${v.word}${reading ? `|${reading}` : ""}`,
        label: v.word,
        reading,
        gloss: v.meanings?.slice(0, 3).join("; ") || null,
      };
      add(`vocab:${v.id}`, v, ref, v.enrichmentSourceSentence ?? null);
      report.words++;
      if (found) report.wordsInDictionary++;
      else report.wordsNotInDictionary.push(v.word);
    }

    for (const k of data.kanji ?? []) {
      const ref: ItemRef = pack?.char(k.character)?.ref ?? {
        kind: "char",
        key: `kanji:${k.character}`,
        label: k.character,
        reading: [...(k.readingsOn ?? []).slice(0, 2), ...(k.readingsKun ?? []).slice(0, 2)].join("、") || null,
        gloss: k.meanings?.slice(0, 3).join("; ") || null,
      };
      add(`kanji:${k.id}`, k, ref, null);
      report.characters++;
    }

    for (const g of data.grammarPatterns ?? []) {
      const pattern = g.pattern?.trim();
      if (!pattern) continue;
      // Same shape as a grammar point saved by capture.
      const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
      const examples = (Array.isArray(g.examples) ? (g.examples as Record<string, unknown>[]) : [])
        .map((e) => ({ text: text(e.japanese) ?? text(e.text), translation: text(e.english) ?? text(e.translation) }))
        .filter((e) => e.text);
      const details = {
        pattern,
        label: text(g.label),
        structure: text(g.structure),
        explanation: text(g.explanation),
        nuance: text(g.nuance),
        register: text(g.register),
        examples: examples.length ? examples : undefined,
      };
      add(
        `grammar:${String(g.id ?? pattern)}`,
        { id: String(g.id ?? pattern), firstSeenAt: g.firstSeenAt, sourceImageIds: g.sourceImageIds, notes: text(g.notes) },
        { kind: "grammar", key: `grammar:${pattern}`, label: pattern, gloss: details.label ?? null },
        examples[0]?.text ?? null,
        details,
      );
      report.grammar++;
    }

    // Reviews, as they happened.
    const hasHistory = new Set<string>();
    for (const h of data.reviewHistory ?? []) {
      const itemId = itemOf.get(`${h.itemType}:${h.itemId}`);
      if (itemId == null) continue;
      hasHistory.add(`${h.itemType}:${h.itemId}:${h.questionType}`);
      learner.addEvidence({
        itemId,
        kind: "review",
        source: SOURCE,
        at: when(h.reviewedAt, now),
        skill: h.questionType,
        outcome: grade(h.quality),
        context: h.responseTimeMs != null ? { responseMs: h.responseTimeMs } : undefined,
      });
      report.reviews++;
    }

    // Tracks that were reviewed but left no history: keep their schedule.
    for (const t of data.reviewTracks ?? []) {
      const itemId = itemOf.get(`${t.itemType}:${t.itemId}`);
      if (itemId == null || !t.reviewCount || !t.lastReviewedAt) continue;
      if (hasHistory.has(`${t.itemType}:${t.itemId}:${t.questionType}`)) continue;
      const last = when(t.lastReviewedAt, now);
      const interval = Math.max(0.5, t.intervalDays ?? 1);
      const ease = Number(t.easeFactor ?? 2.5) || 2.5;
      const seed: Seed = {
        stability: interval,
        // An ease of 2.5 is average; lower ease means the card kept being hard.
        difficulty: Math.min(10, Math.max(1, 5 + (2.5 - ease) * 5)),
        lastReviewAt: last,
        dueAt: when(t.nextReviewAt, last + interval * DAY),
        reps: t.reviewCount,
        lapses: Math.max(0, t.reviewCount - (t.timesCorrect ?? t.reviewCount)),
      };
      learner.addEvidence({ itemId, kind: "seed", source: SOURCE, at: last, skill: t.questionType, context: seed });
      report.seededTracks++;
    }

    for (const guide of data.studyGuides ?? []) {
      db.prepare("INSERT INTO notes (at, lang, kind, title, body, author) VALUES (?, ?, 'guide', ?, ?, 'tutor')").run(
        when(guide.createdAt, now),
        lang,
        guide.title,
        guide.contentMd,
      );
      report.notes++;
    }

    report.cards = learner.rebuildMemory().cards;
    setMeta(db, SOURCE, new Date(now).toISOString());
  });

  return report;
}
