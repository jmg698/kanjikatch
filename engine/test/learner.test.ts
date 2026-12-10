import assert from "node:assert/strict";
import { test } from "node:test";
import { DAY, makeLearner } from "./helpers.ts";

const count = (learner: { db: import("../src/db.ts").Db }, sql: string) => (learner.db.prepare(sql).get() as { n: number }).n;

test("capture records what was met and schedules nothing", async () => {
  const { learner } = await makeLearner();
  const r = learner.capture({ text: "The cat sits on the mat. The cat ran!", name: "Page 1", origin: "screenshot" });
  assert.equal(r.duplicate, false);
  if (r.duplicate) return;
  assert.deepEqual(r.words, { total: 4, new: 4, metBefore: 0, learning: 0, known: 0 });
  assert.deepEqual(r.newWords.map((w) => [w.ref.label, w.count]), [["cat", 2], ["sit", 1], ["mat", 1], ["run", 1]]);
  assert.equal(r.newWords[0]!.example, "The cat sits on the mat.");
  assert.deepEqual(r.coverageBefore, { low: 0, high: 0 });
  // Capture is not commitment: no cards exist.
  assert.equal(count(learner, "SELECT count(*) AS n FROM memory"), 0);
  assert.equal(count(learner, "SELECT count(*) AS n FROM evidence WHERE kind = 'encounter'"), 4);

  const again = learner.capture({ text: "The cat  sits on the mat.\nThe cat ran!" });
  assert.equal(again.duplicate, true);
  assert.equal(count(learner, "SELECT count(*) AS n FROM corpora"), 1);

  const second = learner.capture({ text: "The dog sat." });
  if (second.duplicate) return assert.fail();
  assert.deepEqual(second.words, { total: 2, new: 1, metBefore: 1, learning: 0, known: 0 });
});

test("coverage counts reviewed words as a probability and claims only in the high bound", async () => {
  const { learner, clock } = await makeLearner();
  learner.capture({ text: "The cat sits on the mat." });
  const cat = learner.resolveItem("xx", "cat", false)!;
  learner.recordReview(cat.id, "meaning", "good", "deck");

  let a = learner.analyze("The cat sits. Zorp!");
  assert.deepEqual(a.tokens, { lexical: 3, unresolved: 1, names: 0, function: 1 });
  assert.deepEqual(a.unresolved, ["Zorp"]);
  assert.ok(a.coverage);
  assert.ok(Math.abs(a.coverage.low - 1 / 3) < 0.01, "one of three content words was just reviewed");
  assert.equal(a.coverage.high, a.coverage.low);

  learner.observe([{ item: "sit", type: "known" }]);
  a = learner.analyze("The cat sits. Zorp!");
  assert.ok(Math.abs(a.coverage!.high - 2 / 3) < 0.01, "a claim raises only the high bound");
  assert.ok(Math.abs(a.coverage!.low - 1 / 3) < 0.01);
  assert.equal(a.items.find((i) => i.ref.label === "sit")!.knowledge.status, "claimed");

  // Memory fades: the same text is less readable a year later.
  const today = learner.analyze("The cat sits.");
  assert.equal(today.items[0]!.knowledge.status, "known");
  clock.now += 365 * DAY;
  const later = learner.analyze("The cat sits.");
  assert.equal(later.items[0]!.knowledge.status, "learning");
  assert.ok(later.coverage!.low < today.coverage!.low - 0.1);
});

test("observations are recorded but do not move memory", async () => {
  const { learner } = await makeLearner();
  learner.capture({ text: "The cat sits." });
  const cat = learner.resolveItem("xx", "cat", false)!;
  learner.recordReview(cat.id, "meaning", "good", "deck");
  const before = learner.db.prepare("SELECT card FROM memory WHERE item_id = ?").get(cat.id);
  const r = learner.observe([
    { item: "cat", type: "lookup", detail: "asked mid-sentence" },
    { item: "dog", type: "known" },
    { item: "blorf", type: "lookup" },
  ]);
  assert.deepEqual(r, { recorded: ["cat", "dog"], unresolved: ["blorf"] });
  assert.deepEqual(learner.db.prepare("SELECT card FROM memory WHERE item_id = ?").get(cat.id), before);
  assert.equal(count(learner, "SELECT count(*) AS n FROM memory"), 1);
  // Strings nothing recognises never become items.
  assert.equal(learner.resolveItem("xx", "blorf", false), null);
});

test("notes attach to items and come back in lookup and recall", async () => {
  const { learner } = await makeLearner();
  learner.capture({ text: "The cat sits on the mat.", name: "Page 1" });
  const n = learner.addNote({ kind: "mnemonic", title: "cat vs mat", body: "A cat is alive; a mat is flat.", items: ["cat", "mat", "nonsense"] });
  assert.deepEqual(n.linked, ["cat", "mat"]);
  assert.deepEqual(n.unlinked, ["nonsense"]);

  const hit = learner.lookup("cat").results[0]!;
  assert.equal(hit.ref.label, "cat");
  assert.equal(hit.knowledge.status, "met");
  assert.equal(hit.notes[0]!.title, "cat vs mat");
  assert.deepEqual(hit.sightings.map((s) => [s.name, s.example]), [["Page 1", "The cat sits on the mat."]]);

  learner.summarizeSession("Read page 1. Next: dogs.");
  const found = learner.recall("flat");
  assert.equal(found.notes.length, 1);
  assert.deepEqual(found.notes[0]!.items, ["cat", "mat"]);
  assert.equal(learner.recall("dogs").sessions.length, 1);
  assert.equal(learner.recall("on the mat").captures[0]!.name, "Page 1");
  assert.equal(learner.recall("100%").notes.length, 0, "LIKE wildcards in a query are literal");
});

test("memory rebuilt from the ledger matches memory built as reviews arrived", async () => {
  const { learner, clock } = await makeLearner();
  learner.capture({ text: "The cat sits on the mat." });
  const ids = ["cat", "sit", "mat"].map((w) => learner.resolveItem("xx", w, false)!.id);
  const grades = ["good", "again", "hard", "easy", "good"] as const;
  for (const [day, g] of grades.entries()) {
    clock.now += day * 3 * DAY;
    for (const id of ids) learner.recordReview(id, "meaning", id === ids[1] ? "again" : g, "deck");
  }
  const snapshot = () =>
    (learner.db.prepare("SELECT item_id, skill, stability, reps, due_at FROM memory ORDER BY item_id").all() as Record<string, number>[]).map(
      (r) => ({ ...r, stability: Number(r.stability!.toFixed(6)) }),
    );
  const live = snapshot();
  const rebuilt = learner.rebuildMemory();
  assert.deepEqual(rebuilt, { cards: 3, reviews: 15 });
  assert.deepEqual(snapshot(), live);
});

test("undoing a capture removes only what exists because of it", async () => {
  const { learner } = await makeLearner();
  const first = learner.capture({ text: "The cat sits." });
  const second = learner.capture({ text: "The cat and the dog run." });
  if (first.duplicate || second.duplicate) return assert.fail();
  learner.addNote({ body: "Dogs are loyal.", items: ["dog"] });

  const undo = learner.deleteCapture(second.captureId);
  // 'run' existed only in the second capture; 'cat' is in the first; 'dog' has a note.
  assert.deepEqual(undo, { deleted: true, itemsRemoved: 1 });
  assert.equal(learner.resolveItem("xx", "run", false), null);
  assert.ok(learner.resolveItem("xx", "cat", false));
  assert.ok(learner.resolveItem("xx", "dog", false));
  assert.deepEqual(learner.deleteCapture(999), { deleted: false, itemsRemoved: 0 });
});

test("a removed word stays removed when captured again", async () => {
  const { learner } = await makeLearner();
  learner.capture({ text: "The cat sits." });
  assert.deepEqual(learner.setStatus("xx", ["cat", "nope"], "removed", "not needed"), { changed: ["cat"], missing: ["nope"] });
  const r = learner.capture({ text: "The cat runs." });
  if (r.duplicate) return assert.fail();
  assert.deepEqual(r.newWords.map((w) => w.ref.label), ["run"]);
  assert.equal(learner.analyze("The cat.").items[0]!.knowledge.status, "ignored");
  learner.setStatus("xx", ["cat"], "active");
  assert.equal(learner.analyze("The cat.").items[0]!.knowledge.status, "met");
});

test("a language with no pack still keeps a record from the tutor's own items", async () => {
  const { learner } = await makeLearner([], "es");
  const r = learner.capture({
    text: "El gato duerme.",
    items: [{ label: "gato", gloss: "cat" }, { label: "dormir", gloss: "to sleep" }],
    grammar: [{ pattern: "el + noun", label: "masculine article", explanation: "Used before masculine nouns." }],
  });
  if (r.duplicate) return assert.fail();
  assert.equal(r.hasPack, false);
  assert.equal(r.coverageBefore, null);
  assert.deepEqual(r.newWords.map((w) => [w.ref.key, w.example]), [["custom:gato", "El gato duerme."], ["custom:dormir", null]]);
  assert.equal(r.grammarSaved, 1);
  const g = learner.lookup("el + noun", "es").results[0]!;
  assert.equal(g.ref.kind, "grammar");
  assert.equal((g.data as { explanation: string }).explanation, "Used before masculine nouns.");
  assert.equal(learner.briefing("es").pack, null);
});

test("writes close together share a session; a later write starts a new one", async () => {
  const { learner, clock } = await makeLearner();
  learner.capture({ text: "The cat sits.", client: "claude" });
  clock.now += 30 * 60 * 1000;
  learner.addNote({ body: "A note." });
  assert.equal(count(learner, "SELECT count(*) AS n FROM sessions"), 1);
  clock.now += 3 * 60 * 60 * 1000;
  learner.summarizeSession("Back again.", "chatgpt");
  assert.deepEqual(
    learner.db.prepare("SELECT client, summary FROM sessions ORDER BY id").all().map((r) => ({ ...r })),
    [{ client: "claude", summary: null }, { client: "chatgpt", summary: "Back again." }],
  );
});
