import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildJaPack } from "../src/packs/ja/build.ts";
import { JaLexicon } from "../src/packs/ja/lexicon.ts";

const fixtures = new URL("./fixtures/", import.meta.url).pathname;

test("builds a pack from EDRDG source files", async () => {
  const out = join(mkdtempSync(join(tmpdir(), "kk-pack-")), "ja.sqlite");
  const meta = await buildJaPack({
    jmdict: join(fixtures, "JMdict_sample.xml"),
    kanjidic: join(fixtures, "kanjidic_sample.xml"),
    krad: join(fixtures, "kradfile_sample.txt"),
    out,
  });
  assert.equal(meta.entries, "2");
  assert.equal(meta.jmdict_date, "2026-01-02");

  const lx = new JaLexicon(out);
  const [hit] = lx.byForm("把握");
  assert.ok(hit);
  assert.equal(hit.entry.reading, "はあく");
  assert.equal(hit.entry.band, 13);
  assert.equal(hit.entry.common, true);
  assert.deepEqual(hit.entry.senses[0]!.pos, ["n", "vs"]);
  // A sense with no part of speech inherits the one before it; entities are unescaped.
  assert.deepEqual(hit.entry.senses[1]!.pos, ["n", "vs"]);
  assert.equal(hit.entry.senses[1]!.gloss[0], "R&D <test>");

  // Usually-kana words are shown in kana, and their rare kanji spelling is flagged.
  const [ano] = lx.byForm("彼の");
  assert.equal(ano!.entry.headword, "あの");
  assert.equal(ano!.rare, true);

  const ch = lx.char("握");
  assert.deepEqual(ch!.meanings, ["grip", "hold"]);
  assert.deepEqual(ch!.readings, { on: ["アク"], kun: ["にぎ.る"] });
  assert.deepEqual(ch!.parts, ["至", "土", "厶", "尸", "扌"]);
  assert.equal(lx.search("grasp", 3)[0]!.headword, "把握");
  lx.close();
});
