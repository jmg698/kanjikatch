/** The owner's commands, run as real processes against files in a temp directory. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import type { Response } from "express";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import { OwnerAuth } from "../src/auth.ts";
import { openDb } from "../src/db.ts";

const dir = mkdtempSync(join(tmpdir(), "kk-cli-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function run(script: string, args: string[] = [], env: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", `src/bin/${script}.ts`, ...args], {
    env: { ...process.env, KK_DATA_DIR: dir, ...env },
    encoding: "utf8",
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test("backup writes a checked copy and never overwrites one", () => {
  assert.equal(run("backup").code, 1, "nothing to back up yet");

  const db = openDb(join(dir, "learner.sqlite"));
  db.prepare("INSERT INTO items (lang, kind, key, label, first_seen_at) VALUES ('ja', 'word', 'k1', '猫', 1)").run();

  // Taken while the file is open for writing elsewhere, as it is under a running server.
  const dest = join(dir, "copies", "it's a copy.sqlite");
  const first = run("backup", [dest]);
  assert.equal(first.code, 0, first.err);
  assert.match(first.out, /1 items, 0 evidence rows, integrity ok/);
  const copy = new DatabaseSync(dest, { readOnly: true });
  assert.equal((copy.prepare("SELECT label FROM items").get() as { label: string }).label, "猫");
  copy.close();

  const again = run("backup", [dest]);
  assert.equal(again.code, 1);
  assert.match(again.err, /already exists/);

  const dated = run("backup");
  assert.equal(dated.code, 0);
  assert.match(dated.out, /backups[/\\]learner-\d{8}T\d{6}Z\.sqlite/);
  db.close();
});

test("connections lists signed-in apps and disconnects them", async () => {
  const authDb = join(dir, "auth.sqlite");
  assert.match(run("connections").out, /No app has ever signed in/);

  // Sign two apps in, as the server would.
  const auth = new OwnerAuth({ dbPath: authDb, publicUrl: new URL("https://kk.example.com"), password: "correct horse battery" });
  const signIn = async (id: string, name: string, redirect: string) => {
    const client = { client_id: id, client_name: name, redirect_uris: [redirect] } as OAuthClientInformationFull;
    await auth.clientsStore.registerClient!(client);
    let html = "";
    const page = { status: () => page, set: () => page, send: (h: string) => void (html = h) } as unknown as Response;
    await auth.authorize(client, { codeChallenge: "c".repeat(43), redirectUri: redirect, state: "s" }, page);
    const decision = auth.decide({ request: /name="request" value="([^"]+)"/.exec(html)![1], password: "correct horse battery" });
    assert.ok("redirect" in decision);
    const tokens = await auth.exchangeAuthorizationCode(client, new URL(decision.redirect).searchParams.get("code")!);
    return tokens.access_token;
  };
  const claude = await signIn("a", "Claude", "https://claude.ai/api/mcp/auth_callback");
  const chatgpt = await signIn("b", "ChatGPT", "https://chatgpt.com/connector_platform_oauth_redirect");

  const listed = run("connections").out;
  assert.match(listed, /1 {2}Claude {2}\(sends to claude\.ai\)/);
  assert.match(listed, /2 {2}ChatGPT {2}\(sends to chatgpt\.com\)/);

  assert.match(run("connections", ["revoke", "1"]).out, /Disconnected 1 app\./);
  await assert.rejects(auth.verifyAccessToken(claude), /Invalid or expired/);
  assert.equal((await auth.verifyAccessToken(chatgpt)).clientId, "b", "the other app is untouched");
  assert.match(run("connections", ["revoke", "1"]).out, /Nothing with that number/);
  assert.equal(run("connections", ["revoke", "x"]).code, 1);
  assert.equal(run("connections", ["frobnicate"]).code, 1);

  assert.match(run("connections", ["revoke", "all"]).out, /Disconnected 1 app\./);
  assert.match(run("connections").out, /No app is connected/);
  auth.close();
  assert.ok(existsSync(authDb));
});
