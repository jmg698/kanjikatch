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

async function start(extra: Partial<HttpOptions> = {}) {
  const { learner } = await makeLearner();
  const clock = { now: Date.now() };
  const server = createServer();
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const oauth = new OwnerAuth({ dbPath: ":memory:", publicUrl: new URL(origin), password: PASSWORD, now: () => clock.now });
  server.on("request", createHttpApp(learner, { oauth, ...extra }));

  const post = (path: string, body: Record<string, string>) =>
    fetch(origin + path, { method: "POST", headers: FORM, body: new URLSearchParams(body), redirect: "manual" });
  const mcp = (token?: string) =>
    fetch(`${origin}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(INIT),
    });
  const register = async (redirect: string, name = "Test app") => {
    const res = await fetch(`${origin}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: name, redirect_uris: [redirect], token_endpoint_auth_method: "none" }),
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
    const html = res.status === 200 ? await res.text() : "";
    return { res, html, verifier, request: /name="request" value="([^"]+)"/.exec(html)?.[1] ?? "" };
  };
  const decide = (request: string, password: string, action = "approve") => post("/consent", { request, password, action });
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
  assert.match(html, /Access will be sent to <span class="to">claude\.ai<\/span>/);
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

  // Across pages too: after 20 wrong passwords nothing is accepted for a while.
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
  const cancelled = await s.decide(page.request, "", "deny");
  const back = new URL(cancelled.headers.get("location")!);
  assert.deepEqual([back.searchParams.get("error"), back.searchParams.get("state"), back.searchParams.get("code")], ["access_denied", "st-123", null]);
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

  // The same code again: refused, and the connection it made is cut.
  const replay = await a.exchange();
  assert.equal(replay.status, 400);
  assert.equal(((await replay.json()) as { error: string }).error, "invalid_grant");
  assert.equal((await s.mcp(a.tokens.access_token)).status, 401);

  const b = await s.connect();
  const refresh = (token: string, clientId = b.clientId) => s.post("/token", { grant_type: "refresh_token", client_id: clientId, refresh_token: token });
  const second = (await (await refresh(b.tokens.refresh_token!)).json()) as OAuthTokens;
  assert.notEqual(second.refresh_token, b.tokens.refresh_token, "refresh tokens rotate");
  assert.equal((await s.mcp(second.access_token)).status, 200);
  // A retry moments later is tolerated (the first answer may have been lost on the way).
  s.clock.now += 20_000;
  assert.equal((await refresh(b.tokens.refresh_token!)).status, 200);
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
  for (const bad of ["javascript:alert(1)", "http://evil.example/cb", "data:text/html,hi", "https://ok.example/cb#frag", "not a url"]) {
    const r = await s.register(bad);
    assert.equal(r.status, 400, bad);
    assert.equal(r.body.error, "invalid_client_metadata", bad);
  }
  for (const good of [CLAUDE, CHATGPT, "http://localhost:3118/callback", "http://127.0.0.1/callback", "cursor://anysphere.cursor-mcp/oauth/callback"]) {
    assert.equal((await s.register(good)).status, 201, good);
  }

  const { body } = await s.register(CLAUDE);
  // Asking to be sent somewhere else is refused outright, not redirected.
  const elsewhere = await s.open(body.client_id, "https://evil.example/cb");
  assert.equal(elsewhere.res.status, 400);
  assert.equal(elsewhere.res.headers.get("location"), null);
  assert.equal((await s.open("no-such-client", CLAUDE)).res.status, 400);
  // A token for some other server is not ours to give.
  const wrong = await s.open(body.client_id, CLAUDE, { resource: "https://another-server.example/mcp" });
  assert.equal(wrong.res.status, 302);
  assert.equal(new URL(wrong.res.headers.get("location")!).searchParams.get("error"), "invalid_target");
  // No PKCE, no page.
  const url = `${s.origin}/authorize?response_type=code&client_id=${body.client_id}&redirect_uri=${encodeURIComponent(CLAUDE)}`;
  assert.equal(new URL((await fetch(url, { redirect: "manual" })).headers.get("location")!).searchParams.get("error"), "invalid_request");
});

test("an app's name is shown as text, whatever it contains", async () => {
  const s = await start();
  const { body } = await s.register("http://localhost:9999/cb", `<script>alert("x")</script><b>Claude</b>`);
  const page = await s.open(body.client_id, "http://localhost:9999/cb");
  assert.doesNotMatch(page.html, /<script|<b>/);
  assert.match(page.html, /&#60;script&#62;/);
  assert.match(page.html, /an app on this device/);

  // Characters that are invisible, or that reverse the text around them, are dropped.
  const sly = await s.register(CLAUDE, "Clau\u200bde\u202e moc.live\u0007\n(official)");
  const shown = await s.open(sly.body.client_id, CLAUDE);
  assert.match(shown.html, /Clau de moc\.live \(official\)/);
  assert.doesNotMatch(shown.html, /[\u200b\u202e\u0007]/);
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
