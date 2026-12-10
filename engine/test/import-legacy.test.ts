import assert from "node:assert/strict";
import { test } from "node:test";
import { importLegacy, type LegacyExport } from "../src/import-legacy.ts";
import { DAY, makeLearner, T0, toyPack } from "./helpers.ts";

const iso = (daysBeforeT0: number) => new Date(T0 - daysBeforeT0 * DAY).toISOString();

/** Shaped like GET /api/account/export of the original app. */
const EXPORT: LegacyExport = {
  schemaVersion: 2,
  sourceImages: [
    { id: "s1", name: "Textbook p12", sourceText: null, uploadedAt: iso(40) },
    { id: "s2", name: null, sourceText: "猫が好きです。", uploadedAt: iso(20), isOnboardingSample: true },
  ],
  sentences: [
    { japanese: "犬と猫がいる。", sourceImageId: "s1" },
    { japanese: "学校へ行く。", sourceImageId: "s1" },
  ],
  vocabulary: [
    { id: "v1", word: "猫", reading: "ねこ", meanings: ["cat"], firstSeenAt: iso(40), sourceImageIds: ["s1", "s2"], notes: "Our neighbour's 猫 is called Tama." },
    { id: "v2", word: "犬", reading: "いぬ", meanings: ["dog"], firstSeenAt: iso(40), sourceImageIds: ["s1"], enrichmentSourceSentence: "犬と猫がいる。" },
    { id: "v3", word: "ねこまんま", reading: null, meanings: ["rice with toppings"], firstSeenAt: iso(10), sourceImageIds: [], reviewStatus: "set_aside", flagReason: "slang" },
  ],
  kanji: [{ id: "k1", character: "猫", meanings: ["cat"], readingsOn: ["ビョウ"], readingsKun: ["ねこ"], firstSeenAt: iso(40), sourceImageIds: ["s1"] }],
  grammarPatterns: [
    {
      id: "g1",
      userId: "u1",
      pattern: "〜が好き",
      label: "to like",
      structure: null,
      explanation: "Marks what is liked.",
      examples: [{ japanese: "猫が好きです。", english: "I like cats." }],
      timesSeen: 3,
      firstSeenAt: iso(20),
      sourceImageIds: ["s2"],
      notes: "Not を!",
    },
  ],
  reviewHistory: [
    { itemType: "vocab", itemId: "v1", questionType: "meaning", quality: 4, responseTimeMs: 2100, reviewedAt: iso(30) },
    { itemType: "vocab", itemId: "v1", questionType: "meaning", quality: 5, reviewedAt: iso(27) },
    { itemType: "vocab", itemId: "v1", questionType: "reading", quality: 1, reviewedAt: iso(27) },
    { itemType: "vocab", itemId: "gone", questionType: "meaning", quality: 4, reviewedAt: iso(27) },
  ],
  reviewTracks: [
    // Has history: the history wins and this row is ignored.
    { itemType: "vocab", itemId: "v1", questionType: "meaning", intervalDays: 99, easeFactor: "2.50", reviewCount: 2, timesCorrect: 2, lastReviewedAt: iso(27), nextReviewAt: iso(-72) },
    // Reviewed, but its history was lost: carried over as a seed.
    { itemType: "vocab", itemId: "v2", questionType: "meaning", intervalDays: 30, easeFactor: "2.10", reviewCount: 6, timesCorrect: 5, lastReviewedAt: iso(10), nextReviewAt: iso(-20) },
    // Never reviewed: no card.
    { itemType: "vocab", itemId: "v2", questionType: "reading", intervalDays: 1, easeFactor: "2.50", reviewCount: 0, lastReviewedAt: null },
    { itemType: "kanji", itemId: "k1", questionType: "meaning", intervalDays: 1, easeFactor: "2.50", reviewCount: 0, lastReviewedAt: null },
  ],
  studyGuides: [{ title: "は vs が", contentMd: "# は vs が\n\nTopic and subject.", createdAt: iso(5) }],
};

const ja = () => toyPack("ja", { 猫: { gloss: "cat", reading: "ねこ" }, 犬: { gloss: "dog", reading: "いぬ" } });

test("an export of the old app becomes evidence, with reviews replayed", async () => {
  const { learner } = await makeLearner([ja()], "ja");
  const report = importLegacy(learner, EXPORT);
  assert.deepEqual(report, {
    sources: 2,
    words: 3,
    wordsInDictionary: 2,
    wordsNotInDictionary: ["ねこまんま"],
    characters: 1,
    grammar: 1,
    reviews: 3,
    seededTracks: 1,
    notes: 3,
    cards: 3,
  });

  const cards = learner.db
    .prepare("SELECT i.label, m.skill, m.reps, m.stability FROM memory m JOIN items i ON i.id = m.item_id ORDER BY i.label, m.skill")
    .all()
    .map((r) => ({ ...r })) as { label: string; skill: string; reps: number; stability: number }[];
  assert.deepEqual(cards.map((c) => [c.label, c.skill, c.reps]), [["犬", "meaning", 6], ["猫", "meaning", 2], ["猫", "reading", 1]]);
  assert.equal(cards[0]!.stability, 30, "a seeded card keeps the old interval as its stability");
  assert.ok(cards[1]!.stability > cards[2]!.stability, "two passes beat one failure");

  const cat = learner.lookup("猫").results.find((r) => r.ref.kind === "word")!;
  assert.equal(cat.ref.key, "toy:猫", "matched to the dictionary entry");
  assert.ok(["known", "learning"].includes(cat.knowledge.status));
  assert.equal(cat.firstSeenAt, T0 - 40 * DAY);
  assert.equal(cat.notes[0]!.body, "Our neighbour's 猫 is called Tama.");
  assert.deepEqual(cat.sightings.map((s) => s.name).sort(), ["Sample (guided sample)", "Textbook p12"]);

  const slang = learner.lookup("ねこまんま").results[0]!;
  assert.equal(slang.ref.key, "custom:ねこまんま");
  assert.equal(slang.knowledge.status, "ignored");

  const grammar = learner.lookup("〜が好き").results[0]!;
  assert.equal(grammar.ref.kind, "grammar");
  assert.deepEqual(grammar.data, {
    pattern: "〜が好き",
    label: "to like",
    explanation: "Marks what is liked.",
    examples: [{ text: "猫が好きです。", translation: "I like cats." }],
  });
  assert.equal(grammar.notes[0]!.body, "Not を!");
  assert.equal(grammar.sightings[0]!.example, "猫が好きです。");

  // The image-only source falls back to its extracted sentences, so it is searchable.
  assert.equal(learner.recall("学校").captures[0]!.name, "Textbook p12");
  assert.equal(learner.recall("Topic and subject").notes[0]!.kind, "guide");

  // Memory is a cache of the ledger: rebuilding changes nothing.
  const before = JSON.stringify(learner.db.prepare("SELECT item_id, skill, card FROM memory ORDER BY item_id, skill").all());
  assert.deepEqual(learner.rebuildMemory(), { cards: 3, reviews: 3 });
  assert.equal(JSON.stringify(learner.db.prepare("SELECT item_id, skill, card FROM memory ORDER BY item_id, skill").all()), before);

  assert.throws(() => importLegacy(learner, EXPORT), /already has a KanjiKatch import/);
});

test("an import works with no dictionary installed, and an empty export is harmless", async () => {
  const { learner } = await makeLearner([], "ja");
  const report = importLegacy(learner, EXPORT);
  assert.equal(report.wordsInDictionary, 0);
  assert.equal(report.words, 3);
  assert.equal(learner.lookup("猫").results.some((r) => r.ref.key === "custom:猫|ねこ"), true);

  const empty = await makeLearner([], "ja");
  assert.equal(importLegacy(empty.learner, {}).cards, 0);
});
