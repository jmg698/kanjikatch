/**
 * Japanese text analysis: Lindera (UniDic) tokens resolved against JMdict.
 *
 * UniDic splits text into short units (日本 + 語, もう + 一 + 度), which is
 * finer than a dictionary headword. After tokenizing we greedily merge
 * neighbouring tokens whenever the joined form is itself a JMdict entry, so
 * the learner gets credit for 日本語 and 気がつく as the words they are.
 */
import { createRequire } from "node:module";
import type { ItemRef, Token, TokenClass } from "../../types.ts";
import { entryRef, type EntryRow, type FormHit, type JaLexicon } from "./lexicon.ts";

const require = createRequire(import.meta.url);

interface LinderaToken {
  surface: string;
  details: string[];
  free?: () => void;
}

interface LinderaTokenizer {
  tokenize(text: string): LinderaToken[];
}

/** UniDic feature columns. */
const F = { pos1: 0, pos2: 1, cForm: 5, lForm: 6, lemma: 7, orthBase: 10 } as const;

/** One UniDic token with the fields we use. */
interface Morph {
  surface: string;
  start: number;
  end: number;
  pos1: string;
  pos2: string;
  inflected: boolean;
  /** Dictionary form as written in the text's own script. */
  base: string;
  /** UniDic lexeme, usually in kanji: 出来る for できる. Disambiguates kana homophones. */
  lemma: string;
  /** Lexeme reading in hiragana. */
  reading: string;
  cls: TokenClass;
}

const JAPANESE = /[぀-ヿ㐀-䶿一-鿿々〆]/;
const KANA_ONLY = /^[぀-ヿー]+$/;

export function toHiragana(s: string): string {
  return s.replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
}

/** Which JMdict part-of-speech codes fit each UniDic class. */
const POS_FIT: Record<string, RegExp> = {
  名詞: /^(n|n-.*|vs|vs-.*|adj-no|adj-na|num|ctr|pn)$/,
  代名詞: /^pn$/,
  動詞: /^(v.*|aux-v)$/,
  形容詞: /^(adj-i|adj-ix|aux-adj)$/,
  形状詞: /^(adj-na|adj-no|adj-t)$/,
  副詞: /^(adv|adv-to)$/,
  連体詞: /^adj-pn$/,
  接続詞: /^conj$/,
  感動詞: /^int$/,
  接頭辞: /^pref$/,
  接尾辞: /^(suf|n-suf|ctr)$/,
};

function classify(surface: string, pos1: string, pos2: string): TokenClass {
  if (!JAPANESE.test(surface)) return "other";
  switch (pos1) {
    case "補助記号":
    case "記号":
    case "空白":
      return "other";
    case "助詞":
    case "助動詞":
    case "接頭辞":
    case "接尾辞":
      return "function";
    case "名詞":
      return pos2 === "固有名詞" ? "name" : "word";
    default:
      return "word";
  }
}

export class JaAnalyzer {
  private built?: LinderaTokenizer;
  private lexicon: JaLexicon;

  constructor(lexicon: JaLexicon) {
    this.lexicon = lexicon;
  }

  /**
   * Built on first use: its dictionary takes about 600 MB. The import command
   * only looks words up, and often runs beside a server that already holds a
   * copy, on a machine with room for one.
   */
  get tokenizer(): LinderaTokenizer {
    if (!this.built) {
      const lindera = require("lindera-wasm-unidic-nodejs");
      const builder = new lindera.TokenizerBuilder();
      builder.setDictionary("embedded://unidic");
      builder.setMode("normal");
      this.built = builder.build() as LinderaTokenizer;
    }
    return this.built;
  }

  analyze(text: string): Token[] {
    const morphs = this.morphs(text);
    const out: Token[] = [];
    for (let i = 0; i < morphs.length; ) {
      const m = morphs[i]!;
      if (m.cls === "other") {
        out.push({ surface: m.surface, start: m.start, end: m.end, cls: "other" });
        i++;
        continue;
      }
      const merged = this.merge(morphs, i);
      if (merged) {
        out.push(merged.token);
        i += merged.length;
        continue;
      }
      out.push(this.single(m));
      i++;
    }
    return out;
  }

  private morphs(text: string): Morph[] {
    const out: Morph[] = [];
    let cursor = 0;
    for (const t of this.tokenizer.tokenize(text)) {
      const surface = t.surface;
      const d = t.details;
      t.free?.();
      const at = text.indexOf(surface, cursor);
      const start = at < 0 ? cursor : at;
      cursor = start + surface.length;
      const pos1 = d[F.pos1] ?? "";
      const pos2 = d[F.pos2] ?? "";
      const field = (i: number) => (d[i] && d[i] !== "*" ? d[i]! : "");
      out.push({
        surface,
        start,
        end: cursor,
        pos1,
        pos2,
        inflected: field(F.cForm) !== "",
        base: field(F.orthBase) || surface,
        // Loanword lexemes carry their source word: "コンビニ-convenience".
        lemma: field(F.lemma).replace(/-.*$/, ""),
        reading: toHiragana(field(F.lForm)),
        cls: classify(surface, pos1, pos2),
      });
    }
    return out;
  }

  /**
   * Longest dictionary match starting at `i`, over two to five tokens.
   *
   * Only compounds are merged, never phrases:
   *  - a span holds content words and affixes only. Anything with a particle
   *    in it stays split, so 花が咲く is 花 + が + 咲く and the learner is
   *    credited with the words they actually read. Idioms such as 気がつく are
   *    left for the tutor to add by name.
   *  - only the last token may be inflected, and then only its dictionary form
   *    is tried (説明 + し must not become the noun 説明し)
   *  - rare and search-only spellings do not count (彼の is not あの)
   */
  private merge(morphs: Morph[], i: number): { token: Token; length: number } | null {
    const first = morphs[i]!;
    if (!this.canEdge(first)) return null;
    const max = Math.min(5, morphs.length - i);
    for (let len = max; len >= 2; len--) {
      const span = morphs.slice(i, i + len);
      const last = span[len - 1]!;
      if (!this.canEdge(last)) continue;
      if (span.some((m) => m.cls === "other" || m.pos1 === "助詞" || m.pos1 === "助動詞")) continue;
      if (span.slice(0, -1).some((m) => m.inflected)) continue;
      if (!span.some((m) => m.cls === "word" || m.cls === "name")) continue;
      const head = span
        .slice(0, -1)
        .map((m) => m.surface)
        .join("");
      const candidates = last.inflected ? [head + last.base] : [...new Set([head + last.surface, head + last.base])];
      for (const form of candidates) {
        const hits = this.lexicon.byForm(form).filter((h) => !h.rare);
        if (!hits.length) continue;
        const entry = hits.map((h) => h.entry).sort(byUsefulness)[0]!;
        return {
          length: len,
          token: {
            surface: span.map((m) => m.surface).join(""),
            start: first.start,
            end: last.end,
            cls: "word",
            ref: entryRef(entry),
          },
        };
      }
    }
    return null;
  }

  private canEdge(m: Morph): boolean {
    return m.cls === "word" || m.cls === "name" || m.pos1 === "接頭辞" || m.pos1 === "接尾辞";
  }

  private single(m: Morph): Token {
    const base = { surface: m.surface, start: m.start, end: m.end };
    if (m.cls === "function") return { ...base, cls: "function" };
    const ref = this.resolveMorph(m);
    if (ref) return { ...base, cls: "word", ref };
    return { ...base, cls: m.cls === "name" ? "name" : "unknown" };
  }

  private resolveMorph(m: Morph): ItemRef | null {
    const hits = new Map<number, FormHit[]>();
    for (const form of new Set([m.base, m.lemma, m.surface])) {
      if (!form) continue;
      for (const h of this.lexicon.byForm(form)) {
        const list = hits.get(h.entry.seq) ?? [];
        list.push(h);
        hits.set(h.entry.seq, list);
      }
    }
    if (!hits.size) return null;
    const fit = POS_FIT[m.pos1];
    const kanaToken = KANA_ONLY.test(m.surface);
    let best: EntryRow | null = null;
    let bestScore = -Infinity;
    for (const list of hits.values()) {
      const e = list[0]!.entry;
      const forms = [...e.kanji, ...e.kana];
      let score = 0;
      // Written the way the text wrote it, in a spelling learners actually meet.
      if (list.some((h) => !h.rare) && forms.includes(m.base)) score += 4;
      // Same lexeme as the tokenizer chose: separates 居る from 要る, 入る, 射る.
      if (m.lemma && forms.includes(m.lemma)) score += 3;
      if (m.reading && e.kana.some((k) => toHiragana(k) === m.reading)) score += 2;
      if (fit && e.pos.some((p) => fit.test(p))) score += 2;
      if (kanaToken && e.uk) score += 1;
      if (e.common) score += 1;
      score += (48 - (e.band ?? 48)) / 48;
      if (score > bestScore || (score === bestScore && best && e.seq < best.seq)) {
        best = e;
        bestScore = score;
      }
    }
    return best ? entryRef(best) : null;
  }

  /** Best entry for a form someone typed, optionally narrowed by reading. */
  resolve(label: string, reading?: string | null): ItemRef | null {
    const want = reading ? toHiragana(reading) : null;
    let hits = this.lexicon.byForm(label);
    if (want) {
      const narrowed = hits.filter((h) => h.entry.kana.some((k) => toHiragana(k) === want));
      if (narrowed.length) hits = narrowed;
      else if (hits.length) return null; // the form exists but not with that reading
    }
    if (!hits.length) return null;
    const usual = hits.filter((h) => !h.rare);
    const entry = (usual.length ? usual : hits).map((h) => h.entry).sort(byUsefulness)[0]!;
    return entryRef(entry);
  }
}

function byUsefulness(a: EntryRow, b: EntryRow): number {
  return Number(b.common) - Number(a.common) || (a.band ?? 99) - (b.band ?? 99) || a.seq - b.seq;
}

/** Sentences end at 。！？ or a line break. A quotation stays with the clause that reports it. */
export function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[。！？!?])(?![」』）)。！？!?])|(?<=[。！？!?][」』）)])(?=[「『（(])|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
}
