import { openDb } from "../src/db.ts";
import { Learner } from "../src/learner.ts";
import { createMemoryModel } from "../src/memory.ts";
import { registry } from "../src/pack.ts";
import type { ItemRef, LanguagePack, Token } from "../src/types.ts";

export const DAY = 86_400_000;
export const T0 = Date.UTC(2026, 0, 1);

/**
 * A deliberately tiny language pack that is nothing like Japanese: words are
 * split on spaces and there are no characters to track. The core is tested
 * against this, which keeps it honest about not knowing any one language.
 */
export function toyPack(lang = "xx", words: Record<string, { gloss: string; reading?: string }> = {}): LanguagePack {
  const lexicon: Record<string, { gloss: string; reading?: string }> = {
    cat: { gloss: "a small animal" },
    dog: { gloss: "a loyal animal" },
    sit: { gloss: "to rest on a seat" },
    mat: { gloss: "a floor covering" },
    run: { gloss: "to move fast" },
    ...words,
  };
  const lemma: Record<string, string> = { cats: "cat", dogs: "dog", sits: "sit", sat: "sit", runs: "run", ran: "run" };
  const functionWords = new Set(["the", "a", "on", "and", "is"]);
  const ref = (key: string): ItemRef => ({
    kind: "word",
    key: `toy:${key}`,
    label: key,
    reading: lexicon[key]!.reading ?? null,
    gloss: lexicon[key]!.gloss,
    band: 1,
    common: true,
  });
  return {
    lang,
    name: "Toy",
    attribution: "made up for tests",
    info: { entries: String(Object.keys(lexicon).length) },
    skills: () => ["meaning"],
    analyze(text) {
      const out: Token[] = [];
      for (const m of text.matchAll(/[\p{L}\p{N}]+|[^\s\p{L}\p{N}]+/gu)) {
        const surface = m[0];
        const span = { surface, start: m.index, end: m.index + surface.length };
        if (!/\p{L}/u.test(surface)) out.push({ ...span, cls: "other" });
        else if (functionWords.has(surface.toLowerCase())) out.push({ ...span, cls: "function" });
        else {
          const base = lemma[surface.toLowerCase()] ?? surface.toLowerCase();
          if (lexicon[base]) out.push({ ...span, cls: "word", ref: ref(base) });
          else out.push({ ...span, cls: /^\p{Lu}/u.test(surface) && m.index > 0 ? "name" : "unknown" });
        }
      }
      return out;
    },
    search: (q, limit) =>
      Object.keys(lexicon)
        .filter((k) => k.includes(q) || lexicon[k]!.gloss.includes(q))
        .slice(0, limit)
        .map((k) => ({ ref: ref(k), forms: [k], readings: [], senses: [{ pos: ["n"], misc: [], gloss: [lexicon[k]!.gloss] }] })),
    resolve: (label, reading) => {
      const e = lexicon[label];
      if (!e || (reading && e.reading && e.reading !== reading)) return null;
      return ref(label);
    },
    entry: (key) => {
      const k = key.replace(/^toy:/, "");
      return lexicon[k] ? { ref: ref(k), forms: [k], readings: [], senses: [{ pos: ["n"], misc: [], gloss: [lexicon[k]!.gloss] }] } : null;
    },
    chars: () => [],
    char: () => null,
    sentences: (text) => text.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean),
  };
}

export async function makeLearner(packs: LanguagePack[] = [toyPack()], defaultLang = "xx") {
  const clock = { now: T0 };
  const learner = new Learner({
    db: openDb(":memory:"),
    packs: registry(packs),
    memory: await createMemoryModel(),
    defaultLang,
    now: () => clock.now,
  });
  return { learner, clock };
}
