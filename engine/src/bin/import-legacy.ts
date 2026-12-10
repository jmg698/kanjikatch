/**
 * Imports an export from the original KanjiKatch web app.
 *
 *   npm run import:legacy -- path/to/kanjikatch-export-2026-12-10.json
 */
import { readFileSync } from "node:fs";
import { createLearner, readConfig } from "../app.ts";
import { importLegacy, type LegacyExport } from "../import-legacy.ts";

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
if (!file) {
  process.stderr.write("usage: npm run import:legacy -- <kanjikatch-export.json> [--force]\n");
  process.exit(1);
}
const config = readConfig();
const learner = await createLearner(config);
if (!learner.pack("ja")) {
  process.stderr.write("No Japanese pack found. Run `npm run pack:ja` first so words can be matched to the dictionary.\n");
  process.exit(1);
}
let report;
try {
  report = importLegacy(learner, JSON.parse(readFileSync(file, "utf8")) as LegacyExport, { force: args.includes("--force") });
} catch (err) {
  process.stderr.write(`Import failed, nothing was changed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}
const missing = report.wordsNotInDictionary;
process.stdout.write(
  [
    `Imported into ${config.dbPath}`,
    `  sources:     ${report.sources}`,
    `  words:       ${report.words} (${report.wordsInDictionary} matched to the dictionary)`,
    `  characters:  ${report.characters}`,
    `  grammar:     ${report.grammar}`,
    `  reviews:     ${report.reviews} replayed; ${report.seededTracks} more cards kept their old schedule (no history to replay)`,
    `  notes:       ${report.notes}`,
    `  cards:       ${report.cards}`,
    missing.length ? `  not in the dictionary (kept as your own entries): ${missing.slice(0, 20).join("、")}${missing.length > 20 ? " …" : ""}` : "",
    "",
  ]
    .filter((l) => l !== "")
    .join("\n") + "\n",
);
