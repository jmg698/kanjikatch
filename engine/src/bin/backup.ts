/**
 * Writes a complete, consistent copy of the learner file. Safe to run while
 * the server is up.
 *
 *   npm run backup                      into <data dir>/backups/
 *   npm run backup -- /path/to/copy.sqlite
 *
 * The copy is an ordinary learner file: point KK_DB at it to use it.
 */
import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readConfig } from "../app.ts";

const config = readConfig();
if (!existsSync(config.dbPath)) {
  process.stderr.write(`Nothing to back up: ${config.dbPath} does not exist.\n`);
  process.exit(1);
}
const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
const dest = resolve(process.argv[2] ?? join(config.dataDir, "backups", `learner-${stamp}.sqlite`));
if (existsSync(dest)) {
  process.stderr.write(`${dest} already exists. Choose another name; backups are never overwritten.\n`);
  process.exit(1);
}
mkdirSync(dirname(dest), { recursive: true });
const db = new DatabaseSync(config.dbPath, { readOnly: true });
db.exec("PRAGMA busy_timeout = 5000");
db.exec(`VACUUM INTO '${dest.replaceAll("'", "''")}'`);
db.close();

const copy = new DatabaseSync(dest, { readOnly: true });
const ok = (copy.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check === "ok";
const items = (copy.prepare("SELECT count(*) AS n FROM items").get() as { n: number }).n;
const evidence = (copy.prepare("SELECT count(*) AS n FROM evidence").get() as { n: number }).n;
copy.close();
if (!ok) {
  process.stderr.write(`The copy at ${dest} failed its integrity check. Do not rely on it.\n`);
  process.exit(1);
}
process.stdout.write(`${dest}\n  ${(statSync(dest).size / 1024).toFixed(0)} KB, ${items} items, ${evidence} evidence rows, integrity ok\n`);
