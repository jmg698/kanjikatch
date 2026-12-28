/**
 * Builds the Japanese language pack: a read-only SQLite file made from
 * JMdict, KANJIDIC2 and KRADFILE.
 *
 *   npm run pack:ja
 *
 * The source files belong to the Electronic Dictionary Research and
 * Development Group and are used under CC BY-SA 4.0. They are downloaded at
 * build time and never committed to this repository.
 */
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dataDir as defaultDataDir } from "../../paths.ts";
import { parseJmdict, parseKanjidic, parseKrad, type JmEntry, type JmForm } from "./parse.ts";

export const JA_ATTRIBUTION =
  "Japanese dictionary data from JMdict, KANJIDIC2 and KRADFILE, property of the Electronic Dictionary Research " +
  "and Development Group (https://www.edrdg.org/), used under CC BY-SA 4.0.";

const SOURCES = {
  jmdict: { file: "JMdict_e.gz", url: "https://www.edrdg.org/pub/Nihongo/JMdict_e.gz" },
  kanjidic: { file: "kanjidic2.xml.gz", url: "https://www.edrdg.org/kanjidic/kanjidic2.xml.gz" },
  krad: { file: "kradfile-u.gz", url: "https://www.edrdg.org/pub/Nihongo/kradfile-u.gz" },
} as const;

export interface BuildInput {
  jmdict: string;
  kanjidic: string;
  krad: string;
  out: string;
}

/** Forms a learner will rarely meet: rare, irregular, outdated or search-only spellings. */
const RARE_INFO = new Set(["rK", "sK", "iK", "oK", "io", "sk", "ik", "ok", "rk"]);
/** JMdict's own definition of a common word. */
const COMMON_PRI = new Set(["news1", "ichi1", "spec1", "spec2", "gai1"]);

const isRare = (f: JmForm) => f.info.some((i) => RARE_INFO.has(i));

/** Lowest `nfXX` band across an entry's forms. Band 1 is the most frequent 500 words. */
function band(entry: JmEntry): number | null {
  let best: number | null = null;
  for (const f of [...entry.kanji, ...entry.kana]) {
    for (const p of f.pri) {
      const m = /^nf(\d\d)$/.exec(p);
      if (m) best = Math.min(best ?? 99, Number(m[1]));
    }
  }
  return best;
}

function summarize(entry: JmEntry) {
  const usuallyKana = entry.senses[0]?.misc.includes("uk") ?? false;
  const kanji = entry.kanji.filter((f) => !isRare(f));
  const kana = entry.kana.filter((f) => !isRare(f));
  const reading = (kana[0] ?? entry.kana[0])!.text;
  const headword = usuallyKana || kanji.length === 0 ? reading : kanji[0]!.text;
  const common = [...entry.kanji, ...entry.kana].some((f) => f.pri.some((p) => COMMON_PRI.has(p)));
  const pos = [...new Set(entry.senses.flatMap((s) => s.pos))].join(" ");
  return { headword, reading, usuallyKana, common, pos };
}

export async function buildJaPack(input: BuildInput): Promise<Record<string, string>> {
  mkdirSync(dirname(input.out), { recursive: true });
  const tmp = `${input.out}.building`;
  rmSync(tmp, { force: true });
  const db = new DatabaseSync(tmp);
  db.exec(`
    PRAGMA journal_mode = OFF;
    PRAGMA synchronous = OFF;
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE entries (
      seq INTEGER PRIMARY KEY,
      headword TEXT NOT NULL,
      reading TEXT NOT NULL,
      kanji TEXT NOT NULL,
      kana TEXT NOT NULL,
      senses TEXT NOT NULL,
      pos TEXT NOT NULL,
      common INTEGER NOT NULL,
      band INTEGER,
      uk INTEGER NOT NULL
    );
    CREATE TABLE forms (form TEXT NOT NULL, seq INTEGER NOT NULL, is_kanji INTEGER NOT NULL, rare INTEGER NOT NULL);
    CREATE TABLE chars (
      ch TEXT PRIMARY KEY,
      meanings TEXT NOT NULL,
      on_readings TEXT NOT NULL,
      kun_readings TEXT NOT NULL,
      strokes INTEGER,
      grade INTEGER,
      freq INTEGER,
      jlpt_old INTEGER,
      parts TEXT NOT NULL
    );
  `);

  const insEntry = db.prepare("INSERT INTO entries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const insForm = db.prepare("INSERT INTO forms VALUES (?, ?, ?, ?)");
  const insChar = db.prepare("INSERT INTO chars VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");

  let jmdictDate = "";
  let entries = 0;
  db.exec("BEGIN");
  for await (const e of parseJmdict(input.jmdict, (d) => (jmdictDate = d))) {
    const s = summarize(e);
    insEntry.run(
      e.seq,
      s.headword,
      s.reading,
      JSON.stringify(e.kanji.map((f) => f.text)),
      JSON.stringify(e.kana.map((f) => f.text)),
      JSON.stringify(e.senses),
      s.pos,
      s.common ? 1 : 0,
      band(e),
      s.usuallyKana ? 1 : 0,
    );
    for (const f of e.kanji) insForm.run(f.text, e.seq, 1, isRare(f) ? 1 : 0);
    for (const f of e.kana) insForm.run(f.text, e.seq, 0, isRare(f) ? 1 : 0);
    entries++;
  }

  const parts = await parseKrad(input.krad);
  let chars = 0;
  for await (const c of parseKanjidic(input.kanjidic)) {
    insChar.run(
      c.ch,
      JSON.stringify(c.meanings),
      JSON.stringify(c.on),
      JSON.stringify(c.kun),
      c.strokes,
      c.grade,
      c.freq,
      c.jlptOld,
      JSON.stringify(parts.get(c.ch) ?? []),
    );
    chars++;
  }
  db.exec("COMMIT");
  db.exec("CREATE INDEX forms_form ON forms (form)");

  const meta: Record<string, string> = {
    lang: "ja",
    name: "Japanese (JMdict, KANJIDIC2, KRADFILE)",
    built_at: new Date().toISOString(),
    jmdict_date: jmdictDate,
    entries: String(entries),
    chars: String(chars),
    attribution: JA_ATTRIBUTION,
  };
  const insMeta = db.prepare("INSERT INTO meta VALUES (?, ?)");
  for (const [k, v] of Object.entries(meta)) insMeta.run(k, v);
  db.close();
  renameSync(tmp, input.out);
  return meta;
}

async function download(url: string, dest: string): Promise<void> {
  if (existsSync(dest)) return;
  const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  // Written under another name first, so an interrupted download is never taken for a finished one.
  writeFileSync(`${dest}.part`, Buffer.from(await res.arrayBuffer()));
  renameSync(`${dest}.part`, dest);
}

/** Default location of the built pack. */
export function jaPackPath(dataDir: string): string {
  return join(dataDir, "packs", "ja.sqlite");
}

/** Downloads the source files (once, into `<dataDir>/cache`) and builds the pack. */
export async function fetchAndBuildJaPack(dataDir: string, log: (line: string) => void = () => {}): Promise<Record<string, string>> {
  const cache = join(dataDir, "cache");
  mkdirSync(cache, { recursive: true });
  const paths = Object.fromEntries(
    Object.entries(SOURCES).map(([k, s]) => [k, join(cache, s.file)]),
  ) as Record<keyof typeof SOURCES, string>;
  for (const [k, s] of Object.entries(SOURCES)) {
    const dest = paths[k as keyof typeof SOURCES];
    if (!existsSync(dest)) log(`downloading ${s.url}`);
    await download(s.url, dest);
  }
  const started = Date.now();
  const meta = await buildJaPack({ ...paths, out: jaPackPath(dataDir) });
  log(
    `built ${jaPackPath(dataDir)}: ${meta.entries} entries, ${meta.chars} kanji, JMdict ${meta.jmdict_date}, ` +
      `${((Date.now() - started) / 1000).toFixed(1)}s`,
  );
  return meta;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await fetchAndBuildJaPack(defaultDataDir(), (line) => process.stderr.write(`${line}\n`));
  process.stderr.write(`${JA_ATTRIBUTION}\n`);
}
