/**
 * Japanese, end to end, against the real dictionary pack. Skipped when the
 * pack has not been built (`npm run pack:ja`), which is the case in a fresh
 * checkout: the dictionary data is downloaded, not committed.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createJaPack } from "../src/packs/ja/index.ts";
import { jaPackPath } from "../src/packs/ja/build.ts";
import { dataDir } from "../src/paths.ts";
import { buildServer } from "../src/tools.ts";
import { makeLearner } from "./helpers.ts";

const packPath = jaPackPath(dataDir());
const skip = existsSync(packPath) ? false : "Japanese pack not built (npm run pack:ja)";

// What a tutor would transcribe from a manga page and a textbook page.
const PAGE = "「もう一度説明してください」と彼は言った。\n日本語の勉強は楽しいけど、漢字を覚えるのは大変だ。";

test("Japanese: a transcribed page is captured as dictionary words", { skip }, async () => {
  const pack = await createJaPack(packPath);
  const { learner } = await makeLearner([pack], "ja");
  const server = buildServer(learner);
  const client = new Client({ name: "ja-test", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown>) =>
    JSON.parse(((await client.callTool({ name, arguments: args })).content as { text: string }[])[0]!.text);

  const cap = await call("capture", { text: PAGE, source_name: "Test page", origin: "screenshot" });
  assert.equal(cap.saved, true);
  const words = Object.fromEntries(cap.new_words.map((w: { word: string; reading: string; meaning: string }) => [w.word, w]));
  // Dictionary forms, with the dictionary's readings: the tutor supplied neither.
  for (const [w, reading] of [["説明", "せつめい"], ["言う", "いう"], ["日本語", "にほんご"], ["勉強", "べんきょう"], ["楽しい", "たのしい"], ["漢字", "かんじ"], ["覚える", "おぼえる"], ["大変", "たいへん"], ["もう一度", "もういちど"]] as const) {
    assert.ok(words[w], `expected ${w} among ${Object.keys(words).join(" ")}`);
    assert.equal(words[w].reading, reading);
    assert.ok(words[w].meaning.length > 0);
  }
  // Particles and endings are not vocabulary.
  for (const w of ["は", "を", "と", "た", "て", "の", "けど", "だ"]) assert.equal(words[w], undefined, `${w} should not be a word`);
  assert.ok(cap.new_characters.some((c: { character: string }) => c.character === "漢"));
  assert.equal(cap.not_in_dictionary, undefined);

  const read = await call("analyze_text", { text: "漢字の勉強は大変だ。新聞を読む。" });
  assert.equal(read.saved, false);
  assert.deepEqual(read.new_words.map((w: { word: string }) => w.word).sort(), ["新聞", "読む"].sort());
  assert.deepEqual(read.met_not_reviewed.sort(), ["勉強", "大変", "漢字"].sort());
  assert.deepEqual([read.can_read.low_pct, read.can_read.high_pct], [0, 0], "met is not known");

  const look = await call("lookup", { query: "せつめい" });
  assert.equal(look.results[0].word, "説明");
  assert.equal(look.results[0].learner, "met, not reviewed");
  assert.equal(look.results[0].met_in[0].sentence, "「もう一度説明してください」と彼は言った。");

  const kanji = await call("lookup", { query: "漢" });
  assert.equal(kanji.characters[0].character, "漢");
  assert.ok(kanji.characters[0].in_words_met.includes("漢字"));

  const english = await call("lookup", { query: "explanation" });
  assert.ok(english.results.some((r: { word: string }) => r.word === "説明"));
});

test("the import command does not load the tokenizer, so it fits beside a running server", { skip }, () => {
  const dir = mkdtempSync(join(tmpdir(), "kk-import-"));
  try {
    const file = join(dir, "export.json");
    writeFileSync(file, JSON.stringify({ schemaVersion: 2, vocabulary: [{ id: "a", word: "説明", reading: "せつめい", meanings: ["explanation"] }] }));
    // Report the process's peak memory as it exits.
    const probe = 'process.on("exit", () => process.stderr.write("peak-mb=" + Math.round(process.resourceUsage().maxRSS / 1024)))';
    const r = spawnSync(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", "--import", `data:text/javascript,${encodeURIComponent(probe)}`, "src/bin/import-legacy.ts", file],
      { env: { ...process.env, KK_DATA_DIR: dataDir(), KK_DB: join(dir, "learner.sqlite") }, encoding: "utf8" },
    );
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /words: {7}1 \(1 matched to the dictionary\)/);
    const peak = Number(/peak-mb=(\d+)/.exec(r.stderr)?.[1]);
    assert.ok(peak > 0 && peak < 350, `the import used ${peak} MB`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
