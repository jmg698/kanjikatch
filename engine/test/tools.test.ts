import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../src/tools.ts";
import { makeLearner } from "./helpers.ts";

async function connect() {
  const { learner, clock } = await makeLearner();
  const server = buildServer(learner);
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content as { type: string; text: string }[])[0]!.text;
    if (res.isError) throw new Error(text);
    return JSON.parse(text);
  };
  return { learner, clock, client, call };
}

test("the server describes itself and marks which tools only read", async () => {
  const { client } = await connect();
  assert.match(client.getInstructions() ?? "", /start_session/);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ["amend", "analyze_text", "capture", "log", "lookup", "recall", "start_session"]);
  const readOnly = tools.filter((t) => t.annotations?.readOnlyHint).map((t) => t.name).sort();
  assert.deepEqual(readOnly, ["analyze_text", "lookup", "recall", "start_session"]);
  // No tool lets the model state how well something is known.
  assert.doesNotMatch(JSON.stringify(tools.map((t) => t.inputSchema)), /mastery|stability|"grade"|confidence/i);
});

test("a whole conversation: capture a screenshot, ask, save notes, come back, undo", async () => {
  const { call, clock, learner } = await connect();

  const first = await call("start_session");
  assert.deepEqual(first.learner.items, {});
  assert.ok(first.rules.length > 5);

  const can = await call("analyze_text", { text: "The cat sits on the mat." });
  assert.equal(can.saved, false);
  assert.deepEqual([can.can_read.low_pct, can.can_read.high_pct, can.can_read.of_words], [0, 0, 3]);
  assert.deepEqual((await call("start_session")).learner.items, {}, "analysing saves nothing");

  const cap = await call("capture", { text: "The cat sits on the mat. Zorp!", source_name: "Picture book p1", origin: "screenshot" });
  assert.equal(cap.saved, true);
  assert.deepEqual(cap.words, { total: 3, new: 3, metBefore: 0, learning: 0, known: 0 });
  assert.deepEqual(cap.new_words.map((w: { word: string }) => w.word), ["cat", "sit", "mat"]);
  assert.deepEqual(cap.not_in_dictionary, ["Zorp"]);

  const dup = await call("capture", { text: "The cat sits on the mat. Zorp!" });
  assert.equal(dup.saved, false);
  assert.equal(dup.capture_id, cap.capture_id);

  const logged = await call("log", {
    notes: [{ kind: "mnemonic", title: "cat vs mat", body: "A cat is alive; a mat is flat.", items: ["cat", "mat", "zzz"] }],
    observations: [{ item: "sit", type: "lookup" }, { item: "mat", type: "known" }],
    session_summary: "Read page 1 of the picture book. Next time: page 2.",
  });
  assert.deepEqual(logged.notes_saved[0].linked_to, ["cat", "mat"]);
  assert.deepEqual(logged.notes_saved[0].could_not_link, ["zzz"]);
  assert.deepEqual(logged.observations_recorded, ["sit", "mat"]);
  assert.equal(logged.session_summary_saved, true);

  const looked = await call("lookup", { query: "cat" });
  assert.equal(looked.results[0].learner, "met, not reviewed");
  assert.equal(looked.results[0].met_in[0].source, "Picture book p1");
  assert.equal(looked.results[0].notes[0].title, "cat vs mat");
  assert.equal((await call("lookup", { query: "mat" })).results[0].learner, "learner says known, unverified");

  // A different day, a different chat client: the record is still there.
  clock.now += 3 * 86_400_000;
  const back = await call("start_session");
  assert.deepEqual(back.learner.items, { word: { met: 2, claimed: 1 } });
  assert.equal(back.recent_sessions[0].summary, "Read page 1 of the picture book. Next time: page 2.");
  assert.equal(back.recent_captures[0].name, "Picture book p1");
  assert.equal((await call("recall", { query: "flat" })).notes[0].title, "cat vs mat");
  assert.equal((await call("recall")).captures.length, 1);

  const again = await call("analyze_text", { text: "The cat sits on the mat." });
  assert.deepEqual([again.can_read.low_pct, again.can_read.high_pct], [0, 33], "a claim counts only toward the high bound");
  assert.equal(again.distinct_words.new, 0);

  const amended = await call("amend", { remove: ["sit"], reason: "too easy" });
  assert.deepEqual(amended.removed, { changed: ["sit"], missing: [] });
  const undone = await call("amend", { delete_capture: cap.capture_id });
  // 'cat' and 'mat' carry a note, so they stay. 'sit' stays too: removing it was the learner's decision.
  assert.deepEqual(undone.capture, { deleted: true, itemsRemoved: 0 });
  assert.equal((await call("recall")).captures.length, 0);
  assert.ok(learner.resolveItem("xx", "cat", false));
  const recaptured = await call("capture", { text: "The cat sits." });
  assert.deepEqual(recaptured.new_words, [], "a removed word does not come back as new");
});

test("long notes are listed by their opening and read in full on request", async () => {
  const { call } = await connect();
  const cap = await call("capture", { text: "The cat sits on the mat.", source_name: "Page 1" });
  const guide = `# Cats\n\n${"A cat is not a mat. ".repeat(300)}THE END`;
  const logged = await call("log", { notes: [{ kind: "guide", title: "Cats", body: guide, items: ["cat"] }, { body: "Short one.", items: ["cat"] }] });
  const id = logged.notes_saved[0].id;

  const listed = (await call("recall", { query: "Cats" })).notes[0];
  assert.equal(listed.body.length, 1201);
  assert.match(listed.cut, new RegExp(`First 1200 of ${guide.length} characters.*note_id`));
  const short = (await call("recall", { query: "Short one" })).notes[0];
  assert.deepEqual([short.body, short.cut], ["Short one.", undefined]);
  const attached = (await call("lookup", { query: "cat" })).results[0].notes.find((n: { id: number }) => n.id === id);
  assert.ok(attached.cut);

  const full = await call("recall", { note_id: id });
  assert.equal(full.note.body, guide);
  assert.deepEqual(full.note.about, ["cat"]);
  assert.equal((await call("recall", { note_id: 999 })).note, "No note has that id.");
  assert.equal((await call("recall", { capture_id: cap.capture_id })).capture.text, "The cat sits on the mat.");
  assert.equal((await call("recall", { capture_id: 999 })).capture, "No capture has that id.");

  // The worst case stays well inside what chat apps accept from one tool call.
  const many = Array.from({ length: 20 }, (_, i) => ({ title: `Guide ${i}`, body: "x".repeat(12_000) }));
  await call("log", { notes: many });
  const everything = JSON.stringify(await call("recall", { limit: 25 }));
  assert.ok(everything.length < 60_000, `recall returned ${everything.length} characters`);
});

test("bad input is refused by the schema, not stored", async () => {
  const { client, learner } = await connect();
  const res = await client.callTool({ name: "capture", arguments: { text: "" } });
  assert.equal(res.isError, true);
  const res2 = await client.callTool({ name: "log", arguments: { observations: [{ item: "cat", type: "mastered" }] } });
  assert.equal(res2.isError, true);
  assert.equal((learner.db.prepare("SELECT count(*) AS n FROM evidence").get() as { n: number }).n, 0);
});
