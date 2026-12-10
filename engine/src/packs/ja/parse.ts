/**
 * Streaming parsers for the EDRDG source files.
 *
 * JMdict and KANJIDIC2 are distributed as XML with one element per line, so a
 * line-based reader is enough and avoids an XML dependency. JMdict marks parts
 * of speech with DTD entities (`&n;`, `&v5k;`); we keep the entity name as the
 * code rather than expanding it.
 */
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { createGunzip } from "node:zlib";

export interface JmForm {
  text: string;
  pri: string[];
  info: string[];
}

export interface JmEntry {
  seq: number;
  kanji: JmForm[];
  kana: JmForm[];
  senses: { pos: string[]; misc: string[]; gloss: string[] }[];
}

export interface KdChar {
  ch: string;
  meanings: string[];
  on: string[];
  kun: string[];
  strokes: number | null;
  grade: number | null;
  freq: number | null;
  jlptOld: number | null;
}

function lines(path: string): AsyncIterable<string> {
  const raw = createReadStream(path);
  const input = path.endsWith(".gz") ? raw.pipe(createGunzip()) : raw;
  return createInterface({ input, crlfDelay: Infinity });
}

function unescapeXml(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

const TAG = /^<([a-z_0-9]+)(?:\s[^>]*)?>(.*)<\/\1>$/;
const ENTITY = /^&([^;]+);$/;

function code(value: string): string {
  return ENTITY.exec(value)?.[1] ?? value;
}

/** Yields JMdict entries. Also reports the file's creation date via `onDate`. */
export async function* parseJmdict(path: string, onDate?: (date: string) => void): AsyncGenerator<JmEntry> {
  let entry: JmEntry | null = null;
  let form: JmForm | null = null;
  let sense: JmEntry["senses"][number] | null = null;
  let lastPos: string[] = [];

  for await (const raw of lines(path)) {
    const line = raw.trim();
    if (!entry) {
      if (line === "<entry>") {
        entry = { seq: 0, kanji: [], kana: [], senses: [] };
        lastPos = [];
      } else if (onDate) {
        const m = /JMdict created: (\d{4}-\d{2}-\d{2})/.exec(line);
        if (m) onDate(m[1]!);
      }
      continue;
    }
    switch (line) {
      case "</entry>":
        if (entry.seq && entry.kana.length) yield entry;
        entry = null;
        continue;
      case "<k_ele>":
        form = { text: "", pri: [], info: [] };
        entry.kanji.push(form);
        continue;
      case "<r_ele>":
        form = { text: "", pri: [], info: [] };
        entry.kana.push(form);
        continue;
      case "</k_ele>":
      case "</r_ele>":
        form = null;
        continue;
      case "<sense>":
        sense = { pos: [], misc: [], gloss: [] };
        continue;
      case "</sense>":
        if (sense) {
          // A sense with no part of speech inherits the previous sense's.
          if (sense.pos.length) lastPos = sense.pos;
          else sense.pos = lastPos;
          if (sense.gloss.length) entry.senses.push(sense);
        }
        sense = null;
        continue;
    }
    const m = TAG.exec(line);
    if (!m) continue;
    const tag = m[1]!;
    const value = m[2]!;
    switch (tag) {
      case "ent_seq":
        entry.seq = Number(value);
        break;
      case "keb":
      case "reb":
        if (form) form.text = unescapeXml(value);
        break;
      case "ke_pri":
      case "re_pri":
        form?.pri.push(value);
        break;
      case "ke_inf":
      case "re_inf":
        form?.info.push(code(value));
        break;
      case "pos":
        sense?.pos.push(code(value));
        break;
      case "misc":
        sense?.misc.push(code(value));
        break;
      case "gloss":
        sense?.gloss.push(unescapeXml(value));
        break;
    }
  }
}

/** Yields KANJIDIC2 characters with English meanings and Japanese readings. */
export async function* parseKanjidic(path: string): AsyncGenerator<KdChar> {
  let cur: KdChar | null = null;
  for await (const raw of lines(path)) {
    const line = raw.trim();
    if (line === "<character>") {
      cur = { ch: "", meanings: [], on: [], kun: [], strokes: null, grade: null, freq: null, jlptOld: null };
      continue;
    }
    if (!cur) continue;
    if (line === "</character>") {
      if (cur.ch) yield cur;
      cur = null;
      continue;
    }
    const m = /^<([a-z_]+)((?:\s[^>]*)?)>(.*)<\/\1>$/.exec(line);
    if (!m) continue;
    const tag = m[1]!;
    const attrs = m[2]!;
    const value = unescapeXml(m[3]!);
    switch (tag) {
      case "literal":
        cur.ch = value;
        break;
      case "grade":
        cur.grade = Number(value);
        break;
      case "stroke_count":
        // Some characters list alternative counts; the first is the accepted one.
        cur.strokes ??= Number(value);
        break;
      case "freq":
        cur.freq = Number(value);
        break;
      case "jlpt":
        cur.jlptOld = Number(value);
        break;
      case "reading":
        if (attrs.includes('"ja_on"')) cur.on.push(value);
        else if (attrs.includes('"ja_kun"')) cur.kun.push(value);
        break;
      case "meaning":
        // Meanings with no m_lang attribute are English.
        if (!attrs.includes("m_lang")) cur.meanings.push(value);
        break;
    }
  }
}

/** Parses KRADFILE (UTF-8): `握 : 至 土 厶 尸 扌`. */
export async function parseKrad(path: string): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  for await (const line of lines(path)) {
    if (!line || line.startsWith("#")) continue;
    const idx = line.indexOf(" : ");
    if (idx < 1) continue;
    out.set(line.slice(0, idx).trim(), line.slice(idx + 3).trim().split(/\s+/));
  }
  return out;
}
