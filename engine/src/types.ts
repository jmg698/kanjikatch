/**
 * Core types. Nothing in this file knows about any particular language.
 */

/** A pointer to something knowable, as a language pack (or the tutor) describes it. */
export interface ItemRef {
  /** Pack-defined kind: 'word', 'char', 'grammar', ... */
  kind: string;
  /** Stable key within a language, e.g. 'jmdict:1470910', 'kanji:握', 'custom:hablar'. */
  key: string;
  /** Display form. */
  label: string;
  /** Pronunciation line, if the language needs one. */
  reading?: string | null;
  /** Short meaning. */
  gloss?: string | null;
  /** Frequency band from the pack: lower is more frequent. null when unknown. */
  band?: number | null;
  common?: boolean;
}

/**
 * How a token counts towards reading coverage.
 *  - word:     resolved to a lexicon item
 *  - unknown:  looks like a content word but is not in the lexicon
 *  - name:     proper noun not in the lexicon (left out of coverage)
 *  - function: particles, auxiliaries, affixes (grammar; not modelled yet)
 *  - other:    punctuation, digits, foreign script
 */
export type TokenClass = "word" | "unknown" | "name" | "function" | "other";

export interface Token {
  surface: string;
  start: number;
  end: number;
  cls: TokenClass;
  ref?: ItemRef;
}

export interface LexSense {
  pos: string[];
  misc: string[];
  gloss: string[];
}

export interface LexEntry {
  ref: ItemRef;
  forms: string[];
  readings: string[];
  senses: LexSense[];
}

export interface CharInfo {
  ref: ItemRef;
  meanings: string[];
  readings: Record<string, string[]>;
  parts: string[];
  strokes?: number | null;
  grade?: number | null;
}

/**
 * A language pack: everything language-specific the engine needs.
 * The engine works without one (the tutor then supplies dictionary forms),
 * but cannot tokenize text or say what is missing.
 */
export interface LanguagePack {
  lang: string;
  name: string;
  /** Licence and attribution for the pack's data. Shown to the tutor. */
  attribution: string;
  /** Free-form facts about the build (entry counts, source dates). */
  info: Record<string, string>;
  /** Skills that apply to an item kind, e.g. word -> ['meaning', 'reading']. */
  skills(kind: string): string[];
  /** Loads whatever is slow or large to load, so that a server does it at startup and not in the first call. */
  warm?(): void;
  /** Split text into tokens and resolve each against the lexicon. */
  analyze(text: string): Token[];
  /** Dictionary search by written form, reading or meaning. */
  search(query: string, limit: number): LexEntry[];
  /** Best entry for a written form, optionally narrowed by reading. */
  resolve(label: string, reading?: string | null): ItemRef | null;
  entry(key: string): LexEntry | null;
  /** Characters worth tracking inside a written form (kanji, for Japanese). */
  chars(text: string): CharInfo[];
  char(ch: string): CharInfo | null;
  /** Split running text into sentences. */
  sentences(text: string): string[];
}

/** What the learner model currently believes about one item. */
export type KnowledgeStatus =
  | "new" // never met
  | "met" // captured or looked up, never reviewed
  | "claimed" // the learner says they know it; unverified
  | "learning" // reviewed, recall probability below the known threshold
  | "known" // reviewed, recall probability at or above the threshold
  | "ignored"; // set aside or removed by the learner

export interface Knowledge {
  status: KnowledgeStatus;
  /** Predicted recall probability right now, from review evidence only. */
  p: number | null;
}

export type Grade = "again" | "hard" | "good" | "easy";

export type EvidenceKind =
  | "review" // a graded card: the only kind that moves memory today
  | "seed" // imported memory state with no review history behind it
  | "encounter" // met in a captured text
  | "lookup" // the learner asked what it meant
  | "claim"; // the learner said they know / do not know it

/** Who produced a piece of evidence. Trust differs by source. */
export type EvidenceSource = "deck" | "reader" | "tutor" | "self" | `import:${string}`;
