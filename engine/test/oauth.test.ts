/**
 * Sign-in for chat apps, exercised the way the apps do it. The first test
 * drives the MCP SDK's own OAuth client (discovery, registration, PKCE,
 * refresh); the rest go at the endpoints directly to check what is refused.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import { UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { OwnerAuth } from "../src/auth.ts";
import { createHttpApp, type HttpOptions } from "../src/http.ts";
import { makeLearner } from "./helpers.ts";

const PASSWORD = "correct horse battery";
const CLAUDE = "https://claude.ai/api/mcp/auth_callback";
const CHATGPT = "https://chatgpt.com/connector_platform_oauth_redirect";
const MINUTE = 60_000;
const FORM = { "content-type": "application/x-www-form-urlencoded" };
const INIT = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } },
};

const servers: Server[] = [];
after(() => servers.forEach((s) => s.close()));

async function start(extra: Partial<HttpOptions> = {}, appSchemes: string[] = []) {
  const { learner } = await makeLearner();
  const clock = { now: Date.now() };
  const server = createServer();
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const oauth = new OwnerAuth({ dbPath: ":memory:", publicUrl: new URL(origin), password: PASSWORD, appSchemes, now: () => clock.now });
  server.on("request", createHttpApp(learner, { oauth, ...extra }));

  const post = (path: string, body: Record<string, string>, headers: Record<string, string> = {}) =>
    fetch(origin + path, { method: "POST", headers: { ...FORM, ...headers }, body: new URLSearchParams(body), redirect: "manual" });
  const mcp = (token?: string) =>
    fetch(`${origin}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(INIT),
    });
  const register = async (redirect: string | string[], name = "Test app") => {
    const res = await fetch(`${origin}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: name, redirect_uris: [redirect].flat(), token_endpoint_auth_method: "none" }),
    });
    return { status: res.status, body: (await res.json()) as { client_id: string; error?: string; error_description?: string } };
  };
  /** What the owner's browser does: open the approval page. */
  const open = async (clientId: string, redirect: string, query: Record<string, string> = {}) => {
    const verifier = randomBytes(32).toString("base64url");
    const url = new URL(`${origin}/authorize`);
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirect,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      state: "st-123",
      ...query,
    }).toString();
    const res = await fetch(url, { redirect: "manual" });
    const html = await res.text();
    return { res, html, verifier, request: /name="request" value="([^"]+)"/.exec(html)?.[1] ?? "" };
  };
  /** `from` stands for the address a proxy in front reports (the server must be started with trustProxy: 1). */
  const decide = (request: string, password: string, action = "approve", from?: string) =>
    post("/consent", { request, password, action }, from ? { "x-forwarded-for": from } : {});
  /** Register, open the page, type the password, trade the code for tokens. */
  const connect = async (redirect = CLAUDE, name = "Claude") => {
    const { body } = await register(redirect, name);
    const page = await open(body.client_id, redirect);
    const back = new URL((await decide(page.request, PASSWORD)).headers.get("location")!);
    const code = back.searchParams.get("code")!;
    const exchange = () => post("/token", { grant_type: "authorization_code", client_id: body.client_id, code, code_verifier: page.verifier, redirect_uri: redirect });
    const first = await exchange();
    return { clientId: body.client_id, code, verifier: page.verifier, exchange, status: first.status, tokens: (await first.json()) as OAuthTokens };
  };
  return { origin, oauth, clock, learner, post, mcp, register, open, decide, connect };
}

class MemoryProvider implements OAuthClientProvider {
  info?: OAuthClientInformationMixed;
  saved?: OAuthTokens;
  verifier = "";
  authUrl?: URL;
  readonly redirect: string;
  readonly name: string;
  constructor(redirect: string, name: string) {
    this.redirect = redirect;
    this.name = name;
  }
  get redirectUrl() {
    return this.redirect;
  }
  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: this.name,
      redirect_uris: [this.redirect],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }
  state = () => "from-the-app";
  clientInformation = () => this.info;
  saveClientInformation = (i: OAuthClientInformationMixed) => void (this.info = i);
  tokens = () => this.saved;
  saveTokens = (t: OAuthTokens) => void (this.saved = t);
  redirectToAuthorization = (u: URL) => void (this.authUrl = u);
  saveCodeVerifier = (v: string) => void (this.verifier = v);
  codeVerifier = () => this.verifier;
}

test("a chat app signs in, uses the tools, and keeps working after its token expires", async () => {
  const s = await start();
  const provider = new MemoryProvider(CLAUDE, "Claude");
  const url = new URL(`${s.origin}/mcp`);

  // With no token the app is told where to sign in, and finds its way from there.
  const first = new StreamableHTTPClientTransport(url, { authProvider: provider });
  await assert.rejects(new Client({ name: "claude-ai", version: "1" }).connect(first), UnauthorizedError);
  assert.ok(provider.authUrl, "the app was sent to the approval page");
  assert.equal(provider.authUrl.origin, s.origin);
  assert.equal(provider.authUrl.searchParams.get("resource"), `${s.origin}/mcp`);

  // The owner's browser: read the page, type the password.
  const page = await fetch(provider.authUrl);
  const html = await page.text();
  assert.equal(page.status, 200);
  assert.match(html, /Access will be sent to<\/dt>\s*<dd><span class="to">claude\.ai<\/span>/);
  assert.match(html, /<span class="app">Claude<\/span>/);
  assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'none'.*frame-ancestors 'none'/);
  assert.equal(page.headers.get("x-frame-options"), "DENY");
  assert.equal(page.headers.get("cache-control"), "no-store");
  const request = /name="request" value="([^"]+)"/.exec(html)![1]!;
  const approved = await s.decide(request, PASSWORD);
  assert.equal(approved.status, 302);
  const back = new URL(approved.headers.get("location")!);
  assert.equal(back.origin + back.pathname, CLAUDE);
  assert.equal(back.searchParams.get("state"), "from-the-app");

  await first.finishAuth(back.searchParams.get("code")!);
  assert.ok(provider.saved?.refresh_token);
  assert.equal(provider.saved.expires_in, 3600);

  const client = new Client({ name: "claude-ai", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(url, { authProvider: provider }));
  assert.equal((await client.listTools()).tools.length, 7);
  await client.callTool({ name: "capture", arguments: { text: "The cat sits." } });
  assert.deepEqual({ ...s.learner.db.prepare("SELECT client FROM sessions").get() }, { client: "claude" }, "the app's name is kept on the session");

  // An hour later the access token is dead; the app refreshes by itself and carries on.
  const before = provider.saved.access_token;
  s.clock.now += 61 * MINUTE;
  assert.equal((await s.mcp(before)).status, 401);
  const again = await client.callTool({ name: "start_session", arguments: {} });
  assert.equal(again.isError ?? false, false);
  assert.notEqual(provider.saved.access_token, before);
  await client.close();

  // The owner can see the connection and cut it.
  const [connection] = s.oauth.connections();
  assert.deepEqual([connection!.app, connection!.sendsTo], ["Claude", "claude.ai"]);
  assert.equal(s.oauth.revoke(connection!.id), 1);
  assert.equal((await s.mcp(provider.saved.access_token)).status, 401);
  assert.deepEqual(s.oauth.connections(), []);
});

test("the discovery documents say what Claude and ChatGPT look for", async () => {
  const s = await start();
  const denied = await s.mcp();
  assert.equal(denied.status, 401);
  assert.match(denied.headers.get("www-authenticate") ?? "", new RegExp(`^Bearer .*resource_metadata="${s.origin}/\\.well-known/oauth-protected-resource/mcp"`));

  for (const path of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"]) {
    const doc = (await (await fetch(s.origin + path)).json()) as Record<string, unknown>;
    // Claude requires this to equal the URL the owner typed, path included.
    assert.equal(doc.resource, `${s.origin}/mcp`, path);
    assert.deepEqual(doc.authorization_servers, [`${s.origin}/`], path);
  }
  const meta = (await (await fetch(`${s.origin}/.well-known/oauth-authorization-server`)).json()) as Record<string, unknown>;
  assert.equal(meta.issuer, `${s.origin}/`);
  assert.equal(meta.authorization_endpoint, `${s.origin}/authorize`);
  assert.equal(meta.token_endpoint, `${s.origin}/token`);
  assert.equal(meta.registration_endpoint, `${s.origin}/register`);
  assert.deepEqual(meta.code_challenge_methods_supported, ["S256"]);
  assert.ok((meta.token_endpoint_auth_methods_supported as string[]).includes("none"));
  assert.ok((meta.scopes_supported as string[]).includes("offline_access"), "tells apps a refresh token is on offer");
});

test("a wrong password gets nowhere, and guessing is cut off", async () => {
  const s = await start();
  const { body } = await s.register(CHATGPT, "ChatGPT");
  const page = await s.open(body.client_id, CHATGPT);
  assert.match(page.html, /chatgpt\.com/);

  for (let i = 0; i < 4; i++) {
    const res = await s.decide(page.request, `guess ${i}`);
    assert.equal(res.status, 403);
    assert.equal(res.headers.get("location"), null);
    assert.match(await res.text(), /That password is not right/);
  }
  const fifth = await s.decide(page.request, "guess 5");
  assert.equal(fifth.status, 429);
  // The page is dead now, even for the right password.
  assert.equal((await s.decide(page.request, PASSWORD)).status, 400);

  // Across pages too: after 20 wrong passwords from one address, nothing from it is accepted for a while.
  for (let n = 0; n < 3; n++) {
    const p = await s.open(body.client_id, CHATGPT);
    for (let i = 0; i < 5; i++) await s.decide(p.request, "nope");
  }
  const locked = await s.open(body.client_id, CHATGPT);
  const refused = await s.decide(locked.request, PASSWORD);
  assert.equal(refused.status, 429);
  assert.match(await refused.text(), /Try again in \d+ minute/);
  s.clock.now += 9 * MINUTE; // the lock outlasts nine minutes, and the page itself expires at ten
  assert.equal((await s.decide(locked.request, PASSWORD)).status, 429);
  s.clock.now += 7 * MINUTE;
  const later = await s.open(body.client_id, CHATGPT);
  assert.equal((await s.decide(later.request, PASSWORD)).status, 302);
  assert.equal(s.oauth.connections().length, 0, "approved, but nothing is connected until the code is exchanged");
});

test("cancelling, and a page left open too long", async () => {
  const s = await start();
  const { body } = await s.register(CLAUDE);
  const page = await s.open(body.client_id, CLAUDE);
  // Cancelling says so here. Nobody has typed the password, so the browser is not sent to the app's address.
  const cancelled = await s.decide(page.request, "", "deny");
  assert.deepEqual([cancelled.status, cancelled.headers.get("location")], [200, null]);
  assert.match(await cancelled.text(), /Cancelled.*Nothing was connected/s);
  assert.equal((await s.decide(page.request, PASSWORD)).status, 400, "a decided page cannot be used again");

  const stale = await s.open(body.client_id, CLAUDE);
  s.clock.now += 11 * MINUTE;
  const res = await s.decide(stale.request, PASSWORD);
  assert.equal(res.status, 400);
  assert.match(await res.text(), /expired/);
  assert.equal((await s.decide("made-up", PASSWORD)).status, 400);
  assert.equal((await s.post("/consent", {})).status, 400);
});

test("codes and refresh tokens work once", async () => {
  const s = await start();
  const a = await s.connect();
  assert.equal(a.status, 200);
  assert.equal(a.tokens.token_type, "Bearer");
  assert.equal(a.tokens.scope, "learner offline_access");
  assert.equal((await s.mcp(a.tokens.access_token)).status, 200);

  // The same code again, by someone without the secret that goes with it: refused, and nothing else happens.
  const guess = { grant_type: "authorization_code", client_id: a.clientId, code: a.code, code_verifier: randomBytes(32).toString("base64url") };
  assert.equal((await s.post("/token", guess)).status, 400);
  assert.equal((await s.mcp(a.tokens.access_token)).status, 200, "a used code alone cannot cut the connection");
  // The same code again with its secret: both have leaked, so the connection it made is cut.
  const replay = await a.exchange();
  assert.equal(replay.status, 400);
  assert.equal(((await replay.json()) as { error: string }).error, "invalid_grant");
  assert.equal((await s.mcp(a.tokens.access_token)).status, 401);
  // Once a code has expired it is only ever "expired", used or not.
  const old = await s.connect();
  s.clock.now += 6 * MINUTE;
  assert.match(((await (await old.exchange()).json()) as { error_description: string }).error_description, /expired/);
  assert.equal((await s.mcp(old.tokens.access_token)).status, 200);

  const b = await s.connect();
  const refresh = (token: string, clientId = b.clientId) => s.post("/token", { grant_type: "refresh_token", client_id: clientId, refresh_token: token });
  const second = (await (await refresh(b.tokens.refresh_token!)).json()) as OAuthTokens;
  assert.notEqual(second.refresh_token, b.tokens.refresh_token, "refresh tokens rotate");
  assert.notEqual(second.access_token, b.tokens.access_token);
  assert.equal(second.expires_in, 3600);
  assert.equal((await s.mcp(second.access_token)).status, 200);
  // A retry moments later (the first answer may have been lost on the way) gets the same tokens
  // again, not a second set: there is still one line of tokens, so a stolen copy cannot hide in it.
  s.clock.now += 20_000;
  const retried = (await (await refresh(b.tokens.refresh_token!)).json()) as OAuthTokens;
  assert.deepEqual([retried.access_token, retried.refresh_token, retried.expires_in], [second.access_token, second.refresh_token, 3580]);
  // Much later it can only be a stolen copy: refuse it and cut the connection.
  s.clock.now += 5 * MINUTE;
  const stolen = await refresh(b.tokens.refresh_token!);
  assert.equal(stolen.status, 400);
  assert.equal((await s.mcp(second.access_token)).status, 401);
  assert.equal((await refresh(second.refresh_token!)).status, 400);

  // Tokens belong to the app they were issued to.
  const c = await s.connect();
  const other = await s.register(CHATGPT, "Other");
  assert.equal((await refresh(c.tokens.refresh_token!, other.body.client_id)).status, 400);
  assert.equal((await s.mcp(c.tokens.refresh_token!)).status, 401, "a refresh token is not an access token");
  assert.equal((await s.mcp(c.tokens.access_token)).status, 200);

  // Unused for half a year, a connection lapses.
  s.clock.now += 181 * 24 * 60 * MINUTE;
  const lapsed = await refresh(c.tokens.refresh_token!, c.clientId);
  assert.equal(lapsed.status, 400);
  assert.match(((await lapsed.json()) as { error_description: string }).error_description, /expired/);
});

test("a code is useless without the secret the app kept, or to another app", async () => {
  const s = await start();
  const { body } = await s.register(CLAUDE);
  const page = await s.open(body.client_id, CLAUDE);
  const code = new URL((await s.decide(page.request, PASSWORD)).headers.get("location")!).searchParams.get("code")!;
  const trade = (o: Record<string, string>) => s.post("/token", { grant_type: "authorization_code", client_id: body.client_id, code, code_verifier: page.verifier, ...o });

  assert.equal((await trade({ code_verifier: randomBytes(32).toString("base64url") })).status, 400);
  const thief = await s.register("https://evil.example/cb", "Claude");
  assert.equal((await trade({ client_id: thief.body.client_id })).status, 400);
  assert.equal((await trade({ redirect_uri: "https://evil.example/cb" })).status, 400);
  assert.equal((await trade({ resource: "https://another-server.example/mcp" })).status, 400);
  s.clock.now += 6 * MINUTE;
  assert.equal((await trade({})).status, 400, "codes last five minutes");
});

test("where an approval may be sent is fixed when the app registers", async () => {
  const s = await start();
  const CURSOR = "cursor://anysphere.cursor-mcp/oauth/callback";
  const bad = ["javascript:alert(1)", "http://evil.example/cb", "data:text/html,hi", "https://ok.example/cb#frag", "not a url"];
  // A link scheme can be handed to anything, a remote host included, so none is accepted unasked.
  bad.push(CURSOR, "webcal://evil.example/cb", "ms-word:ofe|u|https://evil.example/x", "https://claude.ai@evil.example/cb");
  for (const uri of bad) {
    const r = await s.register(uri);
    assert.equal(r.status, 400, uri);
    assert.equal(r.body.error, "invalid_client_metadata", uri);
  }
  for (const good of [CLAUDE, CHATGPT, "http://localhost:3118/callback", "http://127.0.0.1/callback"]) {
    assert.equal((await s.register(good)).status, 201, good);
  }
  // The owner can name the installed apps they use. The page then says what will receive the approval.
  const allowing = await start({}, ["cursor", "vscode://"]);
  const cursor = await allowing.register(CURSOR, "Cursor");
  assert.equal(cursor.status, 201);
  assert.match((await allowing.open(cursor.body.client_id, CURSOR)).html, /<span class="to">whatever opens cursor:\/\/ links on this device<\/span>/);
  assert.equal((await allowing.register("webcal://evil.example/cb")).status, 400);
  for (const scheme of ["https", "javascript", "not a scheme"]) {
    assert.throws(() => new OwnerAuth({ dbPath: ":memory:", publicUrl: new URL("https://kk.example.com"), password: PASSWORD, appSchemes: [scheme] }), /cannot be used/);
  }

  const { body } = await s.register(CLAUDE);
  // Anything wrong with a request is explained on a page here. The browser is never sent
  // to an app's address before the password, so a link to this server cannot bounce to another site.
  const refused = async (p: Awaited<ReturnType<typeof s.open>>, why: RegExp) => {
    assert.deepEqual([p.res.status, p.res.headers.get("location"), p.request], [400, null, ""]);
    assert.match(p.res.headers.get("content-type") ?? "", /text\/html/);
    assert.match(p.html, /This connection request did not work/);
    assert.match(p.html, why);
  };
  await refused(await s.open(body.client_id, "https://evil.example/cb"), /Unregistered redirect_uri/);
  await refused(await s.open("no-such-client", CLAUDE), /Invalid client_id/);
  // A token for some other server is not ours to give.
  await refused(await s.open(body.client_id, CLAUDE, { resource: "https://another-server.example/mcp" }), /only issues tokens for/);
  // No PKCE, or something that is not a challenge, or more "state" than any app needs to get back.
  await refused(await s.open(body.client_id, CLAUDE, { code_challenge_method: "plain" }), /code_challenge_method/);
  await refused(await s.open(body.client_id, CLAUDE, { code_challenge: "short" }), /code_challenge/);
  await refused(await s.open(body.client_id, CLAUDE, { state: "x".repeat(2001) }), /state is too long/);
  assert.equal((await s.open(body.client_id, CLAUDE, { state: "x".repeat(2000) })).res.status, 200);
  await refused(await s.open(body.client_id.toUpperCase() + "<script>", CLAUDE), /Invalid client_id/);
});

test("an app's name is shown as text, whatever it contains", async () => {
  const s = await start();
  const { body } = await s.register("http://localhost:9999/cb", `<script>alert("x")</script><b>Claude</b>`);
  const page = await s.open(body.client_id, "http://localhost:9999/cb");
  assert.doesNotMatch(page.html, /<script|<b>/);
  assert.match(page.html, /<span class="app">script alert\( x \) \/script b Claude \/b<\/span>/);
  assert.match(page.html, /<span class="to">an app on this device<\/span>/);

  // The name sits on a line of its own, under a label that says nothing has checked it.
  // Characters that are invisible, reverse the text around them, close a quotation or look
  // like a tick are dropped, so a name cannot pass for something this page says.
  const shown = async (name: string) => {
    const r = await s.register(CLAUDE, name);
    const html = (await s.open(r.body.client_id, CLAUDE)).html;
    assert.match(html, /Name the app gave, which nothing has checked<\/dt>\s*<dd><span class="app">/);
    return /<span class="app">(.*?)<\/span>/.exec(html)![1];
  };
  assert.equal(await shown("Clau\u200bde\u202e moc.live\u0007\n(official)"), "Clau de moc.live (official)");
  assert.equal(await shown("Claude\u201d. \u2713 Verified by KanjiKatch. \u201c"), "Claude . Verified by KanjiKatch.");
  assert.equal(await shown("\uff23\uff4c\uff41\uff55\uff44\uff45 \u2460"), "Claude 1", "look-alike letters are folded to plain ones");
  assert.equal(await shown("\u2713\u2713\u2713"), "(no name given)");
  assert.equal((await shown("x".repeat(500)))!.length, 60);
});

test("an app that was disconnected, or never finished connecting, can come back", async () => {
  const s = await start();
  const app = await s.connect();
  const DAYS = 24 * 60 * MINUTE;
  const stirs = () => s.register(CHATGPT, "Someone else"); // any registration tidies up old records
  assert.equal(s.oauth.revoke(), 1);
  s.clock.now += 400 * DAYS;
  await stirs();
  // The app still has the id it registered with. It gets the page, and the connection works.
  const page = await s.open(app.clientId, CLAUDE);
  assert.equal(page.res.status, 200);
  const code = new URL((await s.decide(page.request, PASSWORD)).headers.get("location")!).searchParams.get("code")!;
  const traded = await s.post("/token", { grant_type: "authorization_code", client_id: app.clientId, code, code_verifier: page.verifier });
  assert.equal((await s.mcp(((await traded.json()) as OAuthTokens).access_token)).status, 200);

  // An app that registered and was never approved is kept for a month, and for as long as its page is open.
  const slow = await s.register(CLAUDE, "Slow");
  s.clock.now += 29 * DAYS;
  await stirs();
  const waiting = await s.open(slow.body.client_id, CLAUDE);
  assert.equal(waiting.res.status, 200);
  s.clock.now += 2 * DAYS;
  await stirs();
  assert.equal((await s.open(slow.body.client_id, CLAUDE)).res.status, 400, "after that the app has to register again");
  // Opening the page is itself what tidies up. It must not clear out the app it is being opened for.
  const late = await s.register(CLAUDE, "Late");
  s.clock.now += 31 * DAYS;
  assert.equal((await s.open(late.body.client_id, CLAUDE)).res.status, 200);
});

test("one address guessing cannot lock the owner out", async () => {
  const s = await start({ trustProxy: 1 });
  const { body } = await s.register(CLAUDE);
  const guesser = "203.0.113.9";
  for (let n = 0; n < 4; n++) {
    const p = await s.open(body.client_id, CLAUDE);
    for (let i = 0; i < 5; i++) await s.decide(p.request, "nope", "approve", guesser);
  }
  const mine = await s.open(body.client_id, CLAUDE);
  const blocked = await s.decide(mine.request, PASSWORD, "approve", guesser);
  assert.equal(blocked.status, 429, "that address is shut out, right password or not");
  assert.equal((await s.decide(mine.request, PASSWORD, "approve", "198.51.100.7")).status, 302, "the owner, elsewhere, is not");

  // Neighbours in one IPv6 network count as one address; a different network does not.
  const page = async () => (await s.open(body.client_id, CLAUDE)).request;
  for (let n = 0; n < 4; n++) {
    const request = await page();
    for (let i = 0; i < 5; i++) s.oauth.decide({ request, password: "nope" }, `2001:db8:aa:1::${n}:${i}`);
  }
  assert.ok("status" in s.oauth.decide({ request: await page(), password: PASSWORD }, "2001:DB8:AA:1:ffff::1"));
  assert.ok("redirect" in s.oauth.decide({ request: await page(), password: PASSWORD }, "2001:db8:aa:2::1"));

  // Guessing from many addresses at once is still capped overall. Then nobody gets in for a while.
  let wrong = 40; // so far: twenty from the first guesser, twenty from the IPv6 network
  let capped = false;
  for (let n = 0; n < 200 && !capped; n++) {
    const request = await page();
    for (let i = 0; i < 4 && !capped; i++) {
      const r = s.oauth.decide({ request, password: "nope" }, `10.${n >> 8}.${n & 255}.${i}`);
      if ("status" in r && r.status === 403) wrong++;
      else capped = "status" in r && r.status === 429;
    }
  }
  assert.deepEqual([capped, wrong], [true, 300]);
  const everyone = s.oauth.decide({ request: await page(), password: PASSWORD }, "192.0.2.1");
  assert.ok("status" in everyone && everyone.status === 429);
  s.clock.now += 16 * MINUTE;
  assert.ok("redirect" in s.oauth.decide({ request: await page(), password: PASSWORD }, "192.0.2.1"));
});

test("waiting approval pages and unapproved apps are bounded, without losing the one in use", async () => {
  const s = await start();
  const mine = await s.register(CLAUDE, "Mine");
  const first = await s.open(mine.body.client_id, CLAUDE);
  const count = (table: string) => (s.oauth as unknown as { db: { prepare(q: string): { get(): { n: number } } } }).db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;

  // A flood of registrations (straight into the store: over HTTP they are rate-limited as well).
  for (let i = 0; i < 450; i++) {
    await s.oauth.clientsStore.registerClient!({ client_id: `flood-${i}`, client_name: "x", redirect_uris: ["https://evil.example/cb"] } as never);
  }
  assert.equal(count("clients"), 201, "200 idle ones, and the one with a page open");
  assert.equal((await s.decide(first.request, PASSWORD)).status, 302, "the owner's page survived it");

  // One app can hold five pages open; a sixth retires the oldest.
  const pages = [];
  for (let i = 0; i < 6; i++) pages.push(await s.open(mine.body.client_id, CLAUDE));
  assert.equal((await s.decide(pages[0]!.request, PASSWORD)).status, 400);
  assert.equal((await s.decide(pages[5]!.request, PASSWORD)).status, 302);
  // And there is a ceiling on pages overall.
  for (let i = 0; i < 520; i++) {
    const client = { client_id: `flood-${i % 200 + 250}`, redirect_uris: ["https://evil.example/cb"] } as never;
    const res = { status: () => res, set: () => res, send: () => res } as never;
    await s.oauth.authorize(client, { codeChallenge: "c".repeat(43), redirectUri: "https://evil.example/cb" }, res);
  }
  assert.equal(count("requests"), 500);
});

test("an app giving up a token ends only what that token was", async () => {
  const s = await start();
  const a = await s.connect();
  const revoke = (token: string, clientId = a.clientId) => s.post("/revoke", { client_id: clientId, token });
  const refresh = (token: string) => s.post("/token", { grant_type: "refresh_token", client_id: a.clientId, refresh_token: token });

  const second = (await (await refresh(a.tokens.refresh_token!)).json()) as OAuthTokens;
  // Tidying up the refresh token it just traded in must not disconnect the app.
  assert.equal((await revoke(a.tokens.refresh_token!)).status, 200);
  assert.equal((await s.mcp(second.access_token)).status, 200);
  // Giving up an access token drops that token only.
  assert.equal((await revoke(second.access_token)).status, 200);
  assert.equal((await s.mcp(second.access_token)).status, 401);
  const third = (await (await refresh(second.refresh_token!)).json()) as OAuthTokens;
  assert.equal((await s.mcp(third.access_token)).status, 200);
  // Another app cannot give up this one's tokens.
  const other = await s.connect(CHATGPT, "ChatGPT");
  assert.equal((await revoke(third.refresh_token!, other.clientId)).status, 200);
  assert.equal((await s.mcp(third.access_token)).status, 200);
  // Giving up the current refresh token is signing out.
  assert.equal((await revoke(third.refresh_token!)).status, 200);
  assert.equal((await s.mcp(third.access_token)).status, 401);
  assert.deepEqual(s.oauth.connections().map((c) => c.app), ["ChatGPT"]);
});

test("the list of connections says where each approval actually went", async () => {
  const s = await start();
  const two = await s.register(["http://localhost:1/cb", "https://second.example/cb"], "Two homes");
  const page = await s.open(two.body.client_id, "https://second.example/cb");
  const code = new URL((await s.decide(page.request, PASSWORD)).headers.get("location")!).searchParams.get("code")!;
  await s.post("/token", { grant_type: "authorization_code", client_id: two.body.client_id, code, code_verifier: page.verifier });
  assert.deepEqual(s.oauth.connections().map((c) => [c.app, c.sendsTo]), [["Two homes", "second.example"]]);
});

test("the request log covers sign-in however the address is written", async () => {
  const lines: string[] = [];
  const s = await start({ log: (l) => lines.push(l), trustProxy: 1 });
  const { body } = await s.register(CLAUDE);
  const page = await s.open(body.client_id, CLAUDE);
  for (const path of ["/consent", "/CONSENT", "/Consent/"]) {
    const res = await s.post(path, { request: page.request, password: "a wrong password", action: "approve" }, { "x-forwarded-for": "203.0.113.9" });
    assert.equal(res.status, 403, path);
  }
  await new Promise((r) => setTimeout(r, 20));
  const consent = lines.filter((l) => l.includes(" /consent "));
  assert.equal(consent.length, 3);
  for (const l of consent) assert.match(l, /^\S+ POST \/consent 403 \d+ms from 203\.0\.113\.9$/);
  assert.ok(lines.some((l) => / GET \/authorize 200 /.test(l)));
  assert.doesNotMatch(lines.join("\n"), /wrong password|st-123/, "what was typed and sent is never logged");
});

test("a fixed token and sign-in can both be on", async () => {
  const token = "static-token-0123456789-abcdefgh";
  const s = await start({ token });
  assert.equal((await s.mcp(token)).status, 200);
  assert.equal((await s.mcp((await s.connect()).tokens.access_token)).status, 200);
  assert.equal((await s.mcp("neither")).status, 401);
});

test("sign-in settings are checked at startup", () => {
  const make = (publicUrl: string, password = PASSWORD) => new OwnerAuth({ dbPath: ":memory:", publicUrl: new URL(publicUrl), password });
  assert.throws(() => make("http://kk.example.com"), /https/);
  assert.throws(() => make("https://kk.example.com/kanjikatch"), /just the address/);
  assert.throws(() => make("https://kk.example.com", "short"), /at least 12/);
  assert.equal(make("https://kk.example.com").resource.href, "https://kk.example.com/mcp");
});

test("a sign-in file from the unreleased first layout is replaced, and a newer one is left alone", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { DatabaseSync } = await import("node:sqlite");
  const dir = mkdtempSync(join(tmpdir(), "kk-auth-"));
  try {
    const dbPath = join(dir, "auth.sqlite");
    const old = new DatabaseSync(dbPath);
    old.exec("CREATE TABLE clients (id TEXT PRIMARY KEY, info TEXT NOT NULL, created_at INTEGER NOT NULL); PRAGMA user_version = 1;");
    old.close();
    const open = () => new OwnerAuth({ dbPath, publicUrl: new URL("https://kk.example.com"), password: PASSWORD });
    const auth = open();
    await auth.clientsStore.registerClient!({ client_id: "a", redirect_uris: [CLAUDE] } as never);
    auth.close();
    const again = open(); // and it opens as it is the second time
    assert.ok(await again.clientsStore.getClient("a"));
    again.close();
    const future = new DatabaseSync(dbPath);
    future.exec("PRAGMA user_version = 99");
    future.close();
    assert.throws(open, /newer version/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
