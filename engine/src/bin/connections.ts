/**
 * Shows which chat apps are signed in, and disconnects them.
 *
 *   npm run connections                 list
 *   npm run connections -- revoke 3     disconnect one
 *   npm run connections -- revoke all   disconnect every app
 *
 * Safe to run while the server is up. A disconnected app has to be approved
 * again with the password before it can reach the record.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { readConfig } from "../app.ts";
import { OwnerAuth } from "../auth.ts";

const config = readConfig();
const dbPath = process.env.KK_AUTH_DB ?? join(config.dataDir, "auth.sqlite");
if (!existsSync(dbPath)) {
  process.stdout.write(`No app has ever signed in (${dbPath} does not exist).\n`);
  process.exit(0);
}
// Only the file matters here; the address and password are not used to list or revoke.
const auth = new OwnerAuth({ dbPath, publicUrl: new URL("https://localhost"), password: "not used by this command" });
const [command, target] = process.argv.slice(2);
const day = (ms: number | null) => (ms ? new Date(ms).toISOString().slice(0, 16).replace("T", " ") : "never");

if (command === "revoke" && target) {
  const id = target === "all" ? undefined : Number(target);
  if (id !== undefined && !Number.isInteger(id)) {
    process.stderr.write("usage: npm run connections -- revoke <number|all>\n");
    process.exit(1);
  }
  const n = auth.revoke(id);
  process.stdout.write(n ? `Disconnected ${n} app${n === 1 ? "" : "s"}.\n` : "Nothing with that number is connected.\n");
} else if (command) {
  process.stderr.write("usage: npm run connections [-- revoke <number|all>]\n");
  process.exit(1);
} else {
  const rows = auth.connections();
  if (!rows.length) process.stdout.write("No app is connected.\n");
  for (const c of rows) {
    process.stdout.write(`${String(c.id).padStart(3)}  ${c.app}  (sends to ${c.sendsTo})  connected ${day(c.connectedAt)}  last used ${day(c.lastUsedAt)} UTC\n`);
  }
}
auth.close();
