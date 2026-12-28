import type { CharInfo, LanguagePack } from "../../types.ts";
import { JaAnalyzer, splitSentences } from "./analyzer.ts";
import { JaLexicon, kanjiIn, toLexEntry } from "./lexicon.ts";

/** Opens a built Japanese pack. Build one with `npm run pack:ja`. */
export function createJaPack(path: string): LanguagePack {
  const lexicon = new JaLexicon(path);
  const analyzer = new JaAnalyzer(lexicon);
  return {
    lang: "ja",
    name: lexicon.meta.name ?? "Japanese",
    attribution: lexicon.meta.attribution ?? "",
    info: {
      entries: lexicon.meta.entries ?? "?",
      kanji: lexicon.meta.chars ?? "?",
      dictionary_date: lexicon.meta.jmdict_date ?? "?",
    },
    skills: (kind) => (kind === "grammar" ? ["meaning"] : ["meaning", "reading"]),
    warm: () => void analyzer.tokenizer,
    analyze: (text) => analyzer.analyze(text),
    search: (query, limit) => lexicon.search(query, limit).map(toLexEntry),
    resolve: (label, reading) => analyzer.resolve(label, reading),
    entry: (key) => {
      const m = /^jmdict:(\d+)$/.exec(key);
      const row = m ? lexicon.bySeq(Number(m[1])) : null;
      return row ? toLexEntry(row) : null;
    },
    chars: (text) => kanjiIn(text).flatMap((ch) => lexicon.char(ch) ?? ([] as CharInfo[])),
    char: (ch) => lexicon.char(ch),
    sentences: splitSentences,
  };
}
